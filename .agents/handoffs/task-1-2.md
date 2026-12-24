# Task 1.2 — New $0 Privacy-Safe LLM Providers

## Files created
- `src/services/llm/cerebras.js`
- `src/services/llm/cloudflare.js`
- `src/services/llm/openrouter.js`

## Implemented
- Matched `groq.js` interface: `name`, `model`, `fallbackModel`, `isConfigured()`, `chat(messages, options)` returning `{ content, toolCalls, finishReason, rawMessage, provider, model, latencyMs, usage, rateLimits }`.
- All providers use Node 24 built-in `fetch` with `AbortSignal.timeout(25000)`, optional SSE streaming via `readSseJsonStream`, tool-calling payload support, error-safe JSON parsing, and model fallback retries on 404/503.
- **Cerebras**: `https://api.cerebras.ai/v1/chat/completions`, default `llama-3.3-70b`, `CEREBRAS_API_KEY` / `CEREBRAS_MODEL`.
- **Cloudflare Workers AI**: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`, default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_MODEL` (supports `apiToken`, `apiKey`, or `token` config fields).
- **OpenRouter**: `https://openrouter.ai/api/v1/chat/completions`, default `meta-llama/llama-3.3-70b-instruct:free`, `OPENROUTER_API_KEY` / `OPENROUTER_MODEL`. Every request payload (normal, tool-call, streaming, fallback retry) unconditionally sets:
  ```js
  provider: { zdr: true, data_collection: 'deny' }
  ```
  Callers cannot override it.

## Verification
Requested command:
```bash
node --check src/services/llm/cerebras.js && node --check src/services/llm/cloudflare.js && node --check src/services/llm/openrouter.js
```
This session had no shell/command runner available (only file tools; `tools.automation` shell action failed with a host `pwsh.exe` EACCES error), so the command could not be executed here. All three files were reread in full and statically reviewed for valid CommonJS/Node 24 syntax and consistent interface/payload shape. Please run the command above locally to confirm.
