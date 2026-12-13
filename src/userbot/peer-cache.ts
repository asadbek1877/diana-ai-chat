/**
 * Кеш "живых" собеседников — Telegram-entity, которые userbot реально видел в этой сессии.
 *
 * Зачем: чтобы отправка от имени Дианы (проактив, ручной ответ админа) не падала
 * с "не удалось определить получателя". GramJS по голому числовому id пользователя
 * не может построить InputPeer без access_hash, а StringSession не хранит кеш сущностей
 * между перезапусками. Здесь мы держим entity из входящих сообщений — этого хватает,
 * пока пользователь хоть раз написал после старта процесса.
 */
const peers = new Map<string, any>();

const MAX_PEERS = 5000;

export function rememberPeer(telegramId: string | bigint | number, entity: any): void {
  if (!entity) return;
  const key = String(telegramId);
  // простая защита от бесконечного роста
  if (peers.size >= MAX_PEERS && !peers.has(key)) {
    const firstKey = peers.keys().next().value;
    if (firstKey !== undefined) peers.delete(firstKey);
  }
  peers.set(key, entity);
}

export function getRememberedPeer(telegramId: string | bigint | number): any | null {
  return peers.get(String(telegramId)) ?? null;
}
