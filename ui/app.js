(() => {
  'use strict';

  // CSRF token kept purely in memory (session cookie is HttpOnly + SameSite=Strict)
  let csrfToken = '';
  let pollTimer = null;
  let pendingModalAction = null;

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

  async function apiGet(url) {
    const res = await fetch(url, { credentials: 'same-origin' });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 401) {
        switchToLogin();
      }
      throw new Error(data.error || 'Request failed');
    }
    return data;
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
    show($('login-view'));
  }

  function switchToMain() {
    hide($('login-view'));
    show($('main-view'));
    loadInitialData();
    if (!pollTimer) {
      pollTimer = setInterval(refreshStatus, 2500);
    }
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
      $('stat-disk').textContent = `${metrics.disk_free || 'N/A'} (${metrics.disk_used_pct || 'N/A'} used)`;
      $('stat-mem').textContent = metrics.mem_summary || 'N/A';
      $('stat-isolation').textContent = data.ip_forward === '0'
        ? 'Isolated (Server-Only WAN)'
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

  function openTab(tabName) {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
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
