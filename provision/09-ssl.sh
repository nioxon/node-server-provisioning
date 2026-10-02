#!/usr/bin/env bash
set -e
set -o pipefail

RUNTIME_ENV="/opt/nioxon/config/runtime.env"
[ -f "$RUNTIME_ENV" ] && source "$RUNTIME_ENV"

echo "🔐 Configuring Local Certificate Authority (CA) and Wildcard SSL..."

if [ -z "$SITE_DOMAIN" ]; then
  SITE_DOMAIN="nioxplay.lan"
fi

SSL_DIR="/etc/nginx/ssl"
CA_KEY="$SSL_DIR/NioxonCA.key"
CA_CERT="$SSL_DIR/NioxonCA.pem"
WILDCARD_KEY="$SSL_DIR/wildcard.${SITE_DOMAIN}.key"
WILDCARD_CERT="$SSL_DIR/wildcard.${SITE_DOMAIN}.crt"
WILDCARD_EXT_CONF="$SSL_DIR/wildcard_ext.cnf"

mkdir -p "$SSL_DIR"
mkdir -p /var/www/captive

# 1. Generate Local Root Certificate Authority (CA)
if [ ! -f "$CA_CERT" ]; then
  echo "▶ Creating Local Root Certificate Authority..."
  openssl genrsa -out "$CA_KEY" 2048 2>/dev/null
  openssl req -x509 -new -nodes -key "$CA_KEY" -sha256 -days 3650 \
    -out "$CA_CERT" \
    -subj "/C=IN/ST=Delhi/L=NewDelhi/O=NIOXON Technologies/OU=Edge Systems/CN=Nioxon Local Edge CA" 2>/dev/null
  chmod 600 "$CA_KEY"
  
  # Install CA into host trust store
  if [ -d /usr/local/share/ca-certificates ]; then
    echo "▶ Installing CA certificate into system trust store..."
    cp "$CA_CERT" /usr/local/share/ca-certificates/NioxonCA.crt
    update-ca-certificates 2>/dev/null || true
  fi
else
  echo "✔ Local Root CA already exists"
fi

# Expose CA certificate on the captive portal for optional device installation
cp "$CA_CERT" /var/www/captive/ca.crt 2>/dev/null || true
chmod 644 /var/www/captive/ca.crt 2>/dev/null || true

# 2. Generate Wildcard Certificate with Subject Alternative Names (SAN)
if [ ! -f "$WILDCARD_CERT" ]; then
  echo "▶ Generating CA-signed Wildcard SSL certificate for *.${SITE_DOMAIN}..."
  openssl genrsa -out "$WILDCARD_KEY" 2048 2>/dev/null

  cat > "$WILDCARD_EXT_CONF" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
extendedKeyUsage = serverAuth, clientAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = ${SITE_DOMAIN}
DNS.2 = *.${SITE_DOMAIN}
DNS.3 = localhost
IP.1 = ${LAN_IP:-192.168.1.2}
IP.2 = 127.0.0.1
EOF

  openssl req -new -key "$WILDCARD_KEY" \
    -subj "/C=IN/ST=Delhi/L=NewDelhi/O=NIOXON/CN=*.${SITE_DOMAIN}" \
    -out "$SSL_DIR/wildcard.${SITE_DOMAIN}.csr" 2>/dev/null

  openssl x509 -req -in "$SSL_DIR/wildcard.${SITE_DOMAIN}.csr" \
    -CA "$CA_CERT" -CAkey "$CA_KEY" -CAcreateserial \
    -out "$WILDCARD_CERT" -days 3650 -sha256 -extfile "$WILDCARD_EXT_CONF" 2>/dev/null

  chmod 600 "$WILDCARD_KEY"
  rm -f "$WILDCARD_EXT_CONF" "$SSL_DIR/wildcard.${SITE_DOMAIN}.csr"
else
  echo "✔ Wildcard certificate for *.${SITE_DOMAIN} already exists"
fi

# 3. Create Nginx SSL configuration snippet for sites
mkdir -p /etc/nginx/snippets
cat > /etc/nginx/snippets/nioxon-ssl.conf <<EOF
ssl_certificate $WILDCARD_CERT;
ssl_certificate_key $WILDCARD_KEY;
ssl_protocols TLSv1.2 TLSv1.3;
ssl_prefer_server_ciphers on;
ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384;
ssl_session_timeout 1d;
ssl_session_cache shared:SSL:50m;
ssl_session_tickets off;
EOF

echo "✔ SSL certificate and Nginx configuration snippets ready"