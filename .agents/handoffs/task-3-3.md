# Task 3.3 — Unanswered VIP Service & Daily Brief Service

## Changed files
- `src/services/unansweredService.js` (new)
- `src/services/dailyBriefService.js` (new)

## Summary

### `UnansweredService({ config, dailyStore, notifyService, ownerAvailability, client })`
- **`onDiscordMessage(message)`** (zero-LLM):
  - Ignores bot authors and messages missing author/channel.
  - If author is owner (`ownerAvailability.isOwner(id)` or matches `config.security.ownerId`), calls `dailyStore.markChannelReplied(channelId)` and returns `{ action: 'replied' }`.
  - Looks up VIP via `dailyStore.findVipContactByDiscord({ userId, username, channelId })`.
  - Records via `dailyStore.recordUnanswered(...)` when matched AND (DM, mentions owner, replies to owner, or `vip.channel_id === channel.id`). Reply-to-owner detection checks local mentions/cache first, then fetches the referenced message if needed. Uses `vip.nudge_delay_mins` (default 45m) for `nudgeAt`.
  - Returns `{ action: 'recorded', record, vip }` (or `ignored`/`error`).
- **`recordExternalUnanswered({ app, sender, snippet, nudgeDelayMins, nowMs })`**:
  - Optionally matches VIP by name via `dailyStore.findVipContactByName(app, sender)` (with `'messenger'` fallback); uses VIP delay if found, otherwise caller-supplied delay (default 45m).
  - Records external unanswered via `dailyStore.recordUnanswered(...)` with `source: app` and returns the created record.
- **`buildNudgeComponents(item)`**:
  - Returns an `ActionRowBuilder` with `Quick Reply` (`zen_reply_modal:<channel_id>`, Primary, Discord items only), `Already Replied` (`zen_unanswered_done:<id>`, Success), `Snooze 1h` (`zen_unanswered_snooze:<id>`, Secondary), and `Dismiss` (`zen_unanswered_dismiss:<id>`, Danger).
- **`tick(nowMs)`**:
  - Fetches `dailyStore.getDueUnanswered(nowMs)`; builds an embed + button row per item and calls `notifyService.notifyOwner({ dedupeKey: 'unanswered:<id>:r<reminded_count>', category: 'unanswered', targetId, embeds, components, priority: 'normal', nowMs })`, then `dailyStore.markUnansweredReminded(id, nowMs)`.
  - Guards against overlapping ticks; returns `{ checked, sent }`.
- **`start(intervalMs = 60000)` / `stop()`**: unref'd interval timer.

### `DailyBriefService({ config, dailyStore, notifyService, reminderService, ownerAvailability, client })`
- **`fetchPasigWeather(nowMs)`**:
  - Zero-LLM fetch to the specified Open-Meteo Pasig URL with an 8s abort timeout.
  - Extracts `tempC`, `currentPrecipMm`, `maxRainProb6h` (current hour + next 6 hourly values), and a compact `summary`.
  - Persists snapshot via `dailyStore.updateSensorState('open_meteo_pasig', ...)`.
  - On failure, degrades gracefully using the last `getSensorState('open_meteo_pasig')` snapshot (if any) and returns `{ ok: false, tempC, currentPrecipMm, maxRainProb6h, summary }` without throwing.
- **`buildBriefPayload(nowMs, { title })`**:
  - Aggregates: (1) pending unanswered VIP messages from `getPendingUnanswered(nowMs)`, (2) pending routines/dailies from `getPendingRoutinesForNow(nowMs)` with streak display, (3) open commitments from `listOpenCommitments()` plus reminders from `reminderService.listReminders(ownerId)` when available, (4) Pasig weather summary.
  - Attaches compact button row: up to 3 `Done: <name>` routine buttons (`zen_routine_done:<id>`) + `Refresh` (`zen_brief_refresh`).
  - Returns `{ embeds: [embed], components: [row] }`.
- **`sendBrief({ trigger, dedupeKey, nowMs })`**:
  - Builds payload (title varies for `return` vs regular/morning) and sends once through `notifyService.notifyOwner({ dedupeKey, category: 'daily_brief', targetId: trigger, embeds, components, priority: 'normal', nowMs })`.
- **`tick(nowMs)`**:
  - Uses `Intl.DateTimeFormat` in `config.ownerTimezone || 'Asia/Manila'` for local date/hour.
  - Morning brief during the local 08:00 hour, deduped per local date via `brief:morning:<YYYY-MM-DD>`.
  - Tracks `_wasAwaySince` when `ownerAvailability.hardwareState.idleMs >= 90m`; when active input resumes (`idleMs < 120000`), sends one "While You Were Out" brief (if away >= 90m) deduped per 4-hour local bucket via `brief:return:<date>:<bucket>`.
  - Prevents overlapping ticks and catches all errors.
- **`start(intervalMs = 60000)` / `stop()`**: unref'd interval timer.

## Verification
- Files manually reviewed for syntax/balanced blocks.
- `node --check src/services/unansweredService.js && node --check src/services/dailyBriefService.js` could not be executed because this agent session has no shell/terminal execution tool available.
- No other files were modified; `.agents/PLAN.md` and `.agents/HANDOFF.md` untouched.
