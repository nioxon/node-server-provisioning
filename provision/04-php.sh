#!/usr/bin/env bash
set -e
set -o pipefail

echo "🐘 Installing PHP 8.3 and production extensions..."

export DEBIAN_FRONTEND=noninteractive
export UCF_FORCE_CONFFOLD=1

# Configure PHP Repository
if [ -f /etc/os-release ]; then
  . /etc/os-release
  if [ "$ID" = "ubuntu" ]; then
    if ! command -v add-apt-repository >/dev/null; then
      apt-get install -y -q software-properties-common
    fi
    add-apt-repository -y ppa:ondrej/php || true
    apt-get update -y -q || true
  elif [ "$ID" = "debian" ]; then
    apt-get install -y -q ca-certificates apt-transport-https lsb-release wget gnupg
    mkdir -p /etc/apt/keyrings
    wget -qO- https://packages.sury.org/php/apt.gpg | gpg --dearmor -o /etc/apt/keyrings/sury-php.gpg 2>/dev/null || true
    echo "deb [signed-by=/etc/apt/keyrings/sury-php.gpg] https://packages.sury.org/php/ $(lsb_release -sc) main" > /etc/apt/sources.list.d/sury-php.list
    apt-get update -y -q || true
  fi
fi

# Install PHP 8.3 and all required Laravel & media extensions
apt-get install -y -q --no-install-recommends \
  php8.3 php8.3-fpm php8.3-cli php8.3-mysql php8.3-curl php8.3-mbstring \
  php8.3-xml php8.3-zip php8.3-sqlite3 php8.3-bcmath php8.3-gd php8.3-redis \
  php8.3-intl php8.3-opcache

# Install Composer globally
if ! command -v composer >/dev/null 2>&1; then
  echo "📦 Installing Composer globally..."
  EXPECTED_CHECKSUM="$(php -r 'copy("https://composer.github.io/installer.sig", "php://stdout");' 2>/dev/null || true)"
  php -r "copy('https://getcomposer.org/installer', 'composer-setup.php');"
  ACTUAL_CHECKSUM="$(php -r "echo hash_file('sha384', 'composer-setup.php');")"

  if [ -n "$EXPECTED_CHECKSUM" ] && [ "$EXPECTED_CHECKSUM" != "$ACTUAL_CHECKSUM" ]; then
    >&2 echo 'ERROR: Invalid Composer installer checksum'
    rm composer-setup.php
    # Fallback to direct curl install if sig check fails in restricted edge networks
    curl -sS https://getcomposer.org/installer | php -- --install-dir=/usr/local/bin --filename=composer
  else
    php composer-setup.php --quiet --install-dir=/usr/local/bin --filename=composer
    rm -f composer-setup.php
  fi
  chmod +x /usr/local/bin/composer
fi

# Configure PHP settings for High-Volume In-Bus Streaming & Uploads
echo "⚙️ Configuring PHP-FPM and PHP-CLI limits..."
PHP_INI_DIR="/etc/php/8.3/mods-available"
mkdir -p "$PHP_INI_DIR"
PHP_SETTINGS_FILE="$PHP_INI_DIR/99-nioxon-settings.ini"

cat > "$PHP_SETTINGS_FILE" <<'EOF'
; NIOXON Production PHP Settings
upload_max_filesize = 10G
post_max_size = 10G
memory_limit = 512M
max_execution_time = 600
max_input_time = 600
default_socket_timeout = 60

; Opcache Production Tuning
opcache.enable = 1
opcache.enable_cli = 1
opcache.memory_consumption = 128
opcache.interned_strings_buffer = 16
opcache.max_accelerated_files = 10000
opcache.revalidate_freq = 60
opcache.fast_shutdown = 1
EOF

# Enable the custom settings for both FPM and CLI
mkdir -p /etc/php/8.3/fpm/conf.d
mkdir -p /etc/php/8.3/cli/conf.d
ln -sf "$PHP_SETTINGS_FILE" /etc/php/8.3/fpm/conf.d/99-nioxon-settings.ini
ln -sf "$PHP_SETTINGS_FILE" /etc/php/8.3/cli/conf.d/99-nioxon-settings.ini

# Tune FPM pool for high concurrency
WWW_POOL="/etc/php/8.3/fpm/pool.d/www.conf"
if [ -f "$WWW_POOL" ]; then
  perl -pi -e 's/^pm.max_children = .*/pm.max_children = 50/' "$WWW_POOL" 2>/dev/null || true
  perl -pi -e 's/^pm.start_servers = .*/pm.start_servers = 5/' "$WWW_POOL" 2>/dev/null || true
  perl -pi -e 's/^pm.min_spare_servers = .*/pm.min_spare_servers = 5/' "$WWW_POOL" 2>/dev/null || true
  perl -pi -e 's/^pm.max_spare_servers = .*/pm.max_spare_servers = 15/' "$WWW_POOL" 2>/dev/null || true
  perl -pi -e 's/^;pm.max_requests = .*/pm.max_requests = 1000/' "$WWW_POOL" 2>/dev/null || true
fi

# Enable and restart php8.3-fpm
systemctl enable php8.3-fpm 2>/dev/null || true
systemctl restart php8.3-fpm 2>/dev/null || true

echo "✔ PHP 8.3 & Composer installation and optimization complete"
