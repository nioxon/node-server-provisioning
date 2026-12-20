#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 11-dns..."
rm -f /etc/dnsmasq.d/nioxon.conf 2>/dev/null || true
rm -f /etc/systemd/resolved.conf.d/nioxon-dns.conf 2>/dev/null || true
systemctl restart systemd-resolved 2>/dev/null || true
systemctl stop dnsmasq 2>/dev/null || true
systemctl disable dnsmasq 2>/dev/null || true
echo "✔ 11-dns rollback complete"
