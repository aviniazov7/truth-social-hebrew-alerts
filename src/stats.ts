/**
 * Admin /stats: subscriber counts, recent activity and system health,
 * formatted as one Hebrew Telegram message. Only ADMIN_CHAT_ID can ask for it
 * (see webhook.ts). Chat IDs never appear in the message.
 */
import type { Config } from "./config";
import type { ActivityStats, Windowed } from "./coordinator";
import { isDefault } from "./prefs";
import type { Meta, Subscriber } from "./store";

export interface SubscriberBreakdown {
  total: number;
  private: number;
  groups: number;
  /** Supergroups and channels share the -100 id prefix and can't be told apart by id. */
  supergroupsAndChannels: number;
  /** Group subscriptions pinned to a forum topic. */
  inTopic: number;
  /** Chats that changed something in /settings. */
  customSettings: number;
}

export function breakdown(subs: Subscriber[]): SubscriberBreakdown {
  const out: SubscriberBreakdown = {
    total: 0,
    private: 0,
    groups: 0,
    supergroupsAndChannels: 0,
    inTopic: 0,
    customSettings: 0,
  };
  for (const { chatId, threadId, prefs } of subs) {
    out.total += 1;
    if (!chatId.startsWith("-")) out.private += 1;
    else if (chatId.startsWith("-100")) out.supergroupsAndChannels += 1;
    else out.groups += 1;
    if (threadId) out.inTopic += 1;
    if (!isDefault(prefs)) out.customSettings += 1;
  }
  return out;
}

/** dd/mm/yyyy HH:MM in Israel time, or "אף פעם" for 0. */
export function israelTime(ms: number): string {
  if (!ms) return "אף פעם";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}/${get("month")}/${get("year")} ${get("hour")}:${get("minute")}`;
}

const w = (x: Windowed) => `${x.d1} / ${x.d7} / ${x.d30}`;
const n = (record: Record<string, number>, key: string) => record[key] ?? 0;

export function formatStats(
  subs: Subscriber[],
  activity: ActivityStats,
  meta: Meta,
  cfg: Pick<Config, "dryRun" | "staleAlertMinutes">,
  now: number,
): string {
  const b = breakdown(subs);
  const d = activity.deliveries;
  const stale = !activity.heartbeat || now - activity.heartbeat > cfg.staleAlertMinutes * 60_000;
  const lines = [
    "📊 <b>סטטיסטיקות הבוט</b>",
    `<i>${israelTime(now)} (שעון ישראל)</i>`,
    "",
    `👥 <b>מנויים: ${b.total}</b>`,
    `• משתמשים פרטיים: ${b.private}`,
    `• קבוצות: ${b.groups}`,
    `• קבוצות-על וערוצים: ${b.supergroupsAndChannels}`,
    `• מתוכם בנושא מסוים בקבוצה: ${b.inTopic}`,
    `• עם הגדרות אישיות (/settings): ${b.customSettings}`,
    "",
    "📈 <b>תנועה</b> (24 שעות / 7 ימים / 30 יום)",
    `• הצטרפו ועדיין מנויים: ${w(activity.joined)}`,
    `• עזבו או חסמו: ${w(activity.left)}`,
    "",
    `📨 <b>פוסטים שנשלחו</b> (24 שעות / 7 ימים / 30 יום): ${w(activity.posts)}`,
    `• מסירות ב-30 יום: ${n(d, "ok")} הצליחו, ${n(d, "gone")} חסומים, ${n(d, "failed")} נכשלו, ${n(d, "uncertain")} לא ודאיים`,
    "",
    "🎯 <b>השפעה על השווקים</b> (7 ימים)",
    `🔴 גבוהה: ${n(activity.impact, "high")} · 🟠 בינונית: ${n(activity.impact, "medium")} · ⚪ נמוכה: ${n(activity.impact, "low")} · בלי תיוג: ${n(activity.impact, "none")}`,
    "",
    "🌐 <b>תרגום</b> (7 ימים)",
    `• Gemini: ${n(activity.providers, "gemini")} · Workers AI: ${n(activity.providers, "workers-ai")} · לא נדרש: ${n(activity.providers, "none")} · נכשל: ${n(activity.providers, "failed")}`,
    "",
    "⚙️ <b>מצב המערכת</b>",
    `• מצב: ${cfg.dryRun ? "🧪 DRY RUN (רק תצוגה מקדימה למנהל)" : "שידור חי"}`,
    `• ריצה מוצלחת אחרונה: ${israelTime(activity.heartbeat)}${stale ? " ⚠️" : ""}`,
    `• פוסטים בטיפול: ${Object.keys(meta.pending).length}`,
    `• ריצות ברצף בלי מקור פוסטים: ${meta.sourceFailures}`,
    `• מכסת Gemini היומית נגמרה: ${activity.quotaExhausted.length ? activity.quotaExhausted.join(", ") : "לא"}`,
    "",
    "<i>הצטרפות נספרת רק למנויים שנרשמו אחרי שנוספה הפקודה הזאת.</i>",
  ];
  return lines.join("\n");
}
