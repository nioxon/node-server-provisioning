#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🌐 Configuring Captive DNS & DHCP (Dnsmasq)..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q dnsmasq

# 1. Resolve port 53 conflict with systemd-resolved if present
if systemctl is-active --quiet systemd-resolved 2>/dev/null; then
  echo "🔧 Adjusting systemd-resolved to prevent port 53 collision..."
  mkdir -p /etc/systemd/resolved.conf.d
  cat > /etc/systemd/resolved.conf.d/nioxon-dns.conf <<'EOF'
[Resolve]
DNSStubListener=no
EOF
  systemctl restart systemd-resolved 2>/dev/null || true
fi

# 2. Write Dnsmasq Configuration
mkdir -p /etc/dnsmasq.d

cat > /etc/dnsmasq.d/nioxon.conf <<EOF
# NIOXON In-Bus Local Captive DNS
interface=${LAN_IFACE}
bind-interfaces
listen-address=${LAN_IP},127.0.0.1

no-resolv
domain-needed
bogus-priv

# Upstream DNS servers for external gateway connectivity
server=1.1.1.1
server=8.8.8.8

# Explicit Local Hostname Resolvers
address=/${SITE_DOMAIN}/${LAN_IP}
address=/api.${SITE_DOMAIN}/${LAN_IP}
address=/ott-api.test/${LAN_IP}

# Captive Portal Wildcard: Routes all other domains to local box
address=/#/${LAN_IP}
EOF

# 3. Configure DHCP Server if enabled
if [ "$ENABLE_DHCP" = "true" ]; then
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
EOF
fi

# 4. Restart & Enable Dnsmasq
systemctl enable dnsmasq 2>/dev/null || true
systemctl restart dnsmasq 2>/dev/null || true

echo "✔ Captive DNS/DHCP configured successfully"
