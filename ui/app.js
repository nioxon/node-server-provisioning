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
    loadClonePeers();
    refreshCloneStatus();
    loadWifiManager(false);
    refreshSyncStatus();
    loadQrPosterConfig();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        refreshStatus();
        refreshCloneStatus();
        refreshSyncStatus();
      }, 2500);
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
    if (!csrfToken) return;
    try {
      const res = await apiGet('/api/clone/peers');
      renderClonePeers(res.peers || []);
    } catch {
      // Ignore transient errors
    }
  }

  async function refreshCloneStatus() {
    if (!csrfToken) return;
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
        loadClonePeers();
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

  // ---------------- Cloud Media & Catalog Sync ----------------
  async function refreshSyncStatus() {
    if (!csrfToken) return;
    try {
      const data = await apiGet('/api/sync/status');
      const s = data.sync || {};
      const m = data.master || {};

      $('sync-media-val').textContent = m.media_human || '0 B';
      const c = m.catalog_counts || {};
      $('sync-catalog-val').textContent =
        `M:${c.movies ?? 0} • S:${c.series ?? 0} • E:${c.episodes ?? 0} • Sl:${c.sliders ?? 0}`;

      const pct = Number(s.percent || 0);
      $('sync-progress-fill').style.width = `${pct}%`;
      $('sync-pct-label').textContent = `${pct}%`;
      $('sync-current-item').textContent = s.current_item || 'Idle';
      $('sync-summary-label').textContent = s.summary || (s.mode || '--');
      $('sync-log-viewer').textContent = s.log || 'No cloud sync logs yet.';

      document.querySelectorAll('.sync-btn').forEach((btn) => {
        btn.disabled = Boolean(s.running);
      });

      const pill = $('sync-status-pill');
      if (s.running) {
        pill.className = 'pill pill-running';
        pill.textContent = `Syncing ${pct}%`;
      } else if (s.exit_code === 0) {
        pill.className = 'pill pill-ok';
        pill.textContent = 'Completed';
      } else if (s.exit_code !== null && s.exit_code !== undefined) {
        pill.className = 'pill pill-fail';
        pill.textContent = `Failed (${s.exit_code})`;
      } else {
        pill.className = 'pill pill-neutral';
        pill.textContent = 'Idle';
      }
    } catch {
      // Handled by apiGet
    }
  }

  document.querySelectorAll('.sync-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      clearToast();
      try {
        const res = await apiPost('/api/sync/start', { mode: btn.dataset.mode });
        showToast(res.message || 'Cloud sync started.');
        await refreshSyncStatus();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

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
    if (!window.NioxQrPoster || !window.NioxQrEngine) return;
    const cfg = readQrPosterInputs();
    const canvas = $('qr-poster-canvas');
    try {
      const info = await window.NioxQrPoster.renderPosterCanvas(canvas, cfg);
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
      // Keep sensible form defaults if endpoint not loaded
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

    const preset = window.NioxQrPoster?.SIZE_PRESETS?.[cfg.card_size];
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
