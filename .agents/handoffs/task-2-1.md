# Task 2.1 Handoff

## Scope
Implemented Task 2.1 in `src/services/llm/index.js` only.

## Changes
- Registered `CerebrasProvider` (`cerebras`), `CloudflareProvider` (`cloudflare`), and `OpenRouterProvider` (`openrouter`) alongside `groq`, `gemini`, and `hermes`, using `config.llm.<name> || {}`.
- Imported `{ filterProvidersForSensitivity }` from `../../core/modelPolicy`.
- Updated `LLMManager.chat(messages, options = {})`:
  - Defaults `sensitivity` to `'private'`.
  - Computes eligible providers via `filterProvidersForSensitivity(Array.from(this.providers.values()), sensitivity, this.config)` and throws a clear error when none are eligible/configured, refusing to send private data to unpaid Gemini.
  - Selects the current provider when eligible + configured, otherwise the first configured eligible provider.
  - Multimodal attachments only route to Gemini when Gemini is eligible; otherwise throws a clear error explaining images/PDFs require paid Gemini billing or public sensitivity (and notes voice notes are transcribed via Groq Whisper first).
  - Groq >4500-token/cooldown pre-routing only targets another eligible configured provider (never unpaid Gemini for private prompts).
  - Failover only attempts other eligible, configured, healthy providers; on Groq rate-limit exhaustion for private data throws the required "All private $0 AI providers are currently rate-limited..." error.
- Updated `chatWithAgent`:
  - Passes `options.sensitivity` through on every step and final summary call.
  - Adds `name` (exact tool function name) to every pushed `role: 'tool'` message.
- Added `LLMManager.transcribeAudio(audioBuffer, filename, mimeType)` passthrough to Groq Whisper when Groq is configured.

## Verification
- `node --check src/services/llm/index.js`: not executed (no shell tool available in this environment); code reviewed manually for syntax.
- No other files changed (except this requested handoff summary).
