# Task 4.1: Wire services, boot hygiene and dead-man's switch

Only `src/bot.js` changed, plus this file.

## Done
- Constructor creates `DailyStore` (and seeds default routines), `NotifyService`, `UnansweredService` and `DailyBriefService`.
- `PcBridgeServer` gets `onCapture`, handled by `_handleCapture` (`unanswered`, `commitment`, `routine_done`).
- The four services are passed to `CommandHandler` and `MessageHandler`.
- `messageCreate` calls `unansweredService.onDiscordMessage` before the queue.
- `ClientReady` clears stale maintenance state, starts both schedulers and the optional dead-man ping.
- `stop()` stops both schedulers and the ping timer, then closes `dailyStore` after the PC bridge.

## Decisions
- `maintenance_state.json` is rewritten as inactive only if `active === true`, its PID differs from this process and that PID no longer exists. In-process maintenance mode (`config.runtime`) does not use this file.
- The dead-man URL is never logged, since it may embed a token.

## Verification
- `node --check src/bot.js`: passed.
- Offline `:memory:` test of `UnansweredService.tick` with a fake Discord client (see issue 1).
- Not run: the live bot, and no runtime test of the `bot.js` wiring.

## Open issues (outside `src/bot.js`, not fixed)
1. **Fix before running the bot: nudges repeat every 60 s.** `getDueUnanswered` keeps returning a reminded item because `nudge_at` never advances, and the dedupe key includes `reminded_count`. The test gave 5 DMs in 5 one-minute ticks. Fix belongs in `src/core/dailyStore.js` or `src/services/unansweredService.js`.
2. From code reading: `tick` also increments `reminded_count` when `notifyOwner` returns `sent: false` (e.g. standby).
3. `lifecycle.scheduleShutdown` / `scheduleRestart` bypass `stop()`, so they don't stop the new services or close `dailyStore`. Process exit ends the timers.
4. If a capture isn't stored (`rec` is null), `pcBridgeServer` still answers `ok: true` with a random ID. `routine_done` also reports success for an unknown `routineId`.
