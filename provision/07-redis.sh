#!/usr/bin/env bash
set -e
set -o pipefail

echo "⚡ Installing and configuring Redis Server cache..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q redis-server

REDIS_CONF="/etc/redis/redis.conf"
if [ -f "$REDIS_CONF" ]; then
  # Secure local-only binding
  perl -pi -e 's/^bind .*/bind 127.0.0.1 ::1/' "$REDIS_CONF" 2>/dev/null || true
  
  # Configure maximum memory and LRU eviction policy to protect edge server RAM
  if ! grep -q "maxmemory 256mb" "$REDIS_CONF"; then
    echo -e "\n# NIOXON Edge Cache Limits\nmaxmemory 256mb\nmaxmemory-policy allkeys-lru" >> "$REDIS_CONF"
  fi
fi

systemctl enable redis-server 2>/dev/null || true
systemctl restart redis-server 2>/dev/null || true

echo "✔ Redis cache server configured and running"
