#!/usr/bin/env bash
set -e
set -o pipefail

echo "🟢 Installing Node.js LTS (v20) and global tooling..."

export DEBIAN_FRONTEND=noninteractive

# Install NodeSource official LTS repository
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v20* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y -q nodejs build-essential
fi

# Ensure npm and global tools
npm install -g pm2 --loglevel=error || true

echo "✔ Node.js $(node -v) and npm $(npm -v) ready"
