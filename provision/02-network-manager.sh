#!/usr/bin/env bash
set -e
set -o pipefail

echo "🔌 Installing and enabling NetworkManager..."
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q --no-install-recommends network-manager
systemctl enable --now NetworkManager 2>/dev/null || true
echo "✔ NetworkManager is active"
