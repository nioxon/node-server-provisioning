#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 13-ott-api (Laravel API & Workers)..."
supervisorctl stop ott-api-worker:* 2>/dev/null || true
rm -f /etc/supervisor/conf.d/ott-api-worker.conf 2>/dev/null || true
supervisorctl reread 2>/dev/null || true
supervisorctl update 2>/dev/null || true

rm -f /etc/cron.d/nioxplay-scheduler 2>/dev/null || true
rm -f /etc/nginx/sites-enabled/ott-api 2>/dev/null || true
rm -f /etc/nginx/sites-available/ott-api 2>/dev/null || true
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

echo "✔ 13-ott-api rollback complete"
