/**
 * Printable PhonePe-Style NioxPlay Bus Wi-Fi QR Poster Renderer
 * Zero-dependency HTML5 Canvas generator + A4 4-up / single print controller.
 */
(function (root) {
  'use strict';

  const SIZE_PRESETS = {
    standee_4x6: {
      label: 'Standee 4×6 in (1200×1800 px)',
      width: 1200,
      height: 1800,
      printClass: 'print-single-4x6',
    },
    poster_a5: {
      label: 'A5 Poster (1748×2480 px • 300 DPI)',
      width: 1748,
      height: 2480,
      printClass: 'print-single-a5',
    },
    sticker_4x5: {
      label: 'Seat Sticker 4×5 in (1200×1500 px)',
      width: 1200,
      height: 1500,
      printClass: 'print-single-4x5',
    },
    square_4x4: {
      label: 'Compact Square 4×4 in (1200×1200 px)',
      width: 1200,
      height: 1200,
      printClass: 'print-single-4x4',
    },
  };

  function escapeWifiField(val) {
    return String(val || '').replace(/([\\;,:"])/g, '\\$1');
  }

  function buildWifiQrPayload(cfg) {
    const ssid = String(cfg.bus_wifi_ssid || 'NioxPlay-Bus').trim();
    const sec = cfg.bus_wifi_security === 'WPA' ? 'WPA' : 'nopass';
    const pass = sec === 'WPA' ? String(cfg.bus_wifi_password || '') : '';
    const edgeIp = String(cfg.edge_ip || '192.168.1.2').trim();
    const busNo = String(cfg.bus_number || '').trim();

    let payload = `WIFI:T:${sec};S:${escapeWifiField(ssid)};`;
    if (sec === 'WPA') {
      payload += `P:${escapeWifiField(pass)};`;
    }
    if (edgeIp) {
      payload += `IP:${escapeWifiField(edgeIp)};`;
    }
    if (busNo) {
      payload += `B:${escapeWifiField(busNo)};`;
    }
    payload += ';';
    return payload;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function loadImageSafe(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function fitText(ctx, text, maxW, startPx, weight, family) {
    let px = startPx;
    while (px > 16) {
      ctx.font = `${weight} ${px}px ${family}`;
      if (ctx.measureText(text).width <= maxW) break;
      px -= 2;
    }
    return px;
  }

  let cachedFullLogo = null;
  let cachedIconLogo = null;

  async function ensureLogosLoaded() {
    if (!cachedFullLogo) cachedFullLogo = await loadImageSafe('/assets/logo-full.png');
    if (!cachedIconLogo) cachedIconLogo = await loadImageSafe('/assets/logo-icon.png');
    return { fullLogo: cachedFullLogo, iconLogo: cachedIconLogo };
  }

  async function renderPosterCanvas(canvas, cfg) {
    const preset = SIZE_PRESETS[cfg.card_size] || SIZE_PRESETS.standee_4x6;
    const W = preset.width;
    const H = preset.height;
    const S = W / 1200; // Responsive design scale relative to 1200px width
    const isSquare = W === H;
    const isDark = cfg.theme === 'nioxplay_dark';
    const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const { fullLogo, iconLogo } = await ensureLogosLoaded();

    const payload = buildWifiQrPayload(cfg);
    const qr = root.NioxQrEngine.encode(payload, cfg.embed_logo ? 'H' : 'M');

    // Colors (PhonePe standee vibe vs Midnight NioxPlay)
    const accentPrimary = '#5f259f';
    const accentSecondary = '#312e81';
    const bgColor = isDark ? '#0b1020' : '#ffffff';
    const textPrimary = isDark ? '#f8fafc' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#475569';
    const boxBg = isDark ? '#141c33' : '#f8fafc';
    const boxBorder = isDark ? 'rgba(255,255,255,0.14)' : '#e2e8f0';

    // Background fill
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, W, H);

    // Subtle outer border (print trim frame)
    ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.35)' : '#cbd5e1';
    ctx.lineWidth = 4 * S;
    ctx.strokeRect(18 * S, 18 * S, W - 36 * S, H - 36 * S);

    // Top PhonePe-inspired Curved Brand Banner
    const headerH = (isSquare ? 225 : (H / W >= 1.45 ? 310 : 255)) * S;
    const grad = ctx.createLinearGradient(0, 0, W, headerH);
    grad.addColorStop(0, '#4c1d95');
    grad.addColorStop(0.55, accentPrimary);
    grad.addColorStop(1, accentSecondary);

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(W, 0);
    ctx.lineTo(W, headerH - 42 * S);
    ctx.quadraticCurveTo(W / 2, headerH + 38 * S, 0, headerH - 42 * S);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();

    // NioxPlay Logo centered in top banner
    const padTop = 30 * S;
    if (fullLogo) {
      const targetLogoH = (isSquare ? 82 : 106) * S;
      const ratio = fullLogo.width / fullLogo.height;
      const logoW = targetLogoH * ratio;
      ctx.drawImage(fullLogo, (W - logoW) / 2, padTop, logoW, targetLogoH);
    } else {
      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${Math.round(62 * S)}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.fillText('NioxPlay', W / 2, padTop + 76 * S);
    }

    // Operator / Service Subtitle Pill inside Header
    const pillText = (cfg.operator_name || '0-DATA IN-BUS ENTERTAINMENT').trim().toUpperCase();
    ctx.font = `800 ${Math.round(24 * S)}px ${fontFamily}`;
    const pillW = Math.min(W - 120 * S, ctx.measureText(pillText).width + 64 * S);
    const pillH = 48 * S;
    const pillY = headerH - (isSquare ? 96 : 112) * S;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
    roundRectPath(ctx, (W - pillW) / 2, pillY, pillW, pillH, pillH / 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 2 * S;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(pillText, W / 2, pillY + pillH / 2 + 1 * S);

    // Bus Number Badge if set
    const busNumber = String(cfg.bus_number || '').trim();
    let curY = headerH + (isSquare ? 34 : 52) * S;
    ctx.textBaseline = 'alphabetic';

    // Headline: SCAN TO CONNECT & WATCH FREE
    ctx.fillStyle = accentPrimary;
    if (isDark) ctx.fillStyle = '#c4b5fd';
    const headline = 'SCAN & WATCH FREE MOVIES';
    const hlSize = fitText(ctx, headline, W - 120 * S, Math.round(isSquare ? 42 : 48) * S, 900, fontFamily);
    ctx.font = `900 ${hlSize}px ${fontFamily}`;
    ctx.fillText(headline, W / 2, curY);

    curY += (isSquare ? 38 : 44) * S;
    ctx.fillStyle = textMuted;
    ctx.font = `600 ${Math.round((isSquare ? 24 : 28) * S)}px ${fontFamily}`;
    ctx.fillText('Open NioxPlay App (Travel Mode) or Phone Camera', W / 2, curY);

    // QR Code Container Size
    const footerReserved = (isSquare ? 290 : (H / W >= 1.45 ? 500 : 410)) * S;
    const availH = H - curY - footerReserved;
    const qrBoxSize = Math.min(W * (isSquare ? 0.56 : 0.68), availH);
    const qrX = (W - qrBoxSize) / 2;
    const qrY = curY + (isSquare ? 22 : 34) * S;

    // White QR Card Box (always white behind QR for guaranteed camera contrast)
    ctx.save();
    ctx.shadowColor = isDark ? 'rgba(0,0,0,0.65)' : 'rgba(15, 23, 42, 0.14)';
    ctx.shadowBlur = 28 * S;
    ctx.shadowOffsetY = 10 * S;
    ctx.fillStyle = '#ffffff';
    roundRectPath(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 32 * S);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = isDark ? '#ffffff' : '#5f259f';
    ctx.lineWidth = 6 * S;
    roundRectPath(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 32 * S);
    ctx.stroke();

    // Draw QR Modules inside white container
    const padQr = qrBoxSize * 0.085;
    const drawArea = qrBoxSize - padQr * 2;
    const modSize = drawArea / qr.size;
    ctx.fillStyle = '#090a0f';
    for (let r = 0; r < qr.size; r += 1) {
      for (let c = 0; c < qr.size; c += 1) {
        if (qr.modules[r][c]) {
          ctx.fillRect(
            qrX + padQr + c * modSize,
            qrY + padQr + r * modSize,
            Math.ceil(modSize),
            Math.ceil(modSize)
          );
        }
      }
    }

    // Centered NioxPlay Icon Overlay inside QR (ECC H guarantees scanability)
    if (cfg.embed_logo && iconLogo) {
      const badgeSize = qrBoxSize * 0.19;
      const bx = qrX + (qrBoxSize - badgeSize) / 2;
      const by = qrY + (qrBoxSize - badgeSize) / 2;
      ctx.fillStyle = '#ffffff';
      roundRectPath(ctx, bx - 8 * S, by - 8 * S, badgeSize + 16 * S, badgeSize + 16 * S, 22 * S);
      ctx.fill();
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 3 * S;
      ctx.stroke();
      ctx.drawImage(iconLogo, bx, by, badgeSize, badgeSize);
    }

    // Wi-Fi & Server Details Card (PhonePe Merchant Info Box)
    const infoTop = qrY + qrBoxSize + (isSquare ? 26 : 42) * S;
    const infoW = W - 120 * S;
    const infoX = 60 * S;
    const infoH = (isSquare ? 148 : 225) * S;

    ctx.fillStyle = boxBg;
    roundRectPath(ctx, infoX, infoTop, infoW, infoH, 24 * S);
    ctx.fill();
    ctx.strokeStyle = boxBorder;
    ctx.lineWidth = 3 * S;
    ctx.stroke();

    const ssid = String(cfg.bus_wifi_ssid || 'NioxPlay-Bus').trim();
    const secLabel = cfg.bus_wifi_security === 'WPA'
      ? (cfg.show_password ? `Pass: ${cfg.bus_wifi_password || ''}` : 'WPA2 Protected')
      : 'Open Wi-Fi (No Password)';
    const edgeIp = String(cfg.edge_ip || '192.168.1.2').trim();
    const portalDomain = String(cfg.portal_domain || 'nioxplay.lan').trim();

    if (isSquare) {
      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(22 * S)}px ${fontFamily}`;
      ctx.fillText(
        busNumber ? `BUS: ${busNumber}  •  WI-FI NETWORK` : 'BUS WI-FI NETWORK',
        W / 2,
        infoTop + 40 * S
      );
      ctx.fillStyle = textPrimary;
      const sSz = fitText(ctx, ssid, infoW - 48 * S, Math.round(38 * S), 900, fontFamily);
      ctx.font = `900 ${sSz}px ${fontFamily}`;
      ctx.fillText(ssid, W / 2, infoTop + 86 * S);

      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(22 * S)}px ${fontFamily}`;
      ctx.fillText(`${secLabel}  •  http://${edgeIp}`, W / 2, infoTop + 124 * S);
    } else {
      // Row 1: Bus Wi-Fi SSID (Large)
      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(24 * S)}px ${fontFamily}`;
      ctx.fillText(
        busNumber ? `BUS NO: ${busNumber}  •  WI-FI NAME (SSID)` : 'BUS WI-FI NAME (SSID)',
        W / 2,
        infoTop + 46 * S
      );

      ctx.fillStyle = textPrimary;
      const ssidFont = fitText(ctx, ssid, infoW - 60 * S, Math.round(46 * S), 900, fontFamily);
      ctx.font = `900 ${ssidFont}px ${fontFamily}`;
      ctx.fillText(ssid, W / 2, infoTop + 102 * S);

      // Divider line
      ctx.strokeStyle = boxBorder;
      ctx.lineWidth = 2 * S;
      ctx.beginPath();
      ctx.moveTo(infoX + 36 * S, infoTop + 128 * S);
      ctx.lineTo(infoX + infoW - 36 * S, infoTop + 128 * S);
      ctx.stroke();

      // Row 2: Two side-by-side detail columns (Security + Edge Server)
      const col1X = infoX + infoW * 0.25;
      const col2X = infoX + infoW * 0.75;

      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(20 * S)}px ${fontFamily}`;
      ctx.fillText('SECURITY / PASSWORD', col1X, infoTop + 162 * S);
      ctx.fillText('SERVER IP / PORTAL', col2X, infoTop + 162 * S);

      ctx.fillStyle = textPrimary;
      const secSz = fitText(ctx, secLabel, infoW * 0.44, Math.round(27 * S), 800, fontFamily);
      ctx.font = `800 ${secSz}px ${fontFamily}`;
      ctx.fillText(secLabel, col1X, infoTop + 198 * S);

      const srvLabel = `${edgeIp} (${portalDomain})`;
      const srvSz = fitText(ctx, srvLabel, infoW * 0.46, Math.round(27 * S), 800, fontFamily);
      ctx.font = `800 ${srvSz}px ${fontFamily}`;
      ctx.fillText(srvLabel, col2X, infoTop + 198 * S);
    }

    // Bottom Strip (PhonePe-style instructional footer band)
    const barH = (isSquare ? 88 : 138) * S;
    const barY = H - barH;
    ctx.fillStyle = isDark ? '#1e1b4b' : '#f1f5f9';
    ctx.fillRect(20 * S, barY, W - 40 * S, barH - 20 * S);

    ctx.fillStyle = isDark ? '#e0e7ff' : '#1e293b';
    if (isSquare) {
      ctx.font = `800 ${Math.round(23 * S)}px ${fontFamily}`;
      ctx.fillText('Movies • Web Series • Shorts • ZERO Mobile Data', W / 2, barY + 38 * S);
    } else {
      ctx.font = `800 ${Math.round(26 * S)}px ${fontFamily}`;
      ctx.fillText('1. Scan QR   •   2. Join Bus Wi-Fi   •   3. Watch Free in HD', W / 2, barY + 46 * S);
      ctx.fillStyle = textMuted;
      ctx.font = `600 ${Math.round(22 * S)}px ${fontFamily}`;
      ctx.fillText('Works with NioxPlay App (Android & TV) & Browser • Zero Mobile Data Used', W / 2, barY + 86 * S);
    }

    return {
      payload,
      version: qr.version,
      eccLevel: qr.eccLevel,
      width: W,
      height: H,
      preset,
    };
  }

  root.NioxQrPoster = {
    SIZE_PRESETS,
    buildWifiQrPayload,
    renderPosterCanvas,
  };
})(typeof window !== 'undefined' ? window : globalThis);
