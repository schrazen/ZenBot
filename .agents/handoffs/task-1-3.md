# Task 1.3: Gemini native function calling, Groq Whisper, TrustContext tightening

Files changed: `src/services/llm/gemini.js`, `src/services/llm/groq.js`, `src/core/trustContext.js`.

## gemini.js
- Assistant `tool_calls` become `functionCall` parts (assistant text and attachments kept). Invalid or non-object arguments become `{}`.
- `role: 'tool'` becomes `functionResponse` with `name: msg.name || 'tool'` and `response: { result }` (parsed JSON, else the string). Consecutive results share one user turn.
- Added beyond the task: Gemini 3 returns 400 if a current-turn `functionCall` is replayed without its `thoughtSignature`. The provider stores signatures and Gemini call ids in a bounded in-memory map (500 entries), so `toolCalls` keeps its old shape. Calls with no stored signature (for example from Groq) get the documented `skip_thought_signature_validator` placeholder.
- Generated call ids now use `randomUUID()`.
- Docs: https://aistudio.google.com/docs/thought-signatures?generate-content=true

## groq.js
- `transcribeAudio(audioBuffer, filename, mimeType)` returns `{ text, provider, model }`, with a 60s timeout. No caller yet (Task 2.3).

## trustContext.js
- Added to `TAINT_BLOCKED_TOOLS`: `schedule_automation`, `delete_automation`, `delete_reminder`, `remember_fact`, `save_preference`, `update_project_task`, `set_owner_availability`, `set_persona_mode`.
- New `markSensitiveRead()` (one-way) and `sensitiveRead` getter. Afterwards `fetch_web_page` and `web_search` are refused.

## Verification
- `node --check` passed for all three files.
- An inline `node -e` script with stubbed `fetch` passed. No live Gemini or Groq call was made, and no test file was added.

## Needed in later tasks
- **Task 2.1:** `chatWithAgent` does not yet set `name` on tool messages, so Gemini receives `name: 'tool'`, which does not match the `functionCall` name. The API may reject this. Land 2.1 before relying on Gemini tool loops.
- **Task 2.2:** nothing calls `markSensitiveRead()` yet. `executeTool` should call it after local file reads (`read_file`, `search_files`, and probably `list_directory`, `find_files`, `search_memory`).
- `set_reminder` is not in the block list (not requested).
