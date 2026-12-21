#!/usr/bin/env bash
set -e
set -o pipefail

PASSED_LAN_IFACE="${LAN_IFACE:-}"
PASSED_LAN_IP="${LAN_IP:-}"
PASSED_SITE_DOMAIN="${SITE_DOMAIN:-}"

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

LAN_IFACE="${LAN_IFACE:-$PASSED_LAN_IFACE}"
LAN_IP="${LAN_IP:-${PASSED_LAN_IP:-192.168.1.2}}"
SITE_DOMAIN="${SITE_DOMAIN:-${PASSED_SITE_DOMAIN:-nioxplay.lan}}"

echo "🌐 Configuring Captive DNS & DHCP (Dnsmasq)..."

if ! command -v dnsmasq >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get install -y -q dnsmasq
fi

# 1. Keep systemd-resolved active for the server's own WAN DNS (USB Wi-Fi),
#    and clean up any legacy nioxon-dns override that disabled stub listener.
if [ -f /etc/systemd/resolved.conf.d/nioxon-dns.conf ]; then
  rm -f /etc/systemd/resolved.conf.d/nioxon-dns.conf
  systemctl restart systemd-resolved 2>/dev/null || true
fi

# Prevent dnsmasq's Debian/Ubuntu init script from hijacking host /etc/resolv.conf
if [ -f /etc/default/dnsmasq ] && ! grep -q '^DNSMASQ_EXCEPT=' /etc/default/dnsmasq 2>/dev/null; then
  echo 'DNSMASQ_EXCEPT="lo"' >> /etc/default/dnsmasq
fi

# Ensure /etc/dnsmasq.conf loads /etc/dnsmasq.d/*.conf
if [ -f /etc/dnsmasq.conf ] && ! grep -qE '^\s*conf-dir=/etc/dnsmasq\.d' /etc/dnsmasq.conf 2>/dev/null; then
  echo 'conf-dir=/etc/dnsmasq.d,.dpkg-dist,.dpkg-old,.dpkg-new' >> /etc/dnsmasq.conf
fi

# 2. Write Dnsmasq Configuration (bound ONLY to LAN_IFACE / LAN_IP so host WAN DNS stays intact)
mkdir -p /etc/dnsmasq.d

cat > /etc/dnsmasq.d/nioxon.conf <<EOF
# NIOXON In-Bus Local Captive DNS & DHCP (EAP225 LAN only)
# Note: omit listen-address here so dnsmasq receives 255.255.255.255:67 DHCP broadcasts
interface=${LAN_IFACE}
except-interface=lo
bind-dynamic

no-resolv
domain-needed
bogus-priv

# Explicit Local Hostname Resolvers
address=/${SITE_DOMAIN}/${LAN_IP}
address=/api.${SITE_DOMAIN}/${LAN_IP}
address=/ott-api.test/${LAN_IP}

# Captive Portal Wildcard: Keeps passenger devices local-only on the edge box
address=/#/${LAN_IP}
EOF

# 3. Configure DHCP Server (default enabled unless explicitly "false")
if [ "${ENABLE_DHCP:-true}" != "false" ]; then
  echo "📶 Enabling DHCP Server on ${LAN_IFACE}..."
  IP_PREFIX=$(echo "$LAN_IP" | cut -d. -f1-3)
  DHCP_RANGE_START="${IP_PREFIX}.50"
  DHCP_RANGE_END="${IP_PREFIX}.220"
  
  cat >> /etc/dnsmasq.d/nioxon.conf <<EOF

# DHCP Dynamic Pool for Passenger Devices
dhcp-range=${DHCP_RANGE_START},${DHCP_RANGE_END},255.255.255.0,12h
dhcp-option=option:router,${LAN_IP}
dhcp-option=option:dns-server,${LAN_IP}
dhcp-authoritative
log-dhcp
EOF
fi

# 4. Validate, Restart & Enable Dnsmasq
dnsmasq --test 2>/dev/null || true
systemctl enable dnsmasq 2>/dev/null || true
systemctl restart dnsmasq 2>/dev/null || true

# Ensure DHCP/DNS ports are allowed on LAN_IFACE if UFW is active
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
  ufw allow in proto udp from any port 68 to any port 67 comment 'DHCP Discover Broadcast' >/dev/null 2>&1 || true
  ufw allow in on "${LAN_IFACE}" to any port 67 proto udp comment 'Captive DHCP Server' >/dev/null 2>&1 || true
  ufw allow in on "${LAN_IFACE}" to any port 53 proto udp comment 'Captive DNS UDP' >/dev/null 2>&1 || true
  ufw allow in on "${LAN_IFACE}" to any port 53 proto tcp comment 'Captive DNS TCP' >/dev/null 2>&1 || true
fi

echo "✔ Captive DNS/DHCP configured successfully"
