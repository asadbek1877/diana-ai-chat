import { prisma } from "../prisma";

export class LearningRepo {
  // Сигнални (хато ёки ютуқни) базага сақлаш
  static async logInteraction(
    userId: string,
    userMessage: string,
    dianaReply: string,
    isPositive: boolean
  ) {
    return prisma.interactionLog.create({
      data: { userId, userMessage, dianaReply, isPositive },
    });
  }

  // Суд қилинмаган (янги) хато ва ютуқларни олиш
  static async getUnanalyzedLogs() {
    return prisma.interactionLog.findMany({
      where: { isAnalyzed: false },
      take: 50, // Бир кунда максимум 50 тасини таҳлил қиляди
    });
  }

  // Анализ қилинганларни "ўқилди" қилиб белгилаш
  static async markAsAnalyzed(logIds: string[]) {
    return prisma.interactionLog.updateMany({
      where: { id: { in: logIds } },
      data: { isAnalyzed: true },
    });
  }

  // Янги қоидани базага қўшиш.
  // Мусорни не сохраняем: команды ("/cancel"), пустые/слишком короткие строки.
  static async saveLearnedRule(ruleText: string) {
    const text = (ruleText || "").trim();
    if (text.length < 8 || text.startsWith("/")) {
      console.warn(`[Self-Learning] Правило отклонено как мусор: "${text}"`);
      return null;
    }
    return prisma.learnedRule.create({
      data: { ruleText: text },
    });
  }

  // Макс. число правил, которые реально подмешиваются в системный промпт.
  // Больше — промпт раздувается и правила начинают конфликтовать с базовой персоной.
  static readonly MAX_ACTIVE_RULES_IN_PROMPT = 5;

  // Диана ўқиши учун фаол қоидаларни олиш (последние N, без мусора).
  // Фильтруем команды/слишком короткие строки (напр. случайно сохранённый "/cancel").
  static async getActiveRules(limit: number = LearningRepo.MAX_ACTIVE_RULES_IN_PROMPT) {
    const rows = await prisma.learnedRule.findMany({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });

    return rows
      .filter((r) => {
        const t = (r.ruleText || "").trim();
        return t.length >= 8 && !t.startsWith("/");
      })
      .slice(0, Math.max(0, limit))
      .reverse(); // обратно в хронологический порядок
  }
  // Очистить все факты (перевести в неактивные)
  static async clearMemoryRules() {
    return prisma.learnedRule.updateMany({
      where: { isActive: true },
      data: { isActive: false },
    });
  }
}
