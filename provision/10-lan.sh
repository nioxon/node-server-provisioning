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

# 0. Prevent Ubuntu installer/cloud-init Netplan files from fighting over LAN_IFACE
mkdir -p /opt/nioxon/config/netplan-backup
for f in /etc/netplan/*.yaml /etc/netplan/*.yml; do
  [ -e "$f" ] || continue
  base=$(basename "$f")
  if [ "$base" = "50-nioxon-lan.yaml" ] || [ "$base" = "60-nioxon-wifi.yaml" ]; then
    continue
  fi
  if grep -qE "(${LAN_IFACE}|dhcp4:\s*true|ethernets:)" "$f" 2>/dev/null; then
    mv "$f" "/opt/nioxon/config/netplan-backup/${base}.bak" 2>/dev/null || true
  fi
done

# Choose active Netplan renderer
NP_RENDERER="networkd"
if systemctl is-active --quiet NetworkManager 2>/dev/null; then
  NP_RENDERER="NetworkManager"
fi

# Keep static IP 192.168.1.2 up on LAN_IFACE even when EAP225 reboots or link drops briefly
if [ -d /etc/NetworkManager ]; then
  mkdir -p /etc/NetworkManager/conf.d
  cat > /etc/NetworkManager/conf.d/99-nioxon-lan-carrier.conf <<EOF
[device-nioxon-lan]
match-device=interface-name:${LAN_IFACE}
ignore-carrier=true
EOF
fi

# 1. Use Netplan if present (Ubuntu standard)
if command -v netplan >/dev/null 2>&1; then
  mkdir -p /etc/netplan
  NETPLAN_FILE="/etc/netplan/50-nioxon-lan.yaml"

  cat > "$NETPLAN_FILE" <<EOF
network:
  version: 2
  renderer: ${NP_RENDERER}
  ethernets:
    ${LAN_IFACE}:
      dhcp4: false
      dhcp6: false
      optional: true
      ignore-carrier: true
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

# Guarantee LAN IP is bound immediately on the interface
if command -v ip >/dev/null 2>&1 && [ -d "/sys/class/net/$LAN_IFACE" ]; then
  ip link set dev "$LAN_IFACE" up 2>/dev/null || true
  ip addr replace "${LAN_IP}/${LAN_NETMASK}" dev "$LAN_IFACE" 2>/dev/null || true
fi

# 3. Configure USB Wi-Fi WAN Uplink in Netplan (Server-only internet, never shared to LAN)
if [ -n "${WIFI_IFACE:-}" ]; then
  echo "📡 Configuring USB Wi-Fi WAN interface ($WIFI_IFACE) via Netplan..."
  rfkill unblock wifi 2>/dev/null || true
  if command -v nmcli >/dev/null 2>&1; then
    nmcli radio wifi on 2>/dev/null || true
    nmcli device set "$WIFI_IFACE" managed yes 2>/dev/null || true
  fi

  if [ -n "${WIFI_SSID:-}" ] && command -v netplan >/dev/null 2>&1; then
    nmcli connection delete "nioxon-wan" 2>/dev/null || true
    WIFI_NETPLAN_FILE="/etc/netplan/60-nioxon-wifi.yaml"
    ESC_SSID=$(printf '%s' "$WIFI_SSID" | sed 's/\\/\\\\/g; s/"/\\"/g')
    if [ -n "${WIFI_PASSWORD:-}" ]; then
      ESC_PASS=$(printf '%s' "$WIFI_PASSWORD" | sed 's/\\/\\\\/g; s/"/\\"/g')
      AP_BLOCK="        \"${ESC_SSID}\":\n          password: \"${ESC_PASS}\""
    else
      AP_BLOCK="        \"${ESC_SSID}\": {}"
    fi

    mkdir -p /etc/netplan
    cat > "$WIFI_NETPLAN_FILE" <<EOF
network:
  version: 2
  renderer: NetworkManager
  wifis:
    ${WIFI_IFACE}:
      optional: true
      dhcp4: true
      dhcp6: false
      access-points:
$(printf '%b\n' "$AP_BLOCK")
EOF
    chmod 600 "$WIFI_NETPLAN_FILE"
    chown root:root "$WIFI_NETPLAN_FILE" 2>/dev/null || true
    netplan generate 2>/dev/null || true
    netplan apply 2>/dev/null || \
      echo "⚠️  Saved Netplan Wi-Fi config '$WIFI_NETPLAN_FILE' for SSID '$WIFI_SSID' (will auto-connect when in range)"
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
