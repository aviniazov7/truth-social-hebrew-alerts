/**
 * Telegram webhook: POST /telegram/<path>.
 *
 * Two layers of authentication, both derived from TELEGRAM_WEBHOOK_SECRET:
 *   1. <path> = first 32 hex chars of SHA-256("telegram-webhook-path:" + secret),
 *      so the route itself is unguessable (and isn't the secret).
 *   2. Telegram sends the secret in X-Telegram-Bot-Api-Secret-Token
 *      (set via setWebhook's secret_token); compared in constant time.
 * Anything that fails either check gets the same 404 an unknown route gets.
 * Without a configured secret (or one shorter than 32 chars) the webhook is
 * disabled: fail closed.
 */

import { loadConfig } from "./config";
import type { Env } from "./env";
import { scrub, toHex } from "./log";
import { applySetting, DEFAULT_PREFS, settingsKeyboard, settingsText, wantsPost } from "./prefs";
import { type Ctx, type Fetcher, makeCtx } from "./runtime";
import { shareKeyboard } from "./share";
import { formatStats } from "./stats";
import { openStore, type Store } from "./store";
import { sendMessage, telegramCall } from "./telegram";

export const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 1024 * 1024;
const WEBHOOK_TIME_BUDGET_MS = 20_000;

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function webhookPath(secret: string): Promise<string> {
  return `/telegram/${(await sha256Hex(`telegram-webhook-path:${secret}`)).slice(0, 32)}`;
}

/**
 * The secret Telegram sends with every update: TELEGRAM_WEBHOOK_SECRET when
 * it is set (>= 32 chars), otherwise one derived from the bot token. Anyone
 * who knows the token controls the bot anyway, so the derived secret adds no
 * risk, and the webhook works without a separate secret to set up.
 */
export async function webhookSecret(cfg: { webhookSecret: string; botToken: string }): Promise<string> {
  if (cfg.webhookSecret.length >= MIN_SECRET_LENGTH) return cfg.webhookSecret;
  return cfg.botToken ? sha256Hex(`telegram-webhook-secret:${cfg.botToken}`) : "";
}

/** Constant-time string comparison (no early exit on the first difference). */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const notFound = () => new Response("Not found", { status: 404 });

export async function handleWebhook(
  request: Request,
  env: Env,
  opts: { fetch?: Fetcher; waitUntil?: (promise: Promise<unknown>) => void } = {},
): Promise<Response> {
  const cfg = loadConfig(env);
  if (!cfg.botToken) {
    console.error("Webhook disabled: TELEGRAM_BOT_TOKEN is not set");
    return notFound();
  }
  const secret = await webhookSecret(cfg);
  const url = new URL(request.url);
  if (url.pathname !== (await webhookPath(secret))) return notFound();
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (request.method !== "POST" || !timingSafeEqual(header, secret)) {
    console.warn("Webhook request rejected: bad method or secret header");
    return notFound();
  }
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) {
    return new Response("Payload too large", { status: 413 });
  }

  let update: Update;
  try {
    update = (await request.json()) as Update;
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const ctx = makeCtx({ ...cfg, runTimeBudgetMs: WEBHOOK_TIME_BUDGET_MS }, { fetch: opts.fetch });
  const store = openStore(env);
  const task = deliverUpdate(ctx, store, update);
  if (opts.waitUntil) {
    // 200 before sendMessage. Telegram retries an update when the webhook is
    // slow or not 2xx, and the retry is a second delivery of the same update_id.
    opts.waitUntil(task.catch((err) => ctx.log.error("Webhook update failed:", err)));
    return new Response("ok");
  }
  try {
    // Tests call in without waitUntil and need the send finished, and a
    // thrown KV error, before this returns. 500 lets Telegram redeliver.
    await task;
  } catch (err) {
    ctx.log.error("Webhook update failed:", err);
    return new Response("Error", { status: 500 });
  }
  return new Response("ok");
}

/**
 * One Telegram update, at most once. The claim is taken before any send and
 * dropped if handling throws, so a later delivery of the same update_id can
 * still apply. A duplicate that arrives while the first attempt is in flight
 * loses the claim and sends nothing.
 */
async function deliverUpdate(ctx: Ctx, store: Store, update: Update): Promise<void> {
  const updateId = typeof update.update_id === "number" ? update.update_id : undefined;
  if (updateId !== undefined && !(await store.claimUpdate(updateId, ctx.now()))) {
    ctx.log.info(`Duplicate Telegram update ${updateId} ignored`);
    return;
  }
  try {
    await handleUpdate(ctx, store, update);
  } catch (err) {
    if (updateId !== undefined) {
      await store.releaseUpdate(updateId).catch((releaseErr) => {
        ctx.log.error("Failed to release update claim:", releaseErr);
      });
    }
    throw err;
  }
}

interface Chat {
  id: number | string;
  type: string;
}

export interface Update {
  update_id?: number;
  message?: {
    text?: string;
    chat?: Chat;
    from?: { id: number };
    is_topic_message?: boolean;
    message_thread_id?: number;
  };
  my_chat_member?: {
    chat?: Chat;
    new_chat_member?: { status?: string };
  };
  /** A press on a /settings button. */
  callback_query?: {
    id: string;
    from?: { id: number };
    data?: string;
    message?: { message_id: number; chat?: Chat };
  };
}

const GROUP_TYPES = new Set(["group", "supergroup"]);

const WELCOME_PRIVATE =
  "🇺🇸🇮🇱 <b>ברוכים הבאים!</b>\n\n" +
  "אני שולח את הפוסטים של דונלד טראמפ מ-Truth Social, מתורגמים לעברית, עם תיוג השפעה על השווקים.\n\n" +
  "📬 כל פוסט חדש יישלח אליך אוטומטית.\n" +
  "🕘 /last - הפוסטים האחרונים\n" +
  "⚙️ /settings - לבחור אילו פוסטים לקבל, ושעות שקטות\n" +
  "🛑 /stop - הפסקת ההתראות\n\n" +
  "💡 אפשר גם להוסיף אותי לקבוצה או לערוץ. כדי שאשלח לנושא ספציפי בקבוצה, שלח /trumphere בתוך הנושא הרצוי.";
const WELCOME_TOPIC = "🇺🇸🇮🇱 <b>שלום!</b>\nאני אשלח את הפוסטים של טראמפ <b>בנושא הזה</b>, מתורגמים לעברית.";
const WELCOME_GROUP =
  "🇺🇸🇮🇱 <b>שלום!</b>\nאני אשלח לקבוצה הזאת את הפוסטים של טראמפ מתורגמים לעברית, אוטומטית.\n\n" +
  "💡 אם תרצו שאשלח לנושא ספציפי, שלחו /trumphere בתוך הנושא הרצוי. לבחירת סוגי הפוסטים: /settings";
const STOPPED = "🛑 הפסקתי לשלוח לכאן את הפוסטים של טראמפ. כדי לחזור - /start";
const NOT_SUBSCRIBED = "כדי לבחור הגדרות, קודם צריך להירשם: /start";
const NO_RECENT = "עוד אין פוסטים להציג. הפוסט הבא של טראמפ יגיע לכאן אוטומטית.";
const NONE_MATCHING = "אין פוסטים אחרונים שמתאימים להגדרות שלך. אפשר לשנות אותן ב-/settings";
/** How many posts /last sends. */
export const LAST_POSTS = 3;
/** The welcome's pointer to the public channel, when there is one. */
export const channelLine = (channelUrl: string): string =>
  channelUrl ? `\n\n📣 יש גם ערוץ עם אותן התראות: ${channelUrl}` : "";
// A private user may still have the old reply keyboard stuck.
const REMOVE_KEYBOARD = { remove_keyboard: true };

async function welcome(ctx: Ctx, chatId: string, chatType: string, threadId: string | null): Promise<void> {
  if (chatType === "private")
    await sendMessage(ctx, chatId, WELCOME_PRIVATE + channelLine(ctx.cfg.channelUrl), {
      replyMarkup: REMOVE_KEYBOARD,
    });
  else if (GROUP_TYPES.has(chatType))
    await sendMessage(ctx, chatId, threadId ? WELCOME_TOPIC : WELCOME_GROUP, { threadId });
}

/** The bot's @username, cached in KV (only needed for "/cmd@bot" in groups). */
async function botUsername(ctx: Ctx, store: Store): Promise<string> {
  const key = `bot:username:${(await sha256Hex(ctx.cfg.botToken)).slice(0, 8)}`;
  const cached = await store.get(key);
  if (cached) return cached;
  const r = await telegramCall(ctx, "getMe", {}, { idempotent: true });
  const username = String((r.result as { username?: string } | undefined)?.username ?? "").toLowerCase();
  if (username) await store.put(key, username);
  return username;
}

async function isGroupAdmin(ctx: Ctx, chatId: string, userId: number | undefined): Promise<boolean> {
  if (userId === undefined) return false;
  const r = await telegramCall(
    ctx,
    "getChatMember",
    { chat_id: chatId, user_id: userId },
    { idempotent: true },
  );
  const status = (r.result as { status?: string } | undefined)?.status;
  return status === "creator" || status === "administrator";
}

/**
 * /start and /trumphere subscribe (in a forum topic, /trumphere pins
 * broadcasts to that topic), /stop unsubscribes — in groups only when a
 * group admin sends it. /stats answers ADMIN_CHAT_ID only, in a private
 * chat. Adding/removing the bot to/from a chat subscribes or unsubscribes it.
 * Everything else is ignored: the bot is broadcast-only.
 */
/** A /settings button: save the change and redraw the message. */
async function handleSettingsButton(
  ctx: Ctx,
  store: Store,
  query: NonNullable<Update["callback_query"]>,
): Promise<void> {
  const answer = (text?: string) =>
    telegramCall(
      ctx,
      "answerCallbackQuery",
      { callback_query_id: query.id, ...(text ? { text } : {}) },
      { idempotent: true },
    );
  const chat = query.message?.chat;
  if (!chat || !query.message || !query.data) {
    await answer();
    return;
  }
  const chatId = String(chat.id);
  const isGroup = GROUP_TYPES.has(chat.type);
  if (chat.type !== "private" && !isGroup) {
    await answer();
    return;
  }
  if (isGroup && !(await isGroupAdmin(ctx, chatId, query.from?.id))) {
    await answer("רק מנהלי הקבוצה יכולים לשנות את ההגדרות");
    return;
  }
  const sub = await store.getSubscriber(chatId);
  if (!sub) {
    await answer("הצ'אט לא רשום. שלחו /start קודם");
    return;
  }
  const next = applySetting(sub.prefs ?? DEFAULT_PREFS, query.data);
  if (!next) {
    await answer();
    return;
  }
  await store.setSubscriberPrefs(chatId, next);
  ctx.log.info(`Settings changed for ${await ctx.log.chat(chatId)}`);
  await telegramCall(
    ctx,
    "editMessageText",
    {
      chat_id: chatId,
      message_id: query.message.message_id,
      text: settingsText(next, isGroup),
      parse_mode: "HTML",
      reply_markup: settingsKeyboard(next),
    },
    { idempotent: true },
  );
  await answer("נשמר ✅");
}

export async function handleUpdate(ctx: Ctx, store: Store, update: Update): Promise<void> {
  if (update.callback_query) {
    await handleSettingsButton(ctx, store, update.callback_query);
    return;
  }
  const member = update.my_chat_member;
  if (member?.chat) {
    const chatId = String(member.chat.id);
    const status = member.new_chat_member?.status ?? "";
    if (["member", "administrator", "creator"].includes(status)) {
      if (!(await store.getSubscriber(chatId))) {
        await store.putSubscriber(chatId, null);
        ctx.log.info(`Subscribed ${await ctx.log.chat(chatId)} (bot added)`);
        // In a private chat Telegram sends this update together with the
        // /start message when the user presses Start (the user was "kicked"
        // until then). /start sends the welcome. Doing it here as well
        // delivered the same text twice on 2026-10-14. Groups have no paired
        // /start, so they are still welcomed here.
        if (member.chat.type !== "private") await welcome(ctx, chatId, member.chat.type, null);
      }
    } else if (["kicked", "left", "restricted"].includes(status)) {
      await store.deleteSubscriber(chatId);
      ctx.log.info(`Unsubscribed ${await ctx.log.chat(chatId)} (bot removed)`);
    }
    return;
  }

  const message = update.message;
  const text = message?.text?.trim() ?? "";
  if (!message?.chat || !text.startsWith("/")) return;
  const chatId = String(message.chat.id);
  const chatType = message.chat.type;
  const [command = "", mention] = (text.split(/\s+/)[0] ?? "").slice(1).toLowerCase().split("@");
  if (!["start", "trumphere", "stop", "stats", "last", "settings"].includes(command)) return;
  // "/start@OtherBot" in a group is meant for another bot.
  if (mention && mention !== (await botUsername(ctx, store))) return;

  if (command === "stats") {
    // Admin only, in a private chat. Anyone else gets no answer: the bot
    // doesn't reveal that the command exists.
    if (chatType !== "private" || !ctx.cfg.adminChatId || chatId !== ctx.cfg.adminChatId) return;
    const now = ctx.now();
    const [subs, activity, meta] = await Promise.all([
      store.listSubscribers(),
      store.stats(now),
      store.getMeta(),
    ]);
    ctx.log.info("Stats sent to the admin");
    await sendMessage(ctx, chatId, formatStats(subs, activity, meta, ctx.cfg, now));
    return;
  }

  // Only a real forum topic pins broadcasts; a reply thread is not one.
  const threadId =
    message.is_topic_message && message.message_thread_id !== undefined
      ? String(message.message_thread_id)
      : null;

  const isGroup = GROUP_TYPES.has(chatType);
  if (chatType !== "private" && !isGroup) return;

  if (command === "last") {
    // In a group only admins, so members can't flood it.
    if (isGroup && !(await isGroupAdmin(ctx, chatId, message.from?.id))) return;
    const [recent, sub] = await Promise.all([store.getRecentPosts(), store.getSubscriber(chatId)]);
    const matching = recent.filter((p) => wantsPost(sub?.prefs, p.impact, p.categories)).slice(-LAST_POSTS);
    if (!matching.length) {
      await sendMessage(ctx, chatId, recent.length ? NONE_MATCHING : NO_RECENT, { threadId });
      return;
    }
    const replyMarkup = shareKeyboard(ctx.cfg);
    for (const post of matching) await sendMessage(ctx, chatId, post.message, { threadId, replyMarkup });
    ctx.log.info(`Sent the last ${matching.length} post(s) to ${await ctx.log.chat(chatId)} (/last)`);
    return;
  }

  if (command === "settings") {
    const sub = await store.getSubscriber(chatId);
    if (!sub) {
      await sendMessage(ctx, chatId, NOT_SUBSCRIBED, { threadId });
      return;
    }
    const prefs = sub.prefs ?? DEFAULT_PREFS;
    await sendMessage(ctx, chatId, settingsText(prefs, isGroup), {
      threadId,
      replyMarkup: settingsKeyboard(prefs),
    });
    return;
  }

  if (command === "stop") {
    if (
      chatType !== "private" &&
      !(GROUP_TYPES.has(chatType) && (await isGroupAdmin(ctx, chatId, message.from?.id)))
    ) {
      return;
    }
    await store.deleteSubscriber(chatId);
    ctx.log.info(`Unsubscribed ${await ctx.log.chat(chatId)} (/stop)`);
    await sendMessage(ctx, chatId, STOPPED, { threadId });
    return;
  }

  if (chatType === "private") {
    await store.putSubscriber(chatId, null);
  } else if (GROUP_TYPES.has(chatType)) {
    await store.putSubscriber(chatId, threadId);
  } else {
    return;
  }
  ctx.log.info(`Subscribed ${await ctx.log.chat(chatId)} (/${command}${threadId ? " in a topic" : ""})`);
  await welcome(ctx, chatId, chatType, threadId);
}

/**
 * Read-only diagnostic endpoint for Gemini translation errors (stored in the
 * Coordinator Durable Object). Protected by TELEGRAM_WEBHOOK_SECRET in constant
 * time; fails closed with 404 just like the webhook route.
 */
export async function handleAdminGeminiErrors(request: Request, env: Env): Promise<Response> {
  const cfg = loadConfig(env);
  if (cfg.webhookSecret.length < MIN_SECRET_LENGTH) return notFound();
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (request.method !== "GET" || !timingSafeEqual(header, cfg.webhookSecret)) return notFound();
  const store = openStore(env);
  const postId = new URL(request.url).searchParams.get("postId")?.trim() ?? "";
  const records = postId
    ? (await store.getGeminiFailures(postId))
      ? [await store.getGeminiFailures(postId)]
      : []
    : await store.listGeminiFailures();
  const sanitized = records
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .map((r) => ({
      ...r,
      attempts: r.attempts.map((a) => ({ ...a, error: scrub(a.error) })),
    }));
  return Response.json({ records: sanitized });
}
