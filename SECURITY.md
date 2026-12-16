# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through [GitHub's private vulnerability reporting](https://github.com/aviniazov7/truth-social-hebrew-alerts/security/advisories/new). Include what you found, how to reproduce it, and what an attacker could do with it.

You can expect a first reply within 7 days. Once a fix is released, you will be credited in the advisory unless you prefer otherwise.

## Scope

In scope: the Worker code in this repository, including the Telegram webhook, its authentication, and how secrets and chat IDs are handled in logs and storage.

Out of scope: Telegram, Cloudflare, Google Gemini and the post sources themselves, and self-hosted deployments that changed the code or configuration.

## Supported versions

Only the latest commit on `main` is supported.
