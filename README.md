# Truth Social Hebrew Alerts

[![Tests](https://github.com/aviniazov7/truth-social-hebrew-alerts/actions/workflows/tests.yml/badge.svg)](https://github.com/aviniazov7/truth-social-hebrew-alerts/actions/workflows/tests.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/aviniazov7/truth-social-hebrew-alerts/badges/coverage.json)](https://github.com/aviniazov7/truth-social-hebrew-alerts/actions/workflows/tests.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Donald Trump's Truth Social posts, translated into Hebrew and tagged by likely market impact, delivered to Telegram within minutes of publication.

- **Use the bot:** open [t.me/TrumpHebrewBot](https://t.me/TrumpHebrewBot) and press **Start**. Free, no sign-up.
- **Run your own copy:** deploy it to your own Cloudflare account on the free plan. See [Self-hosting](#self-hosting).

## Contents

- [Using the bot](#using-the-bot)
- [Features](#features)
- [Self-hosting](#self-hosting)
- [Architecture](#architecture)
- [Key engineering decisions](#key-engineering-decisions)
- [Development](#development)
- [Contributing](#contributing)
- [Disclaimer](#disclaimer)
- [License](#license)

## Using the bot

1. Open [t.me/TrumpHebrewBot](https://t.me/TrumpHebrewBot) in Telegram.
2. Press **Start**. New posts arrive automatically from then on.

| Command | What it does |
|---|---|
| `/start` | Subscribe this chat |
| `/last` | Show the last 3 posts (that match your settings) |
| `/settings` | Choose which posts to get: all, 🟠 and up, or 🔴 only; only some topics; and quiet hours (23:00-07:00 Israel time, no sound) |
| `/stop` | Unsubscribe this chat |
| `/trumphere` | In a group with topics, send posts to the topic where you sent the command |

The bot also works in groups and channels: add it, then send `/start`. To stop, send `/stop` or remove the bot.

If you run your own copy, send `/stats` to the bot in a private chat from the `ADMIN_CHAT_ID` account. It replies with subscriber counts (private chats, groups, channels), joins and leaves over 24 hours, 7 days and 30 days, posts and deliveries, impact and translation breakdowns, and system health. Anyone else who sends `/stats` gets no reply.

Each message starts with an impact line and Hebrew topic tags (tariffs, the Fed, oil and energy, geopolitics, crypto, China, stocks). A 🟠 or 🔴 post also gets the markets it may move (`#XAUUSD` gold, `#BTC`, `#DXY` the dollar, `#WTI` oil, `#SPX` US stocks) and one Hebrew sentence on why. Then come the original text, the Hebrew translation, and a link to the post. Under each post, a 📤 button opens Telegram's share sheet with a link to the public channel (`CHANNEL_URL`) or to the bot (`BOT_USERNAME`). High-impact posts are sent first.

```
🔴 השפעה גבוהה על השווקים · #מכסים #סין
💹 #SPX #DXY
💡 מכסים חדשים על סין עלולים להכביד על המניות ולחזק את הדולר
```

The market line is information, not trading advice.

<table>
  <tr>
    <td><img src="docs/images/screenshot-market-impact.jpg" alt="Telegram message tagged medium market impact, with oil and geopolitics hashtags" width="300"></td>
    <td><img src="docs/images/screenshot-translation.jpg" alt="Telegram message with the English post and its Hebrew translation" width="300"></td>
  </tr>
</table>

## Features

- **Fast:** checks for new posts every 15 minutes and sends each one once to every subscriber.
- **Market impact tags:** each post is labeled low, medium or high impact, with topic hashtags.
- **Reliable translation:** Gemini first, with automatic fallback to Workers AI. If every translator fails, the post still goes out in English.
- **No duplicates:** delivery is idempotent, even when two runs overlap or a run stops halfway.
- **Free to run:** fits inside the free plans of Cloudflare Workers and the Gemini API.
- **Private by design:** no tokens, API keys or raw chat IDs in the logs, and secrets are stored only in Cloudflare.
- **Admin alerts:** the operator gets a Telegram alert when the source is down, runs stop, or translation quota runs out.

## Self-hosting

You need [Node.js 22+](https://nodejs.org/), a free [Cloudflare account](https://dash.cloudflare.com/sign-up), a bot token from [@BotFather](https://t.me/BotFather), and a free [Gemini API key](https://aistudio.google.com/apikey). Your numeric Telegram chat ID (for admin alerts) is available from [@userinfobot](https://t.me/userinfobot).

**1. Get the code**

```bash
git clone https://github.com/aviniazov7/truth-social-hebrew-alerts.git
cd truth-social-hebrew-alerts
npm ci
npx wrangler login
```

**2. Create the storage** and copy the printed `id` into `wrangler.toml` under `[[kv_namespaces]]`:

```bash
npx wrangler kv namespace create STATE
```

**3. Start in dry-run mode.** In `wrangler.toml`, set `DRY_RUN = "true"`. Posts then go only to your admin chat, as previews. You can also change `name` to choose your Worker's URL. Set `WORKER_URL` to that URL: `https://<name>.<your-subdomain>.workers.dev`.

**4. Deploy and add the secrets.** Each `secret put` asks for the value, so nothing is saved in your shell history:

```bash
npx wrangler deploy
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ADMIN_CHAT_ID
```

**5. Telegram connects itself.** On its next run (within 15 minutes), the Worker points the Telegram webhook at `WORKER_URL`, publishes the command menu, and sends you "הבוט מחובר לטלגרם". It checks again every hour, so a renamed Worker reconnects on its own once you update `WORKER_URL`. If another program using the same bot token replaced or deleted the webhook, you get a ⚠️ message saying what Telegram had, at most once a day per cause.

To connect right away instead, or to use your own `TELEGRAM_WEBHOOK_SECRET`, run the script with the Worker URL that `wrangler deploy` printed:

```bash
read -rs TELEGRAM_BOT_TOKEN && export TELEGRAM_BOT_TOKEN
read -rs TELEGRAM_WEBHOOK_SECRET && export TELEGRAM_WEBHOOK_SECRET
export WORKER_URL=https://<your-worker>.<your-subdomain>.workers.dev
npm run webhook:set
npm run webhook:info                              # expect last_error: null
```

**6. Go live.** Watch the dry run with `npx wrangler tail` for a day. When the previews look right, set `DRY_RUN = "false"` and run `npx wrangler deploy` again.

All settings are in [docs/configuration.md](docs/configuration.md). Monitoring, rollback and automatic deploys from GitHub are in [docs/operations.md](docs/operations.md).

## Architecture

```mermaid
flowchart LR
  rss["Truth Social RSS"] --> cron["Cloudflare Worker cron every 15 min"]
  cron --> gemini["Gemini primary"]
  gemini -->|Hebrew| tg["Telegram broadcast"]
  gemini -->|both models fail| ai["Workers AI fallback"]
  ai --> tg
  cron --- state["KV / Durable Object state"]
  user["Telegram user"] -->|/start /stop| webhook["Webhook"]
  webhook --- state
```

Truth Social's own API and RSS answer 403, so the Worker reads the trumpstruth.org feed (cache-busted) and merges the newest posts from the CNN archive. Gemini is primary: `gemini-3.8-flash`, then `gemini-3.5-flash-lite` when that model fails or its free daily quota is used up. Workers AI (`@cf/zai-org/glm-4.7-flash`) translates only after both Gemini models fail. Subscribers, the cursor, and cached translations live in Workers KV. A Durable Object holds the run lease and per-chat send claims, because KV is eventually consistent and a cron can start twice.

## Key engineering decisions

**Translation fallback chain.** One Gemini call returns Hebrew plus schema-checked topics and impact. The primary model is `gemini-3.8-flash`; `gemini-3.5-flash-lite` runs only when that call fails or the free daily quota is used up. If a translation contains Arabic script, the same model is asked once more with stricter instructions, then the fallback model. Arabic words that remain are replaced or removed. Keyless translators (Google, Lingva, MyMemory) are blocked from Cloudflare's network, so they are not in the chain. When both Gemini models fail (a daily quota error, any other error, or an answer that is still English) the Worker makes one Workers AI call with reasoning off and a capped completion, which keeps the fallback inside the free plan's 10,000 neurons per day. Keyword rules still set the topics. Tariffs, the Fed, oil and energy, and geopolitics are never tagged below medium, including when Gemini is down. Only Gemini can mark a post high impact. If Workers AI also fails to return Hebrew, the post goes out in English with a notice.

**429 and quota handling.** A per-minute Gemini 429 is waited out, and only inside the run's time budget. A per-day 429 is stored in KV until midnight Pacific, and that model is not called again. If every Gemini model is out of daily quota, the same run uses Workers AI instead of waiting. With Workers AI disabled, the post goes out in English immediately and the admin gets one quota alert. Telegram 429s wait `retry_after` for up to 10 seconds; a longer wait resumes on the next cron and is never treated as delivered. Timeouts and 5xx responses are recorded as uncertain and are not resent, because the message may already have arrived.

**Idempotent, resumable broadcast.** Each chat is claimed in the Durable Object before the send. A chat with any claim never receives that post again, including a claim from an overlapping run. If the claim cannot be written, nothing is sent. KV mirrors the claim; if that mirror fails, the claim still stands, so delivery is at most once. A run that stops mid-broadcast resumes from the claim log, and the cached analysis is reused so the text matches. Any KV write failure stops further sends until writes work again.

**Skipping content-less reposts and caption-less videos.** A boost whose only text is `RT @user` or `Reposted <name>`, or a wordless re-post of a status already in the window, is not translated or broadcast. A single image or video with no caption is skipped. Two or more caption-less posts that are ready in the same run become one digest of links, and that set is fixed before the send so a retry cannot deliver them again.

**PII-safe logs.** Logs never contain the bot token, API keys, or raw chat IDs. A chat id is logged as `chat#` plus ten hex characters of an HMAC keyed by the bot token. Token-shaped strings are scrubbed. The Gemini key travels in a request header. Tests fail if a secret or a raw chat id reaches a log line. The webhook path is a hash of the secret, and Telegram's secret header is compared in constant time. A bad request looks like any other 404.

**Time and subrequest budgets.** The free plan allows 50 subrequests per invocation. Each run stops starting new work after 45 subrequests and 90 seconds. Whatever is left continues on the next run. Admin alerts ignore the time budget and still respect the subrequest cap. Each Gemini call is capped at 12 seconds, with 8 seconds kept back for sending.

## Development

```bash
npm ci
npm test                         # 297 tests on the Workers runtime, no network
npm run coverage                 # fails below 85% line coverage
npm run lint                     # Biome and tsc
cp .dev.vars.example .dev.vars   # placeholders only, then fill in your own values
npm run dev                      # trigger a run: curl "http://localhost:8787/__scheduled"
```

Coverage on 19/12/2026: 93.37% lines, 94.67% functions, 90.58% statements, 82.16% branches. The [tests workflow](.github/workflows/tests.yml) also scans for secrets and dry-runs the bundle on every push. Outbound calls in tests go through an injected `fetch`.

| | |
|---|---|
| Runtime | Cloudflare Workers, Cron Trigger `*/15 * * * *`, Workers AI |
| Language | TypeScript 5.9 |
| State | Workers KV and a SQLite-backed Durable Object (`Coordinator`) |
| Translation | Gemini API, with a Workers AI fallback |
| Delivery | Telegram Bot API |
| Tests | Vitest 4 on the Workers runtime (`@cloudflare/vitest-plugin`) |
| Lint | Biome and `tsc` |
| Tooling | Wrangler 4, Node 22 in CI |

Project layout:

```
src/        Worker code: cron run, sources, translation, broadcast, webhook
test/       Vitest suites, one per module
scripts/    Webhook setup, state import/export, secret scan
docs/       Configuration and operations guides
```

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security issue privately, see [SECURITY.md](SECURITY.md).

## Disclaimer

This is an independent project. It is not affiliated with, endorsed by, or connected to Donald Trump, Truth Social, or Trump Media & Technology Group. Translations are machine-generated and may contain errors; the original text is always included. Market impact tags are automated estimates, not financial advice.

## License

[MIT](LICENSE) © Avraham Niazov
