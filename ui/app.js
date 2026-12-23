(() => {
  'use strict';

  // CSRF token kept purely in memory (session cookie is HttpOnly + SameSite=Strict)
  let csrfToken = '';
  let pollTimer = null;
  let pendingModalAction = null;
  let activeTab = 'setup';
  let cloneStatusInFlight = false;
  let peersInFlight = false;
  let lastPeersRefreshAt = 0;

  const $ = (id) => document.getElementById(id);

  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  function showToast(msg, isError = false) {
    const toast = $('global-toast');
    toast.textContent = msg;
    toast.className = isError ? 'alert alert-error' : 'alert alert-ok';
    show(toast);
  }

  function clearToast() {
    hide($('global-toast'));
  }

  async function apiGet(url, timeoutMs = 10000) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tid = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, {
        credentials: 'same-origin',
        signal: controller ? controller.signal : undefined,
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 401) {
          switchToLogin();
        }
        throw new Error(data.error || 'Request failed');
      }
      return data;
    } finally {
      if (tid) clearTimeout(tid);
    }
  }

  async function apiPost(url, bodyObj) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify(bodyObj || {}),
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 401 && url !== '/api/login') {
        switchToLogin();
      }
      throw new Error(data.error || 'Request failed');
    }
    return data;
  }

  function switchToLogin() {
    csrfToken = '';
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    hide($('main-view'));
    hide($('mobile-bottom-nav'));
    hide($('more-drawer-backdrop'));
    show($('login-view'));
  }

  function switchToMain() {
    hide($('login-view'));
    show($('main-view'));
    show($('mobile-bottom-nav'));
    openTab('setup');
    loadInitialData();
    loadClonePeers();
    refreshCloneStatus();
    loadWifiManager(false);
    if (window.NioxSyncPanel) {
      window.NioxSyncPanel.init({ apiGet, apiPost, showToast, clearToast, show, hide });
    }
    if (window.NioxLibraryPanel) {
      window.NioxLibraryPanel.init({ apiGet, apiPost, showToast, clearToast, show, hide, openConfirmModal, openTab });
    }
    loadQrPosterConfig();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (activeTab === 'setup' || activeTab === 'installer') {
          refreshStatus();
        }
        if (activeTab === 'cloner' || $('clone-status-pill')?.textContent?.startsWith('Cloning')) {
          refreshCloneStatus();
        }
        if (activeTab === 'sync' && window.NioxSyncPanel) {
          window.NioxSyncPanel.refresh();
        }
      }, 2500);
    }
    window.onNioxSyncRunningChange = (running) => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        if (activeTab === 'setup' || activeTab === 'installer') {
          refreshStatus();
        }
        if (activeTab === 'cloner' || $('clone-status-pill')?.textContent?.startsWith('Cloning')) {
          refreshCloneStatus();
        }
        if ((activeTab === 'sync' || running) && window.NioxSyncPanel) {
          window.NioxSyncPanel.refresh();
        }
      }, running ? 1200 : 2500);
    };
  }

  function setSelectOptions(selectEl, items, selectedVal, emptyLabel) {
    selectEl.replaceChildren();
    if (emptyLabel !== null) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = emptyLabel;
      selectEl.appendChild(opt);
    }
    items.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.name;
      const ipNote = item.ip ? ` (${item.ip})` : '';
      opt.textContent = `${item.name}${ipNote} [${item.state}]`;
      if (item.name === selectedVal) {
        opt.selected = true;
      }
      selectEl.appendChild(opt);
    });
    if (selectedVal && !items.some((i) => i.name === selectedVal)) {
      const fallback = document.createElement('option');
      fallback.value = selectedVal;
      fallback.textContent = `${selectedVal} (configured)`;
      fallback.selected = true;
      selectEl.appendChild(fallback);
    }
  }

  function renderWifiList(networks) {
    const container = $('wifi-scan-results');
    container.replaceChildren();
    if (!networks.length) {
      const msg = document.createElement('div');
      msg.className = 'muted small';
      msg.textContent = 'No Wi-Fi networks found. Verify the USB Wi-Fi adapter is plugged in.';
      container.appendChild(msg);
      show(container);
      return;
    }
    networks.forEach((net) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wifi-item';

      const left = document.createElement('span');
      left.textContent = net.active ? `${net.ssid} (Connected)` : net.ssid;

      const right = document.createElement('span');
      right.className = 'muted small';
      right.textContent = `${net.signal}% • ${net.security}`;

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener('click', () => {
        $('wifi-ssid').value = net.ssid;
        $('wifi-password').focus();
      });
      container.appendChild(btn);
    });
    show(container);
  }

  async function loadNetwork(scanWifi = false) {
    try {
      const chosenWifi = $('wifi-iface').value || '';
      const q = new URLSearchParams({
        scan: scanWifi ? '1' : '0',
        wifi_iface: chosenWifi,
      });
      const data = await apiGet(`/api/network?${q.toString()}`);
      const currentLan = $('lan-iface').value;
      const currentWifi = $('wifi-iface').value;

      setSelectOptions($('lan-iface'), data.ethernets, currentLan, null);
      setSelectOptions($('wifi-iface'), data.wifis, currentWifi, '-- None / Configure Later --');

      if (scanWifi) {
        renderWifiList(data.networks || []);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadInitialData() {
    try {
      const [cfgRes, netRes] = await Promise.all([
        apiGet('/api/config'),
        apiGet('/api/network'),
      ]);
      const cfg = cfgRes.config || {};
      $('project-name').value = cfg.PROJECT_NAME || 'nioxon';
      $('site-domain').value = cfg.SITE_DOMAIN || 'nioxplay.lan';
      $('header-domain').textContent = cfg.SITE_DOMAIN || 'nioxplay.lan';
      $('lan-ip').value = cfg.LAN_IP || '192.168.1.2';
      $('lan-netmask').value = cfg.LAN_NETMASK || '24';
      $('enable-dhcp').checked = cfg.ENABLE_DHCP !== 'false';
      $('wifi-ssid').value = cfg.WIFI_SSID || '';
      $('app-source-type').value = cfg.APP_SOURCE_TYPE || 'git';
      $('api-source').value = cfg.API_SOURCE_VALUE || '';
      $('frontend-source').value = cfg.FRONTEND_SOURCE_VALUE || '';

      if (cfg.HAS_WIFI_PASSWORD) show($('wifi-pass-status'));
      else hide($('wifi-pass-status'));

      if (cfg.HAS_GITHUB_PAT) show($('pat-status'));
      else hide($('pat-status'));

      setSelectOptions($('lan-iface'), netRes.ethernets || [], cfg.LAN_IFACE || '', null);
      setSelectOptions($('wifi-iface'), netRes.wifis || [], cfg.WIFI_IFACE || '', '-- None / Configure Later --');

      await refreshStatus();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function renderSteps(steps) {
    const grid = $('steps-grid');
    grid.replaceChildren();
    let doneCount = 0;

    steps.forEach((step) => {
      if (step.status === 'done') doneCount += 1;
      const card = document.createElement('div');
      card.className = `step-card step-${step.status}`;

      const labelWrap = document.createElement('div');
      const idEl = document.createElement('strong');
      idEl.textContent = step.id;
      const descEl = document.createElement('div');
      descEl.className = 'muted small';
      descEl.textContent = step.label;
      labelWrap.appendChild(idEl);
      labelWrap.appendChild(descEl);

      const badge = document.createElement('span');
      badge.className = 'pill ' + (
        step.status === 'done' ? 'pill-ok' :
        step.status === 'failed' ? 'pill-fail' : 'pill-neutral'
      );
      badge.textContent = step.status.toUpperCase();

      card.appendChild(labelWrap);
      card.appendChild(badge);
      grid.appendChild(card);
    });

    const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;
    $('progress-fill').style.width = `${pct}%`;
    $('progress-summary').textContent = `${doneCount} / ${steps.length} steps completed (${pct}%)`;
  }

  function renderServices(services) {
    const grid = $('services-grid');
    grid.replaceChildren();
    services.forEach((svc) => {
      const card = document.createElement('div');
      card.className = 'service-card';

      const nameEl = document.createElement('span');
      nameEl.textContent = svc.name;

      const badge = document.createElement('span');
      badge.className = svc.status === 'active' ? 'pill pill-ok' : 'pill pill-fail';
      badge.textContent = svc.status;

      card.appendChild(nameEl);
      card.appendChild(badge);
      grid.appendChild(card);
    });
  }

  async function refreshStatus() {
    if (!csrfToken) return;
    try {
      const data = await apiGet('/api/status');
      renderSteps(data.steps || []);
      renderServices(data.services || []);

      const metrics = data.metrics || {};
      const cpuPct = metrics.cpu_used_pct;
      $('stat-cpu').textContent = (cpuPct !== null && cpuPct !== undefined)
        ? `${cpuPct}%`
        : (metrics.load_avg ? `Load ${metrics.load_avg.split(',')[0]}` : 'N/A');
      const tempTxt = (metrics.cpu_temp_c !== null && metrics.cpu_temp_c !== undefined) ? ` • ${metrics.cpu_temp_c}°C` : '';
      $('stat-cpu-sub').textContent = `${metrics.cpu_cores || 1} cores • Load ${metrics.load_avg || '--'}${tempTxt}`;

      $('stat-mem').textContent = metrics.mem_summary || 'N/A';
      $('stat-mem-sub').textContent = metrics.mem_total_mb
        ? `${metrics.mem_avail_mb} MB available`
        : 'RAM telemetry';

      $('stat-disk').textContent = metrics.disk_total && metrics.disk_total !== 'N/A'
        ? `${metrics.disk_free} free / ${metrics.disk_total}`
        : `${metrics.disk_free || 'N/A'}`;
      $('stat-disk-sub').textContent = metrics.disk_used && metrics.disk_used !== 'N/A'
        ? `${metrics.disk_used} used (${metrics.disk_used_pct || 'N/A'})`
        : `${metrics.disk_used_pct || '--'} used`;

      $('stat-isolation').textContent = data.ip_forward === '0'
        ? 'Isolated (Server-Only)'
        : `ip_forward=${data.ip_forward}`;

      const job = data.job || {};
      const pill = $('job-pill');
      if (job.running) {
        pill.className = 'pill pill-running';
        pill.textContent = `Running: ${job.action}`;
      } else if (job.exit_code === 0) {
        pill.className = 'pill pill-ok';
        pill.textContent = `Last OK: ${job.action || 'ready'}`;
      } else if (job.exit_code !== null && job.exit_code !== undefined) {
        pill.className = 'pill pill-fail';
        pill.textContent = `Failed (${job.exit_code}): ${job.action}`;
      } else {
        pill.className = 'pill pill-neutral';
        pill.textContent = 'Idle';
      }

      const logText = [data.log_tail, job.output].filter(Boolean).join('\n\n--- Task Output ---\n');
      $('log-viewer').textContent = logText || 'No provisioning logs yet.';
    } catch {
      // Handled by apiGet on 401
    }
  }

  function pillClassForKind(kind) {
    if (kind === 'running') return 'pill pill-running';
    if (kind === 'ok') return 'pill pill-ok';
    if (kind === 'fail') return 'pill pill-fail';
    if (kind === 'ready') return 'pill pill-ready';
    return 'pill pill-neutral';
  }

  function renderMasterInfo(master) {
    if (!master) return;
    const pill = $('master-link-pill');
    if (master.is_unlinked) {
      pill.className = 'pill pill-ok';
      pill.textContent = 'Empty (Golden Master Ready)';
    } else {
      pill.className = 'pill pill-running';
      pill.textContent = `Linked: ${master.device_id || master.bus_id}`;
    }
    $('master-net-val').textContent = `${master.lan_ip || '--'} (${master.site_domain || 'nioxplay.lan'})`;
    $('master-media-val').textContent = master.media_human || '0 B';
    const c = master.catalog_counts || {};
    $('master-catalog-val').textContent =
      `M:${c.movies ?? 0} • S:${c.series ?? 0} • E:${c.episodes ?? 0} • Sl:${c.sliders ?? 0}`;
  }

  function renderClonePeers(peers) {
    const tbody = $('clone-peers-body');
    tbody.replaceChildren();
    if (!peers || !peers.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'muted small';
      td.textContent = 'No secondary servers detected on LAN yet. Connect one via Ethernet and click Scan LAN Peers.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    peers.forEach((p) => {
      const tr = document.createElement('tr');

      const tdIp = document.createElement('td');
      tdIp.textContent = p.ip;
      const tdHost = document.createElement('td');
      tdHost.textContent = p.hostname || 'unknown';
      const tdMac = document.createElement('td');
      tdMac.textContent = p.mac || '-';

      const tdSsh = document.createElement('td');
      const sshBadge = document.createElement('span');
      sshBadge.className = p.ssh_open ? 'pill pill-ok' : 'pill pill-neutral';
      sshBadge.textContent = p.ssh_open ? 'Port 22 Open' : 'Closed';
      tdSsh.appendChild(sshBadge);

      const tdStatus = document.createElement('td');
      const stBadge = document.createElement('span');
      stBadge.className = pillClassForKind(p.status_kind);
      stBadge.textContent = p.clone_status || 'Discovered';
      tdStatus.appendChild(stBadge);

      const tdAct = document.createElement('td');
      if (!p.is_ap) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-secondary btn-sm';
        btn.textContent = 'Select';
        btn.addEventListener('click', () => {
          $('clone-target-ip').value = p.ip;
          $('clone-ssh-pass').focus();
        });
        tdAct.appendChild(btn);
      } else {
        tdAct.textContent = '-';
      }

      tr.append(tdIp, tdHost, tdMac, tdSsh, tdStatus, tdAct);
      tbody.appendChild(tr);
    });
  }

  function renderCloneHistory(history) {
    const tbody = $('clone-history-body');
    tbody.replaceChildren();
    if (!history || !history.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'muted small';
      td.textContent = 'No servers cloned yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    history.forEach((h) => {
      const tr = document.createElement('tr');
      const cells = [
        h.ip || '-',
        h.mac || '-',
        h.nic || '-',
        null,
        h.media_human || '-',
        h.finished_at_iso || '-',
        h.note || '-',
      ];
      cells.forEach((val, idx) => {
        const td = document.createElement('td');
        if (idx === 3) {
          const badge = document.createElement('span');
          badge.className = pillClassForKind(h.status_kind);
          badge.textContent = h.status || '-';
          td.appendChild(badge);
        } else {
          td.textContent = val;
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  async function loadClonePeers() {
    if (!csrfToken || peersInFlight) return;
    peersInFlight = true;
    try {
      const res = await apiGet('/api/clone/peers');
      lastPeersRefreshAt = Date.now();
      renderClonePeers(res.peers || []);
    } catch {
      // Ignore transient errors
    } finally {
      peersInFlight = false;
    }
  }

  async function refreshCloneStatus() {
    if (!csrfToken || cloneStatusInFlight) return;
    cloneStatusInFlight = true;
    try {
      const data = await apiGet('/api/clone/status');
      renderMasterInfo(data.master);
      renderCloneHistory(data.history || []);

      const c = data.clone || {};
      const pill = $('clone-status-pill');
      $('start-clone-btn').disabled = Boolean(c.running);
      $('clone-active-target').textContent = c.target_ip || '--';
      $('clone-active-phase').textContent = c.phase || 'Idle';
      const pct = Number(c.percent || 0);
      $('clone-progress-fill').style.width = `${pct}%`;
      $('clone-pct-label').textContent = `${pct}%`;
      $('clone-transfer-stats').textContent = c.transfer_stats || '--';

      if (c.running) {
        pill.className = 'pill pill-running';
        pill.textContent = `Cloning ${pct}%`;
        if (Date.now() - lastPeersRefreshAt > 10000) {
          loadClonePeers();
        }
      } else if (c.exit_code === 0) {
        pill.className = 'pill pill-ok';
        pill.textContent = 'Completed';
      } else if (c.exit_code !== null && c.exit_code !== undefined) {
        pill.className = 'pill pill-fail';
        pill.textContent = 'Failed';
      } else {
        pill.className = 'pill pill-neutral';
        pill.textContent = 'Idle';
      }

      if (c.error) {
        $('clone-error-box').textContent = c.error;
        show($('clone-error-box'));
      } else {
        hide($('clone-error-box'));
      }

      $('clone-log-viewer').textContent = c.log || 'No active clone logs yet.';
    } catch {
      // Handled by apiGet on 401
    } finally {
      cloneStatusInFlight = false;
    }
  }

  function collectConfigPayload() {
    return {
      PROJECT_NAME: $('project-name').value.trim(),
      SITE_DOMAIN: $('site-domain').value.trim(),
      LAN_IFACE: $('lan-iface').value.trim(),
      LAN_IP: $('lan-ip').value.trim(),
      LAN_NETMASK: $('lan-netmask').value.trim(),
      ENABLE_DHCP: $('enable-dhcp').checked,
      WIFI_IFACE: $('wifi-iface').value.trim(),
      WIFI_SSID: $('wifi-ssid').value.trim(),
      WIFI_PASSWORD: $('wifi-password').value,
      APP_SOURCE_TYPE: $('app-source-type').value,
      API_SOURCE_VALUE: $('api-source').value.trim(),
      FRONTEND_SOURCE_VALUE: $('frontend-source').value.trim(),
      GITHUB_PAT: $('github-pat').value.trim(),
    };
  }

  async function saveConfig() {
    clearToast();
    const res = await apiPost('/api/config', collectConfigPayload());
    $('header-domain').textContent = $('site-domain').value.trim();
    if ($('wifi-password').value) {
      $('wifi-password').value = '';
      show($('wifi-pass-status'));
    }
    if ($('github-pat').value) {
      $('github-pat').value = '';
      show($('pat-status'));
    }
    showToast(res.message || 'Configuration saved.');
  }

  async function triggerAction(actionName) {
    clearToast();
    try {
      const res = await apiPost('/api/action', { action: actionName });
      showToast(`${actionName} started: ${res.message}`);
      await refreshStatus();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function closeMoreDrawer() {
    hide($('more-drawer-backdrop'));
  }

  function openTab(tabName) {
    activeTab = tabName;
    closeMoreDrawer();
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    const moreTabs = ['qr', 'setup', 'installer', 'cloner', 'guide'];
    document.querySelectorAll('.bottom-nav-btn[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    if ($('mobile-more-btn')) {
      $('mobile-more-btn').classList.toggle('active', moreTabs.includes(tabName));
    }
    document.querySelectorAll('.more-tile[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
    if (tabName === 'qr') {
      renderQrPosterPreview();
    } else if (tabName === 'cloner') {
      refreshCloneStatus();
    } else if (tabName === 'sync' && window.NioxSyncPanel) {
      window.NioxSyncPanel.refresh();
    } else if (tabName === 'library' && window.NioxLibraryPanel) {
      window.NioxLibraryPanel.refresh();
    }
  }

  function openConfirmModal(title, body, onConfirm) {
    $('modal-title').textContent = title;
    $('modal-body').textContent = body;
    pendingModalAction = onConfirm;
    show($('confirm-modal'));
  }

  function closeConfirmModal() {
    pendingModalAction = null;
    hide($('confirm-modal'));
  }

  // Event wiring
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    hide($('login-error'));
    try {
      const data = await apiPost('/api/login', { pin: $('pin-input').value });
      csrfToken = data.csrf_token || '';
      $('pin-input').value = '';
      switchToMain();
    } catch (err) {
      $('login-error').textContent = err.message;
      show($('login-error'));
    }
  });

  $('logout-btn').addEventListener('click', async () => {
    try {
      await apiPost('/api/logout', {});
    } catch {
      // Ignore logout errors
    }
    window.location.href = '/';
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => openTab(btn.dataset.tab));
  });

  document.querySelectorAll('.bottom-nav-btn[data-tab], .more-tile[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => openTab(btn.dataset.tab));
  });

  if ($('mobile-more-btn')) {
    $('mobile-more-btn').addEventListener('click', () => show($('more-drawer-backdrop')));
  }
  if ($('more-drawer-close')) {
    $('more-drawer-close').addEventListener('click', closeMoreDrawer);
  }
  if ($('more-drawer-backdrop')) {
    $('more-drawer-backdrop').addEventListener('click', (e) => {
      if (e.target === $('more-drawer-backdrop')) closeMoreDrawer();
    });
  }

  // PWA Service Worker & Install Prompt
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  }
  let deferredInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if ($('install-pwa-top-btn')) show($('install-pwa-top-btn'));
  });
  async function triggerPwaInstall() {
    closeMoreDrawer();
    if (!window.isSecureContext) {
      const domain = $('site-domain')?.value?.trim() || 'nioxplay.lan';
      const host = window.location.hostname || '192.168.1.2';
      showToast(
        `Browsers block PWA install on plain HTTP (${window.location.origin}). Open https://setup.${domain} or https://${host}:9443 (install Root CA at /ca.crt once), or open http://127.0.0.1:9090 locally.`,
        true
      );
      return;
    }
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice.catch(() => {});
      deferredInstallPrompt = null;
      if ($('install-pwa-top-btn')) hide($('install-pwa-top-btn'));
    } else {
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
      showToast(
        isIos
          ? 'On iPhone/iPad Safari: tap the Share button → "Add to Home Screen" to install Nioxon Edge.'
          : 'Tap browser menu (⋮) → "Install app" / "Add to Home screen". (If opened via self-signed HTTPS without Root CA, download /ca.crt first.)'
      );
    }
  }
  if ($('install-pwa-top-btn')) $('install-pwa-top-btn').addEventListener('click', triggerPwaInstall);
  if ($('install-pwa-btn')) $('install-pwa-btn').addEventListener('click', triggerPwaInstall);

  $('refresh-net-btn').addEventListener('click', () => loadNetwork(false));
  $('scan-wifi-btn').addEventListener('click', () => loadNetwork(true));

  $('test-wifi-btn').addEventListener('click', async () => {
    const label = $('wifi-test-result');
    label.textContent = 'Checking...';
    try {
      const res = await apiPost('/api/wifi-test', {});
      if (res.subnet_overlap) {
        label.textContent = `WARNING: USB Wi-Fi (${res.wan_ip}) overlaps LAN 192.168.1.x!`;
      } else if (res.internet_ok) {
        label.textContent = `Online (${res.wan_ip || 'WAN ready'}) — no subnet overlap`;
      } else {
        label.textContent = `No internet yet (${res.wan_ip || 'no IP on USB Wi-Fi'})`;
      }
    } catch (err) {
      label.textContent = err.message;
    }
  });

  $('config-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await saveConfig();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('save-and-install-btn').addEventListener('click', async () => {
    try {
      await saveConfig();
      openTab('installer');
      await triggerAction('install');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.querySelectorAll('.action-btn').forEach((btn) => {
    btn.addEventListener('click', () => triggerAction(btn.dataset.action));
  });

  $('rollback-all-btn').addEventListener('click', () => {
    openConfirmModal(
      'Rollback All Provisioning Steps?',
      'This will undo all completed provisioning steps on this edge box in reverse order.',
      () => triggerAction('rollback_all')
    );
  });

  $('modal-cancel').addEventListener('click', closeConfirmModal);
  $('modal-confirm').addEventListener('click', () => {
    const fn = pendingModalAction;
    closeConfirmModal();
    if (fn) fn();
  });

  $('refresh-status-btn').addEventListener('click', refreshStatus);

  $('scan-peers-btn').addEventListener('click', async () => {
    await loadClonePeers();
    showToast('Scanned LAN for connected secondary servers.');
  });

  $('prepare-master-btn').addEventListener('click', () => {
    openConfirmModal(
      'Clear Bus Linking on Master Server?',
      'This removes NIOXADS_DEVICE_ID, tokens, BUS_ID, and local ad_logs on this Master server so it remains a clean Unassigned Golden Master for cloning.',
      async () => {
        try {
          const res = await apiPost('/api/clone/prepare-master', {});
          renderMasterInfo(res.master);
          showToast(res.message || 'Master bus identity cleared.');
        } catch (err) {
          showToast(err.message, true);
        }
      }
    );
  });

  $('clone-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearToast();
    try {
      const res = await apiPost('/api/clone/start', {
        target_ip: $('clone-target-ip').value.trim(),
        ssh_user: $('clone-ssh-user').value.trim(),
        ssh_password: $('clone-ssh-pass').value,
        sync_app: $('clone-opt-app').checked,
        sync_media: $('clone-opt-media').checked,
        sync_db: $('clone-opt-db').checked,
        switch_ip_on_finish: $('clone-opt-ip').checked,
      });
      showToast(res.message || 'LAN cloning started.');
      await refreshCloneStatus();
      await loadClonePeers();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ---------------- Wi-Fi Manager (Netplan) ----------------
  function renderWifiManager(data) {
    const wifis = data.wifis || [];
    const selectedIface = data.active_iface || $('wm-iface').value || '';
    setSelectOptions($('wm-iface'), wifis, selectedIface, '-- Select USB Wi-Fi --');

    $('wm-stat-iface').textContent = data.active_iface || 'Not detected';
    $('wm-stat-ssid').textContent = data.active_ssid || 'Disconnected';
    $('wm-stat-ip').textContent = data.wan_ip || 'No IP assigned';

    const warn = $('wm-subnet-warn');
    if (data.subnet_overlap) {
      warn.textContent = `WARNING: USB Wi-Fi (${data.wan_ip}) overlaps LAN 192.168.1.x! Change your hotspot subnet.`;
      show(warn);
    } else {
      hide(warn);
    }

    if (Array.isArray(data.networks) && data.networks.length) {
      const box = $('wm-scan-results');
      box.replaceChildren();
      data.networks.forEach((net) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wifi-item';

        const left = document.createElement('span');
        left.textContent = net.active ? `${net.ssid} (Connected)` : net.ssid;

        const right = document.createElement('span');
        right.className = 'muted small';
        right.textContent = `${net.signal}% • ${net.security}`;

        btn.append(left, right);
        btn.addEventListener('click', () => {
          $('wm-ssid').value = net.ssid;
          const isOpen = !net.security || net.security === '--' || net.security.toLowerCase() === 'open';
          $('wm-open-net').checked = isOpen;
          if (!isOpen) $('wm-password').focus();
        });
        box.appendChild(btn);
      });
    }

    const tbody = $('wm-saved-body');
    tbody.replaceChildren();
    const saved = data.saved_networks || [];
    if (!saved.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'muted small';
      td.textContent = 'No SSIDs saved in /etc/netplan/60-nioxon-wifi.yaml yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      saved.forEach((item) => {
        const tr = document.createElement('tr');
        const tdSsid = document.createElement('td');
        tdSsid.textContent = item.ssid;

        const tdSec = document.createElement('td');
        tdSec.textContent = item.has_password ? 'WPA/WPA2' : 'Open';

        const tdState = document.createElement('td');
        const badge = document.createElement('span');
        badge.className = item.active ? 'pill pill-ok' : 'pill pill-neutral';
        badge.textContent = item.active ? 'Connected' : 'Saved';
        tdState.appendChild(badge);

        const tdAct = document.createElement('td');
        const selBtn = document.createElement('button');
        selBtn.type = 'button';
        selBtn.className = 'btn btn-ghost btn-sm';
        selBtn.textContent = 'Edit';
        selBtn.addEventListener('click', () => {
          $('wm-ssid').value = item.ssid;
          $('wm-open-net').checked = !item.has_password;
          $('wm-password').focus();
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger btn-sm';
        delBtn.textContent = 'Forget';
        delBtn.addEventListener('click', async () => {
          try {
            const res = await apiPost('/api/wifi/forget', { ssid: item.ssid });
            renderWifiManager(res.wifi || {});
            showToast(res.message || `Forgot ${item.ssid}`);
          } catch (err) {
            showToast(err.message, true);
          }
        });

        const wrap = document.createElement('div');
        wrap.className = 'row-actions';
        wrap.append(selBtn, delBtn);
        tdAct.appendChild(wrap);

        tr.append(tdSsid, tdSec, tdState, tdAct);
        tbody.appendChild(tr);
      });
    }

    $('wm-yaml-preview').textContent = data.netplan_yaml_preview || 'Not created yet.';
  }

  async function loadWifiManager(scan = false) {
    if (!csrfToken) return;
    try {
      const iface = $('wm-iface').value || '';
      const q = new URLSearchParams({ scan: scan ? '1' : '0', wifi_iface: iface });
      const data = await apiGet(`/api/wifi/status?${q.toString()}`);
      renderWifiManager(data);
      if (scan && (!data.networks || !data.networks.length)) {
        const box = $('wm-scan-results');
        box.replaceChildren();
        const emptyMsg = document.createElement('div');
        emptyMsg.className = 'muted small';
        emptyMsg.textContent = 'No Wi-Fi networks found. Verify USB Wi-Fi dongle is plugged in.';
        box.appendChild(emptyMsg);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $('wm-scan-btn').addEventListener('click', () => loadWifiManager(true));

  $('wm-test-btn').addEventListener('click', async () => {
    try {
      const res = await apiPost('/api/wifi-test', {});
      await loadWifiManager(false);
      if (res.subnet_overlap) {
        showToast(`Subnet conflict: ${res.wan_ip} overlaps 192.168.1.x!`, true);
      } else if (res.internet_ok) {
        showToast(`Internet OK via USB Wi-Fi (${res.wan_ip || 'connected'})`);
      } else {
        showToast(`No internet connectivity yet (${res.wan_ip || 'no IP'})`, true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('wm-save-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearToast();
    const btn = $('wm-save-btn');
    btn.disabled = true;
    try {
      const res = await apiPost('/api/wifi/save', {
        wifi_iface: $('wm-iface').value.trim(),
        ssid: $('wm-ssid').value.trim(),
        password: $('wm-password').value,
        open_network: $('wm-open-net').checked,
        replace_all: $('wm-replace-all').checked,
      });
      $('wm-password').value = '';
      renderWifiManager(res.wifi || {});
      // Also sync Setup Wizard fields
      $('wifi-ssid').value = $('wm-ssid').value.trim();
      show($('wifi-pass-status'));
      showToast(res.message || 'Saved to Netplan and applied!');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Offline-safe Cloud Sync, Videos-Only & Auto-Sync Cron handled in /sync-panel.js

  // ---------------- Offline ISO-18004 QR Encoder (V1-V12, ECC H/M) ----------------
  const qrEngine = (() => {
    const EXP = new Uint8Array(512);
    const LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      EXP[i] = x;
      EXP[i + 255] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }

    function gfMul(a, b) {
      return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
    }

    function rsGeneratorPoly(ecCount) {
      let poly = [1];
      for (let i = 0; i < ecCount; i += 1) {
        const factor = [1, EXP[i]];
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j += 1) {
          for (let k = 0; k < factor.length; k += 1) {
            next[j + k] ^= gfMul(poly[j], factor[k]);
          }
        }
        poly = next;
      }
      return poly;
    }

    function rsRemainder(dataBytes, ecCount) {
      const gen = rsGeneratorPoly(ecCount);
      const res = new Uint8Array(dataBytes.length + ecCount);
      res.set(dataBytes, 0);
      for (let i = 0; i < dataBytes.length; i += 1) {
        const coef = res[i];
        if (coef !== 0) {
          for (let j = 1; j < gen.length; j += 1) {
            res[i + j] ^= gfMul(gen[j], coef);
          }
        }
      }
      return res.slice(dataBytes.length);
    }

    const SPECS_H = {
      1:  { blocks: [[1, 26, 9]], align: [], rem: 0 },
      2:  { blocks: [[1, 44, 16]], align: [6, 18], rem: 7 },
      3:  { blocks: [[2, 35, 13]], align: [6, 22], rem: 7 },
      4:  { blocks: [[4, 25, 9]], align: [6, 26], rem: 7 },
      5:  { blocks: [[2, 33, 11], [2, 34, 12]], align: [6, 30], rem: 7 },
      6:  { blocks: [[4, 43, 15]], align: [6, 34], rem: 7 },
      7:  { blocks: [[4, 39, 13], [1, 40, 14]], align: [6, 22, 38], rem: 0 },
      8:  { blocks: [[4, 40, 14], [2, 41, 15]], align: [6, 24, 42], rem: 0 },
      9:  { blocks: [[4, 36, 12], [4, 37, 13]], align: [6, 26, 46], rem: 0 },
      10: { blocks: [[6, 43, 15], [2, 44, 16]], align: [6, 28, 50], rem: 0 },
      11: { blocks: [[3, 36, 12], [8, 37, 13]], align: [6, 30, 54], rem: 0 },
      12: { blocks: [[7, 42, 14], [4, 43, 15]], align: [6, 32, 58], rem: 0 },
    };

    const SPECS_M = {
      1:  { blocks: [[1, 26, 16]], align: [], rem: 0 },
      2:  { blocks: [[1, 44, 28]], align: [6, 18], rem: 7 },
      3:  { blocks: [[1, 70, 44]], align: [6, 22], rem: 7 },
      4:  { blocks: [[2, 50, 32]], align: [6, 26], rem: 7 },
      5:  { blocks: [[2, 67, 43]], align: [6, 30], rem: 7 },
      6:  { blocks: [[4, 43, 27]], align: [6, 34], rem: 7 },
      7:  { blocks: [[4, 49, 31]], align: [6, 22, 38], rem: 0 },
      8:  { blocks: [[2, 60, 38], [2, 61, 39]], align: [6, 24, 42], rem: 0 },
      9:  { blocks: [[3, 58, 36], [2, 59, 37]], align: [6, 26, 46], rem: 0 },
      10: { blocks: [[4, 69, 43], [1, 70, 44]], align: [6, 28, 50], rem: 0 },
      11: { blocks: [[1, 80, 50], [4, 81, 51]], align: [6, 30, 54], rem: 0 },
      12: { blocks: [[6, 58, 36], [2, 59, 37]], align: [6, 32, 58], rem: 0 },
    };

    function utf8Bytes(str) {
      return Array.from(new TextEncoder().encode(str));
    }

    function totalDataCodewords(spec) {
      return spec.blocks.reduce((sum, b) => sum + b[0] * b[2], 0);
    }

    function chooseVersion(byteLen, specsTable) {
      for (let v = 1; v <= 12; v += 1) {
        const spec = specsTable[v];
        const ccBits = v >= 10 ? 16 : 8;
        if (4 + ccBits + byteLen * 8 <= totalDataCodewords(spec) * 8) {
          return { version: v, spec };
        }
      }
      return null;
    }

    function encodeDataBits(bytes, version, totalDataCw) {
      const bits = [];
      const pushBits = (val, count) => {
        for (let i = count - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
      };
      pushBits(0b0100, 4);
      pushBits(bytes.length, version >= 10 ? 16 : 8);
      for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);

      const capBits = totalDataCw * 8;
      const term = Math.min(4, capBits - bits.length);
      for (let i = 0; i < term; i += 1) bits.push(0);
      while (bits.length % 8 !== 0) bits.push(0);

      const codewords = [];
      for (let i = 0; i < bits.length; i += 8) {
        let cw = 0;
        for (let b = 0; b < 8; b += 1) cw = (cw << 1) | bits[i + b];
        codewords.push(cw);
      }
      const pads = [0xec, 0x11];
      let padIdx = 0;
      while (codewords.length < totalDataCw) {
        codewords.push(pads[padIdx % 2]);
        padIdx += 1;
      }
      return codewords;
    }

    function buildCodewordsWithEc(dataCw, spec) {
      const dataBlocks = [];
      const ecBlocks = [];
      let offset = 0;
      for (const [count, totalPerBlock, dataPerBlock] of spec.blocks) {
        const ecCount = totalPerBlock - dataPerBlock;
        for (let i = 0; i < count; i += 1) {
          const blk = dataCw.slice(offset, offset + dataPerBlock);
          offset += dataPerBlock;
          dataBlocks.push(blk);
          ecBlocks.push(Array.from(rsRemainder(blk, ecCount)));
        }
      }
      const out = [];
      const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
      for (let i = 0; i < maxDataLen; i += 1) {
        for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
      }
      const maxEcLen = Math.max(...ecBlocks.map((b) => b.length));
      for (let i = 0; i < maxEcLen; i += 1) {
        for (const blk of ecBlocks) if (i < blk.length) out.push(blk[i]);
      }
      return out;
    }

    function createMatrix(size) {
      return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    }

    function placeFinder(m, isFunc, row, col) {
      for (let r = -1; r <= 7; r += 1) {
        for (let c = -1; c <= 7; c += 1) {
          const rr = row + r;
          const cc = col + c;
          if (rr < 0 || cc < 0 || rr >= m.length || cc >= m.length) continue;
          isFunc[rr][cc] = 1;
          if (r === -1 || r === 7 || c === -1 || c === 7) m[rr][cc] = 0;
          else if (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) m[rr][cc] = 1;
          else m[rr][cc] = 0;
        }
      }
    }

    function placeAlignment(m, isFunc, row, col) {
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          const rr = row + r;
          const cc = col + c;
          isFunc[rr][cc] = 1;
          m[rr][cc] = (Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0)) ? 1 : 0;
        }
      }
    }

    function bchFormat(formatBits5) {
      let d = formatBits5 << 10;
      const poly = 0b10100110111;
      for (let i = 4; i >= 0; i -= 1) if ((d >>> (i + 10)) & 1) d ^= poly << i;
      return ((formatBits5 << 10) | d) ^ 0b101010000010010;
    }

    function bchVersion(version) {
      let d = version << 12;
      const poly = 0b1111100100101;
      for (let i = 5; i >= 0; i -= 1) if ((d >>> (i + 12)) & 1) d ^= poly << i;
      return (version << 12) | d;
    }

    function placeFormatBits(m, size, eccIndicatorBits, maskId) {
      const fmt = bchFormat((eccIndicatorBits << 3) | maskId);
      for (let i = 0; i <= 5; i += 1) m[8][i] = (fmt >>> (14 - i)) & 1;
      m[8][7] = (fmt >>> 8) & 1;
      m[8][8] = (fmt >>> 7) & 1;
      m[7][8] = (fmt >>> 6) & 1;
      for (let i = 9; i <= 14; i += 1) m[14 - i][8] = (fmt >>> (14 - i)) & 1;
      for (let i = 0; i <= 7; i += 1) m[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;
      for (let i = 8; i <= 14; i += 1) m[8][size - 15 + i] = (fmt >>> (14 - i)) & 1;
    }

    function maskFn(maskId, r, c) {
      switch (maskId) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return false;
      }
    }

    function computePenalty(m) {
      const n = m.length;
      let penalty = 0;
      for (let r = 0; r < n; r += 1) {
        let runH = 1, runV = 1;
        for (let c = 1; c < n; c += 1) {
          if (m[r][c] === m[r][c - 1]) runH += 1;
          else { if (runH >= 5) penalty += 3 + (runH - 5); runH = 1; }
          if (m[c][r] === m[c - 1][r]) runV += 1;
          else { if (runV >= 5) penalty += 3 + (runV - 5); runV = 1; }
        }
        if (runH >= 5) penalty += 3 + (runH - 5);
        if (runV >= 5) penalty += 3 + (runV - 5);
      }
      for (let r = 0; r < n - 1; r += 1) {
        for (let c = 0; c < n - 1; c += 1) {
          const v = m[r][c];
          if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) penalty += 3;
        }
      }
      const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
      const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      for (let r = 0; r < n; r += 1) {
        for (let c = 0; c <= n - 11; c += 1) {
          let mh1 = true, mh2 = true, mv1 = true, mv2 = true;
          for (let k = 0; k < 11; k += 1) {
            if (m[r][c + k] !== pat1[k]) mh1 = false;
            if (m[r][c + k] !== pat2[k]) mh2 = false;
            if (m[c + k][r] !== pat1[k]) mv1 = false;
            if (m[c + k][r] !== pat2[k]) mv2 = false;
          }
          if (mh1 || mh2) penalty += 40;
          if (mv1 || mv2) penalty += 40;
        }
      }
      let dark = 0;
      for (let r = 0; r < n; r += 1) for (let c = 0; c < n; c += 1) if (m[r][c]) dark += 1;
      penalty += Math.min(Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5), 10) * 10;
      return penalty;
    }

    function encode(text, preferLevel = 'H') {
      const bytes = utf8Bytes(String(text || ''));
      let chosen = preferLevel === 'M' ? chooseVersion(bytes.length, SPECS_M) : chooseVersion(bytes.length, SPECS_H);
      let eccLevel = preferLevel === 'M' ? 'M' : 'H';
      if (!chosen && eccLevel === 'H') {
        chosen = chooseVersion(bytes.length, SPECS_M);
        eccLevel = 'M';
      }
      if (!chosen) throw new Error('QR payload too long (max ~290 bytes). Shorten SSID or password.');

      const { version, spec } = chosen;
      const size = version * 4 + 17;
      const streamCw = buildCodewordsWithEc(encodeDataBits(bytes, version, totalDataCodewords(spec)), spec);
      const streamBits = [];
      for (const cw of streamCw) for (let b = 7; b >= 0; b -= 1) streamBits.push((cw >>> b) & 1);
      for (let r = 0; r < spec.rem; r += 1) streamBits.push(0);

      const base = createMatrix(size);
      const isFunc = createMatrix(size);
      for (let r = 0; r < size; r += 1) isFunc[r].fill(0);

      placeFinder(base, isFunc, 0, 0);
      placeFinder(base, isFunc, 0, size - 7);
      placeFinder(base, isFunc, size - 7, 0);
      for (let i = 8; i < size - 8; i += 1) {
        isFunc[6][i] = 1; isFunc[i][6] = 1;
        base[6][i] = (i % 2 === 0) ? 1 : 0;
        base[i][6] = (i % 2 === 0) ? 1 : 0;
      }
      for (const r of spec.align) {
        for (const c of spec.align) {
          if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) continue;
          placeAlignment(base, isFunc, r, c);
        }
      }
      for (let i = 0; i <= 8; i += 1) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
      for (let i = size - 8; i < size; i += 1) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
      isFunc[size - 8][8] = 1;
      base[size - 8][8] = 1;

      if (version >= 7) {
        const vbits = bchVersion(version);
        for (let i = 0; i < 18; i += 1) {
          const bit = (vbits >>> i) & 1;
          const r = Math.floor(i / 3), c = size - 11 + (i % 3);
          isFunc[r][c] = 1; base[r][c] = bit;
          isFunc[c][r] = 1; base[c][r] = bit;
        }
      }

      let bitIdx = 0, upward = true;
      for (let col = size - 1; col >= 1; col -= 2) {
        if (col === 6) col -= 1;
        for (let i = 0; i < size; i += 1) {
          const row = upward ? (size - 1 - i) : i;
          for (let dc = 0; dc < 2; dc += 1) {
            const cc = col - dc;
            if (!isFunc[row][cc]) {
              base[row][cc] = bitIdx < streamBits.length ? streamBits[bitIdx] : 0;
              bitIdx += 1;
            }
          }
        }
        upward = !upward;
      }

      const eccBits = eccLevel === 'H' ? 0b10 : 0b00;
      let bestMatrix = null, bestPenalty = Number.POSITIVE_INFINITY;
      for (let maskId = 0; maskId < 8; maskId += 1) {
        const cand = base.map((row) => Int8Array.from(row));
        for (let r = 0; r < size; r += 1) {
          for (let c = 0; c < size; c += 1) if (!isFunc[r][c] && maskFn(maskId, r, c)) cand[r][c] ^= 1;
        }
        placeFormatBits(cand, size, eccBits, maskId);
        const pen = computePenalty(cand);
        if (pen < bestPenalty) { bestPenalty = pen; bestMatrix = cand; }
      }
      return { size, version, eccLevel, modules: bestMatrix };
    }

    return { encode };
  })();

  // ---------------- PhonePe-Style Bus Wi-Fi QR Poster Renderer ----------------
  const QR_SIZE_PRESETS = {
    standee_4x6: { width: 1200, height: 1800, printClass: 'print-single-4x6' },
    poster_a5:   { width: 1748, height: 2480, printClass: 'print-single-a5' },
    sticker_4x5: { width: 1200, height: 1500, printClass: 'print-single-4x5' },
    square_4x4:  { width: 1200, height: 1200, printClass: 'print-single-4x4' },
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
    if (sec === 'WPA') payload += `P:${escapeWifiField(pass)};`;
    if (edgeIp) payload += `IP:${escapeWifiField(edgeIp)};`;
    if (busNo) payload += `B:${escapeWifiField(busNo)};`;
    return `${payload};`;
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

  function fitCanvasText(ctx, text, maxW, startPx, weight, family) {
    let px = startPx;
    while (px > 16) {
      ctx.font = `${weight} ${px}px ${family}`;
      if (ctx.measureText(text).width <= maxW) break;
      px -= 2;
    }
    return px;
  }

  function loadImageOptional(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function drawVectorNioxIcon(ctx, x, y, size) {
    ctx.save();
    const grad = ctx.createLinearGradient(x, y, x + size, y + size);
    grad.addColorStop(0, '#7c3aed');
    grad.addColorStop(1, '#2563eb');
    roundRectPath(ctx, x, y, size, size, size * 0.24);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(x + size * 0.34, y + size * 0.24);
    ctx.lineTo(x + size * 0.76, y + size * 0.5);
    ctx.lineTo(x + size * 0.34, y + size * 0.76);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  let qrFullLogoCache;
  let qrIconLogoCache;

  async function renderPosterCanvas(canvas, cfg) {
    const preset = QR_SIZE_PRESETS[cfg.card_size] || QR_SIZE_PRESETS.standee_4x6;
    const W = preset.width;
    const H = preset.height;
    const S = W / 1200;
    const isSquare = W === H;
    const isDark = cfg.theme === 'nioxplay_dark';
    const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    if (qrFullLogoCache === undefined) qrFullLogoCache = await loadImageOptional('/assets/logo-full.png');
    if (qrIconLogoCache === undefined) qrIconLogoCache = await loadImageOptional('/assets/logo-icon.png');

    const payload = buildWifiQrPayload(cfg);
    const qr = qrEngine.encode(payload, cfg.embed_logo ? 'H' : 'M');

    const accentPrimary = '#5f259f';
    const accentSecondary = '#312e81';
    const bgColor = isDark ? '#0b1020' : '#ffffff';
    const textPrimary = isDark ? '#f8fafc' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#475569';
    const boxBg = isDark ? '#141c33' : '#f8fafc';
    const boxBorder = isDark ? 'rgba(255,255,255,0.14)' : '#e2e8f0';

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = isDark ? 'rgba(129, 140, 248, 0.35)' : '#cbd5e1';
    ctx.lineWidth = 4 * S;
    ctx.strokeRect(18 * S, 18 * S, W - 36 * S, H - 36 * S);

    const headerH = (isSquare ? 225 : (H / W >= 1.45 ? 310 : 255)) * S;
    const grad = ctx.createLinearGradient(0, 0, W, headerH);
    grad.addColorStop(0, '#4c1d95');
    grad.addColorStop(0.55, accentPrimary);
    grad.addColorStop(1, accentSecondary);

    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(W, 0);
    ctx.lineTo(W, headerH - 42 * S);
    ctx.quadraticCurveTo(W / 2, headerH + 38 * S, 0, headerH - 42 * S);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    const padTop = 30 * S;
    if (qrFullLogoCache) {
      const targetLogoH = (isSquare ? 82 : 106) * S;
      const logoW = targetLogoH * (qrFullLogoCache.width / qrFullLogoCache.height);
      ctx.drawImage(qrFullLogoCache, (W - logoW) / 2, padTop, logoW, targetLogoH);
    } else {
      const iconSz = (isSquare ? 68 : 84) * S;
      drawVectorNioxIcon(ctx, W / 2 - 220 * S, padTop + 8 * S, iconSz);
      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${Math.round((isSquare ? 62 : 74) * S)}px ${fontFamily}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('NioxPlay', W / 2 - 115 * S, padTop + 8 * S + iconSz / 2);
      ctx.textBaseline = 'alphabetic';
    }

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

    const busNumber = String(cfg.bus_number || '').trim();
    let curY = headerH + (isSquare ? 34 : 52) * S;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = isDark ? '#c4b5fd' : accentPrimary;
    const headline = 'SCAN & WATCH FREE MOVIES';
    const hlSize = fitCanvasText(ctx, headline, W - 120 * S, Math.round(isSquare ? 42 : 48) * S, 900, fontFamily);
    ctx.font = `900 ${hlSize}px ${fontFamily}`;
    ctx.fillText(headline, W / 2, curY);

    curY += (isSquare ? 38 : 44) * S;
    ctx.fillStyle = textMuted;
    ctx.font = `600 ${Math.round((isSquare ? 24 : 28) * S)}px ${fontFamily}`;
    ctx.fillText('Open NioxPlay App (Travel Mode) or Phone Camera', W / 2, curY);

    const footerReserved = (isSquare ? 290 : (H / W >= 1.45 ? 500 : 410)) * S;
    const qrBoxSize = Math.min(W * (isSquare ? 0.56 : 0.68), H - curY - footerReserved);
    const qrX = (W - qrBoxSize) / 2;
    const qrY = curY + (isSquare ? 22 : 34) * S;

    ctx.save();
    ctx.shadowColor = isDark ? 'rgba(0,0,0,0.65)' : 'rgba(15, 23, 42, 0.14)';
    ctx.shadowBlur = 28 * S;
    ctx.shadowOffsetY = 10 * S;
    ctx.fillStyle = '#ffffff';
    roundRectPath(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 32 * S);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = isDark ? '#ffffff' : accentPrimary;
    ctx.lineWidth = 6 * S;
    roundRectPath(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 32 * S);
    ctx.stroke();

    const padQr = qrBoxSize * 0.085;
    const modSize = (qrBoxSize - padQr * 2) / qr.size;
    ctx.fillStyle = '#090a0f';
    for (let r = 0; r < qr.size; r += 1) {
      for (let c = 0; c < qr.size; c += 1) {
        if (qr.modules[r][c]) {
          ctx.fillRect(qrX + padQr + c * modSize, qrY + padQr + r * modSize, Math.ceil(modSize), Math.ceil(modSize));
        }
      }
    }

    if (cfg.embed_logo) {
      const badgeSize = qrBoxSize * 0.19;
      const bx = qrX + (qrBoxSize - badgeSize) / 2;
      const by = qrY + (qrBoxSize - badgeSize) / 2;
      ctx.fillStyle = '#ffffff';
      roundRectPath(ctx, bx - 8 * S, by - 8 * S, badgeSize + 16 * S, badgeSize + 16 * S, 22 * S);
      ctx.fill();
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 3 * S;
      ctx.stroke();
      if (qrIconLogoCache) {
        ctx.drawImage(qrIconLogoCache, bx, by, badgeSize, badgeSize);
      } else {
        drawVectorNioxIcon(ctx, bx, by, badgeSize);
      }
    }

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
      ctx.fillText(busNumber ? `BUS: ${busNumber}  •  WI-FI NETWORK` : 'BUS WI-FI NETWORK', W / 2, infoTop + 40 * S);
      ctx.fillStyle = textPrimary;
      ctx.font = `900 ${fitCanvasText(ctx, ssid, infoW - 48 * S, Math.round(38 * S), 900, fontFamily)}px ${fontFamily}`;
      ctx.fillText(ssid, W / 2, infoTop + 86 * S);
      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(22 * S)}px ${fontFamily}`;
      ctx.fillText(`${secLabel}  •  http://${edgeIp}`, W / 2, infoTop + 124 * S);
    } else {
      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(24 * S)}px ${fontFamily}`;
      ctx.fillText(busNumber ? `BUS NO: ${busNumber}  •  WI-FI NAME (SSID)` : 'BUS WI-FI NAME (SSID)', W / 2, infoTop + 46 * S);
      ctx.fillStyle = textPrimary;
      ctx.font = `900 ${fitCanvasText(ctx, ssid, infoW - 60 * S, Math.round(46 * S), 900, fontFamily)}px ${fontFamily}`;
      ctx.fillText(ssid, W / 2, infoTop + 102 * S);

      ctx.strokeStyle = boxBorder;
      ctx.lineWidth = 2 * S;
      ctx.beginPath();
      ctx.moveTo(infoX + 36 * S, infoTop + 128 * S);
      ctx.lineTo(infoX + infoW - 36 * S, infoTop + 128 * S);
      ctx.stroke();

      const col1X = infoX + infoW * 0.25;
      const col2X = infoX + infoW * 0.75;
      ctx.fillStyle = textMuted;
      ctx.font = `700 ${Math.round(20 * S)}px ${fontFamily}`;
      ctx.fillText('SECURITY / PASSWORD', col1X, infoTop + 162 * S);
      ctx.fillText('SERVER IP / PORTAL', col2X, infoTop + 162 * S);

      ctx.fillStyle = textPrimary;
      ctx.font = `800 ${fitCanvasText(ctx, secLabel, infoW * 0.44, Math.round(27 * S), 800, fontFamily)}px ${fontFamily}`;
      ctx.fillText(secLabel, col1X, infoTop + 198 * S);
      const srvLabel = `${edgeIp} (${portalDomain})`;
      ctx.font = `800 ${fitCanvasText(ctx, srvLabel, infoW * 0.46, Math.round(27 * S), 800, fontFamily)}px ${fontFamily}`;
      ctx.fillText(srvLabel, col2X, infoTop + 198 * S);
    }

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

    return { payload, version: qr.version, eccLevel: qr.eccLevel, width: W, height: H, preset };
  }

  // ---------------- Bus Wi-Fi QR Poster Generator ----------------
  function readQrPosterInputs() {
    return {
      bus_wifi_ssid: $('qr-ssid').value.trim() || 'NioxPlay-Bus',
      bus_wifi_security: $('qr-security').value === 'WPA' ? 'WPA' : 'nopass',
      bus_wifi_password: $('qr-password').value,
      edge_ip: $('qr-edge-ip').value.trim() || '192.168.1.2',
      portal_domain: $('qr-domain').value.trim() || 'nioxplay.lan',
      bus_number: $('qr-bus-no').value.trim(),
      operator_name: $('qr-operator').value.trim() || '0-DATA IN-BUS ENTERTAINMENT',
      card_size: $('qr-size').value || 'standee_4x6',
      theme: $('qr-theme').value || 'phonepe_classic',
      show_password: $('qr-show-pass').checked,
      embed_logo: $('qr-embed-logo').checked,
    };
  }

  function toggleQrPasswordVisibility() {
    if ($('qr-security').value === 'WPA') {
      show($('qr-pass-row'));
    } else {
      hide($('qr-pass-row'));
    }
  }

  async function renderQrPosterPreview() {
    const cfg = readQrPosterInputs();
    const canvas = $('qr-poster-canvas');
    try {
      const info = await renderPosterCanvas(canvas, cfg);
      $('qr-payload-preview').textContent = info.payload;
      $('qr-meta-info').textContent = `QR v${info.version} • ECC-${info.eccLevel}`;
      $('qr-dims-pill').textContent = `${info.width} × ${info.height} px`;
    } catch (err) {
      $('qr-payload-preview').textContent = err.message || 'Unable to generate QR.';
    }
  }

  async function loadQrPosterConfig() {
    if (!csrfToken) return;
    try {
      const data = await apiGet('/api/qr/config');
      const q = data.qr || {};
      $('qr-ssid').value = q.bus_wifi_ssid || 'NioxPlay-Bus';
      $('qr-security').value = q.bus_wifi_security === 'WPA' ? 'WPA' : 'nopass';
      $('qr-password').value = q.bus_wifi_password || '';
      $('qr-edge-ip').value = q.edge_ip || '192.168.1.2';
      $('qr-domain').value = q.portal_domain || 'nioxplay.lan';
      $('qr-bus-no').value = q.bus_number || '';
      $('qr-operator').value = q.operator_name || '0-DATA IN-BUS ENTERTAINMENT';
      $('qr-size').value = q.card_size || 'standee_4x6';
      $('qr-theme').value = q.theme || 'phonepe_classic';
      $('qr-show-pass').checked = q.show_password !== false;
      $('qr-embed-logo').checked = q.embed_logo !== false;
    } catch {
      // Keep sensible form defaults (also works before nioxon-ui restart)
    } finally {
      toggleQrPasswordVisibility();
      renderQrPosterPreview();
    }
  }

  [
    'qr-ssid', 'qr-security', 'qr-password', 'qr-show-pass',
    'qr-edge-ip', 'qr-domain', 'qr-bus-no', 'qr-operator',
    'qr-size', 'qr-theme', 'qr-embed-logo'
  ].forEach((id) => {
    const el = $(id);
    if (!el) return;
    const evt = el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input';
    el.addEventListener(evt, () => {
      if (id === 'qr-security') toggleQrPasswordVisibility();
      renderQrPosterPreview();
    });
  });

  $('qr-poster-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearToast();
    const btn = $('qr-save-btn');
    btn.disabled = true;
    try {
      const res = await apiPost('/api/qr/config', readQrPosterInputs());
      showToast(res.message || 'QR poster defaults saved.');
      await renderQrPosterPreview();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('qr-download-btn').addEventListener('click', async () => {
    await renderQrPosterPreview();
    const cfg = readQrPosterInputs();
    const canvas = $('qr-poster-canvas');
    const safeTag = (cfg.bus_number || cfg.bus_wifi_ssid || 'bus').replace(/[^a-zA-Z0-9_-]+/g, '-');
    const link = document.createElement('a');
    link.download = `NioxPlay-WiFi-QR-${safeTag}-${cfg.card_size}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('Downloaded printable 300 DPI QR poster PNG.');
  });

  async function printQrSheet(mode) {
    await renderQrPosterPreview();
    const cfg = readQrPosterInputs();
    const canvas = $('qr-poster-canvas');
    const dataUrl = canvas.toDataURL('image/png');
    const sheet = $('qr-print-sheet');
    sheet.replaceChildren();

    const preset = QR_SIZE_PRESETS[cfg.card_size];
    sheet.className = 'qr-print-sheet ' + (mode === '4up' ? 'print-grid-4up' : (preset?.printClass || 'print-single-4x6'));
    const copies = mode === '4up' ? 4 : 1;
    for (let i = 0; i < copies; i += 1) {
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = 'NioxPlay Bus Wi-Fi QR';
      sheet.appendChild(img);
    }
    setTimeout(() => window.print(), 80);
  }

  $('qr-print-single-btn').addEventListener('click', () => printQrSheet('single'));
  $('qr-print-4up-btn').addEventListener('click', () => printQrSheet('4up'));

  // Initial session check
  (async () => {
    try {
      const sess = await apiGet('/api/session');
      if (sess.authenticated) {
        csrfToken = sess.csrf_token || '';
        switchToMain();
      } else {
        switchToLogin();
      }
    } catch {
      switchToLogin();
    }
  })();
})();
