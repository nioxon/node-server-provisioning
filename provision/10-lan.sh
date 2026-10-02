#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🌐 Configuring LAN static IP ($LAN_IP/$LAN_NETMASK on $LAN_IFACE)..."

if [ -z "$LAN_IFACE" ] || [ -z "$LAN_IP" ] || [ -z "$LAN_NETMASK" ]; then
  echo "❌ LAN configuration missing in runtime.env"
  exit 1
fi

# 1. Use Netplan if present (Ubuntu standard)
if command -v netplan >/dev/null 2>&1; then
  mkdir -p /etc/netplan
  NETPLAN_FILE="/etc/netplan/50-nioxon-lan.yaml"

  cat > "$NETPLAN_FILE" <<EOF
network:
  version: 2
  renderer: NetworkManager
  ethernets:
    ${LAN_IFACE}:
      dhcp4: false
      addresses:
        - ${LAN_IP}/${LAN_NETMASK}
EOF

  chmod 600 "$NETPLAN_FILE"
  chown root:root "$NETPLAN_FILE" 2>/dev/null || true

  netplan generate 2>/dev/null || true
  netplan apply 2>/dev/null || true

# 2. Fallback to nmcli if Netplan is absent (Debian with NetworkManager)
elif command -v nmcli >/dev/null 2>&1; then
  nmcli connection delete "nioxon-lan" 2>/dev/null || true
  nmcli connection add type ethernet ifname "$LAN_IFACE" con-name "nioxon-lan" \
    ip4 "$LAN_IP/$LAN_NETMASK" gw4 "" 2>/dev/null || true
  nmcli connection up "nioxon-lan" 2>/dev/null || true
fi

echo "✔ LAN static network interface configured ($LAN_IFACE -> $LAN_IP/$LAN_NETMASK)"
