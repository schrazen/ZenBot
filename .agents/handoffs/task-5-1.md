# Task 5.1: Security, Privacy & Daily JARVIS tests

## Changed
- `package.json`: added `"test": "node --test test/*.test.js"`.
- `test/security-and-privacy.test.js` (new, 18 tests).
- `test/daily-jarvis.test.js` (new, 10 tests).
- `src/` was not modified.

## `npm test` result (Node v24.14.0)

```
tests 28
pass 25
fail 0
cancelled 0
skipped 0
todo 3
duration_ms 4211
```

Exit is green, but the 3 `todo` tests **do fail their assertions**. Each is a real bug in `src/`, marked `todo` so the lead can decide. Node prints them under "failing tests" without counting them as failures. Remove the `todo` option once fixed.

## Bugs found in `src/` (not fixed)

1. **One failed Discord send silences a nudge for good.** `src/core/notifyService.js:42` records the `dedupeKey` before `user.send` (line 50). If the send throws, `reminded_count` stays the same, so every later tick builds the same key and gets `duplicate`. Any other caller of `notifyOwner` loses its message the same way. Suggested fix: delete the delivery row when the send fails.
2. **Button feedback is never recorded.** `src/handlers/commandHandler.js` calls `recordFeedback(interaction.message?.id || itemId, ...)` for routine done, replied and dismissed. `deliveries` is looked up by its own `id` or `dedupe_key` and never stores the Discord message id, so the update matches nothing. Snooze buttons do not call it at all.
3. **Capture due dates are dropped.** `src/bot.js:360` reads `payload.due`, but `sanitizeCapture` in `src/services/pcBridgeServer.js` only keeps the fields in `CAPTURE_FIELD_LIMITS` (line 16), which has no `due`. Captured commitments always have `due_at = null`.

## Seen while reading (no test)
- `src/services/llm/toolDefinitions.js` (the `write_file` and `edit_file` staging messages) tells the model to ask Lance to reply `"approve" (or "yes")`. The approval gate now rejects both; it needs `approve upg_...`. The `propose_self_upgrade` description and result message also say bare `"approve"` / `"reject"`.
- `src/services/pcBridgeServer.js:3` requires `ws`, which is not listed in `package.json` dependencies. It currently resolves through a transitive install.

## Test setup notes
- `src/config.js` is replaced in `require.cache`, so no env file is loaded. Provider env vars are deleted in the test process.
- No live LLM or Discord calls: `fetch` is faked, and only the loopback capture/bridge server is real.
- `ZENBOT_NO_FILE_LOG=1`, temp dirs and `:memory:` SQLite; a before/after listing of `data/` showed no change.
- The upgrade gate is tested through `MessageHandler.handle()` with stubbed services, not by copying its regex.
