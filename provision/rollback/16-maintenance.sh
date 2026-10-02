#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 16-maintenance..."
rm -f /etc/logrotate.d/nioxon 2>/dev/null || true
rm -f /etc/cron.daily/nioxon-maintenance 2>/dev/null || true

echo "✔ 16-maintenance rollback complete"
