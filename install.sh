#!/usr/bin/env bash
# ==============================================================================
# NIOXON Server Provisioning - Production Installation Script
# Supports: Ubuntu 20.04/22.04/24.04 LTS & Debian 11/12 (x86_64, aarch64/ARM64)
# ==============================================================================
set -e
set -o pipefail

# Visual styling
BOLD='\033[1m'
GREEN='\033[32m'
RED='\033[31m'
YELLOW='\033[33m'
BLUE='\033[34m'
NC='\033[0m'

echo -e "${BOLD}${BLUE}====================================================${NC}"
echo -e "${BOLD}${GREEN}   🚀 NIOXON In-Bus Edge Server Provisioner        ${NC}"
echo -e "${BOLD}${BLUE}====================================================${NC}"

# 1. Enforce Root Privileges
if [ "$(id -u)" -ne 0 ]; then
  echo -e "${RED}❌ Error: This script must be run as root.${NC}"
  echo -e "   Please run with: ${BOLD}sudo bash install.sh${NC}"
  exit 1
fi

# 2. OS Compatibility Verification
if [ -f /etc/os-release ]; then
  . /etc/os-release
  DISTRO=$ID
  VERSION_ID=${VERSION_ID:-"unknown"}
  echo -e "ℹ️  Detected OS: ${BOLD}${NAME} (${VERSION_ID})${NC} on $(uname -m)"
  
  if [[ "$DISTRO" != "ubuntu" && "$DISTRO" != "debian" ]]; then
    echo -e "${YELLOW}⚠️  Warning: This installer is optimized for Ubuntu and Debian.${NC}"
    echo -e "   Continuing at your own risk..."
  fi
else
  echo -e "${YELLOW}⚠️  Unable to determine Linux distribution via /etc/os-release.${NC}"
fi

# 3. Handle APT locks gracefully
wait_for_apt_lock() {
  local max_wait=120
  local count=0
  while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || \
        fuser /var/lib/apt/lists/lock >/dev/null 2>&1 || \
        fuser /var/lib/dpkg/lock >/dev/null 2>&1; do
    if [ "$count" -ge "$max_wait" ]; then
      echo -e "${RED}❌ Timed out waiting for package manager locks to be released.${NC}"
      exit 1
    fi
    echo -e "${YELLOW}⏳ Waiting for another process (unattended-upgrades/cloud-init) to release APT lock (${count}s)...${NC}"
    sleep 3
    count=$((count + 3))
  done
}

export DEBIAN_FRONTEND=noninteractive
export UCF_FORCE_CONFFOLD=1

echo "📦 Updating package index and ensuring core utilities..."
wait_for_apt_lock
apt-get update -y -q || true
wait_for_apt_lock
apt-get install -y -q --no-install-recommends \
  git curl ca-certificates rsync unzip zip tar procps lsof net-tools ufw python3 dnsmasq

# 4. Source Files Detection & Deployment to /opt/nioxon
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="/opt/nioxon"

mkdir -p "$TARGET_DIR"

if [ -f "$SCRIPT_DIR/bin/nioxon" ] && [ -d "$SCRIPT_DIR/provision" ]; then
  echo -e "📦 Local files detected at: ${BOLD}$SCRIPT_DIR${NC}"
  echo -e "   Syncing repository to $TARGET_DIR..."
  rsync -a --delete \
    --exclude='.git' \
    --exclude='.idea' \
    --exclude='config/runtime.env' \
    --exclude='config/*.log' \
    "$SCRIPT_DIR/" "$TARGET_DIR/"
else
  echo "🌐 Remote installation mode: cloning repository from GitHub..."
  if [ -d "$TARGET_DIR/.git" ]; then
    current_remote=$(cd "$TARGET_DIR" && git config --get remote.origin.url || echo "")
    if [[ "$current_remote" != *"node-server-provisioning"* ]]; then
      echo "🔄 Stale repository remote detected ($current_remote). Refreshing..."
      rm -rf "$TARGET_DIR"
    fi
  fi

  if [ ! -d "$TARGET_DIR/.git" ]; then
    rm -rf "$TARGET_DIR"
    git clone https://github.com/nioxon/node-server-provisioning.git "$TARGET_DIR"
  else
    cd "$TARGET_DIR"
    git fetch --all --prune
    git reset --hard origin/main
    git clean -fd -e config/
  fi
fi

# 5. Permissions & Executable Validation
if [ ! -f "$TARGET_DIR/bin/nioxon" ]; then
  echo -e "${RED}❌ Fatal: bin/nioxon missing in $TARGET_DIR${NC}"
  exit 1
fi

chmod -R 755 "$TARGET_DIR/bin"
chmod -R 755 "$TARGET_DIR/provision"
if [ -d "$TARGET_DIR/ui" ]; then
  chmod 755 "$TARGET_DIR/ui"
  chmod 644 "$TARGET_DIR/ui/"* 2>/dev/null || true
  chmod 755 "$TARGET_DIR/ui/server.py" 2>/dev/null || true
fi
mkdir -p "$TARGET_DIR/config"
chmod 750 "$TARGET_DIR/config"

# 6. Global CLI Symlink Creation (/usr/local/bin)
mkdir -p /usr/local/bin

cat > /usr/local/bin/nioxon <<'EOF'
#!/usr/bin/env bash
exec /opt/nioxon/bin/nioxon "$@"
EOF
chmod 755 /usr/local/bin/nioxon

if [ -f "$TARGET_DIR/bin/niox-hls-packager.sh" ]; then
  cat > /usr/local/bin/niox-hls-packager <<'EOF'
#!/usr/bin/env bash
exec /opt/nioxon/bin/niox-hls-packager.sh "$@"
EOF
  chmod 755 /usr/local/bin/niox-hls-packager
fi

# 7. Always-On Web Setup & Control UI Service (Port 9090, Private LAN/Wi-Fi/Localhost only)
if command -v systemctl >/dev/null 2>&1 && [ -f "$TARGET_DIR/ui/server.py" ] && command -v python3 >/dev/null 2>&1; then
  cat > /etc/systemd/system/nioxon-ui.service <<EOF
[Unit]
Description=NIOXON Edge Setup & Management Web UI (Port 9090)
After=network.target NetworkManager.service

[Service]
Type=simple
Environment=NIOXON_BASE_DIR=${TARGET_DIR}
ExecStart=/usr/bin/python3 ${TARGET_DIR}/ui/server.py --bind 0.0.0.0 --port 9090 --private-only
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable --now nioxon-ui.service 2>/dev/null || true
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
    ufw allow from 192.168.0.0/16 to any port 9090 proto tcp comment 'NIOXON Web UI Private LAN/WiFi' >/dev/null 2>&1 || true
    ufw allow from 10.0.0.0/8 to any port 9090 proto tcp comment 'NIOXON Web UI Private 10/8' >/dev/null 2>&1 || true
    ufw allow from 172.16.0.0/12 to any port 9090 proto tcp comment 'NIOXON Web UI Private 172.16/12' >/dev/null 2>&1 || true
  fi
fi

# 8. Bootstrap EAP225 LAN IP (192.168.1.2) + DHCP so mobile/laptop can reach Setup UI immediately
/usr/local/bin/nioxon ui --service >/dev/null 2>&1 || true

echo -e "\n${BOLD}${GREEN}✔ NIOXON CLI & HLS Packager successfully installed!${NC}"
echo -e "----------------------------------------------------"
echo -e "Available commands:"
echo -e "  ${BOLD}sudo nioxon ui${NC}         → Launch Web Setup & Management UI (easiest)"
echo -e "  ${BOLD}sudo nioxon setup${NC}      → Full interactive configuration & installation"
echo -e "  ${BOLD}sudo nioxon setup -y${NC}   → Unattended deployment using automated defaults"
echo -e "  ${BOLD}sudo nioxon deploy${NC}     → Fast production code update (API + Frontend)"
echo -e "  ${BOLD}sudo nioxon doctor${NC}     → System & service health verification audit"
echo -e "  ${BOLD}sudo nioxon status${NC}     → Check live status of all services & queues"
echo -e "  ${BOLD}sudo nioxon restart${NC}    → Safely restart all media & web services"
echo -e "----------------------------------------------------"

# Support running setup immediately if --setup flag passed
if [[ "$*" == *"--setup"* ]]; then
  echo -e "\n▶ Triggering setup immediately..."
  /usr/local/bin/nioxon setup "$@"
fi
