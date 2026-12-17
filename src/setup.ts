/**
 * Telegram setup the bot does on its own: point the webhook at this Worker
 * and publish the command menu. Runs from the cron. When nothing changed it
 * costs one Durable Object read; every 6 hours it also asks Telegram whether
 * the webhook still points here, so a rename or a stray setWebhook heals
 * itself.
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
export const SETUP_RECHECK_SECONDS = 6 * 60 * 60;
const SETUP_KEY = "telegram-setup";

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
    const stamp = (await sha256Hex(JSON.stringify([url, adminChatId, ALLOWED_UPDATES, COMMAND_MENUS]))).slice(
      0,
      16,
    );
    if ((await store.get(SETUP_KEY)) === stamp) return;

    const info = await telegramCall(ctx, "getWebhookInfo", {}, { idempotent: true });
    if (!info.ok) {
      ctx.log.warn(`Telegram setup: getWebhookInfo failed (${info.errorCode} ${info.description})`);
      return;
    }
    const current = info.result as { url?: string; allowed_updates?: string[] } | undefined;
    // Telegram lists allowed_updates in its own order: compare them as sets.
    const sameUpdates = sameSet(current?.allowed_updates ?? [], ALLOWED_UPDATES);
    const moved = current?.url !== url;
    let connected = false;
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
      // Tell the admin only when the bot was cut off; a new update type is routine.
      connected = moved;
      ctx.log.info("Telegram setup: webhook now points at this Worker");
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
    if (connected && adminChatId) {
      await sendMessage(
        ctx,
        adminChatId,
        "✅ <b>הבוט מחובר לטלגרם</b>\n/start, /stop ו-/stats עובדים עכשיו, ותפריט הפקודות מוצג.",
      );
    }
  } catch (err) {
    ctx.log.warn(`Telegram setup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
