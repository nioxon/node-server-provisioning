#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "📱 Configuring App-First Gateway, Silent Wi-Fi Probes, and Offline APK Hosting..."

CAPTIVE_DIR="/var/www/captive"
APK_DIR="/opt/nioxon/media/apk"

mkdir -p "$CAPTIVE_DIR"
mkdir -p "$APK_DIR"

# Ensure APK directory permissions
chown -R www-data:www-data "$APK_DIR" 2>/dev/null || true
chmod -R 775 "$APK_DIR" 2>/dev/null || true

# Look for nioxplay.apk on USB drives or local repo to populate if available
for d in /media/* /mnt/*; do
  if [ -f "$d/nioxplay.apk" ]; then
    echo "📦 Detected nioxplay.apk on USB drive ($d/nioxplay.apk). Copying to $APK_DIR..."
    cp "$d/nioxplay.apk" "$APK_DIR/nioxplay.apk"
    chmod 644 "$APK_DIR/nioxplay.apk"
    break
  fi
done

# If no APK exists yet, create an informative placeholder so endpoint is valid
if [ ! -f "$APK_DIR/nioxplay.apk" ]; then
  touch "$APK_DIR/nioxplay.apk"
fi

# 1. High-End Glassmorphic App-First Landing Page
cat > "$CAPTIVE_DIR/index.html" <<EOF
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>NioxPlay | In-Bus Media Streamer</title>
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <style>
    :root {
      --bg: #070913;
      --card-bg: rgba(255, 255, 255, 0.04);
      --card-border: rgba(255, 255, 255, 0.09);
      --accent: linear-gradient(135deg, #6366f1 0%, #ec4899 100%);
      --accent-alt: linear-gradient(135deg, #10b981 0%, #059669 100%);
      --text: #f9fafb;
      --text-muted: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      position: relative;
      overflow-x: hidden;
    }
    body::before, body::after {
      content: '';
      position: absolute;
      width: 320px;
      height: 320px;
      border-radius: 50%;
      background: var(--accent);
      filter: blur(140px);
      opacity: 0.18;
      z-index: 1;
    }
    body::before { top: -10%; left: -10%; }
    body::after { bottom: -10%; right: -10%; }

    .card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      backdrop-filter: blur(24px);
      -webkit-backdrop-filter: blur(24px);
      padding: 2.25rem 1.75rem;
      border-radius: 24px;
      text-align: center;
      max-width: 440px;
      width: 100%;
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
      z-index: 2;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.35rem 0.85rem;
      background: rgba(99, 102, 241, 0.15);
      border: 1px solid rgba(99, 102, 241, 0.3);
      color: #a5b4fc;
      border-radius: 9999px;
      font-size: 0.8rem;
      font-weight: 600;
      letter-spacing: 0.5px;
      margin-bottom: 1.25rem;
    }
    .badge-dot {
      width: 6px;
      height: 6px;
      background: #10b981;
      border-radius: 50%;
      box-shadow: 0 0 8px #10b981;
    }
    .logo {
      font-size: 3.25rem;
      margin-bottom: 0.75rem;
      display: inline-block;
    }
    h1 {
      font-size: 1.85rem;
      font-weight: 800;
      line-height: 1.2;
      margin-bottom: 0.5rem;
      background: var(--accent);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    p {
      color: var(--text-muted);
      font-size: 0.92rem;
      line-height: 1.5;
      margin-bottom: 1.75rem;
    }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }
    .btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.6rem;
      color: #fff;
      text-decoration: none;
      font-weight: 700;
      font-size: 1.02rem;
      padding: 0.95rem 1.25rem;
      border-radius: 14px;
      transition: all 0.25s ease;
      border: none;
      cursor: pointer;
      width: 100%;
    }
    .btn-primary {
      background: var(--accent);
      box-shadow: 0 8px 20px -4px rgba(236, 72, 153, 0.4);
    }
    .btn-primary:hover {
      transform: translateY(-2px);
      box-shadow: 0 12px 25px -4px rgba(236, 72, 153, 0.6);
      opacity: 0.95;
    }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #e2e8f0;
    }
    .btn-secondary:hover {
      background: rgba(255, 255, 255, 0.1);
      transform: translateY(-2px);
    }
    .btn-subtext {
      font-size: 0.75rem;
      font-weight: 400;
      opacity: 0.85;
      display: block;
      margin-top: 0.15rem;
    }
    .chips {
      display: flex;
      justify-content: center;
      gap: 0.5rem;
      margin: 1.5rem 0 1.25rem;
    }
    .chip {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 0.3rem 0.65rem;
      border-radius: 8px;
      font-size: 0.72rem;
      color: #cbd5e1;
    }
    .footer-note {
      font-size: 0.76rem;
      color: #64748b;
      margin-top: 1rem;
    }
    .footer-note a {
      color: #94a3b8;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">
      <span class="badge-dot"></span> IN-BUS MEDIA EDGE NODE
    </div>
    <div class="logo">🎬</div>
    <h1>NioxPlay In-Bus</h1>
    <p id="platform-subtitle">Stream high-definition movies, music, and shows with <strong>zero mobile data</strong> and <strong>zero buffering</strong>.</p>
    
    <div class="actions">
      <!-- Android: Play Store + Direct Offline APK Fallback -->
      <a id="playstore-btn" href="market://details?id=com.nioxon.nioxplay&hl=en_IN" class="btn btn-primary" style="display:none;">
        <span>▶️</span>
        <div>
          <div>Get App on Google Play</div>
          <span class="btn-subtext">Recommended for Android (uses Mobile Data to install)</span>
        </div>
      </a>

      <!-- Direct Offline APK Download for Android users without mobile data -->
      <a id="apk-btn" href="/nioxplay.apk" class="btn btn-secondary" download="nioxplay.apk">
        <span>🤖</span>
        <div>
          <div>Download Offline APK (0 Data)</div>
          <span class="btn-subtext">Direct install directly from bus server</span>
        </div>
      </a>

      <!-- Instant Web Player for iOS / Browser users -->
      <a id="browser-btn" href="http://${LAN_IP:-192.168.1.2}" class="btn btn-secondary">
        <span>🌐</span>
        <div>
          <div id="browser-btn-title">Watch in Browser</div>
          <span class="btn-subtext" id="browser-btn-sub">iPhone, iPad &amp; Laptop Web Player</span>
        </div>
      </a>
    </div>

    <div class="chips">
      <div class="chip">⚡ 0% Mobile Data</div>
      <div class="chip">🚀 Zero Buffering</div>
      <div class="chip">🍿 100% Free</div>
    </div>

    <div class="footer-note">
      Connected to NIOXON In-Bus Wi-Fi &bull; WhatsApp &amp; UPI keep working on Mobile Data
      <br>
      <a href="/ca.crt">Install Root CA Certificate</a>
    </div>
  </div>

  <script>
    (function () {
      var ua = navigator.userAgent || '';
      var isAndroid = /Android/i.test(ua);
      var isIOS = /iPhone|iPad|iPod/i.test(ua);
      var playBtn = document.getElementById('playstore-btn');
      var apkBtn = document.getElementById('apk-btn');
      var browserBtn = document.getElementById('browser-btn');
      var browserTitle = document.getElementById('browser-btn-title');
      var browserSub = document.getElementById('browser-btn-sub');
      var subtitle = document.getElementById('platform-subtitle');
      var webUrl = 'http://${LAN_IP:-192.168.1.2}';

      if (isIOS) {
        if (apkBtn) apkBtn.style.display = 'none';
        if (browserBtn) {
          browserBtn.className = 'btn btn-primary';
          browserBtn.href = webUrl;
        }
        if (browserTitle) browserTitle.textContent = 'Open NioxPlay in Safari';
        if (browserSub) browserSub.textContent = 'Redirecting to ' + webUrl + ' ...';
        if (subtitle) subtitle.innerHTML = 'iPhone/iPad detected — opening NioxPlay Web Player in your browser...';
        setTimeout(function () {
          window.location.replace(webUrl);
        }, 1200);
      } else if (isAndroid) {
        if (playBtn) playBtn.style.display = 'flex';
        if (subtitle) subtitle.innerHTML = 'Android detected — redirecting to Google Play Store for <strong>NioxPlay</strong> (other apps keep using Mobile Data).';
        var playWebUrl = 'https://play.google.com/store/apps/details?id=com.nioxon.nioxplay&hl=en_IN';
        var playIntentUrl = 'market://details?id=com.nioxon.nioxplay&hl=en_IN';
        if (playBtn) {
          playBtn.addEventListener('click', function () {
            setTimeout(function () {
              if (document.visibilityState === 'visible') {
                window.location.href = playWebUrl;
              }
            }, 900);
          });
        }
        setTimeout(function () {
          window.location.href = playIntentUrl;
          setTimeout(function () {
            if (document.visibilityState === 'visible') {
              window.location.href = playWebUrl;
            }
          }, 1200);
        }, 1200);
      }
    })();
  </script>
</body>
</html>
EOF

# 2. Setup Nginx Virtual Host for Default Port 80 & Probe Handling
cat > /etc/nginx/sites-available/captive <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name captive.${SITE_DOMAIN} _;
    root /var/www/captive;
    index index.html;

    # =========================================================================
    # 🚌 SPLIT-NETWORK CAPTIVE PORTAL PROBES
    # Inform Android/iOS this Wi-Fi has no internet so WhatsApp/UPI/Play Store
    # stay on 4G/5G Mobile Data while directing user to Play Store / Safari!
    # =========================================================================
    location = /generate_204 {
        return 302 http://captive.${SITE_DOMAIN}/;
    }
    location = /gen_204 {
        return 302 http://captive.${SITE_DOMAIN}/;
    }
    location = /check_network_status.txt {
        return 302 http://captive.${SITE_DOMAIN}/;
    }

    # Microsoft Windows NCSI
    location = /connecttest.txt {
        return 302 http://captive.${SITE_DOMAIN}/;
    }
    location = /ncsi.txt {
        return 302 http://captive.${SITE_DOMAIN}/;
    }

    # Apple iOS & macOS CNA Probes -> triggers browser / captive page
    location = /hotspot-detect.html {
        return 302 http://captive.${SITE_DOMAIN}/;
    }
    location = /library/test/success.html {
        return 302 http://captive.${SITE_DOMAIN}/;
    }

    # =========================================================================
    # 📦 DIRECT OFFLINE ANDROID APK DOWNLOAD
    # =========================================================================
    location = /nioxplay.apk {
        alias /opt/nioxon/media/apk/nioxplay.apk;
        default_type application/vnd.android.package-archive;
        add_header Content-Disposition 'attachment; filename="nioxplay.apk"';
        add_header Cache-Control "no-cache, must-revalidate";
        sendfile on;
        tcp_nopush on;
    }

    location /apk/ {
        alias /opt/nioxon/media/apk/;
        default_type application/vnd.android.package-archive;
        autoindex off;
    }

    # Root CA certificate endpoint for optional installation
    location = /ca.crt {
        alias /var/www/captive/ca.crt;
        default_type application/x-x509-ca-cert;
        add_header Content-Disposition 'attachment; filename="NioxonCA.crt"';
    }

    # Route local API & media even when client accesses http://192.168.1.2 directly
    location ^~ /api {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME /var/www/nioxplay/api/public/index.php;
        fastcgi_param SCRIPT_NAME /index.php;
        fastcgi_param DOCUMENT_ROOT /var/www/nioxplay/api/public;
        fastcgi_pass unix:/var/run/php/php8.3-fpm.sock;
        fastcgi_read_timeout 600;
        fastcgi_buffer_size 128k;
        fastcgi_buffers 4 256k;
        fastcgi_busy_buffers_size 256k;
    }

    location ^~ /storage/ {
        alias /var/www/nioxplay/api/storage/app/public/;
        add_header Access-Control-Allow-Origin * always;
        try_files \$uri =404;
    }

    location ^~ /hls/ {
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
    }

    location ^~ /media/ {
        alias /opt/nioxon/media/;
        sendfile on;
        tcp_nopush on;
        tcp_nodelay on;
        add_header Access-Control-Allow-Origin * always;
        add_header Accept-Ranges bytes always;
    }

    # Fallback to App Download & Web Stream landing page
    location / {
        try_files \$uri \$uri/ /index.html;
    }
}
EOF

mkdir -p /etc/nginx/sites-enabled
ln -sf /etc/nginx/sites-available/captive /etc/nginx/sites-enabled/captive
rm -f /etc/nginx/sites-enabled/default

if nginx -t; then
  systemctl reload nginx 2>/dev/null || systemctl restart nginx 2>/dev/null || true
else
  echo "❌ Nginx configuration test failed after writing captive vhost"
  exit 1
fi

echo "✔ App-First gateway, silent 204 probes, and /nioxplay.apk hosting configured successfully"
