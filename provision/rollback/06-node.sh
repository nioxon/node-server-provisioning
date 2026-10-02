#!/usr/bin/env bash
set -e
echo "⏪ Rolling back 06-node..."
pm2 kill 2>/dev/null || true
echo "✔ 06-node rollback complete"
