/**
 * Telegram setup the bot does on its own: point the webhook at this Worker
 * and publish the command menu. Runs from the cron. When nothing changed it
 * costs one Durable Object read; every hour it also asks Telegram whether
 * the webhook still points here, so a rename or a stray setWebhook heals
 * itself.
 *
 * In Dec 2026 the webhook was found moved at every check: something else
 * holding the same bot token kept replacing or deleting it. The admin is now
 * told what Telegram had (no webhook, or which host), at most once a day per
 * cause, so the other program can be found and stopped.
 */
import type { Ctx } from "./runtime";
import type { Store } from "./store";
import { sendMessage, telegramCall } from "./telegram";
import { sha256Hex, webhookPath, webhookSecret } from "./webhook";

interface BotCommand {
  command: string;
  description: string;
}

const START: BotCommand = { command: "start", description: "הרשמה להתראות" };
const STOP: BotCommand = { command: "stop", description: "הפסקת ההתראות" };
const LAST: BotCommand = { command: "last", description: "הפוסטים האחרונים" };
const SETTINGS: BotCommand = { command: "settings", description: "אילו פוסטים לקבל, ושעות שקטות" };

/** The command menu, per Telegram scope. /stats is shown to the admin only. */
export const COMMAND_MENUS: { scope: Record<string, string>; commands: BotCommand[]; admin?: true }[] = [
  { scope: { type: "all_private_chats" }, commands: [START, LAST, SETTINGS, STOP] },
  {
    scope: { type: "all_group_chats" },
    commands: [
      START,
      LAST,
      SETTINGS,
      { command: "trumphere", description: "שליחת הפוסטים לנושא הזה בקבוצה" },
      STOP,
    ],
  },
  {
    scope: { type: "chat" },
    commands: [START, LAST, SETTINGS, STOP, { command: "stats", description: "סטטיסטיקות הבוט (מנהל)" }],
    admin: true,
  },
];

/** callback_query: the /settings buttons. */
export const ALLOWED_UPDATES = ["message", "my_chat_member", "callback_query"];
/** How long a successful check is trusted before Telegram is asked again. */
export const SETUP_RECHECK_SECONDS = 60 * 60;
/** The same disconnection cause is reported to the admin at most this often. */
export const SETUP_ALERT_SECONDS = 24 * 60 * 60;
const SETUP_KEY = "telegram-setup";
/** Bump to make every deployment check Telegram on its next run. */
const STAMP_VERSION = 2;
/** Set once after the first successful setup: later fixes are reconnections. */
const SETUP_DONE_KEY = "telegram-setup-done";
const ALERT_KEY_PREFIX = "telegram-setup-alert:";

const CONNECTED_FIRST_TIME =
  "✅ <b>הבוט מחובר לטלגרם</b>\n/start, /stop ו-/stats עובדים עכשיו, ותפריט הפקודות מוצג.";

/**
 * What the webhook pointed at before this run fixed it, for the admin.
 * Never includes the path: it is derived from the webhook secret.
 */
export function describePrevious(previous: string, ours: string): { cause: string; text: string } {
  if (!previous)
    return {
      cause: "none",
      text:
        "בטלגרם לא היה מוגדר webhook בכלל. זה קורה כשתוכנה אחרת עם אותו טוקן של הבוט מוחקת אותו, " +
        "בדרך כלל בוט שרץ ב-polling (getUpdates) או סקריפט ישן.",
    };
  let host = "";
  try {
    host = new URL(previous).host;
  } catch {
    host = "";
  }
  if (host && host === new URL(ours).host)
    return {
      cause: `same-host:${host}`,
      text: "ה-webhook הצביע על ה-Worker הזה, אבל עם סוד אחר. מישהו הגדיר אותו מחדש עם TELEGRAM_WEBHOOK_SECRET שונה.",
    };
  return {
    cause: `host:${host || "invalid"}`,
    text:
      `ה-webhook הצביע על <code>${host || "כתובת לא תקינה"}</code>. ` +
      "שרת אחר עם אותו טוקן של הבוט מגדיר את ה-webhook אליו.",
  };
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * Make sure Telegram sends updates to this Worker and shows the command menu.
 * Does nothing without WORKER_URL. Never throws: setup must not stop a run.
 */
export async function ensureTelegramSetup(ctx: Ctx, store: Store): Promise<void> {
  const { workerUrl, adminChatId } = ctx.cfg;
  if (!workerUrl || !ctx.cfg.botToken) return;
  try {
    const secret = await webhookSecret(ctx.cfg);
    const url = `${workerUrl}${await webhookPath(secret)}`;
    const stamp = (
      await sha256Hex(JSON.stringify([STAMP_VERSION, url, adminChatId, ALLOWED_UPDATES, COMMAND_MENUS]))
    ).slice(0, 16);
    if ((await store.get(SETUP_KEY)) === stamp) return;

    const info = await telegramCall(ctx, "getWebhookInfo", {}, { idempotent: true });
    if (!info.ok) {
      ctx.log.warn(`Telegram setup: getWebhookInfo failed (${info.errorCode} ${info.description})`);
      return;
    }
    const current = info.result as
      | { url?: string; allowed_updates?: string[]; last_error_message?: string }
      | undefined;
    // Telegram lists allowed_updates in its own order: compare them as sets.
    const sameUpdates = sameSet(current?.allowed_updates ?? [], ALLOWED_UPDATES);
    const moved = current?.url !== url;
    const firstSetup = !(await store.get(SETUP_DONE_KEY));
    let notice = "";
    if (moved || !sameUpdates) {
      const set = await telegramCall(
        ctx,
        "setWebhook",
        {
          url,
          secret_token: secret,
          allowed_updates: ALLOWED_UPDATES,
          max_connections: 10,
          // Keep /start messages sent while the webhook was pointing elsewhere.
          drop_pending_updates: false,
        },
        { idempotent: true },
      );
      if (!set.ok) {
        ctx.log.warn(`Telegram setup: setWebhook failed (${set.errorCode} ${set.description})`);
        return;
      }
      ctx.log.info("Telegram setup: webhook now points at this Worker");
      // Tell the admin only when the bot was cut off; a new update type is routine.
      if (moved) notice = await disconnectionNotice(ctx, store, current?.url ?? "", url, firstSetup);
    }

    for (const menu of COMMAND_MENUS) {
      if (menu.admin && !adminChatId) continue;
      const scope = menu.admin ? { ...menu.scope, chat_id: adminChatId } : menu.scope;
      const res = await telegramCall(
        ctx,
        "setMyCommands",
        { commands: menu.commands, scope },
        { idempotent: true },
      );
      if (!res.ok) {
        ctx.log.warn(`Telegram setup: setMyCommands failed (${res.errorCode} ${res.description})`);
        return;
      }
    }

    await store.putWithTtl(SETUP_KEY, stamp, SETUP_RECHECK_SECONDS);
    if (firstSetup) await store.put(SETUP_DONE_KEY, "1");
    if (notice && adminChatId) await sendMessage(ctx, adminChatId, notice);
  } catch (err) {
    ctx.log.warn(`Telegram setup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The admin message for a webhook this run had to fix, or "" when it was already reported today. */
async function disconnectionNotice(
  ctx: Ctx,
  store: Store,
  previous: string,
  ours: string,
  firstSetup: boolean,
): Promise<string> {
  // A new bot has no webhook yet: that is an install, not a disconnection.
  if (firstSetup && !previous) return CONNECTED_FIRST_TIME;
  const { cause, text } = describePrevious(previous, ours);
  ctx.log.warn(`Telegram setup: webhook had moved (${cause})`);
  const alertKey = `${ALERT_KEY_PREFIX}${(await sha256Hex(cause)).slice(0, 16)}`;
  if (await store.get(alertKey)) return "";
  await store.putWithTtl(alertKey, "1", SETUP_ALERT_SECONDS);
  return (
    "⚠️ <b>החיבור לטלגרם נותק, וחיברתי אותו מחדש</b>\n" +
    `${text}\n\n` +
    "עד החיבור מחדש /start ו-/stop לא הגיעו לבוט. כדי שזה לא יחזור, צריך לעצור את התוכנה השנייה " +
    "או להחליף לה טוקן. על אותה סיבה אעדכן לכל היותר פעם ביום."
  );
}
