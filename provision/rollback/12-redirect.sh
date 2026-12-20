#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 12-redirect..."
rm -f /etc/nginx/sites-enabled/captive 2>/dev/null || true
rm -f /etc/nginx/sites-available/captive 2>/dev/null || true
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
echo "✔ 12-redirect rollback complete"
