#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 10-lan..."
rm -f /etc/netplan/50-nioxon-lan.yaml 2>/dev/null || true
rm -f /etc/sysctl.d/98-nioxon-no-forward.conf 2>/dev/null || true
if command -v nmcli >/dev/null 2>&1; then
  nmcli connection delete "nioxon-lan" 2>/dev/null || true
  nmcli connection delete "nioxon-wan" 2>/dev/null || true
fi
netplan apply 2>/dev/null || true
echo "✔ 10-lan rollback complete"
