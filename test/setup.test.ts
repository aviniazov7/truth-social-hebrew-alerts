import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_UPDATES, ensureTelegramSetup } from "../src/setup";
import { openStore } from "../src/store";
import { handleWebhook, webhookPath, webhookSecret } from "../src/webhook";
import { type Call, json, TELEGRAM, testCtx } from "./helpers";

const WORKER = "https://bot.example.workers.dev";
const store = openStore(env);

beforeEach(async () => {
  for (const { name } of (await env.STATE.list()).keys) await env.STATE.delete(name);
  await env.COORDINATOR.getByName("cron").reset();
});

const method = (c: Call) => c.url.split("/").pop();
const body = (c: Call) => JSON.parse(c.body || "{}");

/** A fake Telegram whose webhook currently points at `current`. */
function telegram(current: string, fail = "") {
  return {
    [TELEGRAM]: (call: Call) => {
      const m = method(call);
      if (m === fail) return json({ ok: false, error_code: 400, description: "Bad Request" });
      if (m === "getWebhookInfo")
        return json({ ok: true, result: { url: current, allowed_updates: ALLOWED_UPDATES } });
      return json({ ok: true, result: m === "sendMessage" ? { message_id: 1 } : true });
    },
  };
}

describe("ensureTelegramSetup", () => {
  it("points the webhook here, publishes the menus and tells the admin", async () => {
    const ctx = testCtx(telegram("https://old.example.workers.dev/telegram/x"), { workerUrl: WORKER });
    await ensureTelegramSetup(ctx, store);
    expect(ctx.calls.map(method)).toEqual([
      "getWebhookInfo",
      "setWebhook",
      "setMyCommands",
      "setMyCommands",
      "setMyCommands",
      "sendMessage",
    ]);
    const secret = await webhookSecret(ctx.cfg);
    const set = body(ctx.calls[1] as Call);
    expect(set.url).toBe(`${WORKER}${await webhookPath(secret)}`);
    expect(set.secret_token).toBe(secret);
    expect(set.allowed_updates).toEqual(["message", "my_chat_member", "callback_query"]);
    const menus = ctx.calls.slice(2, 5).map(body);
    expect(menus.map((m) => m.scope)).toEqual([
      { type: "all_private_chats" },
      { type: "all_group_chats" },
      { type: "chat", chat_id: "999" },
    ]);
    expect(menus[0].commands.map((c: { command: string }) => c.command)).toEqual([
      "start",
      "last",
      "settings",
      "stop",
    ]);
    expect(menus[1].commands.map((c: { command: string }) => c.command)).toEqual([
      "start",
      "last",
      "settings",
      "trumphere",
      "stop",
    ]);
    expect(menus[2].commands.map((c: { command: string }) => c.command)).toEqual([
      "start",
      "last",
      "settings",
      "stop",
      "stats",
    ]);
    expect(body(ctx.calls[5] as Call).chat_id).toBe("999");
  });

  it("does nothing more until the recheck window passes", async () => {
    const first = testCtx(telegram(""), { workerUrl: WORKER });
    await ensureTelegramSetup(first, store);
    const second = testCtx(telegram(""), { workerUrl: WORKER });
    await ensureTelegramSetup(second, store);
    expect(second.calls).toEqual([]);
  });

  it("only refreshes the menus when the webhook already points here", async () => {
    const probe = testCtx({}, { workerUrl: WORKER });
    const url = `${WORKER}${await webhookPath(await webhookSecret(probe.cfg))}`;
    const ctx = testCtx(telegram(url), { workerUrl: WORKER });
    await ensureTelegramSetup(ctx, store);
    expect(ctx.calls.map(method)).toEqual([
      "getWebhookInfo",
      "setMyCommands",
      "setMyCommands",
      "setMyCommands",
    ]);
  });

  it("leaves the webhook alone when Telegram lists the same updates in another order", async () => {
    const probe = testCtx({}, { workerUrl: WORKER });
    const url = `${WORKER}${await webhookPath(await webhookSecret(probe.cfg))}`;
    const ctx = testCtx(
      {
        [TELEGRAM]: (call: Call) =>
          method(call) === "getWebhookInfo"
            ? json({ ok: true, result: { url, allowed_updates: [...ALLOWED_UPDATES].reverse() } })
            : json({ ok: true, result: true }),
      },
      { workerUrl: WORKER },
    );
    await ensureTelegramSetup(ctx, store);
    expect(ctx.calls.map(method)).not.toContain("setWebhook");
    expect(ctx.calls.map(method)).not.toContain("sendMessage");
  });

  it("re-registers quietly when only the update types changed", async () => {
    const probe = testCtx({}, { workerUrl: WORKER });
    const url = `${WORKER}${await webhookPath(await webhookSecret(probe.cfg))}`;
    const ctx = testCtx(
      {
        [TELEGRAM]: (call: Call) =>
          method(call) === "getWebhookInfo"
            ? json({ ok: true, result: { url, allowed_updates: ["message"] } })
            : json({ ok: true, result: true }),
      },
      { workerUrl: WORKER },
    );
    await ensureTelegramSetup(ctx, store);
    expect(ctx.calls.map(method)).toContain("setWebhook");
    expect(ctx.calls.map(method)).not.toContain("sendMessage");
  });

  it("tries again next run when Telegram refuses", async () => {
    const failing = testCtx(telegram("", "setMyCommands"), { workerUrl: WORKER });
    await ensureTelegramSetup(failing, store);
    expect(failing.calls.map(method)).not.toContain("sendMessage");
    const retry = testCtx(telegram(""), { workerUrl: WORKER });
    await ensureTelegramSetup(retry, store);
    expect(retry.calls.map(method)).toContain("setWebhook");
  });

  it("is off without WORKER_URL", async () => {
    const ctx = testCtx(telegram(""));
    await ensureTelegramSetup(ctx, store);
    expect(ctx.calls).toEqual([]);
  });

  it("never throws when Telegram is unreachable", async () => {
    const ctx = testCtx({}, { workerUrl: WORKER });
    await expect(ensureTelegramSetup(ctx, store)).resolves.toBeUndefined();
  });
});

describe("webhook secret", () => {
  it("uses TELEGRAM_WEBHOOK_SECRET when set, else derives one from the token", async () => {
    expect(await webhookSecret({ webhookSecret: "s".repeat(32), botToken: "t" })).toBe("s".repeat(32));
    const derived = await webhookSecret({ webhookSecret: "", botToken: "123:abc" });
    expect(derived).toMatch(/^[0-9a-f]{64}$/);
    expect(await webhookSecret({ webhookSecret: "short", botToken: "123:abc" })).toBe(derived);
    expect(await webhookSecret({ webhookSecret: "", botToken: "" })).toBe("");
  });

  it("accepts updates signed with the derived secret when no secret is configured", async () => {
    const noSecret = { ...env, TELEGRAM_WEBHOOK_SECRET: "" };
    const secret = await webhookSecret({ webhookSecret: "", botToken: env.TELEGRAM_BOT_TOKEN });
    const webhookUrlPath = await webhookPath(secret);
    const request = (header: string) =>
      new Request(`${WORKER}${webhookUrlPath}`, {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": header, "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      });
    expect(
      (await handleWebhook(request(secret), noSecret, { fetch: async () => json({ ok: true }) })).status,
    ).toBe(200);
    expect((await handleWebhook(request("wrong"), noSecret)).status).toBe(404);
  });
});
