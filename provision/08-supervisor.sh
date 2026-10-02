#!/usr/bin/env bash
set -e
set -o pipefail

echo "⚙️ Installing and enabling Supervisor daemon..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q supervisor

mkdir -p /etc/supervisor/conf.d
systemctl enable supervisor 2>/dev/null || true
systemctl restart supervisor 2>/dev/null || true

echo "✔ Supervisor daemon active"
