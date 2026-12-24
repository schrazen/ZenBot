# Task 2.4 — PC Bridge Mutual HMAC & Inbox-Only `POST /api/capture`

## Changed files
- `src/services/pcBridgeServer.js`
- `scripts/pc-bridge.js`

## Server (`pcBridgeServer.js`)
- Constructor accepts `onCapture`.
- `auth_response` must include `clientNonce` (string, 16-256 chars); otherwise close 4003.
- `auth_ok` is now `{ type, serverHmac, ts }`, with `serverHmac = HMAC-SHA256(secret, clientNonce:nonce:ts)`. `ts` is the client's validated timestamp; `serverTs` was removed.
- `POST /api/capture`: Bearer token checked against `config.capture.tokens` (constant-time on SHA-256 digests) before the body is read; 16 KB limit.
  - Required fields: `commitment` -> `text`; `unanswered` -> `sender`, `text`; `routine_done` -> `routineId`.
  - Max lengths: `text` 500, `sender` 120, `app` 60, `routineId` 80. Unknown fields are dropped.
  - Responses: 200 `{ ok, id, device }`, 400, 401, 413, 500 (callback threw), 503 (no `onCapture`).
  - `id` is `onCapture`'s returned `id`, else a random UUID.
- `start()` listen conditions are unchanged: it already binds whenever a port is configured or passed, with or without capture tokens.
- Added a guard for non-object WebSocket messages (a `null` message would have thrown in the handler).

## Companion (`pc-bridge.js`)
- Exits on plaintext `ws://` / `http://` unless the host is `127.0.0.1`, `localhost`, `::1`, or in `100.64.0.0/10`, or `PC_BRIDGE_ALLOW_INSECURE_WS=true`. Tailscale MagicDNS names are rejected; use the IP or `wss://`.
- Sends a random `clientNonce`; verifies `serverHmac` before marking the socket authenticated. RPC before that closes the socket.
- Accepts one challenge per socket, and only a 64-hex nonce (prevents a rogue server from getting the client to sign a string shaped like a server proof).
- `executeBridgeRpc` requires `auth.userId === config.security.ownerId` and an allowed op, then still runs `verifyFileAccess`.

## Verification
- `node --check src/services/pcBridgeServer.js`: passed.
- `node --check scripts/pc-bridge.js`: passed.
- No runtime test was run (the offline handshake/capture test was denied permission).

## Follow-ups
- `src/bot.js` does not pass `onCapture` yet, so `/api/capture` returns 503 until it is wired.
- `bot.js` only calls `start()` when `healthPort > 0` or in cloud mode; local capture needs `HEALTH_PORT` set.
- Deploy server and companion together: an old companion is rejected (no `clientNonce`), and a new companion rejects an old server (no `serverHmac`).
