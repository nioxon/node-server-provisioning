#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 01-security (Firewall & Fail2ban)..."
systemctl stop fail2ban 2>/dev/null || true
systemctl disable fail2ban 2>/dev/null || true
rm -f /etc/fail2ban/jail.local 2>/dev/null || true
rm -f /etc/ssh/sshd_config.d/00-nioxon-password-auth.conf 2>/dev/null || true

# Reset UFW but keep SSH open so operator is not locked out
if command -v ufw >/dev/null 2>&1; then
  ufw --force reset 2>/dev/null || true
  ufw default allow incoming 2>/dev/null || true
  ufw default allow outgoing 2>/dev/null || true
  ufw allow 22/tcp 2>/dev/null || true
  ufw --force disable 2>/dev/null || true
fi

echo "✔ 01-security rollback complete"
