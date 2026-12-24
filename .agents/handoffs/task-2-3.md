# Task 2.3 — Fix Upgrade Approval Gate & Transcribe-First Voice in `messageHandler.js`

## Changed file
- `src/handlers/messageHandler.js`

## Summary
1. **Self-Upgrade approval/rejection gate**
   - Now requires `isDM === true` (owner DM only); public guild channels can no longer approve/reject upgrades with text.
   - Removed all bare conversational approvals/rejections (`yes`, `yep`, `yeah`, `sure`, `sige`, `go ahead`, `do it`, `proceed`, `no`, `nope`, `cancel`, `wag`, etc.).
   - Matches only explicit proposal IDs: `approve|apply|reject|discard upg_<id>` and explicit bulk phrases: `approve all pending upgrades` / `reject all pending upgrades`.

2. **Transcribe-first voice notes**
   - After `extractMultimodalAttachments()`, audio attachments (`audio/*`) are detected and transcribed first via Groq Whisper (`whisper-large-v3-turbo`) using `llmManager.transcribeAudio` when available, otherwise `llmManager.getProvider('groq').transcribeAudio`.
   - Base64 audio data is decoded back to a `Buffer` before transcription.
   - Audio blobs are stripped from `multimodalAttachments` after the transcription attempt so they are not sent to unpaid Gemini.
   - Transcript is appended to / replaces `effectiveQuery` and mirrored into `userQuery`, so it is used by `getToolsForQuery()` and persisted via `memoryManager.recordTurn(...)`.
   - Failed/empty transcription logs a warning and, when no text/other attachments exist, returns a graceful fallback reply instead of crashing.

3. **Trust context & sensitivity**
   - Imported `createTrustContext` from `../core/trustContext`.
   - Creates a fresh per-turn `trustContext` with `principal: isOwner ? 'owner' : 'member'`, `origin: isDM ? 'discord_dm' : 'discord_guild'`, `isDM`, `isOwner`.
   - Passes `sensitivity: isDM ? 'private' : 'public'` and `trustContext` into `chatWithAgent()`, both `executeTool()` callbacks, and `chat()` calls (including auto-continuations).

## Verification
- Manual review of edited regions completed.
- `node --check src/handlers/messageHandler.js` could not be executed because this agent session has no shell/terminal tool available.
