#!/usr/bin/env bash
set -e
set -o pipefail

echo "🧹 Setting up production logrotate, disk hygiene, and maintenance policies..."

# 1. Configure Logrotate for All NIOXON Application Logs
mkdir -p /etc/logrotate.d

cat > /etc/logrotate.d/nioxon <<'EOF'
/var/log/ott-api-worker*.log
/var/log/api-health*.log
/var/log/nioxplay-schedule.log
/opt/nioxon/config/provision.log
{
    daily
    missingok
    rotate 7
    compress
    delaycompress
    notifempty
    copytruncate
    maxsize 50M
}
EOF

# 2. Cap systemd journald log size to preserve SSD space on edge nodes
JOURNAL_CONF="/etc/systemd/journald.conf"
if [ -f "$JOURNAL_CONF" ]; then
  if ! grep -q "SystemMaxUse" "$JOURNAL_CONF"; then
    echo "SystemMaxUse=200M" >> "$JOURNAL_CONF"
    systemctl restart systemd-journald 2>/dev/null || true
  fi
fi

# 3. Create Daily Edge Maintenance Cron Job
MAINT_CRON="/etc/cron.daily/nioxon-maintenance"
cat > "$MAINT_CRON" <<'EOF'
#!/usr/bin/env bash
# Clean stale sessions and temporary files
find /tmp -name "nioxon*" -mtime +2 -delete 2>/dev/null || true
find /var/tmp -name "nioxon*" -mtime +2 -delete 2>/dev/null || true

# Prune old Laravel log files older than 14 days
find /var/www/nioxplay/api/storage/logs -name "*.log" -mtime +14 -delete 2>/dev/null || true
EOF
chmod 755 "$MAINT_CRON"

echo "✔ Log rotation and edge node disk maintenance policies enabled"
