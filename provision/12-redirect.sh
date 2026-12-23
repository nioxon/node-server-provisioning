#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "📱 Configuring App-First Gateway, Silent Wi-Fi Probes, and Offline APK Hosting..."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
CAPTIVE_DIR="/var/www/captive"
APK_DIR="/opt/nioxon/media/apk"

mkdir -p "$CAPTIVE_DIR"
mkdir -p "$APK_DIR"

# Remove any broken 0-byte placeholder created by older script versions
if [ -e "$APK_DIR/nioxplay.apk" ] && [ ! -s "$APK_DIR/nioxplay.apk" ]; then
  rm -f "$APK_DIR/nioxplay.apk"
fi

# Ensure APK directory permissions
chown -R www-data:www-data "$APK_DIR" 2>/dev/null || true
chmod -R 775 "$APK_DIR" 2>/dev/null || true

# 1) USB override (always updates if non-empty APK exists on USB)
for d in /media/* /mnt/*; do
  if [ -s "$d/nioxplay.apk" ]; then
    echo "📦 Detected nioxplay.apk on USB drive ($d/nioxplay.apk). Copying to $APK_DIR..."
    cp "$d/nioxplay.apk" "$APK_DIR/nioxplay.apk"
    chmod 644 "$APK_DIR/nioxplay.apk"
    chown www-data:www-data "$APK_DIR/nioxplay.apk" 2>/dev/null || true
    break
  fi
done

# 2) Bundled/local fallback locations if APK not yet installed
if [ ! -s "$APK_DIR/nioxplay.apk" ]; then
  for cand in \
    "$REPO_DIR/assets/nioxplay.apk" \
    "$REPO_DIR/apk/nioxplay.apk" \
    "/opt/nioxon/assets/nioxplay.apk" \
    "/opt/nioxon/apk/nioxplay.apk" \
    "/var/www/nioxplay/apk/nioxplay.apk" \
    "/root/nioxplay.apk" \
    /home/*/nioxplay.apk
  do
    if [ -s "$cand" ]; then
      echo "📦 Found nioxplay.apk at $cand. Copying to $APK_DIR..."
      cp "$cand" "$APK_DIR/nioxplay.apk"
      chmod 644 "$APK_DIR/nioxplay.apk"
      chown www-data:www-data "$APK_DIR/nioxplay.apk" 2>/dev/null || true
      break
    fi
  done
fi

# 3) Optional remote APK fetch if APK_DOWNLOAD_URL is set and still missing
if [ ! -s "$APK_DIR/nioxplay.apk" ] && [ -n "${APK_DOWNLOAD_URL:-}" ]; then
  echo "🌐 Downloading nioxplay.apk from $APK_DOWNLOAD_URL..."
  if curl -fsSL --connect-timeout 10 --max-time 180 "$APK_DOWNLOAD_URL" -o "$APK_DIR/nioxplay.apk.tmp" && [ -s "$APK_DIR/nioxplay.apk.tmp" ]; then
    mv "$APK_DIR/nioxplay.apk.tmp" "$APK_DIR/nioxplay.apk"
    chmod 644 "$APK_DIR/nioxplay.apk"
    chown www-data:www-data "$APK_DIR/nioxplay.apk" 2>/dev/null || true
  else
    rm -f "$APK_DIR/nioxplay.apk.tmp"
  fi
fi

if [ ! -s "$APK_DIR/nioxplay.apk" ]; then
  echo "⚠ No valid nioxplay.apk found yet (place APK at $APK_DIR/nioxplay.apk or run: sudo nioxon set-apk /path/to/app-release.apk)."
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
    .btn-disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .apk-helper {
      display: none;
      margin-top: -0.25rem;
      padding: 0.75rem;
      border-radius: 12px;
      background: rgba(99, 102, 241, 0.1);
      border: 1px solid rgba(99, 102, 241, 0.25);
      font-size: 0.78rem;
      color: #cbd5e1;
      text-align: left;
    }
    .apk-helper-actions {
      display: flex;
      gap: 0.5rem;
      margin-top: 0.55rem;
      flex-wrap: wrap;
    }
    .btn-mini {
      flex: 1;
      min-width: 120px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0.5rem 0.75rem;
      border-radius: 9px;
      font-size: 0.78rem;
      font-weight: 600;
      text-decoration: none;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.08);
      color: #f8fafc;
      cursor: pointer;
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
      <a id="playstore-btn" href="https://play.google.com/store/apps/details?id=com.nioxon.nioxplay&amp;hl=en_IN" target="_blank" rel="noopener noreferrer" class="btn btn-primary">
        <span>▶️</span>
        <div>
          <div>Get App on Google Play</div>
          <span class="btn-subtext">Official Android App (uses Mobile Data to install)</span>
        </div>
      </a>

      <!-- Direct Offline APK Download for Android users without mobile data -->
      <a id="apk-btn" href="/nioxplay.apk" type="application/vnd.android.package-archive" download="nioxplay.apk" class="btn btn-secondary">
        <span>🤖</span>
        <div>
          <div id="apk-btn-title">Download Offline APK (0 Data)</div>
          <span class="btn-subtext" id="apk-btn-sub">Direct install from bus server (checking file...)</span>
        </div>
      </a>

      <div id="apk-chrome-helper" class="apk-helper">
        <div>Download didn't start inside Wi-Fi popup? Open directly in Chrome or copy link:</div>
        <div class="apk-helper-actions">
          <a id="apk-chrome-btn" href="/nioxplay.apk" class="btn-mini">Open in Chrome</a>
          <button type="button" id="apk-copy-btn" class="btn-mini">Copy APK Link</button>
        </div>
      </div>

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
      var apkTitle = document.getElementById('apk-btn-title');
      var apkSub = document.getElementById('apk-btn-sub');
      var apkHelper = document.getElementById('apk-chrome-helper');
      var apkChromeBtn = document.getElementById('apk-chrome-btn');
      var apkCopyBtn = document.getElementById('apk-copy-btn');
      var browserBtn = document.getElementById('browser-btn');
      var browserTitle = document.getElementById('browser-btn-title');
      var browserSub = document.getElementById('browser-btn-sub');
      var subtitle = document.getElementById('platform-subtitle');
      var webUrl = 'http://${LAN_IP:-192.168.1.2}';
      var playWebUrl = 'https://play.google.com/store/apps/details?id=com.nioxon.nioxplay&hl=en_IN';
      var apkReady = false;
      var apkFullUrl = (window.location.origin || webUrl) + '/nioxplay.apk';

      if (apkChromeBtn) {
        if (isAndroid) {
          var hostPath = (window.location.host || '${LAN_IP:-192.168.1.2}') + '/nioxplay.apk';
          apkChromeBtn.href = 'intent://' + hostPath + '#Intent;scheme=http;package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(apkFullUrl) + ';end';
        } else {
          apkChromeBtn.href = apkFullUrl;
        }
      }

      if (apkCopyBtn) {
        apkCopyBtn.addEventListener('click', function () {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(apkFullUrl).then(function () {
              apkCopyBtn.textContent = 'Copied!';
              setTimeout(function () { apkCopyBtn.textContent = 'Copy APK Link'; }, 2000);
            }).catch(function () {
              window.prompt('Copy this APK link and paste into Chrome:', apkFullUrl);
            });
          } else {
            window.prompt('Copy this APK link and paste into Chrome:', apkFullUrl);
          }
        });
      }

      if (isIOS) {
        if (playBtn) playBtn.style.display = 'none';
        if (apkBtn) apkBtn.style.display = 'none';
        if (browserBtn) {
          browserBtn.className = 'btn btn-primary';
          browserBtn.href = webUrl;
        }
        if (browserTitle) browserTitle.textContent = 'Open NioxPlay in Safari';
        if (browserSub) browserSub.textContent = 'Redirecting to ' + webUrl + ' ...';
        if (subtitle) subtitle.textContent = 'iPhone/iPad detected — opening NioxPlay Web Player in your browser...';
        setTimeout(function () {
          window.location.replace(webUrl);
        }, 1200);
        return;
      }

      if (isAndroid && subtitle) {
        subtitle.textContent = 'Install NioxPlay from Google Play (using Mobile Data) or download Offline APK directly from the bus server (0 Data).';
      }

      if (playBtn) {
        playBtn.href = playWebUrl;
      }

      if (apkBtn) {
        fetch('/nioxplay.apk', { method: 'HEAD', cache: 'no-store' })
          .then(function (res) {
            var len = parseInt(res.headers.get('content-length') || '0', 10);
            if (res.ok && len > 102400) {
              apkReady = true;
              var mb = (len / (1024 * 1024)).toFixed(1);
              if (apkSub) apkSub.textContent = 'Direct install from bus server (' + mb + ' MB)';
            } else {
              apkReady = false;
              apkBtn.classList.add('btn-disabled');
              if (apkTitle) apkTitle.textContent = 'Offline APK Not Uploaded Yet';
              if (apkSub) apkSub.textContent = 'Use Google Play above or Watch in Browser';
            }
          })
          .catch(function () {
            // Keep link clickable as fallback if HEAD probe is blocked
            apkReady = true;
            if (apkSub) apkSub.textContent = 'Direct install directly from bus server';
          });

        apkBtn.addEventListener('click', function (e) {
          if (!apkReady) {
            e.preventDefault();
            return;
          }
          if (isAndroid && apkHelper) {
            apkHelper.style.display = 'block';
          }
        });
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
        gzip off;
        add_header Content-Disposition 'attachment; filename="nioxplay.apk"' always;
        add_header Cache-Control "no-cache, must-revalidate" always;
        add_header Accept-Ranges bytes always;
        add_header Access-Control-Allow-Origin * always;
        add_header X-Content-Type-Options nosniff always;
        sendfile on;
        tcp_nopush on;
    }

    location /apk/ {
        alias /opt/nioxon/media/apk/;
        default_type application/vnd.android.package-archive;
        gzip off;
        add_header Accept-Ranges bytes always;
        add_header X-Content-Type-Options nosniff always;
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
