# Daily JARVIS — $0 Student Setup Guide (ZenBot)

Practical, zero-cost setup for ZenBot as a private daily assistant. Everything below uses free tiers; no paid APIs are required. Never commit real keys or tokens — keep them in `zen.env` / `.env` and `security.env` (git-ignored).

```powershell
Copy-Item .env.example zen.env
Copy-Item security.env.example security.env
```

ZenBot loads `zen.env` (or `.env`) first, then overlays `security.env` for owner/vault/capture locks.

---

## 1. $0 Private LLM Routing: Groq Free ZDR + Backups

ZenBot defaults to `DEFAULT_PROVIDER=groq`. Groq's free tier is cardless, does not train on API inputs/outputs, and offers a free **Zero Data Retention (ZDR)** toggle in the Groq Console (*Data Controls*). Set `GROQ_API_KEY` in `zen.env`.

**Verified cardless \$0 private backup stack (recommended):**

| Provider | Card required? | Privacy / Training | Free tier notes |
|---|---|---|---|
| **Groq** *(primary)* | No | No training; enable free ZDR toggle | Fast LPU inference; `GROQ_API_KEY` |
| **Cloudflare Workers AI** *(best backup)* | **No** | No training, ZDR on stateless inference | Permanent **10,000 neurons/day** (resets 00:00 UTC); `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| **OpenRouter (`:free`)** *(optional)* | No | ZenBot always sends `provider: { zdr: true, data_collection: 'deny' }` | 50 req/day unfunded — strict ZDR can filter out many `:free` routes, so treat as opportunistic fallback; `OPENROUTER_API_KEY` |
| **Cerebras** *(skip if no card)* | **Yes** (card required) | No training / zero retention | One-time **\$5 trial credit expiring in 30 days**, not a permanent cardless free tier; `CEREBRAS_API_KEY` |

**Free tiers we explicitly avoid for private data:**
- **Google Gemini (unpaid):** Terms allow product improvement/human review — keep `GEMINI_PAID_BILLING=false` (default) so ZenBot restricts it to `public` queries only.
- **NVIDIA NIM (`build.nvidia.com` free trial):** Cardless, but trial terms allow product/model improvement and explicitly warn against PII/confidential data.
- **Mistral free/Experiment tier:** Cardless signup, but inputs may be used for training unless opted out and strict ZDR requires higher plans.
- **SambaNova Cloud:** Basic free tier is tight; higher Developer limits / \$5 credits require a card.

Private queries fail over only across private-safe providers — if they are all down or rate-limited, ZenBot refuses to leak the request to unpaid Gemini. Also set `OWNER_TIMEZONE=Asia/Manila` so routines/briefs follow PHT.

---

## 2. 24/7 Cloud Brain + Tailscale PC Bridge + Dead-Man's Switch

### Free 24/7 VM (Oracle Cloud or GCP Always Free)
1. Create an **Always Free** Ubuntu VM (Oracle Ampere/AMD or GCP e2-micro).
2. Install Node.js 20+ (Node 24 recommended) and copy this repo to the VM, then run `npm install`.
3. In `zen.env` set:
   ```ini
   DEPLOYMENT_MODE=cloud
   HEALTH_PORT=3000
   HEALTH_HOST=<tailscale-ip-of-vm>
   OWNER_TIMEZONE=Asia/Manila
   PC_BRIDGE_ENABLED=true
   PC_BRIDGE_SECRET=<32-byte-hex-secret>
   ```
4. Install the systemd unit from `deploy/zenbot.service` (`TZ=Asia/Manila` is already set there), then:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now zenbot
   ```

### Tailscale PC Bridge (no open inbound ports)
1. Install **Tailscale** (free personal plan) on the cloud VM and on your Windows laptop; sign in to the same tailnet.
2. On the laptop, set `PC_BRIDGE_SECRET` (same value) and `PC_BRIDGE_URL=ws://<vm-tailscale-ip>:3000/bridge`. Plaintext `ws://` is only accepted over loopback/Tailscale (`100.64.0.0/10`) unless you explicitly opt in; use `wss://` if you put TLS in front.
3. Start the companion daemon (or add it to Task Scheduler at login):
   ```powershell
   node scripts/pc-bridge.js
   ```
   It makes an outbound connection to the cloud bot and exposes only read-only vault operations to the verified owner in DMs.

### Free Dead-Man's Switch (Healthchecks.io)
1. Create a free check at [healthchecks.io](https://healthchecks.io) (e.g. period **5 minutes**).
2. Copy its ping URL into `zen.env`:
   ```ini
   DEADMAN_PING_URL=https://hc-ping.com/<your-check-uuid>
   DEADMAN_INTERVAL_MS=300000
   ```
3. Add an email or Telegram integration in Healthchecks. While ZenBot runs it pings every 5 minutes; if the bot/VM silently stops, Healthchecks alerts Lance **outside Discord**.

---

## 3. Ban-Proof Messenger VIP Unanswered Alerts (Android → `POST /api/capture`)

No unofficial Meta API, scraping, or self-bots. Your phone reads its **own** notifications locally and forwards VIP messages to your own ZenBot endpoint — this keeps your account ban-safe.

1. Generate a capture token (at least 24 chars):
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. Add to `security.env` (restart ZenBot after editing):
   ```ini
   CAPTURE_API_TOKENS=android:<64-char-hex-token>
   ```
   Format is `deviceName:token` (comma-separated for multiple devices). The Bearer token is the part **after** `android:`.
3. Install Tailscale on the Android phone and sign in to the same tailnet, so `http://<vm-tailscale-ip>:3000/api/capture` is reachable without exposing it to the public internet.
4. Use **MacroDroid** (free tier):
   - **Trigger:** Notification Received → select Messenger.
   - **Constraint:** only your VIP contacts (or keep it narrow so OTP/bank/group notifications are never forwarded).
   - **Action:** HTTP Request → `POST http://<vm-tailscale-ip>:3000/api/capture`
     - Header: `Authorization: Bearer <token-after-colon>`
     - Header: `Content-Type: application/json`
     - Body:
       ```json
       {"type":"unanswered","sender":"<notification title magic text>","text":"<notification text magic text>","app":"Messenger"}
       ```
     - Insert MacroDroid's notification title/text magic-text tokens in `sender` and `text`.
   - **HTTP Shortcuts** works too if you already have another local notification→shortcut trigger; use the same URL, header, and JSON body.

The endpoint is inbox-only: ≤16 KB JSON, fields whitelisted, types limited to `commitment`, `unanswered`, `routine_done`. It never runs tools or touches files.

---

## 4. Windows Quick Capture (`Ctrl+Alt+Z`) + Starter Commands

1. Set user environment variables (open a new terminal afterward, or sign out/in):
   ```powershell
   setx CAPTURE_API_TOKEN "<token-after-device-colon>"
   setx CAPTURE_ENDPOINT "http://127.0.0.1:3000/api/capture"
   ```
   If ZenBot runs on the cloud VM, use `http://<vm-tailscale-ip>:3000/api/capture` and keep Tailscale running on the PC.
2. Create a desktop shortcut with target:
   ```text
   powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "D:\xamp awawawa\htdocs\zen\scripts\quick-capture.ps1"
   ```
3. Right-click the shortcut → **Properties** → **Shortcut key** → press `Ctrl+Alt+Z` → Apply.
   - Do **not** use `Alt+Space`; Windows reserves it for the window menu.
4. Press `Ctrl+Alt+Z` to open the dark quick-capture dialog. Choose `commitment`, `unanswered`, or `routine_done` (sender/routine ID fields appear as needed), type the note, and hit `Ctrl+Enter`.
   - CLI/automation examples:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quick-capture.ps1 -Type commitment -Text "Submit OJT DTR"
     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quick-capture.ps1 -Type routine_done -RoutineId ojt_daily
     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quick-capture.ps1 -FlushOnly
     ```
   - If the network/HTTP call fails, the payload is appended to `data\capture-queue.jsonl`. The script flushes queued items before and after each new capture and rewrites only still-failed lines; `-FlushOnly` drains the queue manually.

### Starter Discord commands
- `!routines` — view today's routines (`ojt_daily`, `genshin_daily`, `mcoc_daily`, `silver_palace_daily`) and mark them done (also `!done <id>`).
- `!vip` — review unanswered VIP contacts/messages and snooze or dismiss follow-ups.
- `!brief` — get the Daily/Return Brief (weather, routines, VIPs, commitments).
- `!files [query]` — DM-only zero-LLM personal file picker.
