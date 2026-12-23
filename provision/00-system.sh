#!/usr/bin/env bash
set -e
set -o pipefail

echo "🔄 Updating system and installing base production packages..."

export DEBIAN_FRONTEND=noninteractive
export UCF_FORCE_CONFFOLD=1
APT_OPTS="-y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"

# Wait for apt lock if another process holds it
wait_for_apt_lock() {
  local count=0
  while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || \
        fuser /var/lib/apt/lists/lock >/dev/null 2>&1 || \
        fuser /var/lib/dpkg/lock >/dev/null 2>&1; do
    if [ "$count" -ge 120 ]; then
      echo "❌ Timeout waiting for APT lock"
      break
    fi
    echo "⏳ Waiting for APT lock (${count}s)..."
    sleep 3
    count=$((count + 3))
  done
}

wait_for_apt_lock
apt-get update -y -q || true

wait_for_apt_lock
apt-get upgrade $APT_OPTS || true

wait_for_apt_lock
apt-get install $APT_OPTS --no-install-recommends \
  software-properties-common rsync unzip zip tar curl wget ca-certificates \
  nano vim net-tools lsof iputils-ping dnsutils util-linux htop iotop \
  jq logrotate cron fail2ban systemd-timesyncd ufw

# Ensure time synchronization is enabled for offline/online clock stability
if command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-ntp true 2>/dev/null || true
fi

echo "✔ System base packages updated and verified successfully"
