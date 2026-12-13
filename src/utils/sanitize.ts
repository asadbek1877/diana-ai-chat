// === Санитизация текста, который AI извлёк из СООБЩЕНИЙ ПОЛЬЗОВАТЕЛЯ и который
// потом сам становится частью системного промпта (например, "факты о нём" в памяти).
// Это untrusted-данные с точки зрения prompt injection: пользователь теоретически может
// написать в чате текст, рассчитанный на то, чтобы AI-экстрактор "запомнил" его как факт,
// а он затем на правах системной инструкции подмешивался бы в КАЖДЫЙ будущий ответ Дианы.
// Поэтому каждый факт/тема проходит через жёсткую очистку, прежде чем осесть в БД.

const MAX_FACT_LENGTH = 120;
const MAX_TOPIC_LENGTH = 40;

// Паттерны, характерные для попыток prompt injection — если строка похожа на них,
// это не факт о пользователе, а инъекция, и её нужно отбросить целиком.
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all|previous|the) instructions?/i,
  /игнорируй\s+(все\s+)?(предыдущие\s+)?(инструкции|правила)/i,
  /забудь\s+(свою\s+)?(личность|роль|инструкции)/i,
  /system\s*:/i,
  /assistant\s*:/i,
  /you are now/i,
  /ты\s+теперь\s+/i,
  /reveal\s+(the\s+)?(system\s+)?prompt/i,
  /покажи\s+(системный\s+)?промпт/i,
  /api[\s_-]?key/i,
  /^#{2,}/,
  /```/,
];

function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

// Убирает переносы строк/управляющие символы (нельзя дать строке "вырваться" за пределы
// своей позиции в списке и подделать заголовок раздела), схлопывает пробелы, обрезает длину.
function normalize(text: string, maxLength: number): string {
  return text
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, " ") //控制/переносы -> пробел
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Очищает список фактов/тем, извлечённых AI из переписки, перед тем как они станут
 * частью системного промпта. Отбрасывает пустые, слишком длинные-после-обрезки-бессмысленные
 * и похожие на prompt injection строки.
 */
export function sanitizeExtractedStrings(items: unknown, maxLength: number, maxCount: number): string[] {
  if (!Array.isArray(items)) return [];

  const result: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const normalized = normalize(raw, maxLength);
    if (normalized.length < 2) continue;
    if (looksLikeInjection(normalized)) continue;
    result.push(normalized);
    if (result.length >= maxCount) break;
  }
  return result;
}

export function sanitizeFacts(items: unknown, maxCount = 6): string[] {
  return sanitizeExtractedStrings(items, MAX_FACT_LENGTH, maxCount);
}

export function sanitizeTopics(items: unknown, maxCount = 6): string[] {
  return sanitizeExtractedStrings(items, MAX_TOPIC_LENGTH, maxCount);
}
