# Task 4.2 — Commands, Interactive Buttons, Zero-LLM File Picker & Agent Tools

## Status
Implemented.

## Files Changed
- `src/handlers/commandHandler.js`
- `src/services/llm/toolDefinitions.js`

## Summary
### `src/handlers/commandHandler.js`
- Constructor now accepts `dailyStore`, `notifyService`, `unansweredService`, and `dailyBriefService`, and initializes `_recentFileTokens` (`Map`) for 15-minute zero-LLM file picker tokens.
- Added owner prefix commands in `handle(message)`:
  - `!brief` / `!daily` — builds and replies with `dailyBriefService.buildBriefPayload(Date.now())`.
  - `!routines` / `!ojt` / `!games` — lists routines with pending/completed/disabled/snoozed status, streak, PHT reset time, and `Done: <name>` / `Snooze 2h` buttons.
  - `!done <id>` — completes a routine and confirms the streak.
  - `!routine <add|toggle|delete>` — minimal routine CRUD (`add <id> <name> | <category> | <HH:MM> | <days>`).
  - `!vip <list|add|remove>` — list/add Discord mentions/IDs/names or Messenger contacts with optional nudge delay, and remove contacts.
  - `!unanswered` — lists pending unanswered VIP messages with per-item nudge buttons from `unansweredService.buildNudgeComponents`.
  - `!files [query]` — DM-only zero-LLM Vault File Picker using `workspaceService.findFilesByName` / recent vault scan, storing 15-minute tokens and attaching `zen_file_send:<token>` buttons.
- Added button handlers in `handleButtonInteraction` (routed from `handleInteraction`):
  - `zen_routine_done:<id>` — completes routine, replies with streak, records feedback via `notifyService?.recordFeedback`.
  - `zen_routine_snooze:<id>` — snoozes routine 2 hours.
  - `zen_unanswered_done:<id>` — marks unanswered item `replied`.
  - `zen_unanswered_snooze:<id>` — snoozes unanswered item 1 hour.
  - `zen_unanswered_dismiss:<id>` — marks unanswered item `dismissed`.
  - `zen_brief_refresh` — rebuilds brief and updates interaction (fallback reply).
  - `zen_file_send:<token>` — verifies owner + `verifyFileAccess` with `isDM`, validates token/expiry/file size, sends attachment to owner DM via `AttachmentBuilder`, and confirms.

### `src/services/llm/toolDefinitions.js`
- Added 5 compact owner tools to `toolSpecs`:
  - `manage_daily_routine`
  - `manage_vip_contact`
  - `manage_unanswered`
  - `add_commitment`
  - `get_daily_brief`
- Added `TOOL_CATEGORIES.daily`.
- Added keyword triggers in `inferToolNamesForQuery` for `ojt`, `ojtracker`, `mcoc`, `genshin`, `silver palace`, `daily`, `routine`, `brief`, `vip`, `messenger`, `unanswered`, `replied`, and `commitment`.
- Extended `executeTool(name, args, ctx)` to accept `dailyStore`, `unansweredService`, and `dailyBriefService`, with null-safe errors and full handlers for all 5 tools.
- Added owner-only protection via `OWNER_ONLY_TOOLS` (checked with existing owner auth, respecting `trustContext` check).

## Commands Run
- `node --check src/handlers/commandHandler.js`
- `node --check src/services/llm/toolDefinitions.js`

## Verification
_Pending syntax check result._
