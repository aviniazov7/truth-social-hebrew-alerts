/**
 * Per-chat delivery settings (/settings): which posts a chat gets, and quiet
 * hours. Stored in the subscriber's metadata, so the cron needs no extra
 * reads to filter a broadcast.
 */
import { MARKET_CATEGORIES } from "./tagging";

export type ImpactFilter = "all" | "medium" | "high";

export interface Prefs {
  /** Minimum impact: everything, 🟠 and up, or 🔴 only. */
  impact: ImpactFilter;
  /** Topics to receive; empty means every topic. */
  topics: string[];
  /** 23:00-07:00 Israel time: messages arrive without a sound. */
  quiet: boolean;
}

export const DEFAULT_PREFS: Prefs = { impact: "all", topics: [], quiet: false };

/** Topics a chat can pick ("other" is not one: it means no market topic). */
export const PICKABLE_TOPICS = Object.keys(MARKET_CATEGORIES).filter((t) => t !== "other");

const IMPACT_FILTERS: ImpactFilter[] = ["all", "medium", "high"];

export const QUIET_FROM_HOUR = 23;
export const QUIET_TO_HOUR = 7;

/** Compact form kept in metadata: { i, t, q }, only the parts that differ from the default. */
export interface StoredPrefs {
  i?: ImpactFilter;
  t?: string[];
  q?: true;
}

export function parsePrefs(stored: unknown): Prefs {
  const s = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  const impact = IMPACT_FILTERS.includes(s.i as ImpactFilter) ? (s.i as ImpactFilter) : "all";
  const topics = Array.isArray(s.t) ? PICKABLE_TOPICS.filter((t) => (s.t as unknown[]).includes(t)) : [];
  return { impact, topics, quiet: s.q === true };
}

/** undefined for the default, so an untouched subscriber stores nothing extra. */
export function storePrefs(prefs: Prefs): StoredPrefs | undefined {
  const out: StoredPrefs = {};
  if (prefs.impact !== "all") out.i = prefs.impact;
  if (prefs.topics.length) out.t = [...prefs.topics];
  if (prefs.quiet) out.q = true;
  return Object.keys(out).length ? out : undefined;
}

export function isDefault(prefs: Prefs | undefined): boolean {
  return !prefs || storePrefs(prefs) === undefined;
}

/**
 * Whether a chat with these settings gets a post. A post with no impact or
 * no market topic (a media digest, an untagged post) goes only to chats that
 * filter on neither.
 */
export function wantsPost(
  prefs: Prefs | undefined,
  impact: string | null | undefined,
  categories: string[] | null | undefined,
): boolean {
  if (!prefs) return true;
  if (prefs.impact === "high" && impact !== "high") return false;
  if (prefs.impact === "medium" && impact !== "high" && impact !== "medium") return false;
  if (prefs.topics.length && !(categories ?? []).some((c) => prefs.topics.includes(c))) return false;
  return true;
}

const ISRAEL_HOUR = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Jerusalem",
  hour: "2-digit",
  hourCycle: "h23",
});

/** 23:00-07:00 in Israel (DST-aware). */
export function inQuietHours(now: number): boolean {
  const hour = Number(ISRAEL_HOUR.format(new Date(now)));
  return hour >= QUIET_FROM_HOUR || hour < QUIET_TO_HOUR;
}

const topicLabel = (t: string) => `#${MARKET_CATEGORIES[t] ?? t}`;
const IMPACT_TEXT: Record<ImpactFilter, string> = {
  all: "כל הפוסטים",
  medium: "השפעה בינונית וגבוהה (🟠🔴)",
  high: "רק השפעה גבוהה (🔴)",
};
const hours = `${String(QUIET_FROM_HOUR).padStart(2, "0")}:00-${String(QUIET_TO_HOUR).padStart(2, "0")}:00`;

export function settingsText(prefs: Prefs, isGroup: boolean): string {
  const topics = prefs.topics.length ? prefs.topics.map(topicLabel).join(" ") : "כל הנושאים";
  return [
    "⚙️ <b>הגדרות ההתראות</b>",
    "",
    `📬 <b>אילו פוסטים:</b> ${IMPACT_TEXT[prefs.impact]}`,
    `🏷️ <b>נושאים:</b> ${topics}`,
    `🌙 <b>שעות שקטות (${hours}):</b> ${prefs.quiet ? "פועל, ההודעות מגיעות בלי צליל" : "כבוי"}`,
    "",
    `<i>לחצו על הכפתורים כדי לשנות.${isGroup ? " בקבוצה רק מנהלים יכולים לשנות." : ""}</i>`,
  ].join("\n");
}

const mark = (on: boolean, label: string) => (on ? `✅ ${label}` : label);

/** Inline keyboard; callback data is "s:<field>:<value>" (well under Telegram's 64 bytes). */
export function settingsKeyboard(prefs: Prefs): {
  inline_keyboard: { text: string; callback_data: string }[][];
} {
  const topicButtons = PICKABLE_TOPICS.map((t) => ({
    text: mark(prefs.topics.includes(t), topicLabel(t)),
    callback_data: `s:t:${t}`,
  }));
  const topicRows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < topicButtons.length; i += 2) topicRows.push(topicButtons.slice(i, i + 2));
  return {
    inline_keyboard: [
      [
        { text: mark(prefs.impact === "all", "הכל"), callback_data: "s:i:all" },
        { text: mark(prefs.impact === "medium", "🟠 ומעלה"), callback_data: "s:i:medium" },
        { text: mark(prefs.impact === "high", "🔴 רק גבוהה"), callback_data: "s:i:high" },
      ],
      ...topicRows,
      [{ text: mark(!prefs.topics.length, "כל הנושאים"), callback_data: "s:t:*" }],
      [{ text: `🌙 שעות שקטות: ${prefs.quiet ? "פועל ✅" : "כבוי"}`, callback_data: "s:q" }],
    ],
  };
}

/** The settings after one button press, or null for data this bot did not make. */
export function applySetting(prefs: Prefs, data: string): Prefs | null {
  const [kind, field, value = ""] = data.split(":");
  if (kind !== "s") return null;
  if (field === "i" && IMPACT_FILTERS.includes(value as ImpactFilter)) {
    return { ...prefs, impact: value as ImpactFilter };
  }
  if (field === "t" && value === "*") return { ...prefs, topics: [] };
  if (field === "t" && PICKABLE_TOPICS.includes(value)) {
    const on = prefs.topics.includes(value);
    const next = on ? prefs.topics.filter((t) => t !== value) : [...prefs.topics, value];
    return { ...prefs, topics: PICKABLE_TOPICS.filter((t) => next.includes(t)) };
  }
  if (field === "q" && value === "") return { ...prefs, quiet: !prefs.quiet };
  return null;
}
