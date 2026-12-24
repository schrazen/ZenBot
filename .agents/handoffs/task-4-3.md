# Task 4.3 Handoff — Quick-Capture, Env Templates & Setup Guide

## Status
Completed Task 4.3 (only allowed files modified; `.agents/PLAN.md` / `HANDOFF.md` untouched as instructed).

## Files changed
- `scripts/quick-capture.ps1` (new)
  - Optional params: `-Text`, `-Type` (`commitment|unanswered|routine_done`), `-Sender`, `-App`, `-RoutineId`, `-Endpoint`, `-Token`, `-FlushOnly`.
  - Zero-dependency dark WinForms dialog when no `-Text` and not `-FlushOnly` (type selector, note box, conditional sender/routine ID fields, Ctrl+Enter/Capture, Esc/Cancel).
  - Endpoint/token from args or env `CAPTURE_ENDPOINT` (default `http://127.0.0.1:3000/api/capture`) / `CAPTURE_API_TOKEN`; never reads `.env` files.
  - Sends JSON matching inbox-only `POST /api/capture` schema (field lengths capped to server limits; Bearer auth).
  - On network/HTTP failure appends compact JSON line to `data\capture-queue.jsonl` (relative to repo root).
  - Flushes queue before and after new captures; rewrites queue with only still-failed lines; drops unreadable lines; `-FlushOnly` drains queue and exits 1 if items remain.
- `.env.example`
  - Added commented `$0 Privacy Routing & Daily JARVIS` section with `OWNER_TIMEZONE`, `GEMINI_PAID_BILLING`, `CEREBRAS_*`, `CLOUDFLARE_*`, `OPENROUTER_*`, `DEADMAN_PING_URL`, `DEADMAN_INTERVAL_MS`, `CAPTURE_API_TOKENS`.
- `security.env.example`
  - Added optional `CAPTURE_API_TOKENS` section as a commented placeholder only.
- `docs/DAILY_JARVIS_SETUP.md` (new)
  - Concise $0 student guide covering Groq Free ZDR + Cerebras/Cloudflare/OpenRouter backups and unpaid-Gemini public-only policy; 24/7 Oracle/GCP Always Free VM + Tailscale PC Bridge + Healthchecks.io dead-man's switch; ban-proof Android MacroDroid/HTTP Shortcuts Messenger VIP alerts to `POST /api/capture`; Windows `Ctrl+Alt+Z` shortcut (explicitly not `Alt+Space`), offline queue, and starter `!routines`, `!vip`, `!brief`, `!files` commands.

## Commands run / verification
- No shell execution tool was available in this Code Mode session, so `powershell` parser/runtime checks could not be run offline.
- Manually checked PowerShell structure, quoting, closure capture, and parameter/field names against `src/services/pcBridgeServer.js` (`CAPTURE_FIELD_LIMITS`: text 500, sender 120, app 60, routineId 80; required fields per type; Bearer auth; `/api/capture`).
- Cross-checked all env variable names against `src/config.js` (`OWNER_TIMEZONE`, `GEMINI_PAID_BILLING`, `CEREBRAS_*`, `CLOUDFLARE_*`, `OPENROUTER_*`, `DEADMAN_PING_URL`, `DEADMAN_INTERVAL_MS`, `CAPTURE_API_TOKENS`).
- Did not read or touch `.env`, `zen.env`, or `security.env`.
