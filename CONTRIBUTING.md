# Contributing

Thanks for helping improve Truth Social Hebrew Alerts. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug or asking for a feature

Open an [issue](https://github.com/aviniazov7/truth-social-hebrew-alerts/issues/new/choose) and pick the matching template. For a wrong or awkward translation, include the link to the original post and the Hebrew text you received.

Never paste a bot token, API key, webhook secret or chat ID into an issue. For security problems, follow [SECURITY.md](SECURITY.md) instead.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Install and check that everything passes before you start:

   ```bash
   npm ci
   npm test
   ```

3. Make your change, with tests for any new behavior. Tests run on the Workers runtime and never call the network: pass a fake `fetch` the way the existing suites do.
4. Before you push, run the same checks as CI:

   ```bash
   npm run lint
   npm run coverage        # fails below 85% line coverage
   npm run secrets:check
   ```

5. Open a pull request against `main` and fill in the template. Keep each pull request to one change.

## Style

- TypeScript, formatted with Biome (`npm run format`).
- Logs must never contain tokens, keys or raw chat IDs. The tests check this.
- User-facing bot text is in Hebrew. Code, comments and docs are in English.

## Running it yourself

See [Self-hosting](README.md#self-hosting) in the README. Use `DRY_RUN = "true"` while you test, so only your admin chat receives messages.
