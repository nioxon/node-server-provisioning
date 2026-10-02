#!/usr/bin/env bash
set -e
echo "⏪ Rolling back 03-nginx..."
systemctl stop nginx 2>/dev/null || true
echo "✔ 03-nginx rollback complete"
