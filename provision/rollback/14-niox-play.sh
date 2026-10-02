#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 14-niox-play (Frontend)..."
rm -f /etc/nginx/sites-enabled/niox-play 2>/dev/null || true
rm -f /etc/nginx/sites-available/niox-play 2>/dev/null || true
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

echo "✔ 14-niox-play rollback complete"
