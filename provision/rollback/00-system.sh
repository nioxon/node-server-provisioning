#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 00-system..."
rm -f /tmp/nioxon* 2>/dev/null || true
echo "✔ 00-system rollback complete"
