# Task 2.2 — TrustContext enforcement, automation and goal fixes

## Status
Complete. `node --check` passes for all three files. An offline smoke test (no Discord or LLM calls) covered schedule parsing, the trust block, `unlock_tools` withholding, taint / sensitive-read marking and the step assessment. No live bot, automation or goal run was done.

## Files changed
- `src/services/llm/toolDefinitions.js`
  - `executeTool` accepts `trustContext` and refuses disallowed tools with `Security Policy Block: ...`.
  - `unlock_tools` withholds taint-blocked tools when tainted and says so.
  - Untrusted-source tools taint and local read tools mark a sensitive read, on success or error.
- `src/services/automationService.js`
  - Background agent runs tainted, `isDM: false`, `sensitivity: 'private'`.
  - Offered tools exclude all taint-blocked tools and `unlock_tools`; `isOwner: false` leaves out file and code categories. Prompt no longer names `read_file`, `search_files`, `run_command` or `propose_self_upgrade`.
  - Daily schedules use `config.ownerTimezone` (default `Asia/Manila`), both in `parseSchedule` and in the next-run calculation in `tick()`. An invalid zone name falls back to Manila.
  - `getZonedDateParts` is exported as a property of the service class.
- `src/services/goalService.js`
  - Per-step `getToolsForQuery`, `geminiTools`, `sensitivity: 'private'`, fresh `trustContext` per attempt.
  - All tool calls errored: step and goal fail, with no retry (tools may have had side effects).
  - No tools ran on an action step, or a change awaits approval: step is `completed` with `verified: false` and a note; the completion message says it could not be verified.

## Behaviour to know about
- Scheduled automations can no longer read local files, post to Discord or schedule other automations.
- `set_reminder` and `react_discord_message` are not in `TAINT_BLOCKED_TOOLS`, so tainted runs can still use them. Consider adding them in `src/core/trustContext.js`.
- A goal step that uses the web cannot then write files in the same step, and a step that reads files cannot then use the web. A mixed step may need to be split by the planner.
- "Verified" only means at least one tool call did not error (or none was needed). It does not check the result itself.
- Stored daily automations keep their old `nextRun` until they next run.
- The staged-upgrade handling left in `_runAgentTask` is now unreachable.
- `src/services/llm/index.js` showed as modified during this session; this task did not edit it.
