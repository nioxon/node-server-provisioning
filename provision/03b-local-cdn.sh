#!/usr/bin/env bash
set -e
set -o pipefail

echo "🚀 Configuring In-Bus High-Throughput Local HLS CDN & Zero-Buffering Kernel..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q --no-install-recommends ffmpeg

# 1. Setup Local NVMe Storage Paths for Zero-Buffering HLS Video Chunks
MEDIA_BASE="/opt/nioxon/media"
mkdir -p "$MEDIA_BASE/hls/movies"
mkdir -p "$MEDIA_BASE/hls/shows"
mkdir -p "$MEDIA_BASE/hls/masala"
mkdir -p "$MEDIA_BASE/hls/ads"
mkdir -p "$MEDIA_BASE/hls/creators"
mkdir -p "$MEDIA_BASE/apk"

# Ensure web server ownership
chown -R www-data:www-data "$MEDIA_BASE" 2>/dev/null || true
chmod -R 775 "$MEDIA_BASE" 2>/dev/null || true

# 2. Kernel System Tuning (sysctl) for High Concurrent Passenger WiFi Streaming
SYSCTL_CONF="/etc/sysctl.d/99-nioxon-cdn.conf"
mkdir -p /etc/sysctl.d
cat > "$SYSCTL_CONF" <<'EOF'
# NIOXON In-Bus Local CDN Kernel Optimizations
fs.file-max = 2097152
net.core.somaxconn = 65535
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 87380 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_fin_timeout = 15
EOF

# Apply sysctl settings (suppress error if running inside container or mock)
sysctl -p "$SYSCTL_CONF" 2>/dev/null || true

# 3. Enhance Nginx Core Configuration for Zero-Copy AIO Streaming & Gzip
NGINX_CONF="/etc/nginx/nginx.conf"
if [ -f "$NGINX_CONF" ]; then
  # Ensure worker_rlimit_nofile exists
  if ! grep -q "worker_rlimit_nofile" "$NGINX_CONF"; then
    sed -i '/worker_processes/a worker_rlimit_nofile 65535;' "$NGINX_CONF" 2>/dev/null || true
  fi

  # Create a modular conf.d snippet instead of brittle sed modifications in nginx.conf
  mkdir -p /etc/nginx/conf.d
  cat > /etc/nginx/conf.d/nioxon-cdn-tuning.conf <<'EOF'
# NIOXON In-Bus High-Throughput & Zero-Buffering CDN Settings
aio threads;
directio 8m;
open_file_cache max=10000 inactive=1d;
open_file_cache_valid 5m;
open_file_cache_min_uses 1;
server_tokens off;

# High concurrency timeouts and buffers
client_max_body_size 10G;
client_body_buffer_size 128k;
client_header_buffer_size 4k;
large_client_header_buffers 4 16k;

# Gzip compression for API JSON and web assets
gzip on;
gzip_vary on;
gzip_proxied any;
gzip_comp_level 5;
gzip_min_length 256;
gzip_types
    application/atom+xml
    application/javascript
    application/json
    application/ld+json
    application/manifest+json
    application/rss+xml
    application/vnd.geo+json
    application/vnd.ms-fontobject
    application/x-font-ttf
    application/x-web-app-manifest+json
    application/xhtml+xml
    application/xml
    font/opentype
    image/bmp
    image/svg+xml
    image/x-icon
    text/cache-manifest
    text/css
    text/plain
    text/vcard
    text/vnd.rim.location.xloc
    text/vtt
    text/x-component
    text/x-cross-domain-policy;
EOF

fi

nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

echo "✔ In-Bus Local CDN & Zero-Buffering engine configured successfully"
