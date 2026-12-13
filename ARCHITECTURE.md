# 🤖 Diana Bot — Архитектура

## 📋 Обзор

Diana — Telegram-бот на TypeScript с AI-персоной, долгосрочной памятью о собеседнике,
эмоциональным интеллектом, self-learning и админ-CRM панелью.

Проект состоит из **двух отдельных Node-процессов**, запускаемых параллельно
(`npm run dev` / `npm start` через `concurrently`):

| Процесс | Точка входа | Транспорт | Роль |
|---|---|---|---|
| **Bot API** (Client B) | [src/index.ts](src/index.ts) | grammy (Bot API) | Админ-панель, health-check, служебные фоновые задачи |
| **Userbot** (Client A) | [src/userbot/index.ts](src/userbot/index.ts) | telegram (MTProto, реальный аккаунт) | Реальные диалоги с пользователями от лица Дианы |

Разделение принципиальное: обычные пользователи общаются с **живым Telegram-аккаунтом**
через MTProto (`src/userbot/*`), а не с ботом через Bot API — так переписка выглядит
как обычный человек, а не `@username_bot`. Bot API-процесс используется только админом
(панель управления) и как транспорт для уведомлений/пересылки.

---

## 🏗️ Основные модули

### `src/userbot/handlers.ts` — ядро диалога
Главный обработчик входящих сообщений реального аккаунта. На каждое сообщение:
1. Дебаунсит и объединяет сообщения, пришедшие пачкой (`UserMessageQueue`, 1 сек).
2. Проверяет паузу/ручной режим админа (`isPaused`, `isManualMode`).
3. Достаёт последние 18 сообщений истории из БД.
4. Детектит явные сигналы (self-learning: "ты бот"/похвала; boundary-фразы "не пиши мне").
5. Зовёт `ai.service.generateReply()` за ответом (с авто-поиском в интернете при необходимости).
6. Сохраняет диалог, раз в `MEMORY_UPDATE_INTERVAL` сообщений — фоново пересчитывает память.
7. Эмулирует "живое" поведение: online-статус, "печатает...", ответ по частям.

### `src/services/ai.service.ts` — генерация ответа
Собирает системный промпт из нескольких слоёв (в порядке применения):
1. Базовая персона (`personalPrompt` юзера → глобальный `Settings.systemPrompt` → `ai/prompt.ts` fallback).
2. Persona-модификатор (`sweet`/`sassy`/`cold`/`auto`).
3. Выученные правила самообучения (`LearnedRule`, чего НЕ делать).
4. **Память о собеседнике** — факты + темы (см. ниже).
5. **Эмоциональный модификатор тона** — по настроению, определённому в этом сообщении.

Затем отправляет запрос выбранному провайдеру (`groq` / `openrouter`) с авто-fallback
на резервный, и отдельным путём — Gemini Vision для картинок.

### 🧠 `src/services/memory.service.ts` + `src/database/repositories/profile.repo.ts` — долгосрочная память
Раз в `MEMORY_UPDATE_INTERVAL` (6) сообщений пользователя в фоне запускается AI-анализ
(`extractUserMemory` в `gemini.service.ts`): извлекаются факты о человеке (имя, работа,
интересы...) и темы разговора, сливаются с уже известными (без дублирования) и
сохраняются в `UserProfile.personalityNotes` / `topicsDiscussed`. Эти факты подмешиваются
в системный промпт для каждого следующего ответа — Диана реально помнит собеседника,
а не только последние 18 сообщений.

Все AI-извлечённые факты проходят через **`src/utils/sanitize.ts`** (обрезка длины,
отсечение переносов строк, фильтр паттернов prompt injection) прежде чем попасть
в системный промпт — это untrusted-данные с точки зрения безопасности, т.к. в конечном
счёте являются производной от текста, который написал пользователь.

Дневной лимит `MAX_MEMORY_UPDATES_PER_DAY` защищает от неограниченного расхода
Gemini-квоты на очень активных собеседниках.

### 💖 `src/services/emotion.service.ts` — эмоциональный интеллект
Синхронный (без AI-вызова) эвристический детектор настроения по ключевым
словам/эмодзи: `sad` / `angry` / `tired` / `anxious` / `happy` / `flirty` / `neutral`.
Меняет тон ответа налету (мягче при грусти, спокойнее при злости) и сохраняется
в `UserProfile.currentMood` для отображения в админке. Синтетические системные
сообщения (проактивные триггеры) не детектятся — используется последнее известное
настроение, чтобы не затирать реальные данные служебным текстом.

### `src/services/self-learning.service.ts` — самообучение
Раз в сутки (проверка раз в час, запуск при совпадении целевого UTC-часа — не
привязано к моменту старта процесса, переживает рестарты/деплои) анализирует
накопленные сигналы успеха/ошибки (`InteractionLog`) через **прямой вызов
AI-провайдера** (не через `ai.service.generateReply` — мета-анализ логов не должен
проходить через персону/память/эмоции Дианы) и выводит правила поведения
(`LearnedRule`), которые подмешиваются в промпт следующих ответов.

### `src/services/proactive.service.ts` — проактивные сообщения
Раз в час проверяет пользователей, не писавших 2+ дня и не попросивших оставить их
в покое (`canMessageFirst`). Если в памяти есть недавняя тема разговора — использует
её, чтобы открыть диалог содержательно, а не абстрактным "куку".

### `src/bot/handlers/admin.handler.ts` + `src/services/admin.service.ts` — CRM-панель
Инлайн-меню в Telegram (только для `ADMIN_ID`): статистика, список пользователей,
карточка юзера (память, настроение, AI-досье, персона, ручной режим, экспорт чата),
глобальные настройки (модель, промпт, kill switch), рассылка.

### Провайдеры (`src/providers/*`)
`groq.provider.ts` / `openrouter.provider.ts` — единый интерфейс `AIProvider.ask()`.
Основной путь — Groq, авто-fallback на OpenRouter при ошибке. Vision — отдельно через
`gemini.service.ts` (напрямую по `GEMINI_API_KEY`, минуя OpenRouter).

---

## 📊 Ключевые Prisma-модели

```prisma
model User {
  telegramId      BigInt   @unique
  isPaused        Boolean  // админ поставил на паузу
  isManualMode    Boolean  // ИИ выключен, отвечает только админ вручную
  isTracking      Boolean  // пересылать переписку админу
  personaMode     String   // sweet | sassy | cold | auto
  personalPrompt  String?  // персональный override системного промпта
  canMessageFirst Boolean  // проактивные сообщения разрешены (уважает "не пиши мне")
  aiSummary       String?  // AI-досье (Gemini), обновляется вручную из админки
  profile         UserProfile?
}

model UserProfile {
  personalityNotes String   // факты о собеседнике (память)
  topicsDiscussed  Json     // [{ topic, lastMentioned }]
  currentMood      String   // текущее эмоц. состояние
  messageCount     Int
}

model Settings {
  currentModel  String   // глобальная AI-модель
  systemPrompt  String   // глобальный системный промпт
  isBotActive   Boolean  // kill switch
}

model LearnedRule {
  ruleText String  // "не делать X" — выведено self-learning'ом
}

model InteractionLog {
  isPositive Boolean  // сигнал для self-learning: успех/ошибка
  isAnalyzed Boolean
}
```

---

## ⚙️ Переменные окружения

```bash
BOT_TOKEN=            # Bot API токен (админ-панель, уведомления)
ADMIN_ID=             # Telegram ID админа
ADMIN_GROUP_ID=       # (опционально) группа для лога переписки

API_ID=               # Telegram MTProto (userbot)
API_HASH=
SESSION_STRING=       # сохранённая сессия userbot-аккаунта

GROQ_API_KEY=         # основной провайдер ответов
OPENROUTER_API_KEY=   # fallback-провайдер + self-learning анализ
GEMINI_API_KEY=       # Vision, AI-досье, извлечение памяти (опционально — фичи мягко отключаются без него)
TAVILY_API_KEY=       # поиск в интернете

DATABASE_URL=         # PostgreSQL (Neon), через Prisma + PrismaPg adapter
PORT=                 # health-check сервер
```

---

## 🧪 Тесты и сборка

```bash
npm test          # node:test — юнит-тесты чистых функций (emotion, sanitize)
npx tsc --noEmit  # проверка типов без сборки
npm run build     # компиляция в dist/
npm run dev       # оба процесса (bot + userbot) через nodemon + concurrently
```

Схема БД синхронизируется через `prisma db push` (не `migrate dev` — история
миграций в `prisma/migrations/` отстаёт от реальной схемы продакшн-БД; `db push`
безопасен для аддитивных изменений и не требует сверки истории).

---

## 🔒 Замечания по безопасности

- Все extracted-данные от AI (память о пользователе) проходят санитизацию
  (`src/utils/sanitize.ts`) перед тем как осесть в системном промпте — защита
  от persistent prompt injection через сообщения пользователя.
- Админ-доступ (`isAdmin()`) — строгое сравнение `ctx.from.id === env.ADMIN_ID`,
  проверяется в каждом admin-хендлере отдельно.
- `.env` в `.gitignore`, секреты не коммитятся.
- Circuit breaker (`src/index.ts`) останавливает исходящие запросы на 60 сек при 429
  от Telegram API.
- Дневные лимиты (поиск в интернете, обновления памяти) защищают от неограниченного
  расхода платных AI-квот одним активным пользователем.
