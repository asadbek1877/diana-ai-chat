import { LearningRepo } from "../database/repositories/learning.repo";
import { openRouterProvider } from "../providers/openrouter.provider";
import { env } from "../config/env";

// Модель для служебного мета-анализа — не связана с персоной Дианы и с тем,
// какую модель админ выставил в Settings для обычных ответов.
const ANALYSIS_MODEL = "deepseek/deepseek-chat";

// В какой час UTC запускать ежедневный анализ (ночь по большинству часовых поясов СНГ).
const TARGET_HOUR_UTC = 22; // ~02:00-03:00 по МСК/Ташкенту

export class SelfLearningService {
  private static lastRunDate: string | null = null; // "YYYY-MM-DD" (UTC) — от повторного запуска в тот же день

  static async runNightlyAnalysis() {
    console.log("[Inner Court] Диананинг бугунги тажрибалари таҳлил қилинмоқда...");

    const logs = await LearningRepo.getUnanalyzedLogs();
    if (logs.length === 0) {
      console.log("[Inner Court] Бугун таҳлил қилиш учун янги сигналлар йўқ.");
      return;
    }

    // ЛОГЛАРНИ МАТНГА АЙЛАНТИРИШ
    let promptText = "Вот фрагменты диалогов, где Диана совершила ошибки или получила хорошую реакцию:\n\n";

    logs.forEach(log => {
      promptText += `Диана написала: "${log.dianaReply}"\n`;
      promptText += `Парень ответил: "${log.userMessage}"\n`;
      promptText += `Результат: ${log.isPositive ? "УСПЕХ (понравилось)" : "ОШИБКА (спалили бота или негатив)"}\n\n`;
    });

    promptText += `
    ПРОАНАЛИЗИРУЙ ЭТО.
    Сформулируй 1 или 2 коротких ЗАПРЕЩАЮЩИХ правила для Дианы — что ей НЕ делать, чтобы не повторять ошибки.
    Примеры допустимых формулировок: "не уходить от прямого вопроса", "не сыпать сарказмом без повода",
    "не менять тему", "не спорить, когда её поправили", "не писать длинные монологи".
    ЗАПРЕЩЕНО писать правила, которые усиливают поведение ("шути чаще", "будь дерзче", "используй приём X чаще") —
    только правила вида "не делай X".
    Отвечай СТРОГО в формате:
    ПРАВИЛО: [текст правила]
    ПРАВИЛО: [текст правила]
    Никакой воды, только сами правила.
    `;

    try {
      // Прямой вызов провайдера, БЕЗ aiService.generateReply — это служебный мета-анализ,
      // а не реплика от лица Дианы. Ему не нужна (и вредна) её личность, персона-модификаторы,
      // память о пользователе или подстройка под настроение — только сам аналитик-промпт.
      const response = await openRouterProvider.ask(
        promptText,
        [],
        {
          apiKey: env.OPENROUTER_API_KEY,
          model: ANALYSIS_MODEL,
          systemPrompt: "Ты — аналитик поведения чат-бота. Отвечай кратко и строго по формату, который просит пользователь.",
          temperature: 0.3, // аналитике не нужна креативность
          maxTokens: 300,
        }
      );

      const analysisResult = response.content;

      // Жавобдан қоидаларни кесиб олиш
      const rules = analysisResult.match(/(?:ПРАВИЛО:\s*)(.+)/g);

      if (rules && rules.length > 0) {
        for (const rule of rules) {
          const cleanRule = rule.replace("ПРАВИЛО:", "").trim();
          await LearningRepo.saveLearnedRule(cleanRule);
          console.log(`[Inner Court] Янги олтин қоида чиқарилди: ${cleanRule}`);
        }
      }

      // Ўқилган логларни ёпиб қўйиш
      const logIds = logs.map(l => l.id);
      await LearningRepo.markAsAnalyzed(logIds);

    } catch (error) {
      console.error("[Inner Court] Анализ вақтида хатолик:", error);
    }
  }

  // Таймерни ишга тушириш: ҳар соатда текширади, лекин кунига фақат БИР МАРТА
  // (TARGET_HOUR_UTC соатда) ишлайди — олдинги "24 соатда бир марта setInterval"
  // ёндашуви процесс рестартида (deploy/PM2 restart) сурилиб кетарди ва "тунги"
  // бўлиши кафолатланмасди.
  static start() {
    console.log(`[Inner Court] Диананинг ўзини-ўзи ўқитиш (Self-Learning) таймери ёқилди! Ҳар куни ${TARGET_HOUR_UTC}:00 UTC атрофида ишлайди.`);

    const checkAndRun = () => {
      const now = new Date();
      const todayKey = now.toISOString().slice(0, 10); // YYYY-MM-DD

      if (now.getUTCHours() === TARGET_HOUR_UTC && this.lastRunDate !== todayKey) {
        this.lastRunDate = todayKey;
        console.log("[Inner Court] Кунлик текширув амалга оширилмоқда...");
        this.runNightlyAnalysis().catch((err) => {
          console.error("[Inner Court] Кунлик текширув хатоси:", err);
        });
      }
    };

    // Сразу проверяем при старте (на случай, если сервер запустился ровно в целевой час)
    checkAndRun();

    // Ва далее — раз в час
    setInterval(checkAndRun, 60 * 60 * 1000);
  }
}
