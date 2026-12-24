# Task 1.4 — Config, Deployment TZ & Exit Logging

## Status
Complete (static review performed; no shell available to run `node --check`).

## Files changed
- `src/config.js`
  - Added top-level `ownerTimezone` (`process.env.OWNER_TIMEZONE || 'Asia/Manila'`).
  - Extended `llm` with `cerebras`, `cloudflare`, `openrouter`, and `gemini.paidBilling` (`process.env.GEMINI_PAID_BILLING === 'true'`).
  - Added `monitoring.deadmanPingUrl` and `monitoring.deadmanIntervalMs` (default `300000`).
  - Added `capture.tokens` parser for `CAPTURE_API_TOKENS` / `CAPTURE_API_TOKEN`: comma/semicolon/newline separated entries, `deviceName:token` or bare token, tokens shorter than 24 chars dropped.
- `Dockerfile`
  - Added `ENV TZ=Asia/Manila`.
- `deploy/zenbot.service`
  - Added `Environment=TZ=Asia/Manila`.
- `index.js`
  - Added lifecycle logging for `SIGINT`, `SIGTERM` (with duplicate-signal guard and error handling around `bot.stop()`), `beforeExit`, and `exit`.

## Verification
- `node --check src/config.js` / `node --check index.js` could not be executed because this session exposes no shell/command-execution tool.
- Both files were manually reviewed after editing; braces, parentheses, template literals, and event-handler blocks are balanced.

## Notes
- No other files were modified. `.agents/PLAN.md` and `.agents/HANDOFF.md` were not edited.
