import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applySetting,
  DEFAULT_PREFS,
  inQuietHours,
  type Prefs,
  parsePrefs,
  settingsKeyboard,
  storePrefs,
  wantsPost,
} from "../src/prefs";
import { openStore } from "../src/store";
import { handleWebhook, type Update, webhookPath } from "../src/webhook";
import { type Call, fakeFetch, json, TELEGRAM } from "./helpers";

const SECRET = "test-webhook-secret-0123456789abcdef"; // test-only, from vitest.config.ts
const USER = { id: 5551234567, type: "private" };
const GROUP = { id: -1009876543210, type: "supergroup" };
const store = openStore(env);
let nextUpdateId = 1;

beforeEach(async () => {
  nextUpdateId = 1;
  for (const { name } of (await env.STATE.list()).keys) await env.STATE.delete(name);
  await env.COORDINATOR.getByName("cron").reset();
});

/** Post one update; returns every Telegram call it made. `role` answers getChatMember. */
async function post(update: Omit<Update, "update_id">, role = "member") {
  const fake = fakeFetch({
    [TELEGRAM]: (call: Call) => {
      const method = call.url.split("/").pop();
      if (method === "getChatMember") return json({ ok: true, result: { status: role } });
      if (method === "getMe") return json({ ok: true, result: { username: "trumphebrewbot" } });
      return json({ ok: true, result: { message_id: 1 } });
    },
  });
  const request = new Request(`https://bot.example${await webhookPath(SECRET)}`, {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: nextUpdateId++, ...update }),
  });
  expect((await handleWebhook(request, env, { fetch: fake.fetch })).status).toBe(200);
  return fake.calls.map((c) => ({ method: c.url.split("/").pop(), body: JSON.parse(c.body || "{}") }));
}

const command = (text: string, chat = USER) => post({ message: { text, chat, from: { id: 42 } } });
const press = (data: string, chat = USER, role = "member") =>
  post({ callback_query: { id: "q1", from: { id: 42 }, data, message: { message_id: 77, chat } } }, role);
const sends = (calls: { method?: string; body: Record<string, unknown> }[]) =>
  calls.filter((c) => c.method === "sendMessage").map((c) => c.body);

describe("/settings", () => {
  it("asks an unsubscribed chat to /start first", async () => {
    const [reply] = sends(await command("/settings"));
    expect(reply?.text).toContain("/start");
    expect(reply?.reply_markup).toBeUndefined();
  });

  it("shows the settings with buttons", async () => {
    await command("/start");
    const [reply] = sends(await command("/settings"));
    expect(reply?.text).toContain("הגדרות ההתראות");
    expect(reply?.text).toContain("כל הפוסטים");
    expect(reply?.reply_markup).toEqual(settingsKeyboard(DEFAULT_PREFS));
  });

  it("saves a button press, redraws the message and confirms", async () => {
    await command("/start");
    const calls = await press("s:i:high");
    expect((await store.getSubscriber(String(USER.id)))?.prefs).toEqual({ ...DEFAULT_PREFS, impact: "high" });
    const edit = calls.find((c) => c.method === "editMessageText")?.body;
    expect(edit?.message_id).toBe(77);
    expect(edit?.text).toContain("רק השפעה גבוהה");
    expect(calls.find((c) => c.method === "answerCallbackQuery")?.body.text).toBe("נשמר ✅");

    await press("s:t:oil");
    await press("s:q");
    expect((await store.getSubscriber(String(USER.id)))?.prefs).toEqual({
      impact: "high",
      topics: ["oil"],
      quiet: true,
    });
  });

  it("lets only group admins change a group's settings", async () => {
    await command("/start", GROUP);
    const refused = await press("s:i:high", GROUP, "member");
    expect(refused.find((c) => c.method === "answerCallbackQuery")?.body.text).toContain("מנהלי הקבוצה");
    expect(refused.some((c) => c.method === "editMessageText")).toBe(false);
    expect((await store.getSubscriber(String(GROUP.id)))?.prefs).toBeUndefined();

    await press("s:i:high", GROUP, "administrator");
    expect((await store.getSubscriber(String(GROUP.id)))?.prefs?.impact).toBe("high");
  });

  it("ignores buttons it did not make and chats that left", async () => {
    await command("/start");
    const foreign = await press("x:whatever");
    expect(foreign.map((c) => c.method)).toEqual(["answerCallbackQuery"]);
    await command("/stop");
    const gone = await press("s:q");
    expect(gone.find((c) => c.method === "answerCallbackQuery")?.body.text).toContain("/start");
  });
});

describe("/last", () => {
  const recent = (id: string, impact: string | null, categories: string[] = []) =>
    store.addRecentPost({ id, impact, categories, message: `post ${id}` });

  it("says so when nothing was sent yet", async () => {
    const [reply] = sends(await command("/last"));
    expect(reply?.text).toContain("עוד אין פוסטים");
  });

  it("sends the last three posts, oldest first", async () => {
    for (const id of ["1", "2", "3", "4"]) await recent(id, "low");
    expect(sends(await command("/last")).map((s) => s.text)).toEqual(["post 2", "post 3", "post 4"]);
  });

  it("follows the chat's settings", async () => {
    await recent("1", "high", ["oil"]);
    await recent("2", "low");
    await recent("3", "medium", ["tariffs"]);
    await command("/start");
    await store.setSubscriberPrefs(String(USER.id), { ...DEFAULT_PREFS, impact: "medium" });
    expect(sends(await command("/last")).map((s) => s.text)).toEqual(["post 1", "post 3"]);
    await store.setSubscriberPrefs(String(USER.id), { ...DEFAULT_PREFS, topics: ["crypto"] });
    const [reply] = sends(await command("/last"));
    expect(reply?.text).toContain("/settings");
  });

  it("answers group admins only", async () => {
    await recent("1", "low");
    expect(
      sends(await post({ message: { text: "/last", chat: GROUP, from: { id: 42 } } }, "member")),
    ).toEqual([]);
    const admin = await post({ message: { text: "/last", chat: GROUP, from: { id: 42 } } }, "creator");
    expect(sends(admin).map((s) => s.text)).toEqual(["post 1"]);
  });

  it("keeps only the newest posts", async () => {
    for (let i = 1; i <= 12; i++) await recent(String(i), "low");
    await recent("12", "high"); // the same post again replaces it, no duplicate
    const kept = await store.getRecentPosts();
    expect(kept.map((p) => p.id)).toEqual(["3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]);
    expect(kept.at(-1)?.impact).toBe("high");
  });
});

describe("settings rules", () => {
  const prefs = (p: Partial<Prefs>): Prefs => ({ ...DEFAULT_PREFS, ...p });

  it("filters by impact and topic", () => {
    expect(wantsPost(undefined, "low", [])).toBe(true);
    expect(wantsPost(prefs({ impact: "medium" }), "medium", [])).toBe(true);
    expect(wantsPost(prefs({ impact: "medium" }), "low", [])).toBe(false);
    expect(wantsPost(prefs({ impact: "medium" }), null, [])).toBe(false);
    expect(wantsPost(prefs({ impact: "high" }), "medium", [])).toBe(false);
    expect(wantsPost(prefs({ topics: ["oil", "crypto"] }), "low", ["crypto"])).toBe(true);
    expect(wantsPost(prefs({ topics: ["oil"] }), "high", ["tariffs"])).toBe(false);
    expect(wantsPost(prefs({ quiet: true }), null, [])).toBe(true);
  });

  it("knows Israel's quiet hours, summer and winter", () => {
    expect(inQuietHours(Date.UTC(2027, 0, 15, 21, 0))).toBe(true); // 23:00 winter
    expect(inQuietHours(Date.UTC(2027, 0, 15, 20, 59))).toBe(false); // 22:59
    expect(inQuietHours(Date.UTC(2027, 0, 15, 4, 59))).toBe(true); // 06:59
    expect(inQuietHours(Date.UTC(2027, 0, 15, 5, 0))).toBe(false); // 07:00
    expect(inQuietHours(Date.UTC(2027, 6, 15, 20, 0))).toBe(true); // 23:00 summer (UTC+3)
    expect(inQuietHours(Date.UTC(2027, 6, 15, 4, 0))).toBe(false); // 07:00 summer
  });

  it("applies button presses and rejects anything else", () => {
    expect(applySetting(DEFAULT_PREFS, "s:i:medium")?.impact).toBe("medium");
    const two = applySetting(applySetting(DEFAULT_PREFS, "s:t:oil") as Prefs, "s:t:tariffs");
    expect(two?.topics).toEqual(["tariffs", "oil"]); // display order
    expect(applySetting(two as Prefs, "s:t:oil")?.topics).toEqual(["tariffs"]);
    expect(applySetting(two as Prefs, "s:t:*")?.topics).toEqual([]);
    expect(applySetting(DEFAULT_PREFS, "s:q")?.quiet).toBe(true);
    for (const bad of ["s:i:max", "s:t:other", "s:t:bogus", "s:q:1", "x:i:all", ""]) {
      expect(applySetting(DEFAULT_PREFS, bad)).toBeNull();
    }
  });

  it("stores only what differs from the defaults, and reads bad data as defaults", () => {
    expect(storePrefs(DEFAULT_PREFS)).toBeUndefined();
    const p = prefs({ impact: "high", topics: ["china"], quiet: true });
    expect(storePrefs(p)).toEqual({ i: "high", t: ["china"], q: true });
    expect(parsePrefs(storePrefs(p))).toEqual(p);
    expect(parsePrefs({ i: "max", t: ["bogus", "oil"], q: "yes" })).toEqual(prefs({ topics: ["oil"] }));
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
  });

  it("marks the chosen options on the buttons", () => {
    const rows = settingsKeyboard(prefs({ impact: "high", topics: ["oil"], quiet: true })).inline_keyboard;
    const labels = rows.flat().map((b) => b.text);
    expect(labels).toContain("✅ 🔴 רק גבוהה");
    expect(labels).toContain("✅ #נפט_ואנרגיה");
    expect(labels).toContain("כל הנושאים");
    expect(labels).toContain("🌙 שעות שקטות: פועל ✅");
    expect(rows.flat().every((b) => new TextEncoder().encode(b.callback_data).length <= 64)).toBe(true);
  });
});
