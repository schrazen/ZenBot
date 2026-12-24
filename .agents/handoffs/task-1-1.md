# Task 1.1: Trust Context and Privacy Model Policy

Files added: `src/core/trustContext.js`, `src/core/modelPolicy.js`. Nothing is wired in yet (Tasks 2.1, 2.2).

## trustContext.js

Exports: `TrustContext`, `createTrustContext(options)`, `UNTRUSTED_SOURCE_TOOLS` (Set), `TAINT_BLOCKED_TOOLS` (Set).

- Options: `principal`, `origin`, `isDM`, `isOwner`, `tainted`, `taintReason`.
- `taint(reason)` is one-way (private field). Read state with `tainted` and `taintReasons`.
- `canUseTool(name)` returns `{ allowed, reason }` (`reason` is `null` when allowed). It refuses the 9 planned tools once tainted, and a missing or non-string name always. It does not check owner or DM status.
- `isUntrustedSourceTool(name)` is an instance method: `read_discord_channel`, `fetch_web_page`, `web_search`.
- Running a source tool does not taint by itself; the caller must call `taint()`.

## modelPolicy.js

Exports: `PROVIDER_PRIVACY`, `inferSensitivity`, `isProviderAllowedForSensitivity`, `filterProvidersForSensitivity`.

- `isProviderAllowedForSensitivity(name, sensitivity = 'private', config?)`
- `filterProvidersForSensitivity(providers, sensitivity = 'private', config?)` accepts names or objects with `name`, and keeps order.
- `gemini` gets private data only if `config.llm.gemini.paidBilling` is truthy. Without `config`, `src/config.js` is loaded lazily. `paidBilling` does not exist there until Task 1.4, so Gemini is public-only for now.
- Any sensitivity other than `'public'` is private. Unknown providers are refused for private and allowed for public.
- `inferSensitivity`: `containsPrivateContext` wins; then `explicitSensitivity`; then `'public'` only if `isDM === false` and `isOwner === false`; otherwise `'private'`.
- The OpenRouter `zdr` / `data_collection: 'deny'` settings must be sent by the provider (Task 1.2); this module does not enforce them.

## Verification

- `node --check` passed for both files.
- An inline `node -e` assertion script passed (sticky taint, blocked list, Gemini paid/unpaid filtering, sensitivity defaults). No test file was added.

## Open points for later tasks (gaps in the planned block list)

These follow the plan as written, but a tainted context can still:

- call `schedule_automation`, `remember_fact` or `save_preference`, so injected instructions could persist past the request;
- call `read_file` and then `fetch_web_page`, which could send file contents out in a URL.
