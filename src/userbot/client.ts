import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";
import { env } from "../config/env";
import { getRememberedPeer } from "./peer-cache";

let dialogsWarmedAt = 0;

export const userbotClient = new TelegramClient(
  new StringSession(env.SESSION_STRING),
  env.API_ID,
  env.API_HASH,
  {
    connectionRetries: 5,
  }
);

/**
 * Определяет peer для отправки сообщения от имени Дианы (userbot).
 *
 * Причина существования: раньше админ-отправка падала, потому что в GramJS
 * передавался нативный BigInt (`user.telegramId`). GramJS ждёт number/string/Api-тип,
 * а не ES BigInt — и getInputEntity кидал ошибку -> "не может отправить от имени Дианы".
 *
 * Порядок попыток: числовой id (строкой) -> @username -> getEntity (подтягивает и кеширует).
 */
export async function resolveDianaPeer(
  target: bigint | number | string,
  username?: string | null
): Promise<any | null> {
  const idStr = typeof target === "string" ? target.trim() : target.toString();

  // 0) "Живой" собеседник из текущей сессии (входящее сообщение уже видели) — самый надёжный путь.
  const remembered = getRememberedPeer(idStr);
  if (remembered) {
    try {
      return await userbotClient.getInputEntity(remembered);
    } catch (error) {
      console.warn(`[Userbot] getInputEntity(remembered ${idStr}) не сработал: ${(error as Error).message}`);
    }
  }

  // 1) Числовой id (внутренний кеш GramJS).
  try {
    return await userbotClient.getInputEntity(idStr);
  } catch (error) {
    console.warn(`[Userbot] getInputEntity(${idStr}) не сработал: ${(error as Error).message}`);
  }

  // 2) По @username из БД.
  if (username && username.trim()) {
    const handle = username.trim().startsWith("@") ? username.trim() : `@${username.trim()}`;
    try {
      return await userbotClient.getInputEntity(handle);
    } catch (error) {
      console.warn(`[Userbot] getInputEntity(${handle}) не сработал: ${(error as Error).message}`);
    }
  }

  // 3) Прогреть кеш сущностей списком диалогов и повторить (не чаще раза в 60 сек).
  if (Date.now() - dialogsWarmedAt > 60_000) {
    dialogsWarmedAt = Date.now();
    try {
      await userbotClient.getDialogs({ limit: 100 });
      return await userbotClient.getInputEntity(idStr);
    } catch (error) {
      console.warn(`[Userbot] прогрев диалогами не помог для ${idStr}: ${(error as Error).message}`);
    }
  }

  // 4) Последняя попытка — getEntity (тянет и кеширует).
  try {
    return await userbotClient.getEntity(idStr);
  } catch (error) {
    console.warn(`[Userbot] getEntity(${idStr}) не сработал: ${(error as Error).message}`);
  }

  return null;
}

/**
 * Отправляет сообщение пользователю от имени Дианы (userbot/MTProto).
 * Возвращает true при успехе, кидает понятную ошибку, если получателя не удалось определить.
 */
export async function sendMessageAsDiana(
  target: bigint | number | string,
  text: string,
  username?: string | null
): Promise<boolean> {
  const peer = await resolveDianaPeer(target, username);
  if (!peer) {
    throw new Error(
      `Не удалось определить получателя ${String(target)} — нет в кеше userbot и нет @username. ` +
        `Пусть пользователь напишет Диане хотя бы раз после перезапуска.`
    );
  }
  await userbotClient.sendMessage(peer, { message: text });
  return true;
}

export async function startUserbotClient() {
  if (!env.SESSION_STRING.trim()) {
    throw new Error("SESSION_STRING is required for MTProto userbot");
  }

  console.log("[System] Connecting MTProto userbot...");
  await userbotClient.connect();

  const isAuthorized = await userbotClient.isUserAuthorized();
  if (!isAuthorized) {
    throw new Error("SESSION_STRING invalid or expired");
  }

  console.log("[System] MTProto userbot connected.");

  try {
    await userbotClient.sendMessage("me", { message: "Diana server started." });
  } catch (error) {
    console.error("[Userbot] Failed to send startup message:", error);
  }
}
