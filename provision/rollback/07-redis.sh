#!/usr/bin/env bash
set -e
echo "⏪ Rolling back 07-redis..."
systemctl stop redis-server 2>/dev/null || true
echo "✔ 07-redis rollback complete"
