#!/usr/bin/env bash
set -e
set -o pipefail

echo "🌐 Installing and enabling Nginx web server..."
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q --no-install-recommends nginx
systemctl enable --now nginx 2>/dev/null || true
echo "✔ Nginx web server installed and active"
