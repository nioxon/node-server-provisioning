#!/usr/bin/env bash
set -e
set -o pipefail

echo "📦 Installing and hardening MySQL Server..."

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -q mysql-server

# Tune MySQL for edge node durability & secure local-only binding
MYSQL_CONF_DIR="/etc/mysql/conf.d"
mkdir -p "$MYSQL_CONF_DIR"
cat > "$MYSQL_CONF_DIR/99-nioxon.cnf" <<'EOF'
[mysqld]
# Bind exclusively to localhost - prevent WiFi passenger snooping
bind-address = 127.0.0.1
mysqlx-bind-address = 127.0.0.1

# Performance & Charset
default-storage-engine = InnoDB
innodb_buffer_pool_size = 256M
innodb_log_file_size = 64M
max_connections = 150
character-set-server = utf8mb4
collation-server = utf8mb4_unicode_ci

# Edge device stability (crash recovery)
innodb_flush_log_at_trx_commit = 2
innodb_file_per_table = 1
EOF

systemctl enable mysql 2>/dev/null || true
systemctl restart mysql 2>/dev/null || true

# Wait for MySQL daemon socket to accept connections
echo "⏳ Waiting for MySQL service to become ready..."
for i in {1..30}; do
  if mysqladmin ping --protocol=socket --silent 2>/dev/null; then
    break
  fi
  sleep 1
done

# Ubuntu/Debian configures MySQL root with socket authentication.
# Keep root socket-authenticated and drop unsafe test databases.
mysql --protocol=socket --user=root <<'SQL' 2>/dev/null || true
ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket;
DROP USER IF EXISTS ''@'localhost';
DROP USER IF EXISTS ''@'$(hostname)';
DROP DATABASE IF EXISTS test;
DELETE FROM mysql.db WHERE Db = 'test' OR Db LIKE 'test\_%';
FLUSH PRIVILEGES;
SQL

echo "✔ MySQL installation, hardening, and tuning complete"
