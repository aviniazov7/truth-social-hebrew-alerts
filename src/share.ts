/**
 * The "share" button under every post: opens Telegram's share sheet with a
 * link to the public channel (CHANNEL_URL) or, without one, to the bot
 * (BOT_USERNAME). It is how subscribers bring in new ones.
 */
import type { Config } from "./config";

export const SHARE_TEXT =
  "התראות בזמן אמת על הפוסטים של טראמפ, מתורגמים לעברית ומתויגים לפי ההשפעה על השווקים. חינם.";

export interface InlineKeyboard {
  inline_keyboard: { text: string; url: string }[][];
}

/** What a share points at: the channel when there is one, else the bot. "" when neither is set. */
export function shareTarget(cfg: Pick<Config, "channelUrl" | "botUsername">): string {
  if (cfg.channelUrl) return cfg.channelUrl;
  return cfg.botUsername ? `https://t.me/${cfg.botUsername}` : "";
}

/** The button row for a post, or undefined when there is nothing to share. */
export function shareKeyboard(cfg: Pick<Config, "channelUrl" | "botUsername">): InlineKeyboard | undefined {
  const target = shareTarget(cfg);
  if (!target) return undefined;
  const url = `https://t.me/share/url?url=${encodeURIComponent(target)}&text=${encodeURIComponent(SHARE_TEXT)}`;
  const label = cfg.channelUrl ? "📤 שיתוף הערוץ" : "📤 שיתוף הבוט";
  return { inline_keyboard: [[{ text: label, url }]] };
}

/** "https://t.me/name" (or t.me/name, @name) → canonical https://t.me/name; "" for anything else. */
export function parseChannelUrl(raw: string): string {
  const v = raw.trim();
  const m = /^(?:@|(?:https?:\/\/)?(?:t\.me|telegram\.me)\/)([A-Za-z][A-Za-z0-9_]{3,31})\/?$/.exec(v);
  return m ? `https://t.me/${m[1]}` : "";
}

/** "@Name" or "Name" → "Name"; "" when it is not a valid Telegram username. */
export function parseBotUsername(raw: string): string {
  const v = raw.trim().replace(/^@/, "");
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(v) ? v : "";
}
