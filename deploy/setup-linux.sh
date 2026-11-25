#!/usr/bin/env bash
set -euo pipefail

# ZenBot One-Command Linux VM Bootstrapper (Oracle Cloud / Google Cloud Always Free)
# Installs Node 24 LTS, optional 1GB swap (recommended for GCP e2-micro 1GB RAM),
# locks down permissions on zen.env & security.env, and enables systemd auto-restart.

APP_DIR="${1:-/opt/zenbot}"
SERVICE_USER="zenbot"

echo "=== ZenBot 24/7 Cloud Setup (${APP_DIR}) ==="

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (e.g., sudo bash deploy/setup-linux.sh)"
  exit 1
fi

# 1. Optional 1GB swap for low-RAM VMs (e.g. GCP e2-micro 1GB)
TOTAL_MEM_MB=$(free -m | awk '/^Mem:/{print $2}')
if [ "${TOTAL_MEM_MB}" -lt 1500 ] && [ ! -f /swapfile ]; then
  echo "[1/5] Detected ${TOTAL_MEM_MB}MB RAM — creating 1GB swapfile for Node headroom..."
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Install Node.js 24 LTS if missing or older than v22
NEED_NODE=true
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -v | sed 's/v//' | cut -d. -f1)
  if [ "${NODE_MAJOR}" -ge 22 ]; then
    NEED_NODE=false
  fi
fi

if [ "${NEED_NODE}" = true ]; then
  echo "[2/5] Installing Node.js 24 LTS..."
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg git
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
else
  echo "[2/5] Node $(node -v) already installed."
fi

# 3. Create dedicated non-login system user & copy files
id -u "${SERVICE_USER}" >/dev/null 2>&1 || useradd --system --home-dir "${APP_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
mkdir -p "${APP_DIR}/data"

if [ "$(pwd)" != "${APP_DIR}" ]; then
  echo "[3/5] Syncing project to ${APP_DIR}..."
  cp -r index.js package.json package-lock.json src scripts deploy "${APP_DIR}/"
fi

cd "${APP_DIR}"
npm ci --omit=dev

# 4. Secure env files
for envf in zen.env security.env; do
  if [ -f "${APP_DIR}/${envf}" ]; then
    chmod 600 "${APP_DIR}/${envf}"
  fi
done
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}"

# 5. Install and enable systemd service
echo "[5/5] Installing systemd service zenbot.service..."
cp "${APP_DIR}/deploy/zenbot.service" /etc/systemd/system/zenbot.service
systemctl daemon-reload
systemctl enable zenbot.service

echo ""
echo "Setup complete! Next steps:"
echo "  1. Ensure ${APP_DIR}/zen.env and ${APP_DIR}/security.env exist (chmod 600)."
echo "  2. Start 24/7 service:   sudo systemctl start zenbot"
echo "  3. Watch live logs:      sudo journalctl -u zenbot -f"
echo "  4. Check health:         curl http://127.0.0.1:3000/health"
