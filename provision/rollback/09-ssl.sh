#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 09-ssl..."
rm -f /etc/nginx/ssl/* 2>/dev/null || true
rm -f /etc/nginx/snippets/nioxon-ssl.conf 2>/dev/null || true
rm -f /usr/local/share/ca-certificates/NioxonCA.crt 2>/dev/null || true
rm -f /var/www/captive/ca.crt 2>/dev/null || true
update-ca-certificates --fresh 2>/dev/null || true
echo "✔ 09-ssl rollback complete"
