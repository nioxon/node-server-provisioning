#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 15-monitoring..."
supervisorctl stop api-health-monitor 2>/dev/null || true
rm -f /etc/supervisor/conf.d/api-health-monitor.conf 2>/dev/null || true
supervisorctl reread 2>/dev/null || true
supervisorctl update 2>/dev/null || true
rm -rf /opt/nioxon/monitoring 2>/dev/null || true

echo "✔ 15-monitoring rollback complete"
