# ZenBot 24/7 Cloud Brain + Encrypted PC Companion Guide

This setup keeps ZenBot online **24/7 for \$0/month** on a private Linux VM (Oracle Cloud Always Free or Google Cloud `e2-micro`), completely independent of your laptop, while keeping your Personal Vault (`Documents`, `Downloads`, `Desktop`, `security.env`) strictly on your laptop.

---

## Architecture & Security Guarantees

1. **Always-On Cloud Brain (`DEPLOYMENT_MODE=cloud`)**:
   - Runs chat, Groq/Gemini failover, `node:sqlite` FTS5 memory, reminders, automations (`PasigRainWatcher`), flashcards, and Standby/Wake controls 24/7.
   - **Cloud Sandbox**: `run_command`, `write_file`, `edit_file`, and `propose_self_upgrade` are hard-disabled at both schema and execution layers.
   - **Never sleeps**: Controlled cleanly via `!standby` / `"shutdown for now"` (pauses watchers & group-chat replies) and `"wake"` / `[🟢 Wake Up]` from Discord DM.

2. **Optional Encrypted PC Companion (`scripts/pc-bridge.js`)**:
   - Opens **zero** ports on your home router or laptop.
   - Connects outbound over WebSocket (recommend routing over **Tailscale** private WireGuard IP or HTTPS reverse proxy `wss://`).
   - Authenticates with a 256-bit `PC_BRIDGE_SECRET` HMAC-SHA256 challenge-response (timing-safe comparison + 30s replay window).
   - Every Personal Vault request is **double-verified locally on your laptop** against `security.env` (`VAULT_OWNER_DISCORD_ID=871274613227798589`, `VAULT_OWNER_DISCORD_USERNAME=schrazen`, `VAULT_REQUIRE_DM_ONLY=true`).

---

## Step 1: Provision Free 24/7 Linux VM

### Option A — Oracle Cloud Always Free (Recommended: 2 OCPU, 12 GB RAM)
1. Create an **Ubuntu 24.04 Minimal / LTS** instance (`VM.Standard.A1.Flex` ARM or `VM.Standard.E2.1.Micro` AMD).
2. Keep SSH key-only login (`chmod 400 your-key.pem`). Do **not** open port `3000` publicly in the firewall unless you use Caddy/Cloudflare TLS or Tailscale.

### Option B — Google Cloud Always Free (`e2-micro`, US Regions)
1. Create **1** `e2-micro` VM (`1 GB RAM`, `30 GB Standard Persistent Disk`) in `us-west1`, `us-central1`, or `us-east1` with Ubuntu 24.04 LTS.
2. Notice: `setup-linux.sh` automatically adds a `1 GB` swapfile when RAM `< 1500 MB`.

---

## Step 2: Deploy ZenBot on the VM

SSH into your VM and run:

```bash
sudo git clone https://github.com/schrazen/ZenBot.git /opt/zenbot
cd /opt/zenbot
sudo bash deploy/setup-linux.sh /opt/zenbot
```

Create `/opt/zenbot/zen.env` (mode `600`) with your Discord & LLM keys plus:
```env
DEPLOYMENT_MODE=cloud
HEALTH_HOST=127.0.0.1
HEALTH_PORT=3000
PC_BRIDGE_ENABLED=true
# Paste 64-char hex secret generated from: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
PC_BRIDGE_SECRET=REPLACE_WITH_YOUR_64_CHAR_HEX_SECRET
```

Create `/opt/zenbot/security.env` (mode `600`):
```env
VAULT_OWNER_DISCORD_ID=871274613227798589
VAULT_OWNER_DISCORD_USERNAME=schrazen
VAULT_REQUIRE_DM_ONLY=true
VAULT_ALLOWED_DIRS=Documents,Downloads,Desktop
```

Lock permissions & start 24/7 daemon:
```bash
sudo chmod 600 /opt/zenbot/zen.env /opt/zenbot/security.env
sudo chown zenbot:zenbot /opt/zenbot/zen.env /opt/zenbot/security.env
sudo systemctl start zenbot
sudo journalctl -u zenbot -f
```

---

## Step 3: Private Encrypted Tunnel via Tailscale (Recommended, \$0)

Instead of exposing port `3000` to the public internet:
1. Install **Tailscale** on both your Linux VM and your Windows laptop (free Personal plan).
2. On the Linux VM, set `HEALTH_HOST=<vm-tailscale-ip>` (e.g. `100.x.y.z`) in `/opt/zenbot/zen.env` and restart `sudo systemctl restart zenbot`.
3. On your Windows laptop, add to `security.env`:
   ```env
   PC_BRIDGE_SECRET=<SAME_64_CHAR_SECRET>
   PC_BRIDGE_URL=ws://<vm-tailscale-ip>:3000/bridge
   ```
   *(All Tailscale traffic is automatically WireGuard-encrypted end-to-end!)*

---

## Step 4: Enable Silent Windows Auto-Start on Your Laptop

Run in PowerShell (from the repo root):

- **With Cloud Brain 24/7** (starts lightweight PC Companion bridge silently on Windows login):
  ```powershell
  powershell -ExecutionPolicy Bypass -File deploy\install-windows-autostart.ps1 -Mode bridge
  ```
- **Or if staying Laptop-Only** (starts full local ZenBot silently at Windows login):
  ```powershell
  powershell -ExecutionPolicy Bypass -File deploy\install-windows-autostart.ps1 -Mode local
  ```
- **To remove auto-start anytime:**
  ```powershell
  powershell -ExecutionPolicy Bypass -File deploy\install-windows-autostart.ps1 -Uninstall
  ```
