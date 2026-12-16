#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🌐 Configuring Captive DNS & DHCP (Dnsmasq)..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q dnsmasq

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

# 2. Write Dnsmasq Configuration (bound ONLY to LAN_IFACE / LAN_IP so host WAN DNS stays intact)
mkdir -p /etc/dnsmasq.d

cat > /etc/dnsmasq.d/nioxon.conf <<EOF
# NIOXON In-Bus Local Captive DNS (EAP225 LAN only)
interface=${LAN_IFACE}
except-interface=lo
bind-dynamic
listen-address=${LAN_IP}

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
