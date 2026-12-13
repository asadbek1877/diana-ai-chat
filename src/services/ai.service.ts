import { env } from "../config/env";
import { settingsRepo } from "../database/repositories/settings.repo";
import { userRepo } from "../database/repositories/user.repo";
import { LearningRepo } from "../database/repositories/learning.repo";
import { profileRepo } from "../database/repositories/profile.repo";
import { getDianaPrompt } from "../ai/prompt";
import { generateVisionReply } from "./gemini.service";
import { groqProvider } from "../providers/groq.provider";
import { openRouterProvider } from "../providers/openrouter.provider";
import { detectMood, getMoodPromptModifier } from "./emotion.service";
import { memoryService } from "./memory.service";
import { AIMessage, AIProvider } from "../types";

type ProviderName = "groq" | "openrouter";

type GenerateReplyInput = {
  telegramId: bigint | string;
  message: string;
  history?: AIMessage[];
  provider?: ProviderName;
  imageBase64?: string; // Vision үчин - Base64 расм
  imageMimeType?: string; // MIME типи
};

// Актуальные рабочие модели (проверены на текущих API-ключах, сентябрь 2026).
// Глобально меняются в БД (Settings.currentModel) или per-user (User.personalModel) без деплоя.
const FALLBACK_GROQ_MODEL = "qwen/qwen3.8-27b";
const FALLBACK_OPENROUTER_MODEL = "deepseek/deepseek-chat";

// Порядок автоматического fallback, если основной провайдер упал
const PROVIDER_FALLBACK_ORDER: ProviderName[] = ["groq", "openrouter"];

// === Audit #2: Дневной лимит токенов per-user ===
const MAX_DAILY_TOKENS = 50_000;

// === Audit #6: Circuit breaker интеграция ===
let isCircuitOpenFn: (() => boolean) | null = null;

export function setCircuitBreakerCheck(fn: () => boolean) {
  isCircuitOpenFn = fn;
}

class AIService {
  private providers: Record<ProviderName, AIProvider> = {
    groq: groqProvider,
    openrouter: openRouterProvider,
  };

  async generateReply(input: GenerateReplyInput) {
    try {
      // === Audit #6: Проверка circuit breaker ===
      if (isCircuitOpenFn && isCircuitOpenFn()) {
        return "Сервер перегружен, попробуйте через минутку 😔";
      }

      const telegramId = typeof input.telegramId === "bigint" ? input.telegramId : BigInt(input.telegramId.trim());
      const providerName = input.provider ?? "groq";
      const [user, settings] = await Promise.all([
        userRepo.findByTelegramId(telegramId, true),
        settingsRepo.getSettings(),
      ]);
      const profile = (user as any)?.profile ?? null;

      if (settings?.isBotActive === false) {
        return "I am sleeping right now. The admin temporarily disabled me.";
      }

      // Лимит токенов отключен, так как нет системы сброса каждый день
      // if (user && user.tokensUsed > MAX_DAILY_TOKENS) {
      //   return "Ты слишком много писал сегодня, отдохни немного 😴";
      // }

      // === ДИНАМИК ХОТИРАНИ ҚЎШИШ ===
      let basePrompt = user?.personalPrompt?.trim() || settings?.systemPrompt?.trim() || getDianaPrompt();

      // === Persona Switcher ===
      const personaModifiers: Record<string, string> = {
        sweet: "\n\nБудь очень милой, заботливой, используй ласковые слова и милые эмодзи. Ты влюблена.",
        sassy: "\n\nБудь дерзкой, саркастичной, слегка подкалывай парня. Знай себе цену.",
        cold: "\n\nОтвечай очень коротко, сухо, без эмодзи. Ты обижена или тебе неинтересно.",
        auto: "\n\nОбщайся естественно, как обычная девушка, подстраивайся под тон собеседника."
      };

      const pMode = (user as any)?.personaMode || "auto";
      if (personaModifiers[pMode]) {
         basePrompt += personaModifiers[pMode];
      }
      
      const learnedRules = await LearningRepo.getActiveRules();
      if (learnedRules.length > 0) {
        // Это выводы из прошлых ошибок — рамка "чего не делать", а не факты о личности.
        basePrompt += `\n\nИзбегай этих ошибок (выводы из прошлых диалогов):\n`;
        learnedRules.forEach((rule: any) => {
          basePrompt += `- ${rule.ruleText}\n`;
        });
      }
      // =================================

      // === ДОЛГОСРОЧНАЯ ПАМЯТЬ: факты о собеседнике + темы прошлых разговоров ===
      basePrompt += memoryService.buildPromptBlock(profile?.personalityNotes, profile?.topicsDiscussed);

      // === ЭМОЦИОНАЛЬНЫЙ ИНТЕЛЛЕКТ: определяем настроение по последнему сообщению ===
      // Синтетические служебные сообщения (напр. "[SYSTEM ACTION: ...]" для проактивных
      // рассылок) не несут реальных эмоций пользователя — не детектим по ним и не затираем
      // последнее известное настроение, а используем то, что уже сохранено в профиле.
      const isSyntheticMessage = /^\s*\[.*\]\s*$/.test(input.message ?? "");
      const mood = isSyntheticMessage ? (profile?.currentMood as any) || "neutral" : detectMood(input.message);
      basePrompt += getMoodPromptModifier(mood);
      if (user && !isSyntheticMessage) {
        // Fire-and-forget: не блокируем ответ ради записи настроения в БД.
        profileRepo.updateMood(user.id, mood).catch((err) =>
          console.error("[AI] Не удалось сохранить настроение:", err)
        );
      }
      // =================================
      
      // Отсекаем синтетические/служебные реплики, которые раньше сохранялись в историю
      // как обычные сообщения ("[SYSTEM ACTION: ...]", "[Диана написала первая]" и т.п.).
      const history = (input.history ?? [])
        .filter((m) => !/^\s*\[.*\]\s*$/.test(m?.content ?? ""))
        .slice(-20);

      // === Картинка: отдельный путь через Gemini Vision (напрямую по GEMINI_API_KEY) ===
      if (input.imageBase64 && input.imageMimeType) {
        const visionReply = await generateVisionReply({
          imageBase64: input.imageBase64,
          mimeType: input.imageMimeType,
          message: input.message,
          systemPrompt: basePrompt,
          history,
        });
        if (visionReply) return visionReply;
        console.warn("[AI] Vision не сработал — отвечаем по тексту подписи");
        // не сработало — падаем ниже на обычный текстовый ответ
      }

      // Текст: запрошенный провайдер + авто-fallback на остальных
      const providerChain: ProviderName[] = [
        providerName,
        ...PROVIDER_FALLBACK_ORDER.filter((p) => p !== providerName),
      ];
      let lastError: unknown = null;

      for (let i = 0; i < providerChain.length; i++) {
        const name = providerChain[i];
        const isPrimary = i === 0;
        try {
          const apiKey = this.getApiKey(name);
          const response = await this.providers[name].ask(input.message, history, {
            apiKey,
            // Настроенную модель применяем только к основному провайдеру.
            // Резервный провайдер всегда использует свой проверенный дефолт.
            model: isPrimary
              ? this.getModel(name, user?.personalModel, settings?.currentModel)
              : this.getModel(name),
            systemPrompt: basePrompt,
            // Спокойная генерация: меньше случайных тем и панчлайнов.
            // presencePenalty=0 — не поощряем ввод новых тем; temperature/frequencyPenalty снижены.
            temperature: 0.75,
            frequencyPenalty: 0.15,
            presencePenalty: 0,
            maxTokens: 300,
          });

          const tokensUsed = Number(response.tokensUsed || 0);
          if (Number.isFinite(tokensUsed) && tokensUsed > 0 && user) {
            await userRepo.incrementTokens(telegramId, tokensUsed);
          }

          return response.content;
        } catch (providerError) {
          lastError = providerError;
          console.error(`AI provider "${name}" failed:`, (providerError as Error)?.message || providerError);
          // пробуем следующего провайдера в цепочке
        }
      }

      throw lastError ?? new Error("Все AI-провайдеры недоступны");
    } catch (error) {
      console.error("AI service error:", error);
      return "Извините, произошла ошибка";
    }
  }

  private getApiKey(providerName: ProviderName) {
    const apiKey =
      providerName === "groq"
        ? env.GROQ_API_KEY
        : env.OPENROUTER_API_KEY;

    if (!apiKey) {
      throw new Error(`${providerName} API key is missing`);
    }

    return apiKey;
  }

  private getModel(providerName: ProviderName, personalModel?: string | null, globalModel?: string | null) {
    const fallback = providerName === "groq" ? FALLBACK_GROQ_MODEL : FALLBACK_OPENROUTER_MODEL;
    return personalModel?.trim() || globalModel?.trim() || fallback;
  }
}

export const aiService = new AIService();
