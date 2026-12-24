# ZenBot → Daily JARVIS Plan

Active Phase: Phase 0 (Security, Trust Context, $0 Privacy Routing) + Phase 1 (Daily JARVIS SQLite Spine, Routines, VIP Unanswered Messages, Capture Endpoint, File Picker).

## Wave 1 — Core Security, Trust Context & $0 Privacy Routing (Disjoint Files)

- [x] **Task 1.1**: Trust Context & Privacy Model Policy
  - Allowed files: `src/core/trustContext.js`, `src/core/modelPolicy.js`
  - Create `src/core/trustContext.js` (`TrustContext`, `createTrustContext`, `UNTRUSTED_SOURCE_TOOLS`, `TAINT_BLOCKED_TOOLS`).
    - One-way sticky `taint(reason)` strips: `run_command`, `write_file`, `edit_file`, `propose_self_upgrade`, `post_discord_message`, `delete_discord_message`, `edit_discord_message`, `control_bot_lifecycle`, `send_file_to_owner`.
    - `canUseTool(toolName)` returns `{ allowed, reason }`.
    - `isUntrustedSourceTool(toolName)` matches `read_discord_channel`, `fetch_web_page`, `web_search`.
  - Create `src/core/modelPolicy.js` (`PROVIDER_PRIVACY`, `inferSensitivity`, `isProviderAllowedForSensitivity`, `filterProvidersForSensitivity`).
    - `groq`, `cerebras`, `cloudflare`, `hermes`: `allowPrivate: true`.
    - `openrouter`: `allowPrivate: true` (provider itself enforces `provider: { zdr: true, data_collection: 'deny' }`).
    - `gemini`: `allowPrivate: Boolean(config?.llm?.gemini?.paidBilling)` (default `false` — strictly `public` only on unpaid tier).
    - `inferSensitivity({ isDM, isOwner, explicitSensitivity, containsPrivateContext })` defaults `'private'` for any DM or owner-personal context; `'public'` only when explicitly public or non-owner guild banter.
  - Verify: `node --check src/core/trustContext.js && node --check src/core/modelPolicy.js`

- [x] **Task 1.2**: New $0 Privacy-Safe LLM Providers
  - Allowed files: `src/services/llm/cerebras.js`, `src/services/llm/cloudflare.js`, `src/services/llm/openrouter.js`
  - Match `src/services/llm/groq.js` exact interface (`name`, `model`, `fallbackModel`, `isConfigured()`, `chat(messages, options)` returning `{ content, toolCalls, finishReason, rawMessage, provider, model, latencyMs, usage, rateLimits }`).
  - `cerebras.js`: `https://api.cerebras.ai/v1/chat/completions`, default `llama-3.3-70b`, `CEREBRAS_API_KEY` / `CEREBRAS_MODEL`.
  - `cloudflare.js`: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`, default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_MODEL`.
  - `openrouter.js`: `https://openrouter.ai/api/v1/chat/completions`, ALWAYS injects `provider: { zdr: true, data_collection: 'deny' }`, default `meta-llama/llama-3.3-70b-instruct:free`, `OPENROUTER_API_KEY` / `OPENROUTER_MODEL`.
  - Use Node 24 built-in `fetch` + `../../utils/sseStream` if streaming, with `AbortSignal.timeout(25000)`.
  - Verify: `node --check src/services/llm/cerebras.js && node --check src/services/llm/cloudflare.js && node --check src/services/llm/openrouter.js`

- [x] **Task 1.3**: Gemini Native `functionResponse` & Groq Whisper Transcription
  - Allowed files: `src/services/llm/gemini.js`, `src/services/llm/groq.js`
  - `gemini.js`: Fix `_formatMessages(messages)` so `role: 'assistant'` with `tool_calls` maps to `{ role: 'model', parts: [{ functionCall: { name, args } }, ...] }` and `role: 'tool'` maps to `{ role: 'user', parts: [{ functionResponse: { name: msg.name || 'tool', response: { result: parsedOrString } } }] }` instead of `[Tool Output]: ...` user text. Keep `functionCall` response parsing compatible with `LLMManager.chatWithAgent`. Preserve `msg.text` if assistant has both text and tool_calls. Handle invalid JSON in `tc.function.arguments` safely.
  - `groq.js`: Add `async transcribeAudio(audioBuffer, filename = 'voice.ogg', mimeType = 'audio/ogg')` calling `POST https://api.groq.com/openai/v1/audio/transcriptions` using `FormData` (`model: 'whisper-large-v3-turbo'`, `file: new Blob([audioBuffer], { type: mimeType })`) and returning `{ text, provider: 'groq', model: 'whisper-large-v3-turbo' }`.
  - Verify: `node --check src/services/llm/gemini.js && node --check src/services/llm/groq.js`

- [x] **Task 1.4**: Config, Deployment TZ & Exit Logging
  - Allowed files: `src/config.js`, `Dockerfile`, `deploy/zenbot.service`, `index.js`
  - `src/config.js`: Add `ownerTimezone` (`process.env.OWNER_TIMEZONE || 'Asia/Manila'`), `llm.cerebras`, `llm.cloudflare`, `llm.openrouter`, `llm.gemini.paidBilling` (`=== 'true'`), `monitoring.deadmanPingUrl` + `deadmanIntervalMs` (default 300000), `capture.tokens` (parse `CAPTURE_API_TOKENS` or `CAPTURE_API_TOKEN`, `deviceName:token` or single token, min length 24).
  - `Dockerfile` and `deploy/zenbot.service`: add `TZ=Asia/Manila`.
  - `index.js`: add `beforeExit`, `exit`, `SIGTERM`, `SIGINT` lifecycle logging.
  - Verify: `node --check src/config.js && node --check index.js`

## Wave 2 — Wire Privacy Routing, Trust Enforcement & Bug Fixes (Disjoint Files)

- [x] **Task 2.1**: Wire `ModelPolicy` & New Providers into `LLMManager`
  - Allowed files: `src/services/llm/index.js`
  - Register `cerebras`, `cloudflare`, `openrouter`.
  - Enforce `filterProvidersForSensitivity` BEFORE primary routing, >4,500 token pre-routing, multimodal routing, and failover!
  - Default `options.sensitivity` to `'private'`. Never route or fail over `'private'` to unpaid `gemini`. If all private providers fail/rate-limit, throw a clear privacy-preserving message.
  - In `chatWithAgent`, include `name` on every `role: 'tool'` message.
  - Verify: `node --check src/services/llm/index.js`

- [x] **Task 2.2**: Enforce `TrustContext` & Fix `automationService.js` + `goalService.js`
  - Allowed files: `src/services/llm/toolDefinitions.js`, `src/services/automationService.js`, `src/services/goalService.js`
  - `toolDefinitions.js`: Accept `trustContext` in `executeTool`; check `trustContext.canUseTool(name)` before running any tool (and block `unlock_tools` from unlocking taint-blocked tools when tainted); auto-taint after running `UNTRUSTED_SOURCE_TOOLS`.
  - `automationService.js`: Remove `run_command` and `propose_self_upgrade` from background watcher tools & prompt; use `createTrustContext({ principal: 'automation', origin: 'automation', isDM: false, isOwner: false, tainted: true })`; make `parseSchedule` respect `config.ownerTimezone` (`Asia/Manila`).
  - `goalService.js`: Pass `geminiTools` alongside `tools` using `getToolsForQuery(stepPrompt, { isDM: true, isOwner: true })`, pass `sensitivity: 'private'`, and handle errors/no-op steps honestly.
  - Verify: `node --check src/services/llm/toolDefinitions.js && node --check src/services/automationService.js && node --check src/services/goalService.js`

- [x] **Task 2.3**: Fix Upgrade Approval Gate & Transcribe-First Voice in `messageHandler.js`
  - Allowed files: `src/handlers/messageHandler.js`
  - Self-Upgrade approval gate: DM-only (`isDM === true`) AND explicit proposal ID (`approve upg_xxxx`, `reject upg_xxxx`, or explicit `approve all pending upgrades` / `reject all pending upgrades`). NEVER bare `yes`/`yep`/`yeah`/`sure`/`sige`/`go ahead`/`do it`/`no`/`nope`.
  - Transcribe-First voice: detect audio attachments, transcribe first via `groq.transcribeAudio`, strip audio blob from `multimodalAttachments`, inject real transcript into `effectiveQuery` and `memoryManager.recordTurn(...)`.
  - Pass `sensitivity: isDM ? 'private' : 'public'` and a fresh `TrustContext` into `chatWithAgent` / `chat`.
  - Verify: `node --check src/handlers/messageHandler.js`

- [x] **Task 2.4**: Harden PC Bridge Mutual HMAC & Add Inbox-Only `POST /api/capture`
  - Allowed files: `src/services/pcBridgeServer.js`, `scripts/pc-bridge.js`
  - `pcBridgeServer.js`: mutual server HMAC proof (`serverHmac = HMAC(secret, clientNonce + ':' + nonce + ':' + ts)`); add `POST /api/capture` with constant-time Bearer token check against `config.capture.tokens` (`deviceName:token`), strict <= 16 KB JSON validation, inbox-only types (`commitment`, `unanswered`, `routine_done`).
  - `scripts/pc-bridge.js`: send `clientNonce`, verify server `auth_ok` HMAC proof, reject plaintext `ws://` outside loopback/Tailscale CGNAT unless `PC_BRIDGE_ALLOW_INSECURE_WS=true`, strictly enforce `auth.userId === config.security.ownerId` and `ALLOWED_LOCAL_OPS`.
  - Verify: `node --check src/services/pcBridgeServer.js && node --check scripts/pc-bridge.js`

## Wave 3 — Phase 1: Daily JARVIS SQLite Spine & Services (Disjoint Files)

- [x] **Task 3.1**: Unified Daily Assistant SQLite Store
  - Allowed files: `src/core/dailyStore.js`
  - Tables: `routines`, `vip_contacts`, `unanswered_messages`, `commitments`, `deliveries`, `sensor_state` in `data/zenbot_memory.sqlite` (`:memory:` for temp paths).
  - Starter routines seeded if empty: `ojt_daily` (Mon-Fri 00:00 PHT), `genshin_daily` (daily 04:00 PHT), `mcoc_daily` (daily 08:00 PHT), `silver_palace_daily` (daily 04:00 PHT).
  - Verify: `node --check src/core/dailyStore.js`

- [x] **Task 3.2**: Unified Notification & Delivery Policy
  - Allowed files: `src/core/notifyService.js`
  - Single pipe `notifyOwner({ dedupeKey, category, targetId, content, embeds, components, priority })` with dedupe via `dailyStore.recordDeliveryOnce`, standby/maintenance respect, and `recordFeedback(deliveryId, action)`.
  - Verify: `node --check src/core/notifyService.js`

- [x] **Task 3.3**: Unanswered VIP Service & Daily Brief Service
  - Allowed files: `src/services/unansweredService.js`, `src/services/dailyBriefService.js`
  - `unansweredService.js`: zero-LLM `onDiscordMessage` (auto-marks channel replied when owner posts; records VIP pings/replies/watched channels), `recordExternalUnanswered` for Messenger/Android captures, 60s `tick()` nudging via `notifyService` with buttons.
  - `dailyBriefService.js`: deterministic Open-Meteo Pasig weather sensor (`sensor_state`), crisp Daily/Return Brief builder (unanswered VIPs, pending OJT/game dailies, open commitments/reminders, weather), scheduled 08:00 PHT + return-after-90m-idle trigger.
  - Verify: `node --check src/services/unansweredService.js && node --check src/services/dailyBriefService.js`

## Wave 4 — Wire Bot, Commands, Tools, Quick-Capture & Docs

- [x] **Task 4.1**: Wire Services, Boot Hygiene & Dead-Man's Switch into `src/bot.js`
  - Allowed files: `src/bot.js`
  - Verify: `node --check src/bot.js`

- [x] **Task 4.2**: Commands, Interactive Buttons, Zero-LLM File Picker & Agent Tools
  - Allowed files: `src/handlers/commandHandler.js`, `src/services/llm/toolDefinitions.js`
  - Commands: `!brief`/`!daily`, `!routines`/`!ojt`/`!games`, `!done <id>`, `!routine`, `!vip`/`!unanswered`, `!files [query]` (DM-only zero-LLM picker).
  - Buttons: `zen_routine_done:<id>`, `zen_routine_snooze:<id>`, `zen_unanswered_done:<id>`, `zen_unanswered_snooze:<id>`, `zen_unanswered_dismiss:<id>`, `zen_file_send:<token>`, `zen_brief_refresh`.
  - Tools: `manage_daily_routine`, `manage_vip_contact`, `manage_unanswered`, `add_commitment`, `get_daily_brief` + `daily` category + keyword triggers.
  - Verify: `node --check src/handlers/commandHandler.js && node --check src/services/llm/toolDefinitions.js`

- [x] **Task 4.3**: Windows Quick-Capture Launcher, Env Templates & Setup Guide
  - Allowed files: `scripts/quick-capture.ps1`, `.env.example`, `security.env.example`, `docs/DAILY_JARVIS_SETUP.md`
  - Local offline queue to `data/capture-queue.jsonl` with auto-flush.

## Wave 5 — Automated Unit Tests

- [x] **Task 5.1**: Security, Privacy & Daily JARVIS Test Suite
  - Allowed files: `test/security-and-privacy.test.js`, `test/daily-jarvis.test.js`, `package.json`
  - Verify: `npm test`


---

# ZenBot Desktop Launcher Plan

Approved UI/UX & architecture direction from Claude Pro (Opus): zero-NuGet `.NET 8` WPF Desktop Control Center (`tools/launcher/ZenLauncher.csproj`) with indigo (`#818CF8`) brand accent, 1x4 status cards, 2x4 Segoe MDL2 action grid, named-pipe control channel (`src/utils/localControl.js`), and file-tailed live console (`data/zenbot.log`).

**Mandatory worker rules:**
- NEVER read, print, or edit `zen.env`, `security.env`, or `.env` (only `.env.example` / `security.env.example`).
- NEVER run the live Discord bot (`npm start` / live Discord login).
- Parallel workers must NOT edit `.agents/PLAN.md` or `.agents/HANDOFF.md` concurrently — summarize changes in stdout (or `.agents/handoffs/<task>.md`).

## Wave 1 — Bot-Side Control Pipe, Log Source Tags & Safe Process Hygiene (Disjoint Files)

- [x] **Task L1.1**: Named-Pipe Control Channel & Source-Tagged Logger
  - Allowed files: `src/utils/localControl.js` (new), `src/utils/logger.js`, `test/local-control.test.js` (new)
  - Create `src/utils/localControl.js` using built-in Node `net`:
    - Export `PIPE_NAMES = { BOT: '\\\\.\\pipe\\zenbot-control', BRIDGE: '\\\\.\\pipe\\zenbot-bridge' }` (on non-Windows: `/tmp/zenbot-control.sock` and `/tmp/zenbot-bridge.sock`).
    - Export `startLocalControl({ pipeName, role, getStatus, onStop, onWake })`:
      - Binds a `net.Server` on `pipeName`.
      - On `EADDRINUSE`, probes existing pipe with `{"cmd":"ping"}\n` (500ms timeout). If a live instance responds, rejects with an Error (`err.code = 'ZENBOT_ALREADY_RUNNING'`, with `err.existing = resp` containing `pid`/`role`). On non-Windows only, if stale socket does not respond, unlink and rebind.
      - Line-delimited JSON protocol (`\n`):
        - `ping` -> `{ ok: true, pid: process.pid, role }`
        - `status` -> `{ ok: true, pid: process.pid, role, uptimeSec: Math.floor(process.uptime()), memoryMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10, repoRoot: path.resolve(__dirname, '../..'), ...(await getStatus?.()) }`
        - `stop` -> writes `{ ok: true, stopping: true }\n`, closes client socket, then calls `setImmediate(() => onStop?.())`.
        - `wake` -> calls `await onWake?.()`, writes `{ ok: true, woken: true }\n`.
        - Unknown cmd -> `{ ok: false, error: 'Unknown command' }\n`.
      - Handle client errors/malformed JSON gracefully without crashing the server. Do NOT call `server.unref()`.
      - Return `{ pipeName, server, close() }` where `close()` resolves cleanly even if called twice (and removes unix socket file on non-Windows).
    - Export `queryLocalControl(pipeName, cmd, timeoutMs = 800)` returning parsed JSON object or `null` on error/timeout.
  - Update `src/utils/logger.js`:
    - Keep `ZENBOT_NO_FILE_LOG === '1'` skip.
    - Read source tag from `(process.env.ZENBOT_LOG_SOURCE || 'bot').trim().toLowerCase()` and format log file lines as `[${formatDateTime()}] [${level}] [${source}] ${cleanMsg}${cleanExtra}\n`.
    - Keep existing 1.5 MB trim-to-1 MB behavior intact.
  - Create `test/local-control.test.js` (`node:test` + `node:assert/strict`):
    - Use a unique pipe name (`process.platform === 'win32' ? '\\\\.\\pipe\\zenbot-test-' + random : '/tmp/zenbot-test-' + random + '.sock'`).
    - Verify `ping`, `status`, `wake`, `stop`, and that binding a second `startLocalControl` on the same active pipe rejects with `err.code === 'ZENBOT_ALREADY_RUNNING'`.
    - Also clean up via `close()` in `finally`/`t.after`.
  - Verify: `node --check src/utils/localControl.js; node --check src/utils/logger.js; node --test test/local-control.test.js`

- [x] **Task L1.2**: Wire Control Pipe into Bot, Maintenance Mode, PC Bridge & Health Endpoint
  - Allowed files: `src/bot.js`, `src/services/pcBridgeServer.js`, `scripts/maintenance-mode.js`, `scripts/pc-bridge.js`
  - `src/services/pcBridgeServer.js`:
    - Accept optional `getHealthMeta` callback in constructor (`this.getHealthMeta = typeof getHealthMeta === 'function' ? getHealthMeta : null`).
    - In `GET /health` and `GET /`, merge `this.getHealthMeta?.() || {}` into payload, defaulting `discordReady: false` when not provided.
  - `src/bot.js`:
    - Import `{ startLocalControl, PIPE_NAMES } = require('./utils/localControl')`.
    - Initialize `this.localControl = null`.
    - Pass `getHealthMeta: () => ({ discordReady: this.client?.ws?.status === 0 && Boolean(this.client?.user), discordTag: this.client?.user?.tag || null, wsStatus: this.client?.ws?.status ?? null })` into `new PcBridgeServer(...)`.
    - In `start()`: before `client.login()`, start `this.localControl = await startLocalControl({ pipeName: PIPE_NAMES.BOT, role: 'bot', getStatus: () => ({ mode: this.config.runtime.maintenanceMode ? 'maintenance' : (this.config.runtime.standbyMode ? 'standby' : 'online'), discordReady: this.client?.ws?.status === 0 && Boolean(this.client?.user), discordTag: this.client?.user?.tag || null, wsStatus: this.client?.ws?.status ?? null, provider: this.llmManager?.getActiveProviderName?.() || this.config.llm.defaultProvider, model: this.config.llm[this.config.llm.defaultProvider]?.model || '', maintenanceReason: this.config.runtime.maintenanceReason || null, healthPort: this.pcBridgeServer?.port || 0, bridgeEnabled: Boolean(this.pcBridgeServer?.isEnabled?.()), bridgeConnected: Boolean(this.pcBridgeServer?.isConnected?.()) }), onStop: () => this.stop(), onWake: () => this._wakeFromStandby() })`.
    - Add `_wakeFromStandby()`: clears `config.runtime.standbyMode = false`, `standbyReason = null`, `standbySince = null`, refreshes presence via `this.botProfileService` if available (guard with try/catch and check method existence), logs `ZenBot woken from standby via local control.`.
    - In `stop()`: close `this.localControl` safely (`await this.localControl?.close?.().catch(() => {}); this.localControl = null;`).
  - `scripts/maintenance-mode.js`:
    - Set `if (!process.env.ZENBOT_LOG_SOURCE) process.env.ZENBOT_LOG_SOURCE = 'maint';` BEFORE requiring `../src/utils/logger`.
    - Import `{ startLocalControl, PIPE_NAMES } = require('../src/utils/localControl')`.
    - Start `localControl = await startLocalControl({ pipeName: PIPE_NAMES.BOT, role: 'maintenance', getStatus: () => ({ mode: 'maintenance', discordReady: client?.ws?.status === 0 && Boolean(client?.user), discordTag: client?.user?.tag || null, maintenanceReason: reason }), onStop: () => shutdown('PIPE_STOP') })` before `client.login(token)`.
    - Close `localControl` in `shutdown()` before `process.exit(0)` (and on fatal catch).
  - `scripts/pc-bridge.js`:
    - Set `if (!process.env.ZENBOT_LOG_SOURCE) process.env.ZENBOT_LOG_SOURCE = 'bridge';` BEFORE requiring `../src/utils/logger`.
    - Import `{ startLocalControl, PIPE_NAMES } = require('../src/utils/localControl')`.
    - Track `bridgeState` (`'connecting' | 'connected' | 'retrying'`), derive `safeHostFromUrl(rawUrl)` (hostname + optional port only — NEVER query/path/secret!), and start `startLocalControl({ pipeName: PIPE_NAMES.BRIDGE, role: 'bridge', getStatus: () => ({ mode: bridgeState, connected: bridgeState === 'connected', targetHost: safeHostFromUrl(bridgeUrl) }), onStop: () => gracefulExit() })`.
    - Close pipe cleanly on shutdown.
  - Verify: `node --check src/bot.js; node --check src/services/pcBridgeServer.js; node --check scripts/maintenance-mode.js; node --check scripts/pc-bridge.js; npm test`

- [x] **Task L1.3**: Autostart `-NoStart`, Safer `ctl.js` Process Scoping, `.gitignore` & `package.json`
  - Allowed files: `deploy/install-windows-autostart.ps1`, `scripts/ctl.js`, `.gitignore`, `package.json`
  - `deploy/install-windows-autostart.ps1`: Add `[switch]$NoStart` param. When `-NoStart` is set, skip `Start-ScheduledTask -TaskName $TaskName` and print `"Installed task without starting (-NoStart)."`.
  - `scripts/ctl.js`:
    - Fix `classifyProcesses(procs)` so each matched Node process is verified to belong to `ROOT_DIR` (normalize `/` and `\` + lowercase check against normalized `ROOT_DIR`, or match PID in `PID_FILE` / `MAINT_STATE_FILE`) so `ctl.js` NEVER kills an unrelated `index.js` in another `htdocs` folder.
    - Extend `setDefaultProvider` allowed list to `['groq', 'cloudflare', 'openrouter', 'cerebras', 'gemini', 'hermes']`.
  - `.gitignore`: Append `tools/launcher/bin/` and `tools/launcher/obj/`.
  - `package.json`: Add scripts:
    - `"launcher:build": "dotnet build tools/launcher/ZenLauncher.csproj -c Release"`
    - `"launcher": "powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -Command \"& '.\\\\launch-dashboard.cmd'\""`
    - `"launcher:shortcut": "powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/create-launcher-shortcut.ps1"`
  - Verify: `node --check scripts/ctl.js; npm test`

## Wave 2 — .NET 8 WPF Project Scaffold, Icon Assets, Dark Theme, Models & Core Services (Disjoint Files)

- [x] **Task L2.1**: WPF Project, Icon Assets, Dark Theme, App Entry & Models
  - Allowed files: `tools/launcher/ZenLauncher.csproj`, `tools/launcher/App.xaml`, `tools/launcher/App.xaml.cs`, `tools/launcher/Themes/DarkTheme.xaml`, `tools/launcher/Models/LauncherModels.cs`, `tools/launcher/launcher.config.json`, `tools/launcher/Assets/app.ico`, `tools/launcher/Assets/app-icon.png`
  - Zero-NuGet `.NET 8.0-windows` WPF (`UseWPF=true`, `UseWindowsForms=true`, `Nullable=enable`, `AssemblyName=ZenLauncher`, `RootNamespace=ZenLauncher`, `ApplicationIcon=Assets\app.ico`, `launcher.config.json` CopyToOutputDirectory=PreserveNewest, `Assets\app.ico` & `Assets\app-icon.png` as `<Resource>`).
  - Real binary `Assets/app-icon.png` (256x256) and multi-size `Assets/app.ico` (16, 24, 32, 48, 256 px): rounded `#0F172A` square, thick indigo `#818CF8` geometric `Z`, small emerald `#34D399` dot at lower right (**omit dot on 16x16 frame**).
  - `App.xaml.cs`: mutex `Global\ZenBotLauncher_SingleInstance_2026`, restore event `Global\ZenBotLauncher_RestoreEvent_2026`, `WindowChromeHelper.EnableDarkTitleBar(Window)`, crash logger `%APPDATA%\ZenLauncher\crash.log`.
  - `DarkTheme.xaml`: Exact hex palette from Claude Pro Opus (`#0F172A`/`#172135`/`#1E293B`/`#090F1D`/`#334155`/`#F1F5F9`/`#94A3B8`/`#818CF8`), state brushes (`#34D399`, `#38BDF8`, `#FBBF24`, `#A78BFA`, `#FB923C`, `#F87171`, `#94A3B8`), solid button styles (`SolidEmeraldButtonStyle` `#047857`, `SolidRoseButtonStyle` `#BE123C`, `SolidIndigoButtonStyle` `#4F46E5`, `SolidAmberButtonStyle` `#B45309`, `SolidVioletButtonStyle` `#6D28D9`, `SolidTealButtonStyle` `#0F766E`, `SolidDarkSlateButtonStyle` `#334155`), focus ring `#818CF8`, `CornerRadius` ONLY on `<Border>` inside `<ControlTemplate>`.
  - `LauncherModels.cs` & `launcher.config.json`.
  - Note: Check `tools/launcher/` against `ims-biometrics/tools/launcher/` conventions without touching `ims-biometrics`.

- [x] **Task L2.2**: Pipe Client, Process Lifecycle & Env/Profile Config Services
  - Allowed files: `tools/launcher/Services/PipeControlClient.cs`, `tools/launcher/Services/ProcessLifecycleService.cs`, `tools/launcher/Services/EnvConfigService.cs`
  - Detached `node.exe` launch (NO redirected stdout/stderr pipes; `ZENBOT_LOG_SOURCE` set per role; startup error check via `data/zenbot.err.log` if process exits early).
  - Safe mutual exclusion Main Bot <-> Maintenance (8s graceful pipe stop -> explicit Force Stop offer if still alive -> confirm exit -> start target -> wait for `discordReady == true`).
  - Crash recovery (max 3 auto-restarts in 10-min rolling window after nonzero exit from previously-online bot).
  - `EnvConfigService`: comment/unknown-key-preserving `.env` parser, timestamped `.bak` backups, duplicate key override detection (`security.env` wins over `zen.env`), `VaultLockSummary`, in-memory secret set (min length 8) for redaction, and **in-place** `File.WriteAllText` for `data/bot_profile.json`.

- [x] **Task L2.3**: Health Monitor, Log Tail, Tray Icon & Autostart Services
  - Allowed files: `tools/launcher/Services/HealthMonitorService.cs`, `tools/launcher/Services/LogTailService.cs`, `tools/launcher/Services/TrayIconService.cs`, `tools/launcher/Services/AutostartService.cs`
  - Dual cadence 2.5s fast (pipe/PID/RAM/maintenance) + 15s slow (SQLite+WAL, automations, Local API + capture queue, cloud `/health`, Vault dirs, Tailscale `100.64.0.0/10` or `Not required` for `wss://`, latest AI failover parsed from log). Never polls LLM!
  - `RunSetupChecksAsync`: Node version, `node:sqlite`, `node_modules`, `zen.env`, `security.env`, `DISCORD_TOKEN` presence, primary LLM key presence.
  - `LogTailService`: `FileShare.ReadWrite | FileShare.Delete`, last 400 lines on attach, 500ms poll, truncation-aware (logger trims at 1.5 MB), parses `[YYYY-MM-DD HH:mm:ss] [LEVEL] [source] msg`, groups stack traces, redacts secrets, caps at 3,000 lines.
  - `TrayIconService`: live state dot composited onto base `app-icon.png`, separate `Exit Launcher` vs `Stop Bot` menu items.
  - `AutostartService`: `Get-ScheduledTask -TaskName ZenBotAutoStart`, calls `deploy/install-windows-autostart.ps1 -Mode <local|bridge> -NoStart` or `-Uninstall`.

## Wave 3 — Main Window Shell & All Dialogs (Disjoint XAML + Code-Behind Files)

- [x] **Task L3.1**: Main Window (`MainWindow.xaml` & `MainWindow.xaml.cs`)
  - Allowed files: `tools/launcher/MainWindow.xaml`, `tools/launcher/MainWindow.xaml.cs`
  - `Width="980" Height="700" MinWidth="900" MinHeight="600"`, console collapse shrinks to ~400px with 1-line "Last event" strip and restores previous height.
  - Header (64px): brand icon + live dot, `ZenBot` + live subtitle, `Local PC | Cloud Companion` segmented toggle, health pill, `Setup` button, `Start at login` & `Close to tray` checkboxes.
  - 1x4 status cards (`UniformGrid Columns="4"`), progress strip (indeterminate bar + named steps), 2x4 Segoe MDL2 action grid with exact state matrix, collapsible virtualized `ListBox` live console drawer (Ctrl+F search, level/source filters, Pause, Copy redacted, Clear, Collapse, "N new lines" jump-to-bottom pill).

- [x] **Task L3.2**: Maintenance, Setup Check & Tasks Dialogs
  - Allowed files: `tools/launcher/Dialogs/MaintenanceDialog.xaml`, `tools/launcher/Dialogs/MaintenanceDialog.xaml.cs`, `tools/launcher/Dialogs/SetupCheckDialog.xaml`, `tools/launcher/Dialogs/SetupCheckDialog.xaml.cs`, `tools/launcher/Dialogs/TasksDialog.xaml`, `tools/launcher/Dialogs/TasksDialog.xaml.cs`

- [x] **Task L3.3**: Bot Settings & Config/Keys Dialogs
  - Allowed files: `tools/launcher/Dialogs/BotSettingsDialog.xaml`, `tools/launcher/Dialogs/BotSettingsDialog.xaml.cs`, `tools/launcher/Dialogs/ConfigKeysDialog.xaml`, `tools/launcher/Dialogs/ConfigKeysDialog.xaml.cs`

## Wave 4 — Launch Wrappers, Desktop Shortcut, Legacy Entrypoints & Docs

- [x] **Task L4.1**: Wrapper Scripts, Shortcut, Entrypoint Wiring & README
  - Allowed files: `launch-dashboard.cmd` (new), `scripts/create-launcher-shortcut.ps1` (new), `ZenBot App.bat`, `ZenBot App.vbs`, `tools/launcher/README.md` (new)
  - Verify: `dotnet build tools/launcher/ZenLauncher.csproj -c Release` and `npm test`
