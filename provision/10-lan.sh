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
      dhcp6: false
      optional: true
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
    ipv4.method manual ipv4.addresses "$LAN_IP/$LAN_NETMASK" \
    ipv4.never-default yes ipv6.method ignore 2>/dev/null || true
  nmcli connection up "nioxon-lan" 2>/dev/null || true
fi

# 3. Configure USB Wi-Fi WAN Uplink (Server-only internet, never shared to LAN)
if [ -n "${WIFI_IFACE:-}" ] && command -v nmcli >/dev/null 2>&1; then
  echo "📡 Configuring USB Wi-Fi WAN interface ($WIFI_IFACE)..."
  rfkill unblock wifi 2>/dev/null || true
  nmcli radio wifi on 2>/dev/null || true
  nmcli device set "$WIFI_IFACE" managed yes 2>/dev/null || true

  if [ -n "${WIFI_SSID:-}" ]; then
    nmcli connection delete "nioxon-wan" 2>/dev/null || true
    if [ -n "${WIFI_PASSWORD:-}" ]; then
      nmcli connection add type wifi ifname "$WIFI_IFACE" con-name "nioxon-wan" \
        ssid "$WIFI_SSID" wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$WIFI_PASSWORD" \
        connection.autoconnect yes connection.autoconnect-priority 100 \
        ipv4.method auto ipv4.route-metric 100 ipv4.never-default no 2>/dev/null || true
    else
      nmcli connection add type wifi ifname "$WIFI_IFACE" con-name "nioxon-wan" \
        ssid "$WIFI_SSID" \
        connection.autoconnect yes connection.autoconnect-priority 100 \
        ipv4.method auto ipv4.route-metric 100 ipv4.never-default no 2>/dev/null || true
    fi
    nmcli connection up "nioxon-wan" 2>/dev/null || \
      echo "⚠️  Saved Wi-Fi profile 'nioxon-wan' for SSID '$WIFI_SSID' (will auto-connect when in range)"
  fi
fi

# 4. Enforce strict server-only internet (block passenger LAN -> USB Wi-Fi forwarding)
mkdir -p /etc/sysctl.d
cat > /etc/sysctl.d/98-nioxon-no-forward.conf <<'EOF'
# NIOXON Passenger Isolation: keep EAP225 LAN offline-only (no forwarding to WAN)
net.ipv4.ip_forward = 0
EOF
sysctl -p /etc/sysctl.d/98-nioxon-no-forward.conf 2>/dev/null || true

echo "✔ LAN static interface ($LAN_IFACE -> $LAN_IP/$LAN_NETMASK) and WAN isolation configured"
