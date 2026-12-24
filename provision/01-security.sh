#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🔒 Configuring SSH access, Fail2ban, and UFW firewall..."

export DEBIAN_FRONTEND=noninteractive
if ! command -v ufw >/dev/null 2>&1 || ! command -v sshd >/dev/null 2>&1 || ! command -v fail2ban-client >/dev/null 2>&1; then
  apt-get install -y -q ufw openssh-server fail2ban
fi

# 1. Configure SSH safely
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-nioxon-password-auth.conf <<'EOF'
PasswordAuthentication yes
PubkeyAuthentication yes
PermitRootLogin no
UsePAM yes
EOF

# Ensure sshd_config includes sshd_config.d/*.conf
if [ -f /etc/ssh/sshd_config ] && ! grep -q "Include /etc/ssh/sshd_config.d/\*.conf" /etc/ssh/sshd_config; then
  echo "Include /etc/ssh/sshd_config.d/*.conf" >> /etc/ssh/sshd_config
fi

# Detect configured SSH port (default to 22)
SSH_PORT="22"
if command -v sshd >/dev/null 2>&1; then
  DETECTED_PORT=$(sshd -T 2>/dev/null | grep -i '^port ' | awk '{print $2}' || true)
  [ -n "$DETECTED_PORT" ] && SSH_PORT="$DETECTED_PORT"
  sshd -t 2>/dev/null || true
fi

systemctl enable --now ssh 2>/dev/null || systemctl enable --now sshd 2>/dev/null || true

# 2. Configure Fail2ban for SSH brute-force defense
if [ -d /etc/fail2ban ]; then
  cat > /etc/fail2ban/jail.local <<EOF
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled = true
port = $SSH_PORT
EOF
  systemctl enable --now fail2ban 2>/dev/null || true
fi

# 3. Configure UFW Firewall
# Reset rules to known clean state while keeping SSH safe
ufw --force reset 2>/dev/null || true
ufw --force default deny incoming
ufw --force default allow outgoing

# Allow loopback traffic
ufw allow in on lo to any 2>/dev/null || true
ufw allow out on lo to any 2>/dev/null || true

# Allow SSH on detected port
ufw allow "$SSH_PORT"/tcp comment 'SSH'

# Allow Web Traffic (HTTP 80 and HTTPS 443)
ufw allow 80/tcp comment 'HTTP'
ufw allow 443/tcp comment 'HTTPS'

# Allow Setup & Control UI (9090 HTTP & 9443 HTTPS) on local LAN and private RFC1918 Wi-Fi networks only (never public WAN)
ufw allow from 192.168.0.0/16 to any port 9090 proto tcp comment 'NIOXON Web UI Private LAN/WiFi' 2>/dev/null || true
ufw allow from 10.0.0.0/8 to any port 9090 proto tcp comment 'NIOXON Web UI Private 10/8' 2>/dev/null || true
ufw allow from 172.16.0.0/12 to any port 9090 proto tcp comment 'NIOXON Web UI Private 172.16/12' 2>/dev/null || true
ufw allow from 192.168.0.0/16 to any port 9443 proto tcp comment 'NIOXON Web UI HTTPS LAN/WiFi' 2>/dev/null || true
ufw allow from 10.0.0.0/8 to any port 9443 proto tcp comment 'NIOXON Web UI HTTPS 10/8' 2>/dev/null || true
ufw allow from 172.16.0.0/12 to any port 9443 proto tcp comment 'NIOXON Web UI HTTPS 172.16/12' 2>/dev/null || true

# Allow DHCP Discover broadcasts (0.0.0.0:68 -> 255.255.255.255:67) when DHCP is enabled
if [ "${ENABLE_DHCP:-true}" != "false" ]; then
  ufw allow in proto udp from any port 68 to any port 67 comment 'DHCP Discover Broadcast' 2>/dev/null || true
fi

# Restrict DNS (53), DHCP (67/68), and Setup UI (9090) to the local in-bus LAN interface
if [ -n "$LAN_IFACE" ]; then
  ufw allow in on "$LAN_IFACE" to any port 53 proto udp comment 'Captive DNS UDP'
  ufw allow in on "$LAN_IFACE" to any port 53 proto tcp comment 'Captive DNS TCP'
  ufw allow in on "$LAN_IFACE" to any port 9090 proto tcp comment 'NIOXON Web UI LAN'
  
  if [ "${ENABLE_DHCP:-true}" != "false" ]; then
    ufw allow in on "$LAN_IFACE" to any port 67 proto udp comment 'Captive DHCP Server'
    ufw allow in on "$LAN_IFACE" to any port 68 proto udp comment 'Captive DHCP Client'
  fi
fi

# Enable UFW
ufw --force enable

echo "✔ Security, Fail2ban, and UFW firewall configured successfully (SSH port $SSH_PORT)"
