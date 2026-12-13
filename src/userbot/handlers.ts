import { Api } from "telegram";
import { NewMessage, NewMessageEvent } from "telegram/events";
import { searchInternet } from "../ai/search";
import { messageRepo } from "../database/repositories/message.repo";
import { userRepo } from "../database/repositories/user.repo";
import { LearningRepo } from "../database/repositories/learning.repo";
import { notifyAdmin, notifyAdminGroup } from "../logger/chatLogger";
import { aiService } from "../services/ai.service";
import { memoryService, MEMORY_UPDATE_INTERVAL } from "../services/memory.service";
import { buildSearchAugmentedPrompt, extractLikeIntent, extractSearchQuery, formatDianaText, splitReplyIntoMessages } from "../services/text-formatter";
import { userbotClient } from "./client";
import { rememberPeer } from "./peer-cache";
import { trackingInterceptor } from "../bot/middleware/tracking";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min: number, max: number) => min + Math.floor(Math.random() * (max - min));

export type SenderInfo = {
  id: bigint;
  firstName: string;
  username: string | null;
};

// === Audit #4: Per-user cooldown (минимальный интервал между ОТВЕТАМИ) ===
// Раньше было 30 сек и сообщение внутри окна ПРОСТО ТЕРЯЛОСЬ (return) — отсюда
// "иногда вообще игнорит". Теперь окно короткое, а при попадании в него
// обработка переносится, сообщение не пропадает.
const lastReplyTime = new Map<bigint, number>();
const USER_COOLDOWN_MS = 5_000;

// Кого прямо сейчас обрабатываем — чтобы не запускать двойную обработку одного юзера.
const processingUsers = new Set<bigint>();

// === Audit #5: Лимит поисков в день per-user ===
const searchCountPerUser = new Map<bigint, number>();
const MAX_SEARCHES_PER_DAY = 10;

// Навбатда хабарнинг матнидан ташқари, ўзини (Telegram Message) ҳам сақлаймиз
export type QueuedUserMessage = {
  texts: string[];
  messageIds: number[];
  imageBase64?: string; // Vision үчин - Base64 расм
  imageMimeType?: string; // MIME типи (image/jpeg, image/png, и т.д.)
  timer: NodeJS.Timeout;
  ttlTimer: NodeJS.Timeout;
  sender: SenderInfo;
  lastMessage: any; // Муаммони ҳал қилувчи калит
};

import type { Bot } from "grammy";
let notificationBot: Bot | null = null;

export function setNotificationBot(bot: Bot) {
  notificationBot = bot;
}

type RateLimiter = {
  isLimited(userId: string | number | bigint): boolean;
};

type RegisterUserbotHandlersOptions = {
  incomingMessageLimiter: RateLimiter;
};

class UserMessageQueue {
  private queues = new Map();
  constructor(private readonly processQueue: (telegramId: bigint) => Promise<void>) {}

  enqueue(input: { telegramId: bigint; text: string; messageId: number; sender: SenderInfo; messageObj: any; imageBase64?: string; imageMimeType?: string }) {
    const existing = this.queues.get(input.telegramId);
    if (existing) {
      clearTimeout(existing.timer);
      clearTimeout(existing.ttlTimer);
      existing.texts.push(input.text);
      existing.messageIds.push(input.messageId);
      existing.lastMessage = input.messageObj; // Доим энг сўнгги хабар объектини сақлаймиз
      // Агар нови расм бўлса, унинг устига чўйамиз (последний image берилади)
      if (input.imageBase64) {
        existing.imageBase64 = input.imageBase64;
        existing.imageMimeType = input.imageMimeType;
      }
      existing.timer = setTimeout(() => this.processQueue(input.telegramId), 1000);
      existing.ttlTimer = setTimeout(() => this.clear(input.telegramId), 5 * 60 * 1000);
      return;
    }

    this.queues.set(input.telegramId, {
      texts: [input.text],
      messageIds: [input.messageId],
      sender: input.sender,
      lastMessage: input.messageObj,
      imageBase64: input.imageBase64,
      imageMimeType: input.imageMimeType,
      timer: setTimeout(() => this.processQueue(input.telegramId), 1000),
      ttlTimer: setTimeout(() => this.clear(input.telegramId), 5 * 60 * 1000),
    });
  }

  consume(telegramId: bigint) {
    const queue = this.queues.get(telegramId);
    if (!queue) return null;
    clearTimeout(queue.timer);
    clearTimeout(queue.ttlTimer);
    this.queues.delete(telegramId);
    return queue;
  }

  clear(telegramId: bigint) {
    const queue = this.queues.get(telegramId);
    if (!queue) return;
    clearTimeout(queue.timer);
    clearTimeout(queue.ttlTimer);
    this.queues.delete(telegramId);
  }
}

async function buildReply(telegramId: bigint, message: string, history: Array<{ role: string; content: string }>, imageBase64?: string, imageMimeType?: string) {
  let reply = await aiService.generateReply({
    telegramId,
    message,
    history,
    provider: "groq",
    imageBase64, // Vision модели учун расм
    imageMimeType,
  });

  const query = extractSearchQuery(reply);
  if (!query) return reply;

  // === Audit #5: Проверка лимита поисков ===
  const currentSearchCount = searchCountPerUser.get(telegramId) || 0;
  if (currentSearchCount >= MAX_SEARCHES_PER_DAY) {
    // Лимит исчерпан — отвечаем без поиска
    return reply;
  }
  searchCountPerUser.set(telegramId, currentSearchCount + 1);

  const searchResults = await searchInternet(query);
  // Настоящее сообщение пользователя остаётся основным, результаты поиска идут как справка.
  return aiService.generateReply({
    telegramId,
    message: buildSearchAugmentedPrompt(message, searchResults),
    history,
    provider: "groq",
  });
}

import { settingsRepo } from "../database/repositories/settings.repo";

async function sendAdminNotifications(sender: SenderInfo, userMessage: string, botResponse: string, isTracking: boolean) {
  if (!notificationBot) return;

  try {
    const settings = await settingsRepo.getSettings();
    if (settings && (settings as any).isNotificationsEnabled === false) {
      return; // Глобально отключено
    }

    // Если для пользователя выключено слежение, уведомления не отправляем
    if (!isTracking) {
      return;
    }

    const userInfo = {
      firstName: sender.firstName,
      username: sender.username?.replace("@", "") || undefined,
      telegramId: sender.id.toString(),
    };
    
    await notifyAdmin(notificationBot, userMessage, botResponse, userInfo);
    await notifyAdminGroup(notificationBot, userMessage, botResponse, userInfo);
  } catch (error) {
    console.error("[Userbot] Admin notification хатолик:", error);
  }
}

/**
 * Телеграм расмини Base64'ға ўгириш
 */
async function downloadImageAsBase64(message: any): Promise<{ base64: string; mimeType: string } | null> {
  try {
    if (!message.photo) return null;

    // downloadMedia ўз ичида энг юқори сифатли расмни автоматик танлайди
    const buffer = await userbotClient.downloadMedia(message);
    
    if (!buffer) {
      console.warn("[Userbot] Расм юклаш катта буйилди - buffer null");
      return null;
    }

    // Base64'га ўгириш
    const base64String = buffer.toString("base64");
    
    // MIME типини аниқлаш (одатан JPEG)
    const mimeType = "image/jpeg";

    return { base64: base64String, mimeType };
  } catch (error) {
    console.error("[Userbot] Расм юклашда хатолик:", error);
    return null;
  }
}

async function processUserQueue(queueManager: UserMessageQueue, telegramId: bigint) {
  // Уже отвечаем этому юзеру — не начинаем второй проход. Сообщения останутся в очереди,
  // подстрахуемся отложенным повтором, чтобы они не зависли.
  if (processingUsers.has(telegramId)) {
    setTimeout(() => {
      processUserQueue(queueManager, telegramId).catch((e) =>
        console.error("[Userbot] повтор обработки (busy):", e)
      );
    }, USER_COOLDOWN_MS);
    return;
  }

  // === Audit #4: Слишком рано после прошлого ответа? НЕ теряем сообщение — переносим обработку.
  const waitMs = USER_COOLDOWN_MS - (Date.now() - (lastReplyTime.get(telegramId) || 0));
  if (waitMs > 0) {
    setTimeout(() => {
      processUserQueue(queueManager, telegramId).catch((e) =>
        console.error("[Userbot] отложенная обработка (cooldown):", e)
      );
    }, waitMs + 50);
    return;
  }

  const queue = queueManager.consume(telegramId);
  if (!queue) return;

  processingUsers.add(telegramId);
  const combinedText = queue.texts.join("\n");
  const lastMsg = queue.lastMessage; // Энг сўнгги хабар объекти

  try {
    const user = await userRepo.ensureUserWithProfile({
      telegramId,
      username: queue.sender.username,
      firstName: queue.sender.firstName,
      platform: "TELEGRAM_USERBOT",
    });

    if (user.isPaused) return;

    // === Manual Override: Ручной режим — НЕ генерируем ответ через AI ===
    if (user.isManualMode) {
      // Сохраняем сообщение юзера в БД (чтобы админ видел историю)
      await messageRepo.saveMessage({
        userId: user.id,
        role: "user",
        content: combinedText,
        source: "telegram_userbot",
      });

      // Хабарни ўқилган қилиш (чтобы юзер видел "прочитано")
      const inputChat = await lastMsg.getInputChat();
      try {
        await userbotClient.invoke(new Api.messages.ReadHistory({ peer: inputChat, maxId: lastMsg.id }));
      } catch (e: any) { console.error("ReadHistory хато (manual):", (e as Error).message); }

      // Пересылаем админу, если слежение включено
      if (notificationBot) {
        trackingInterceptor(notificationBot, {
          telegramId,
          chatId: Number(telegramId),
          messageId: lastMsg.id,
          messageText: combinedText,
          senderName: queue.sender.firstName,
        }).catch((err) => console.error("[Tracking] Fire-and-forget error:", err));
      }

      console.log(`[Manual Mode] User ${telegramId}: сообщение сохранено, AI пропущен`);
      return;
    }

    // Юзер ухлаяптими ёки бандми? Текширамиз.
    const lowerText = combinedText.toLowerCase();
    const isBusyOrSleeping =
      lowerText.includes("спокойной ночи") ||
      lowerText.includes("сплю") ||
      lowerText.includes("спать") ||
      lowerText.includes("занят") ||
      lowerText.includes("позже") ||
      lowerText.includes("потом");

    // "Право на покой": явная просьба больше не писать первой — отдельно от "занят/попозже",
    // это не временная пауза, а прямая граница, которую нужно уважать.
    const isBoundaryRequest =
      lowerText.includes("не пиши мне") ||
      lowerText.includes("не пиши больше") ||
      lowerText.includes("отстань") ||
      lowerText.includes("оставь меня в покое") ||
      lowerText.includes("хватит писать") ||
      lowerText.includes("больше не пиши");

    // Агар банд/чегара бўлса, Диана кейин ўзи биринчи бўлиб ёзмайди (canMessageFirst = false)
    // Агар оддий хабар бўлса, ҳаммаси жойида (canMessageFirst = true)
    await userRepo.updateActivity(telegramId, !(isBusyOrSleeping || isBoundaryRequest));

    // Живая последовательность: сначала появляемся в сети...
    try {
      await userbotClient.invoke(new Api.account.UpdateStatus({ offline: false }));
    } catch (e: any) { console.error("UpdateStatus(online) хато:", (e as Error).message); }
    await sleep(rand(400, 900));

    // Telegram'га мурожаат қилиш учун ЭНГ ТЎҒРИ ва ХАВФСИЗ усул (InputChat)
    const inputChat = await lastMsg.getInputChat();

    // ...потом "читаем" сообщение...
    try {
        await userbotClient.invoke(new Api.messages.ReadHistory({ peer: inputChat, maxId: lastMsg.id }));
    } catch (e: any) { console.error("ReadHistory хато:", (e as Error).message); }
    await sleep(rand(500, 1100));

    // ...потом включаем "печатает..."
    try {
        await userbotClient.invoke(new Api.messages.SetTyping({ peer: inputChat, action: new Api.SendMessageTypingAction() }));
    } catch (e: any) { console.error("Typing хато:", (e as Error).message); }

    // Базадан тарихни олиш ва AI га бериш.
    // 18 сообщений (~9 обменов) — чтобы модель видела нить разговора и замечала,
    // что предыдущие ответы ушли не в тему.
    const recentMessages = await messageRepo.findRecentByUserId(user.id, 18);
    const history = [...recentMessages].reverse();
    
    // === SELF-LEARNING: Сигналларни текшириш ===
    const lowerMsg = combinedText.toLowerCase();
    
    // 1. Салбий сигналлар (Жазо)
    const isNegative = 
      lowerMsg.includes("ты бот") || 
      lowerMsg.includes("робот") || 
      lowerMsg.includes("нейросеть") || 
      lowerMsg.includes("бред") ||
      lowerMsg.includes("тупая");

    // 2. Ижобий сигналлар (Мукофот)
    // ВАЖНО: смех ("хаха"/"ахах") и "класс" НЕ считаем успехом — юзер часто смеётся
    // над саркастичным подколом, и это раскручивало петлю "шути ещё больше".
    // Оставляем только явные знаки симпатии.
    const isPositive =
      lowerMsg.includes("❤️") ||
      lowerMsg.includes("🔥") ||
      lowerMsg.includes("люблю тебя") ||
      lowerMsg.includes("ты лучшая") ||
      lowerMsg.includes("солнышко");

    // Агар хабарда сигнал бўлса ва базада Диананинг олдинги жавоби бўлса, уни сақлаймиз.
    if (isNegative || isPositive) {
      // Базадан Диананинг охирги ёзган хабарини топамиз (шу гапга сабаб бўлган хабар)
      const lastDianaMessage = await messageRepo.findRecentByUserId(user.id, 1);
      const dianaText = lastDianaMessage[0]?.content || "номаълум хабар";

      await LearningRepo.logInteraction(user.id, combinedText, dianaText, isPositive);
      console.log(`[Self-Learning] Сигнал ушланди: ${isPositive ? "ЮТУҚ ✓" : "ХАТО ✗"}`);
    }
    // ===========================================
    
    const rawReply = await buildReply(telegramId, combinedText, history, queue.imageBase64, queue.imageMimeType);
    const { hasLikeIntent, text } = extractLikeIntent(formatDianaText(rawReply));

    // "Печатает..." ещё немного перед отправкой — тем дольше, чем длиннее ответ (макс ~4.5с).
    const typingMs = Math.min(4500, Math.max(1200, text.length * 45));
    try {
      await userbotClient.invoke(new Api.messages.SetTyping({ peer: inputChat, action: new Api.SendMessageTypingAction() }));
    } catch (e) { /* индикатор печати необязателен */ }
    await sleep(typingMs);

    const updatedProfile = await messageRepo.saveConversation(user.id, combinedText, text, "telegram_userbot");

    // === Долгосрочная память: раз в MEMORY_UPDATE_INTERVAL сообщений пересчитываем
    // факты о пользователе и темы разговора через AI. Fire-and-forget — не блокирует ответ.
    if (updatedProfile && updatedProfile.messageCount % MEMORY_UPDATE_INTERVAL === 0) {
      memoryService.updateUserMemory(user.id).catch((err) =>
        console.error("[Userbot] Ошибка фонового обновления памяти:", err)
      );
    }

    // === Tracking Interceptor: пересылка сообщения админу если isTracking === true ===
    if (notificationBot) {
      trackingInterceptor(notificationBot, {
        telegramId,
        chatId: Number(telegramId),
        messageId: lastMsg.id,
        messageText: combinedText,
        senderName: queue.sender.firstName,
      }).catch((err) => console.error("[Tracking] Fire-and-forget error:", err));
    }

    // ❤️ Реакция босиш (агар AI истаса)
    if (hasLikeIntent) {
      try {
        await userbotClient.invoke(new Api.messages.SendReaction({
            peer: inputChat,
            msgId: lastMsg.id,
            reaction: [new Api.ReactionEmoji({ emoticon: "❤️" })],
        }));
      } catch (e: any) { console.error("Reaction хато:", (e as Error).message); }
    }

    // Жавобни қисмларга бўлиб жўнатиш
    const messages = splitReplyIntoMessages(text);
    for (let i = 0; i < messages.length; i++) {
      const textToSend = messages[i].trim();
      if (!textToSend) continue;

      // Минимальная задержка между частями сообщения (100мс)
      await new Promise((resolve) => setTimeout(resolve, 100));
      
      // МАНА ШУ ЕРДА ЭНДИ БЕХАТО ИШЛАЙДИ
      await userbotClient.sendMessage(inputChat, { message: textToSend });

      if (i < messages.length - 1) {
        try {
            await userbotClient.invoke(new Api.messages.SetTyping({ peer: inputChat, action: new Api.SendMessageTypingAction() }));
        } catch (e) { }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    await userbotClient.invoke(new Api.account.UpdateStatus({ offline: true }));
    await sendAdminNotifications(queue.sender, combinedText, text, user.isTracking);
  } catch (error) {
    console.error("[Userbot] Навбатни қайта ишлашда хатолик:", error);
  } finally {
    // Отсчёт кулдауна — от момента, когда ответ реально отправлен.
    lastReplyTime.set(telegramId, Date.now());
    processingUsers.delete(telegramId);
    // НЕ вызываем queueManager.clear здесь: consume() уже забрал очередь, а если за время
    // ответа пришли новые сообщения — у них свой debounce-таймер, и его нельзя убивать.
  }
}

export function registerUserbotHandlers(options: RegisterUserbotHandlersOptions) {
  const queueManager = new UserMessageQueue(async (telegramId) => {
    await processUserQueue(queueManager, telegramId);
  });

  console.log("[System] Userbot handlers registered with safe inputChat logic.");

  userbotClient.addEventHandler(async (event: NewMessageEvent) => {
    const message = event.message;
    const text = typeof message.text === "string" ? message.text.trim() : null;
    
    // Расм бор ёки йўқ эканини текширамиз
    const hasPhoto = message.photo !== null && message.photo !== undefined;

    if (!message.isPrivate || message.out || (!text && !hasPhoto)) return;

    const senderEntity = await message.getSender() as any;
    if (!senderEntity || !senderEntity.id) return;

    const telegramId = BigInt(senderEntity.id.toString());

    // Запоминаем "живую" entity собеседника — чтобы отправка от имени Дианы
    // (проактив / ручной ответ админа) потом не падала с "не удалось определить получателя".
    rememberPeer(telegramId, senderEntity);

    if (options.incomingMessageLimiter.isLimited(telegramId)) return;

    const sender: SenderInfo = {
      id: telegramId,
      firstName: (senderEntity.firstName || senderEntity.first_name || "Unknown") as string,
      username: (senderEntity.username || senderEntity.user?.username) ? `@${senderEntity.username || senderEntity.user?.username}` : null,
    };

    // Агар расм юборилса, уни Base64'га ўгирамиз
    let imageBase64: string | undefined;
    let imageMimeType: string | undefined;
    
    if (hasPhoto) {
      const imageData = await downloadImageAsBase64(message);
      if (imageData) {
        imageBase64 = imageData.base64;
        imageMimeType = imageData.mimeType;
        console.log(`[Userbot] Фото юклаб олинди (${message.photo!.id}), Base64 узунлиги: ${imageBase64.length} байт`);
      }
    }

    queueManager.enqueue({
      telegramId,
      text: text || "", // Агар матн бўлмаса, бўш сатр
      messageId: message.id,
      sender,
      messageObj: message,
      imageBase64, // Vision учун Base64
      imageMimeType, // MIME типи
    });
  }, new NewMessage({}));
}