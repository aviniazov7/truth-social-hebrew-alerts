/**
 * Cloudflare Worker entry point.
 *   scheduled()  every 15 minutes: fetch, translate, tag and deliver new posts
 *                and, with WORKER_URL set, keep the webhook and command
 *                menu connected (see setup.ts)
 *   fetch()      POST /telegram/<path>: Telegram webhook (see webhook.ts);
 *                everything else is 404
 */
import { runCron } from "./broadcast";
import { ensureTelegramSetup } from "./setup";
import { loadConfig } from "./config";
import type { Env } from "./env";
import { makeCtx } from "./runtime";
import { openStore } from "./store";
import { handleAdminGeminiErrors, handleWebhook } from "./webhook";
import { bindWorkersAi } from "./workers-ai";

export { Coordinator } from "./coordinator";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin/gemini-errors") {
      return handleAdminGeminiErrors(request, env);
    }
    if (url.pathname.startsWith("/telegram/")) {
      // Answer Telegram before the send. A slow sendMessage used to hold the
      // response, and a late or non-200 answer is what makes Telegram retry.
      return handleWebhook(request, env, { waitUntil: (promise) => ctx.waitUntil(promise) });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const cfg = loadConfig(env);
    if (!cfg.botToken) {
      console.error("TELEGRAM_BOT_TOKEN is not set — run `wrangler secret put TELEGRAM_BOT_TOKEN`");
      return;
    }
    const ctx = makeCtx(cfg, { ai: env.AI ? bindWorkersAi(env.AI) : undefined });
    ctx.log.info(`Run start${cfg.dryRun ? " [DRY RUN]" : ""}`);
    const store = openStore(env);
    // Before the run, so a run that fails still leaves /start working.
    await ensureTelegramSetup(ctx, store);
    const outcome = await runCron(ctx, store);
    // A duplicate dispatch should not be retried; the run that holds the lease is doing the work.
    if (outcome === "busy") controller.noRetry();
    ctx.log.info(`Run end — ${ctx.budget.subrequestsUsed} subrequest(s)`);
  },
} satisfies ExportedHandler<Env>;
