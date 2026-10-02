#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 05-mysql..."
rm -f /etc/mysql/conf.d/99-nioxon.cnf 2>/dev/null || true
systemctl restart mysql 2>/dev/null || true
echo "✔ 05-mysql rollback complete"
