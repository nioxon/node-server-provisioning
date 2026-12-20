#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
ENV_GITHUB_PAT="${GITHUB_PAT:-}"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"
GITHUB_PAT="${GITHUB_PAT:-$ENV_GITHUB_PAT}"

echo "▶ Setting up NioxPlay Frontend (Vue/Vite SPA)..."

FRONTEND_DIR="/var/www/nioxplay/frontend"
mkdir -p /var/www/nioxplay

get_git_clone_url() {
  local raw_url="$1"
  local token="$2"
  if [ -n "$token" ] && [[ "$raw_url" == https://* ]] && [[ "$raw_url" != *"@"* ]]; then
    local clean_url="${raw_url#https://}"
    echo "https://x-access-token:${token}@${clean_url}"
  else
    echo "$raw_url"
  fi
}

# ------------------------------------------------------------------------------
# 0. Fetch Frontend Codebase
# ------------------------------------------------------------------------------
if [ "$APP_SOURCE_TYPE" = "git" ]; then
  if [ -z "$GITHUB_PAT" ] && [[ "$FRONTEND_SOURCE_VALUE" == https://github.com/* ]] && [[ "$FRONTEND_SOURCE_VALUE" != *"@"* ]] && [ ! -f /root/.git-credentials ]; then
    echo "❌ GitHub authentication required: $FRONTEND_SOURCE_VALUE is a private repository, and GITHUB_PAT is empty in $RUNTIME_ENV."
    echo "   Fix this using any option below, then run 'sudo nioxon retry':"
    echo "     1) Web UI: Enter your GitHub Personal Access Token (PAT) and save config"
    echo "     2) CLI:    Run 'sudo nioxon configure' and paste your GitHub PAT"
    echo "     3) Direct: Add GITHUB_PAT=\"ghp_...\" to $RUNTIME_ENV"
    exit 1
  fi
  CLONE_URL=$(get_git_clone_url "$FRONTEND_SOURCE_VALUE" "$GITHUB_PAT")
  if [ -d "$FRONTEND_DIR/.git" ]; then
    echo "▶ Updating existing Frontend repository..."
    cd "$FRONTEND_DIR"
    git remote set-url origin "$CLONE_URL" 2>/dev/null || true
    GIT_TERMINAL_PROMPT=0 git fetch --all --prune
    git reset --hard origin/main 2>/dev/null || git reset --hard origin/master 2>/dev/null || true
  else
    echo "▶ Cloning Frontend from Git..."
    rm -rf "$FRONTEND_DIR"
    GIT_TERMINAL_PROMPT=0 git clone "$CLONE_URL" "$FRONTEND_DIR"
  fi

elif [ "$APP_SOURCE_TYPE" = "local" ]; then
  if [ -z "$FRONTEND_SOURCE_VALUE" ] || [ ! -d "$FRONTEND_SOURCE_VALUE" ]; then
    echo "❌ Local Frontend source directory not found: $FRONTEND_SOURCE_VALUE"
    exit 1
  fi
  echo "▶ Copying Frontend from local path..."
  mkdir -p "$FRONTEND_DIR"
  rsync -a --delete --exclude='node_modules' --exclude='dist' "$FRONTEND_SOURCE_VALUE/" "$FRONTEND_DIR/"

else
  # USB Mode
  echo "▶ Scanning USB for Frontend zip/folder..."
  USB_BASE="/media"
  USB_FRONT_PATH=""
  for d in $USB_BASE/* /mnt/*; do
    if [ -d "$d/$FRONTEND_SOURCE_VALUE" ] || [ -f "$d/${FRONTEND_SOURCE_VALUE}.zip" ]; then
      USB_FRONT_PATH="$d"
      break
    fi
  done

  if [ -z "$USB_FRONT_PATH" ]; then
    echo "❌ Frontend files not found on USB (Expected folder '$FRONTEND_SOURCE_VALUE' or zip '${FRONTEND_SOURCE_VALUE}.zip')"
    exit 1
  fi

  if [ -d "$USB_FRONT_PATH/$FRONTEND_SOURCE_VALUE" ]; then
    rsync -a --delete --exclude='node_modules' --exclude='dist' "$USB_FRONT_PATH/$FRONTEND_SOURCE_VALUE/" "$FRONTEND_DIR/"
  else
    mkdir -p "$FRONTEND_DIR"
    unzip -q -o "$USB_FRONT_PATH/${FRONTEND_SOURCE_VALUE}.zip" -d "$FRONTEND_DIR"
  fi
fi

cd "$FRONTEND_DIR"

# ------------------------------------------------------------------------------
# 1. Configure Environment Endpoints
# ------------------------------------------------------------------------------
echo "▶ Configuring frontend environment variables..."
cat > .env.production <<EOF
VITE_API_BASE_URL=http://api.${SITE_DOMAIN}/api/v1
VITE_SITE_DOMAIN=${SITE_DOMAIN}
EOF
cp .env.production .env

# Resilient inline patching to support repositories with hardcoded domains
if [ -f "src/store/api.js" ]; then
  perl -pi -e "s|'https://nioxplay.nioxon.cloud/api/v1'|import.meta.env.VITE_API_BASE_URL \|\| 'https://nioxplay.nioxon.cloud/api/v1'|g" src/store/api.js 2>/dev/null || true
fi

# ------------------------------------------------------------------------------
# 2. Install Node Dependencies & Build Production Bundle
# ------------------------------------------------------------------------------
echo "▶ Installing Node dependencies (production)..."
export NODE_OPTIONS="--max-old-space-size=2048"
npm install --legacy-peer-deps --no-audit --no-fund --loglevel=error

echo "▶ Compiling frontend static assets (Vite)..."
npm run build -- --mode production || {
  echo "⚠ Build failed on first attempt. Clearing caches and retrying..."
  rm -rf node_modules/.vite
  npm run build -- --mode production
}

# ------------------------------------------------------------------------------
# 3. Nginx Virtual Host for Frontend (HTTP & HTTPS)
# ------------------------------------------------------------------------------
echo "▶ Configuring Nginx Virtual Host for Frontend..."
NGINX_FRONTEND_CONFIG="/etc/nginx/sites-available/niox-play"

cat > "$NGINX_FRONTEND_CONFIG" <<EOF
server {
    listen 80;
    listen 443 ssl;
    server_name ${SITE_DOMAIN};
    root ${FRONTEND_DIR}/dist;

    # SSL Configuration
    ssl_certificate /etc/nginx/ssl/wildcard.${SITE_DOMAIN}.crt;
    ssl_certificate_key /etc/nginx/ssl/wildcard.${SITE_DOMAIN}.key;
    include /etc/nginx/snippets/nioxon-ssl.conf;

    index index.html;
    charset utf-8;

    # Immutable Cache for Hashed Static Assets
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        access_log off;
    }

    # Freshness for HTML Entrypoint
    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate";
        expires -1;
    }

    # Direct Offline Android APK Download Endpoint
    location = /nioxplay.apk {
        alias /opt/nioxon/media/apk/nioxplay.apk;
        default_type application/vnd.android.package-archive;
        add_header Content-Disposition 'attachment; filename="nioxplay.apk"';
        add_header Cache-Control "no-cache, must-revalidate";
        sendfile on;
    }

    # SPA Fallback Routing
    location / {
        try_files \$uri \$uri/ /index.html;
    }
    
    location = /favicon.ico { access_log off; log_not_found off; }
    location = /robots.txt  { access_log off; log_not_found off; }

    location ~ /\.(?!well-known).* {
        deny all;
    }
}
EOF

ln -sf "$NGINX_FRONTEND_CONFIG" /etc/nginx/sites-enabled/niox-play
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

# ------------------------------------------------------------------------------
# 4. Storage & Permissions
# ------------------------------------------------------------------------------
chown -R www-data:www-data "$FRONTEND_DIR" 2>/dev/null || true

echo "✔ NioxPlay Frontend setup completed successfully"
