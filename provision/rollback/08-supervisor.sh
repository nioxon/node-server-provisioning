#!/usr/bin/env bash
set -e
echo "⏪ Rolling back 08-supervisor..."
systemctl stop supervisor 2>/dev/null || true
echo "✔ 08-supervisor rollback complete"
