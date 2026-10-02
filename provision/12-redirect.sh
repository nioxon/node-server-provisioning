#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🔌 Configuring Captive Portal HTTP redirection & probe interception..."

mkdir -p /var/www/captive

# 1. Write High-End Glassmorphic Captive Landing HTML
cat > /var/www/captive/index.html <<EOF
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Welcome to NioxPlay | In-Bus Media</title>
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <style>
    :root {
      --bg: #070913;
      --card-bg: rgba(255, 255, 255, 0.04);
      --card-border: rgba(255, 255, 255, 0.1);
      --accent: linear-gradient(135deg, #6366f1 0%, #ec4899 100%);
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
      padding: 2.5rem 2rem;
      border-radius: 24px;
      text-align: center;
      max-width: 440px;
      width: 100%;
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
      z-index: 2;
    }
    .badge {
      display: inline-block;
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
    .logo {
      font-size: 3.5rem;
      margin-bottom: 1rem;
      display: inline-block;
    }
    h1 {
      font-size: 1.85rem;
      font-weight: 800;
      line-height: 1.2;
      margin-bottom: 0.75rem;
      background: var(--accent);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    p {
      color: var(--text-muted);
      font-size: 0.95rem;
      line-height: 1.5;
      margin-bottom: 2rem;
    }
    .btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      background: var(--accent);
      color: #fff;
      text-decoration: none;
      font-weight: 700;
      font-size: 1.05rem;
      padding: 0.95rem 1.5rem;
      border-radius: 14px;
      transition: all 0.25s ease;
      box-shadow: 0 8px 20px -4px rgba(236, 72, 153, 0.4);
      border: none;
      cursor: pointer;
      width: 100%;
    }
    .btn:hover {
      transform: translateY(-2px);
      box-shadow: 0 12px 25px -4px rgba(236, 72, 153, 0.6);
      opacity: 0.95;
    }
    .footer-note {
      margin-top: 1.5rem;
      font-size: 0.78rem;
      color: #64748b;
    }
    .ca-link {
      color: #94a3b8;
      text-decoration: underline;
      display: inline-block;
      margin-top: 0.5rem;
      font-size: 0.75rem;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">🚌 FREE IN-BUS WI-FI ENTERTAINMENT</div>
    <div class="logo">🎬</div>
    <h1>Welcome to NioxPlay</h1>
    <p>Stream high-definition movies, music, and shows directly from the on-board server with <strong>zero mobile data</strong> and <strong>zero buffering</strong>.</p>
    <a href="http://${SITE_DOMAIN}" class="btn">
      <span>▶</span> Start Streaming Now
    </a>
    <div class="footer-note">
      Connected to NIOXON Edge Node • No Internet Required
      <br>
      <a href="/ca.crt" class="ca-link">Download Security Certificate</a>
    </div>
  </div>
</body>
</html>
EOF

# 2. Setup Captive Site Server Block in Nginx
cat > /etc/nginx/sites-available/captive <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /var/www/captive;
    index index.html;

    # Expose root CA certificate for optional browser installation
    location = /ca.crt {
        alias /var/www/captive/ca.crt;
        default_type application/x-x509-ca-cert;
        add_header Content-Disposition 'attachment; filename="NioxonCA.crt"';
    }

    # Intercept Apple iOS & macOS captive network assistant probes
    location = /hotspot-detect.html {
        return 302 http://${SITE_DOMAIN}/;
    }
    location = /library/test/success.html {
        return 302 http://${SITE_DOMAIN}/;
    }

    # Intercept Android & ChromeOS captive network probes
    location = /generate_204 {
        return 302 http://${SITE_DOMAIN}/;
    }
    location = /gen_204 {
        return 302 http://${SITE_DOMAIN}/;
    }
    location = /canonical.html {
        return 302 http://${SITE_DOMAIN}/;
    }
    location = /check_network_status.txt {
        return 302 http://${SITE_DOMAIN}/;
    }

    # Intercept Microsoft Windows NCSI probes
    location = /connecttest.txt {
        return 302 http://${SITE_DOMAIN}/;
    }
    location = /ncsi.txt {
        return 302 http://${SITE_DOMAIN}/;
    }

    # Default fallback: serve landing page
    location / {
        try_files \$uri \$uri/ /index.html;
    }
}
EOF

mkdir -p /etc/nginx/sites-enabled
ln -sf /etc/nginx/sites-available/captive /etc/nginx/sites-enabled/captive
rm -f /etc/nginx/sites-enabled/default

nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true

echo "✔ Captive portal HTTP redirection configured"
