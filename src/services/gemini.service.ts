import { GoogleGenerativeAI } from "@google/generative-ai";
import { env } from "../config/env";
import { sanitizeFacts, sanitizeTopics } from "../utils/sanitize";

// Стабильный alias — Google поддерживает его актуальным, не «протухает» как gemini-1.5-flash.
const GEMINI_MODEL = "gemini-flash-lite-latest";

// Системный промпт для анализа переписки
const DOSSIER_SYSTEM_INSTRUCTION =
  "Ты — аналитик. Проанализируй предоставленный диалог парня и девушки Дианы. " +
  "Напиши краткое досье на парня строго в 3-4 предложениях на русском языке. " +
  "Укажи: как его зовут (если упоминалось), основные темы общения (флирт, авто, работа и т.д.) " +
  "и его текущее отношение к Диане. Пиши исключительно содержательно и по факту.";

/**
 * Генерирует AI-досье на пользователя на основе истории сообщений.
 *
 * @param messages - массив сообщений { role, content, createdAt }
 * @returns строка с досье или null при ошибке
 */
export async function generateUserDossier(
  messages: Array<{ role: string; content: string; createdAt: Date }>
): Promise<string | null> {
  if (!env.GEMINI_API_KEY) {
    console.error("[Gemini] GEMINI_API_KEY не задан в .env");
    return null;
  }

  if (messages.length === 0) {
    return "Недостаточно данных для анализа. Пользователь ещё не написал ни одного сообщения.";
  }

  try {
    const genAI = new GoogleGenerativeAI(env.GEMINI_API_KEY);

    const model = genAI.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: DOSSIER_SYSTEM_INSTRUCTION,
    });

    // Форматируем историю в читаемый вид для промпта
    const dialogText = messages
      .map((msg) => {
        const author = msg.role === "user" ? "Парень" : "Диана";
        const date = msg.createdAt.toLocaleDateString("ru-RU", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        // Обрезаем очень длинные сообщения, чтобы не превысить лимит токенов
        const text = msg.content.substring(0, 500);
        return `[${date}] ${author}: ${text}`;
      })
      .join("\n");

    const prompt = `Вот переписка (последние ${messages.length} сообщений):\n\n${dialogText}`;

    const result = await model.generateContent(prompt);
    const response = result.response;
    const text = response.text().trim();

    return text || null;
  } catch (error) {
    console.error("[Gemini] Ошибка при генерации досье:", error);
    return null;
  }
}

// Системный промпт для извлечения долгосрочной памяти (факты + темы)
const MEMORY_SYSTEM_INSTRUCTION =
  "Ты — модуль долгосрочной памяти чат-бота Дианы. Тебе дан диалог парня с Дианой, а также " +
  "уже известные факты и темы с прошлого анализа. Твоя задача — обновить память.\n\n" +
  "1. FACTS — ключевые факты о парне (имя, работа/учёба, город, интересы, отношения, важные события). " +
  "Каждый факт — короткая фраза (до 8 слов). Максимум 6 фактов. Если факт из старого списка больше не актуален " +
  "(например, статус поменялся) — замени его на новый, а не дублируй.\n" +
  "2. TOPICS — темы, которые реально обсуждались в диалоге (коротко, 1-3 слова: 'работа', 'путешествия', 'фильм Дюна'). Максимум 6.\n\n" +
  "Если данных недостаточно для какого-то факта — не выдумывай. Отвечай СТРОГО в виде JSON без пояснений и без markdown-обрамления:\n" +
  '{"facts": ["...", "..."], "topics": ["...", "..."]}';

export type MemoryExtractionResult = { facts: string[]; topics: string[] };

/**
 * Извлекает структурированную долгосрочную память (факты о человеке + темы разговора)
 * из истории диалога, с учётом уже известных фактов/тем (чтобы обновлять, а не дублировать).
 */
export async function extractUserMemory(
  messages: Array<{ role: string; content: string; createdAt: Date }>,
  existingFacts: string[],
  existingTopics: string[]
): Promise<MemoryExtractionResult | null> {
  if (!env.GEMINI_API_KEY) {
    console.error("[Gemini Memory] GEMINI_API_KEY не задан в .env");
    return null;
  }

  if (messages.length === 0) return null;

  try {
    const genAI = new GoogleGenerativeAI(env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: MEMORY_SYSTEM_INSTRUCTION,
      generationConfig: { responseMimeType: "application/json" },
    });

    const dialogText = messages
      .map((msg) => {
        const author = msg.role === "user" ? "Парень" : "Диана";
        const text = msg.content.substring(0, 400);
        return `${author}: ${text}`;
      })
      .join("\n");

    const prompt = [
      `Уже известные факты: ${existingFacts.length ? existingFacts.join("; ") : "нет"}`,
      `Уже известные темы: ${existingTopics.length ? existingTopics.join(", ") : "нет"}`,
      "",
      `Диалог (последние ${messages.length} сообщений):`,
      dialogText,
    ].join("\n");

    const result = await model.generateContent(prompt);
    const raw = result.response.text().trim();

    const parsed = JSON.parse(raw);
    // Санитизация: это данные, извлечённые из СООБЩЕНИЙ ПОЛЬЗОВАТЕЛЯ и которые сами станут
    // частью системного промпта — обрезаем длину и отсеиваем похожее на prompt injection.
    const facts = sanitizeFacts(parsed?.facts);
    const topics = sanitizeTopics(parsed?.topics);

    return { facts, topics };
  } catch (error) {
    console.error("[Gemini Memory] Ошибка при извлечении памяти:", error);
    return null;
  }
}

/**
 * Ответ Дианы на присланную картинку (Vision). Использует напрямую GEMINI_API_KEY,
 * минуя OpenRouter (у которого vision-слаги нестабильны).
 *
 * @returns текст ответа или null, если не получилось (тогда вызывающий код отвечает по тексту)
 */
export async function generateVisionReply(input: {
  imageBase64: string;
  mimeType: string;
  message: string;
  systemPrompt: string;
  history?: Array<{ role: string; content: string }>;
}): Promise<string | null> {
  if (!env.GEMINI_API_KEY) {
    console.error("[Gemini Vision] GEMINI_API_KEY не задан");
    return null;
  }

  try {
    const genAI = new GoogleGenerativeAI(env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: input.systemPrompt,
    });

    const historyText = (input.history ?? [])
      .filter((m) => !/^\s*\[.*\]\s*$/.test(m?.content ?? ""))
      .slice(-16)
      .map((m) => `${m.role === "user" ? "Он" : "Диана"}: ${m.content}`)
      .join("\n");

    const promptParts: any[] = [
      {
        inlineData: {
          data: input.imageBase64,
          mimeType: input.mimeType || "image/jpeg",
        },
      },
      {
        text:
          (historyText ? `Предыдущие сообщения:\n${historyText}\n\n` : "") +
          `Он прислал это фото${input.message ? ` с подписью: "${input.message}"` : ""}. ` +
          `Ответь как Диана — коротко, по-человечески, реагируя на само фото.`,
      },
    ];

    const result = await model.generateContent(promptParts);
    const text = result.response.text().trim();
    return text || null;
  } catch (error) {
    console.error("[Gemini Vision] Ошибка:", error);
    return null;
  }
}
