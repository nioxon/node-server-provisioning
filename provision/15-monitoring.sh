#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🩺 Setting up API health monitoring & self-healing daemon..."

MONITOR_DIR="/opt/nioxon/monitoring"
HEALTH_CHECK_SCRIPT="$MONITOR_DIR/check_api_health.sh"
LOG_FILE="/var/log/api-health.log"
SUPERVISOR_HEALTH_CONF="/etc/supervisor/conf.d/api-health-monitor.conf"

mkdir -p "$MONITOR_DIR"

cat > "$HEALTH_CHECK_SCRIPT" <<EOF
#!/usr/bin/env bash
HEALTH_ENDPOINT="http://127.0.0.1"
DOMAIN="api.${SITE_DOMAIN:-nioxplay.lan}"
LOG_FILE="/var/log/api-health.log"
FAILURES=0

while true; do
  TIMESTAMP=\$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  HTTP_STATUS=\$(curl -s -o /dev/null -w "%{http_code}" -H "Host: \$DOMAIN" "\$HEALTH_ENDPOINT" --connect-timeout 5 || echo "000")

  # Accept 200, 204, or 404/401/405 (server responds to HTTP request)
  if [ "\$HTTP_STATUS" -ge 200 ] && [ "\$HTTP_STATUS" -lt 500 ]; then
    FAILURES=0
  else
    FAILURES=\$((FAILURES + 1))
    echo "[\$TIMESTAMP] ⚠️ ALERT: API Health check failed (HTTP \$HTTP_STATUS, failure #\$FAILURES)" >> "\$LOG_FILE"
    
    # Self-healing: restart PHP-FPM if 3 consecutive failures
    if [ "\$FAILURES" -ge 3 ]; then
      echo "[\$TIMESTAMP] 🚨 Self-healing: Restarting php8.3-fpm after \$FAILURES consecutive failures..." >> "\$LOG_FILE"
      systemctl restart php8.3-fpm 2>/dev/null || true
      FAILURES=0
    fi
  fi
  
  sleep 30
done
EOF

chmod 755 "$HEALTH_CHECK_SCRIPT"
touch "$LOG_FILE"
chown www-data:www-data "$LOG_FILE" 2>/dev/null || true

cat > "$SUPERVISOR_HEALTH_CONF" <<EOF
[program:api-health-monitor]
command=${HEALTH_CHECK_SCRIPT}
autostart=true
autorestart=true
user=root
redirect_stderr=true
stdout_logfile=/var/log/api-health-monitor.log
EOF

supervisorctl reread 2>/dev/null || true
supervisorctl update 2>/dev/null || true
supervisorctl restart api-health-monitor 2>/dev/null || supervisorctl start api-health-monitor 2>/dev/null || true

# Ensure NIOXON Setup & Control UI (port 9090) runs always-on across reboots
if command -v systemctl >/dev/null 2>&1 && [ -f /opt/nioxon/ui/server.py ]; then
  cat > /etc/systemd/system/nioxon-ui.service <<'EOF'
[Unit]
Description=NIOXON Edge Setup & Management Web UI (Port 9090)
After=network.target NetworkManager.service

[Service]
Type=simple
Environment=NIOXON_BASE_DIR=/opt/nioxon
ExecStart=/usr/bin/python3 /opt/nioxon/ui/server.py --bind 0.0.0.0 --port 9090 --private-only
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable nioxon-ui.service 2>/dev/null || true
  systemctl restart nioxon-ui.service 2>/dev/null || true
fi

echo "✔ API health monitoring, always-on Setup UI (port 9090), and watchdog active"
