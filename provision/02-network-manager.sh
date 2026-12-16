#!/usr/bin/env bash
set -e
set -o pipefail

echo "🔌 Installing and enabling NetworkManager + USB Wi-Fi tools..."
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q --no-install-recommends network-manager wpasupplicant iw rfkill
rfkill unblock wifi 2>/dev/null || true
systemctl enable --now NetworkManager 2>/dev/null || true
echo "✔ NetworkManager and Wi-Fi stack are active"
