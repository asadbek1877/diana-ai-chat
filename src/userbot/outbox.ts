import { Api } from "telegram";
import { messageRepo, OUTBOX_SENT, OUTBOX_FAILED } from "../database/repositories/message.repo";
import { userbotClient, resolveDianaPeer } from "./client";

const POLL_MS = 2_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let running = false;

/**
 * Забирает исходящие сообщения админа из БД-очереди (их кладёт бот-процесс,
 * который сам к MTProto не подключён) и реально отправляет их от имени Дианы.
 */
async function tick() {
  if (running) return;
  running = true;
  try {
    const batch = await messageRepo.claimPendingOutbox(10);

    for (const msg of batch) {
      const user = (msg as any).user;
      if (!user) {
        await messageRepo.setMessageSource(msg.id, OUTBOX_FAILED);
        continue;
      }

      try {
        const peer = await resolveDianaPeer(user.telegramId, user.username ?? null);
        if (!peer) {
          throw new Error(`peer не найден для ${user.telegramId}`);
        }

        try {
          await userbotClient.invoke(
            new Api.messages.SetTyping({ peer, action: new Api.SendMessageTypingAction() })
          );
        } catch {
          /* индикатор печати необязателен */
        }
        await sleep(800);

        await userbotClient.sendMessage(peer, { message: msg.content });
        await messageRepo.setMessageSource(msg.id, OUTBOX_SENT);
        console.log(`[Outbox] Отправлено админ-сообщение юзеру ${user.telegramId}`);
      } catch (error) {
        await messageRepo.setMessageSource(msg.id, OUTBOX_FAILED);
        console.error(
          `[Outbox] Не удалось отправить админ-сообщение (msg ${msg.id}):`,
          (error as Error).message
        );
      }
    }
  } catch (error) {
    console.error("[Outbox] Ошибка опроса очереди:", (error as Error).message);
  } finally {
    running = false;
  }
}

export async function startOutboxPoller() {
  try {
    const requeued = await messageRepo.requeueStuckOutbox();
    if (requeued.count > 0) {
      console.log(`[Outbox] Возвращено в очередь зависших сообщений: ${requeued.count}`);
    }
  } catch (error) {
    console.error("[Outbox] requeueStuckOutbox при старте не удался:", (error as Error).message);
  }

  setInterval(() => {
    tick().catch((e) => console.error("[Outbox] tick error:", e));
  }, POLL_MS);

  console.log("[System] Outbox poller запущен (админ-сообщения от имени Дианы).");
}
