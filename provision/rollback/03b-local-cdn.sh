#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 03b-local-cdn..."
rm -f /etc/sysctl.d/99-nioxon-cdn.conf 2>/dev/null || true
rm -f /etc/nginx/conf.d/nioxon-cdn-tuning.conf 2>/dev/null || true
sysctl --system 2>/dev/null || true
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
echo "✔ 03b-local-cdn rollback complete"
