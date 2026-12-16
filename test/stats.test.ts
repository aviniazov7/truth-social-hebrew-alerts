import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DoKV } from "../src/do-kv";
import { breakdown, formatStats, israelTime } from "../src/stats";
import { emptyMeta, openStore } from "../src/store";
import type { PostAnalysis } from "../src/tagging";
import { handleWebhook, type Update, webhookPath } from "../src/webhook";
import { fakeFetch, json, TELEGRAM } from "./helpers";

const SECRET = "test-webhook-secret-0123456789abcdef"; // test-only, from vitest.config.ts
const ADMIN = { id: 999, type: "private" }; // ADMIN_CHAT_ID in vitest.config.ts
const store = openStore(env);
const kv = new DoKV(env.COORDINATOR.getByName("cron"), env.STATE) as unknown as KVNamespace;
let nextUpdateId = 1;

beforeEach(async () => {
  nextUpdateId = 1;
  for (const { name } of (await env.STATE.list()).keys) await env.STATE.delete(name);
  await env.COORDINATOR.getByName("cron").reset();
});

async function send(text: string, chat: { id: number; type: string }) {
  const sent: { chat: string; text: string }[] = [];
  const fake = fakeFetch({
    [TELEGRAM]: (call) => {
      const body = JSON.parse(call.body || "{}");
      sent.push({ chat: String(body.chat_id), text: body.text });
      return json({ ok: true, result: { message_id: 1 } });
    },
  });
  const update: Update = { update_id: nextUpdateId++, message: { text, chat, from: { id: chat.id } } };
  const request = new Request(`https://bot.example${await webhookPath(SECRET)}`, {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET, "Content-Type": "application/json" },
    body: JSON.stringify(update),
  });
  const res = await handleWebhook(request, env, { fetch: fake.fetch });
  expect(res.status).toBe(200);
  return sent;
}

const analysis = (impact: PostAnalysis["impact"], provider: string): PostAnalysis => ({
  hebrew: "טקסט",
  translated: provider !== "",
  categories: [],
  impact,
  provider,
});

describe("/stats", () => {
  it("sends the admin subscriber counts, activity and system health", async () => {
    await send("/start", { id: 5551234567, type: "private" });
    await send("/start", { id: 5550000001, type: "private" });
    await send("/stop", { id: 5550000001, type: "private" });
    await store.putSubscriber("-12345", null);
    await store.putSubscriber("-1009876543210", "5");
    await store.setSubscriberPrefs("-1009876543210", { impact: "high", topics: [], quiet: false });
    await store.putSendLog("p1", { "5551234567": "ok", "-12345": "gone", "-1009876543210": "ok" });
    await store.putSendLog("p2", { "5551234567": "failed" });
    await store.putAnalysis("p1", analysis("high", "gemini"));
    await store.putAnalysis("p2", analysis(null, "workers-ai"));
    await store.markGeminiQuotaExhausted("gemini-3.8-flash", "daily quota", 3600);
    await store.markHeartbeat(Date.now());

    const sent = await send("/stats", ADMIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chat).toBe("999");
    const text = sent[0]?.text ?? "";
    expect(text).toContain("מנויים: 3</b>");
    expect(text).toContain("משתמשים פרטיים: 1");
    expect(text).toContain("קבוצות: 1");
    expect(text).toContain("קבוצות-על וערוצים: 1");
    expect(text).toContain("מתוכם בנושא מסוים בקבוצה: 1");
    expect(text).toContain("עם הגדרות אישיות (/settings): 1");
    expect(text).toContain("הצטרפו ועדיין מנויים: 3 / 3 / 3");
    expect(text).toContain("עזבו או חסמו: 1 / 1 / 1");
    expect(text).toContain("(24 שעות / 7 ימים / 30 יום): 2 / 2 / 2");
    expect(text).toContain("2 הצליחו, 1 חסומים, 1 נכשלו, 0 לא ודאיים");
    expect(text).toContain("🔴 גבוהה: 1");
    expect(text).toContain("בלי תיוג: 1");
    expect(text).toContain("Gemini: 1 · Workers AI: 1");
    expect(text).toContain("מכסת Gemini היומית נגמרה: gemini-3.8-flash");
    expect(text).toContain("שידור חי");
    expect(text).not.toContain("⚠️");
    // No chat ids in the message.
    expect(text).not.toContain("5551234567");
    expect(text).not.toContain("-1009876543210");
  });

  it("says nothing to anyone but the admin", async () => {
    expect(await send("/stats", { id: 5551234567, type: "private" })).toEqual([]);
    expect(await send("/stats", { id: -1009876543210, type: "supergroup" })).toEqual([]);
  });

  it("warns when no run has succeeded", async () => {
    const text = (await send("/stats", ADMIN))[0]?.text ?? "";
    expect(text).toContain("מנויים: 0</b>");
    expect(text).toContain("ריצה מוצלחת אחרונה: אף פעם ⚠️");
  });
});

describe("subscriber join time", () => {
  it("keeps the first join time on a repeated /start", async () => {
    await store.putSubscriber("1", null, 1_000);
    await store.putSubscriber("1", "7", 2_000);
    const { metadata } = await kv.getWithMetadata("sub:1");
    expect(metadata).toEqual({ thread: "7", since: 1_000 });
  });

  it("does not count a subscriber from before join times were stored as new", async () => {
    await kv.put("sub:old", "1", { metadata: { thread: null } });
    await store.putSubscriber("old", null);
    const { metadata } = await kv.getWithMetadata("sub:old");
    expect(metadata).toEqual({ thread: null });
    expect((await store.stats(Date.now())).joined).toEqual({ d1: 0, d7: 0, d30: 0 });
  });
});

describe("stats helpers", () => {
  it("tells private chats, groups and supergroups/channels apart by id", () => {
    expect(
      breakdown([
        { chatId: "42", threadId: null },
        { chatId: "-42", threadId: null },
        { chatId: "-1001", threadId: "3" },
        { chatId: "-1002", threadId: null },
      ]),
    ).toEqual({
      total: 4,
      private: 1,
      groups: 1,
      supergroupsAndChannels: 2,
      inTopic: 1,
      customSettings: 0,
    });
  });

  it("formats times as dd/mm/yyyy HH:MM in Israel time", () => {
    expect(israelTime(Date.UTC(2026, 11, 16, 22, 50))).toBe("17/12/2026 00:50");
    expect(israelTime(0)).toBe("אף פעם");
  });

  it("shows dry-run mode and a stale heartbeat", () => {
    const now = Date.UTC(2026, 11, 16, 12, 0);
    const text = formatStats(
      [],
      {
        joined: { d1: 0, d7: 0, d30: 0 },
        left: { d1: 0, d7: 0, d30: 0 },
        posts: { d1: 0, d7: 0, d30: 0 },
        deliveries: {},
        impact: {},
        providers: {},
        quotaExhausted: [],
        heartbeat: now - 2 * 60 * 60 * 1000,
      },
      { ...emptyMeta(), pending: { a: 1 }, sourceFailures: 3 },
      { dryRun: true, staleAlertMinutes: 35 },
      now,
    );
    expect(text).toContain("DRY RUN");
    expect(text).toContain("ריצה מוצלחת אחרונה: 16/12/2026 12:00 ⚠️");
    expect(text).toContain("פוסטים בטיפול: 1");
    expect(text).toContain("ריצות ברצף בלי מקור פוסטים: 3");
  });
});
