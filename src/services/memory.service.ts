import { messageRepo } from "../database/repositories/message.repo";
import { profileRepo, TopicEntry } from "../database/repositories/profile.repo";
import { extractUserMemory } from "./gemini.service";
import { sanitizeFacts, sanitizeTopics } from "../utils/sanitize";

// Каждые N сообщений пользователя память (факты + темы) пересчитывается через AI.
// Не после каждого сообщения — дорого и незачем, факты/темы редко меняются так часто.
export const MEMORY_UPDATE_INTERVAL = 6;

// === Защита от неограниченного расхода Gemini-квоты: дневной лимит обновлений памяти
// на одного пользователя (по аналогии с MAX_SEARCHES_PER_DAY в userbot/handlers.ts).
// Очень активный собеседник (>~180 сообщений/день при интервале 6) иначе мог бы
// генерировать десятки платных AI-вызовов в день только на пересчёт памяти. ===
const MAX_MEMORY_UPDATES_PER_DAY = 12;
const dailyUpdateCounters = new Map<string, { count: number; resetAt: number }>();
const DAY_MS = 24 * 60 * 60 * 1000;

function isOverDailyLimit(userId: string): boolean {
  const now = Date.now();
  const entry = dailyUpdateCounters.get(userId);

  if (!entry || now >= entry.resetAt) {
    dailyUpdateCounters.set(userId, { count: 1, resetAt: now + DAY_MS });
    return false;
  }

  if (entry.count >= MAX_MEMORY_UPDATES_PER_DAY) {
    return true;
  }

  entry.count += 1;
  return false;
}

export class MemoryService {
  /**
   * Обновляет долгосрочную память о пользователе: факты + темы разговора.
   * Вызывается fire-and-forget, не должна блокировать ответ Дианы.
   *
   * @param bypassDailyLimit — для ручного обновления админом из панели (осознанное
   * действие человека, не автоматический триггер) — не считается в дневной лимит.
   */
  async updateUserMemory(userId: string, bypassDailyLimit = false): Promise<void> {
    try {
      if (!bypassDailyLimit && isOverDailyLimit(userId)) {
        console.log(`[Memory] Дневной лимит обновлений памяти исчерпан для userId=${userId}, пропускаем`);
        return;
      }

      const [profile, messages] = await Promise.all([
        profileRepo.getByUserId(userId),
        messageRepo.findRecentForAnalysis(userId, 40),
      ]);

      if (messages.length === 0) return;

      const existingFacts = this.parseFacts(profile?.personalityNotes);
      const existingTopics = this.parseTopics(profile?.topicsDiscussed);

      const extracted = await extractUserMemory(
        messages,
        existingFacts,
        existingTopics.map((t) => t.topic)
      );

      if (!extracted) return;

      // Второй уровень защиты (defense in depth): даже если extractUserMemory уже
      // санитизировал результат, перепроверяем здесь перед записью в БД/промпт.
      const safeFacts = sanitizeFacts(extracted.facts);
      const safeTopicNames = sanitizeTopics(extracted.topics);

      const personalityNotes = safeFacts.length
        ? safeFacts.map((f) => `- ${f}`).join("\n")
        : profile?.personalityNotes ?? "";

      const mergedTopics = this.mergeTopics(existingTopics, safeTopicNames);

      await profileRepo.saveMemory(userId, personalityNotes, mergedTopics);
      console.log(`[Memory] Память обновлена для userId=${userId}: ${extracted.facts.length} фактов, ${mergedTopics.length} тем`);
    } catch (error) {
      console.error("[Memory] Ошибка при обновлении памяти:", error);
    }
  }

  // Собирает готовый блок для подмешивания в системный промпт Дианы.
  buildPromptBlock(personalityNotes: string | null | undefined, topicsRaw: unknown): string {
    const facts = (personalityNotes ?? "").trim();
    const topics = this.parseTopics(topicsRaw);

    if (!facts && topics.length === 0) return "";

    let block = "\n\n# ПАМЯТЬ О НЁМ (используй естественно, не зачитывай как список)";
    if (facts) {
      block += `\nЧто ты о нём знаешь:\n${facts}`;
    }
    if (topics.length > 0) {
      block += `\nВы уже обсуждали: ${topics.map((t) => t.topic).join(", ")}. Можешь на это сослаться, если уместно.`;
    }
    return block;
  }

  private parseFacts(personalityNotes: string | null | undefined): string[] {
    if (!personalityNotes) return [];
    return personalityNotes
      .split("\n")
      .map((line) => line.replace(/^-\s*/, "").trim())
      .filter(Boolean);
  }

  private parseTopics(raw: unknown): TopicEntry[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (t): t is TopicEntry => typeof t === "object" && t !== null && typeof (t as any).topic === "string"
    );
  }

  // Объединяет старые темы с новыми: новые темы получают свежую дату, старые остаются,
  // список ограничен, чтобы не раздувать промпт бесконечно.
  private mergeTopics(existing: TopicEntry[], freshTopicNames: string[]): TopicEntry[] {
    const now = new Date().toISOString();
    const map = new Map<string, TopicEntry>();

    for (const t of existing) {
      map.set(t.topic.toLowerCase(), t);
    }
    for (const name of freshTopicNames) {
      map.set(name.toLowerCase(), { topic: name, lastMentioned: now });
    }

    return Array.from(map.values())
      .sort((a, b) => (a.lastMentioned < b.lastMentioned ? 1 : -1))
      .slice(0, 10);
  }
}

export const memoryService = new MemoryService();
