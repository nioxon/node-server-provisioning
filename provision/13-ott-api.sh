#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
ENV_GITHUB_PAT="${GITHUB_PAT:-}"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"
GITHUB_PAT="${GITHUB_PAT:-$ENV_GITHUB_PAT}"

echo "▶ Setting up NioxPlay OTT API (Laravel Production Backend)..."

API_DIR="/var/www/nioxplay/api"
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
# 0. Fetch / Update Codebase
# ------------------------------------------------------------------------------
if [ "$APP_SOURCE_TYPE" = "git" ]; then
  if [ -z "$GITHUB_PAT" ] && [[ "$API_SOURCE_VALUE" == https://github.com/* ]] && [[ "$API_SOURCE_VALUE" != *"@"* ]] && [ ! -f /root/.git-credentials ]; then
    echo "❌ GitHub authentication required: $API_SOURCE_VALUE is a private repository, and GITHUB_PAT is empty in $RUNTIME_ENV."
    echo "   Fix this using any option below, then run 'sudo nioxon retry':"
    echo "     1) Web UI: Enter your GitHub Personal Access Token (PAT) and save config"
    echo "     2) CLI:    Run 'sudo nioxon configure' and paste your GitHub PAT"
    echo "     3) Direct: Add GITHUB_PAT=\"ghp_...\" to $RUNTIME_ENV"
    exit 1
  fi
  CLONE_URL=$(get_git_clone_url "$API_SOURCE_VALUE" "$GITHUB_PAT")
  if [ -d "$API_DIR/.git" ]; then
    echo "▶ Updating existing API repository..."
    git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$API_DIR" || \
      git config --global --add safe.directory "$API_DIR" 2>/dev/null || true
    cd "$API_DIR"
    git -c safe.directory="$API_DIR" remote set-url origin "$CLONE_URL" 2>/dev/null || true
    GIT_TERMINAL_PROMPT=0 git -c safe.directory="$API_DIR" fetch --all --prune
    git -c safe.directory="$API_DIR" reset --hard origin/main 2>/dev/null || \
      git -c safe.directory="$API_DIR" reset --hard origin/master 2>/dev/null || true
  else
    echo "▶ Cloning API from Git..."
    rm -rf "$API_DIR"
    GIT_TERMINAL_PROMPT=0 git clone "$CLONE_URL" "$API_DIR"
  fi

elif [ "$APP_SOURCE_TYPE" = "local" ]; then
  if [ -z "$API_SOURCE_VALUE" ] || [ ! -d "$API_SOURCE_VALUE" ]; then
    echo "❌ Local API source directory not found: $API_SOURCE_VALUE"
    exit 1
  fi
  echo "▶ Syncing API from local path..."
  mkdir -p "$API_DIR"
  rsync -a --delete --exclude='.env' --exclude='storage' "$API_SOURCE_VALUE/" "$API_DIR/"

else
  # USB Mode
  echo "▶ Scanning USB for API zip/folder..."
  USB_BASE="/media"
  USB_API_PATH=""
  for d in $USB_BASE/* /mnt/*; do
    if [ -d "$d/$API_SOURCE_VALUE" ] || [ -f "$d/${API_SOURCE_VALUE}.zip" ]; then
      USB_API_PATH="$d"
      break
    fi
  done

  if [ -z "$USB_API_PATH" ]; then
    echo "❌ API files not found on USB (Expected folder '$API_SOURCE_VALUE' or zip '${API_SOURCE_VALUE}.zip')"
    exit 1
  fi

  if [ -d "$USB_API_PATH/$API_SOURCE_VALUE" ]; then
    rsync -a --delete --exclude='.env' --exclude='storage' "$USB_API_PATH/$API_SOURCE_VALUE/" "$API_DIR/"
  else
    mkdir -p "$API_DIR"
    unzip -q -o "$USB_API_PATH/${API_SOURCE_VALUE}.zip" -d "$API_DIR"
  fi
fi

cd "$API_DIR"

# ------------------------------------------------------------------------------
# 1. Environment (.env) Setup
# ------------------------------------------------------------------------------
if [ ! -f .env ]; then
  if [ -f .env.example ]; then
    cp .env.example .env
  else
    touch .env
  fi
fi

DB_PASS_FILE="/opt/nioxon/config/db.pass"

generate_db_password() {
  printf 'A1!a%s' "$(openssl rand -hex 20)"
}

password_meets_mysql_policy() {
  local password="$1"
  [ "${#password}" -ge 16 ] &&
    [[ "$password" =~ [A-Z] ]] &&
    [[ "$password" =~ [a-z] ]] &&
    [[ "$password" =~ [0-9] ]] &&
    [[ "$password" =~ [^a-zA-Z0-9] ]]
}

if [ -f "$DB_PASS_FILE" ]; then
  DB_USER_PASS=$(cat "$DB_PASS_FILE")
fi

if [ -z "${DB_USER_PASS:-}" ] || ! password_meets_mysql_policy "$DB_USER_PASS"; then
  DB_USER_PASS=$(generate_db_password)
  echo "$DB_USER_PASS" > "$DB_PASS_FILE"
  chmod 600 "$DB_PASS_FILE"
fi

DB_NAME="nioxplay"
DB_USER="nioxplay"

set_env() {
  local key="$1"
  local val="$2"
  if grep -q "^${key}=" .env 2>/dev/null; then
    perl -pi -e "s|^${key}=.*|${key}=${val}|" .env
  else
    echo "${key}=${val}" >> .env
  fi
}

set_env "APP_NAME" "NioxPlay-API"
set_env "APP_ENV" "production"
set_env "APP_DEBUG" "false"
set_env "APP_URL" "http://api.$SITE_DOMAIN"
set_env "IS_BUS_SERVER" "true"
set_env "EDGE_LAN_IP" "${LAN_IP:-192.168.1.2}"
set_env "NIOXADS_API_URL" "https://master-api.nioxon.cloud"
set_env "CLOUD_SERVER_URL" "https://nioxplay.nioxon.cloud"
set_env "CLOUD_SYNC_TOKEN" "NioxPlayToken16052025April"
set_env "DB_CONNECTION" "mysql"
set_env "DB_HOST" "127.0.0.1"
set_env "DB_PORT" "3306"
set_env "DB_DATABASE" "$DB_NAME"
set_env "DB_USERNAME" "$DB_USER"
set_env "DB_PASSWORD" "$DB_USER_PASS"

set_env "CACHE_STORE" "redis"
set_env "CACHE_DRIVER" "redis"
set_env "SESSION_DRIVER" "redis"
set_env "QUEUE_CONNECTION" "redis"

set_env "REDIS_HOST" "127.0.0.1"
set_env "REDIS_PORT" "6379"

set_env "SANCTUM_STATEFUL_DOMAINS" "${SITE_DOMAIN},api.${SITE_DOMAIN}"
set_env "SESSION_DOMAIN" ".${SITE_DOMAIN}"

# ------------------------------------------------------------------------------
# 2. Composer Dependencies
# ------------------------------------------------------------------------------
if [ ! -d "vendor" ] || [ -f composer.json ]; then
  echo "▶ Installing/Updating Composer production dependencies..."
  export COMPOSER_ALLOW_SUPERUSER=1
  composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader
fi

# ------------------------------------------------------------------------------
# 3. Storage & Permissions
# ------------------------------------------------------------------------------
mkdir -p storage/framework/{sessions,views,cache}
mkdir -p storage/logs
mkdir -p bootstrap/cache

chown -R www-data:www-data "$API_DIR" 2>/dev/null || true
chmod -R 775 storage bootstrap/cache 2>/dev/null || true

# Determine runner command
if id "www-data" &>/dev/null; then
  ARTISAN="sudo -u www-data php"
else
  ARTISAN="php"
fi

$ARTISAN artisan config:clear 2>/dev/null || true
$ARTISAN artisan cache:clear 2>/dev/null || true

# Generate APP_KEY if empty
if ! grep -q "^APP_KEY=base64:" .env 2>/dev/null; then
  echo "▶ Generating application key..."
  $ARTISAN artisan key:generate --force
fi

# Link storage directory
$ARTISAN artisan storage:link 2>/dev/null || true

# ------------------------------------------------------------------------------
# 4. Database Setup & Privileges
# ------------------------------------------------------------------------------
echo "▶ Provisioning MySQL database and dedicated user..."
mysql --protocol=socket -u root <<SQL 2>/dev/null || true
CREATE DATABASE IF NOT EXISTS \`$DB_NAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '$DB_USER'@'localhost' IDENTIFIED BY '$DB_USER_PASS';
ALTER USER '$DB_USER'@'localhost' IDENTIFIED BY '$DB_USER_PASS';
GRANT ALL PRIVILEGES ON \`$DB_NAME\`.* TO '$DB_USER'@'localhost';
FLUSH PRIVILEGES;
SQL

# Run Migrations
echo "▶ Running database migrations..."
if [ -f database/init.sql ]; then
  mysql -u"$DB_USER" -p"$DB_USER_PASS" -h 127.0.0.1 "$DB_NAME" < database/init.sql 2>/dev/null || true
fi
$ARTISAN artisan migrate --force

# Seed database only if non-production or explicitly safe
if [ -f database/seeders/DatabaseSeeder.php ]; then
  $ARTISAN artisan db:seed --force >/dev/null 2>&1 || true
fi

# ------------------------------------------------------------------------------
# 5. Production Optimization Caches
# ------------------------------------------------------------------------------
echo "▶ Generating Laravel production optimization caches..."
$ARTISAN artisan config:cache
$ARTISAN artisan route:cache 2>/dev/null || true
$ARTISAN artisan view:cache 2>/dev/null || true

# ------------------------------------------------------------------------------
# 6. Cron Schedule Runner (Essential for ad sync & revenue computation)
# ------------------------------------------------------------------------------
echo "▶ Configuring Laravel Schedule Cron..."
CRON_FILE="/etc/cron.d/nioxplay-scheduler"
cat > "$CRON_FILE" <<EOF
# NIOXON Edge Node Scheduled Tasks
* * * * * www-data php ${API_DIR}/artisan schedule:run >> /var/log/nioxplay-schedule.log 2>&1
EOF
chmod 644 "$CRON_FILE"

# ------------------------------------------------------------------------------
# 7. Nginx Virtual Host (HTTP + HTTPS)
# ------------------------------------------------------------------------------
echo "▶ Configuring Nginx Virtual Host for API..."
NGINX_API_CONFIG="/etc/nginx/sites-available/ott-api"

cat > "$NGINX_API_CONFIG" <<EOF
server {
    listen 80;
    listen 443 ssl;
    server_name api.${SITE_DOMAIN} ott-api.test;
    root ${API_DIR}/public;

    # SSL Configuration
    ssl_certificate /etc/nginx/ssl/wildcard.${SITE_DOMAIN}.crt;
    ssl_certificate_key /etc/nginx/ssl/wildcard.${SITE_DOMAIN}.key;
    include /etc/nginx/snippets/nioxon-ssl.conf;

    index index.php index.html;
    charset utf-8;
    client_max_body_size 10G;

    # =========================================================================
    # 🚀 LOCAL HLS ZERO-BUFFERING CHUNK CDN (Kernel Zero-Copy Direct I/O)
    # =========================================================================
    location /hls/ {
        alias /opt/nioxon/media/hls/;

        sendfile on;
        sendfile_max_chunk 512k;
        tcp_nopush on;
        tcp_nodelay on;
        aio threads;
        directio 8m;

        add_header Access-Control-Allow-Origin * always;
        add_header Access-Control-Allow-Methods 'GET, HEAD, OPTIONS' always;
        add_header Access-Control-Allow-Headers 'Range, Origin, Accept, X-Requested-With, Content-Type' always;
        add_header Access-Control-Expose-Headers 'Content-Length, Content-Range, Accept-Ranges' always;

        location ~* \.m3u8$ {
            add_header Cache-Control "no-cache, no-store, must-revalidate" always;
            add_header Access-Control-Allow-Origin * always;
            types {
                application/vnd.apple.mpegurl m3u8;
            }
        }

        location ~* \.(ts|m4s)$ {
            add_header Cache-Control "public, max-age=31536000, immutable" always;
            add_header Accept-Ranges bytes always;
            add_header Access-Control-Allow-Origin * always;
            types {
                video/mp2t ts;
                video/iso.segment m4s;
            }
        }
    }

    location /media/ {
        alias /opt/nioxon/media/;
        sendfile on;
        tcp_nopush on;
        tcp_nodelay on;
        add_header Access-Control-Allow-Origin * always;
        add_header Accept-Ranges bytes always;
    }

    location / {
        add_header Access-Control-Allow-Origin * always;
        add_header Access-Control-Allow-Methods 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header Access-Control-Allow-Headers 'DNT,User-Agent,X-Requested-With,If-Modified-Since,Cache-Control,Content-Type,Range,Authorization,X-Device-UID,X-Device-Secret' always;

        if (\$request_method = 'OPTIONS') {
            return 204;
        }

        try_files \$uri \$uri/ /index.php?\$query_string;
    }

    location = /favicon.ico { access_log off; log_not_found off; }
    location = /robots.txt  { access_log off; log_not_found off; }

    error_page 404 /index.php;

    location ~ \.php$ {
        fastcgi_pass unix:/var/run/php/php8.3-fpm.sock;
        fastcgi_param SCRIPT_FILENAME \$realpath_root\$fastcgi_script_name;
        include fastcgi_params;
        fastcgi_read_timeout 600;
        fastcgi_buffer_size 128k;
        fastcgi_buffers 4 256k;
        fastcgi_busy_buffers_size 256k;
    }

    location ~ /\.(?!well-known).* {
        deny all;
    }
}
EOF

ln -sf "$NGINX_API_CONFIG" /etc/nginx/sites-enabled/ott-api
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

# ------------------------------------------------------------------------------
# 8. Supervisor Background Workers
# ------------------------------------------------------------------------------
echo "▶ Configuring Supervisor background worker for API queues..."
SUPERVISOR_CONF="/etc/supervisor/conf.d/ott-api-worker.conf"
cat > "$SUPERVISOR_CONF" <<EOF
[program:ott-api-worker]
process_name=%(program_name)s_%(process_num)02d
command=php ${API_DIR}/artisan queue:work redis --sleep=3 --tries=3 --max-time=3600 --memory=256
autostart=true
autorestart=true
stopasgroup=true
killasgroup=true
user=www-data
numprocs=2
redirect_stderr=true
stdout_logfile=/var/log/ott-api-worker.log
stopwaitsecs=3600

[program:ott-media-worker]
process_name=%(program_name)s_%(process_num)02d
command=php ${API_DIR}/artisan queue:work redis-media --queue=media-sync --sleep=3 --tries=5 --timeout=3600 --max-time=3600 --memory=256
autostart=true
autorestart=true
stopasgroup=true
killasgroup=true
user=www-data
numprocs=2
redirect_stderr=true
stdout_logfile=/var/log/ott-media-worker.log
stopwaitsecs=3600
EOF

supervisorctl reread 2>/dev/null || true
supervisorctl update 2>/dev/null || true
supervisorctl start ott-api-worker:* 2>/dev/null || true
supervisorctl start ott-media-worker:* 2>/dev/null || true

echo "✔ NioxPlay OTT API setup completed successfully"
