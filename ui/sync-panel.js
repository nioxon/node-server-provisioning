/**
 * Dedicated Cloud Catalog, Video, Ads & Auto-Sync Cron Controller (`sync-panel.js`)
 * Streams live 6x-parallel CDN progress, speed, stage stepper, stop action, and
 * offline-safe cron scheduling (24h OTT + 1m-1h Ads + internet reconnect catch-up).
 */
(function (root) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const STAGE_ORDER = ['catalog', 'database', 'media', 'done'];
  let ctx = null;
  let initialized = false;
  let lastRunningState = false;

  function updateStageStepper(phase, isRunning, exitCode) {
    let mapped = phase || 'idle';
    if (mapped === 'hls') mapped = 'media';
    if (mapped === 'ads') mapped = isRunning ? 'media' : 'done';
    if (!isRunning && exitCode === 0) mapped = 'done';

    const activeIdx = STAGE_ORDER.indexOf(mapped);
    document.querySelectorAll('.sync-step').forEach((el) => {
      const idx = STAGE_ORDER.indexOf(el.dataset.stage);
      el.classList.remove('is-active', 'is-done');
      if (mapped === 'done' && exitCode === 0) {
        el.classList.add('is-done');
      } else if (activeIdx >= 0) {
        if (idx < activeIdx) el.classList.add('is-done');
        else if (idx === activeIdx && (isRunning || idx > 0)) el.classList.add('is-active');
      }
    });
  }

  function renderScheduleSummary(aCfg) {
    const el = $('autosync-summary-text');
    if (!el) return;
    const adsTxt = aCfg.ads_enabled ? `Ads every ${aCfg.ads_interval || '5m'}` : 'Ads auto-sync OFF';
    const ottTxt = aCfg.ott_enabled
      ? `OTT ${aCfg.ott_interval || '24h'} (${String(aCfg.ott_hour ?? 2).padStart(2, '0')}:00)`
      : 'OTT auto-sync OFF';
    const catchTxt = aCfg.catch_up_on_reconnect !== false ? 'Reconnect catch-up ON' : 'Catch-up OFF';
    el.textContent = `${adsTxt} • ${ottTxt} • ${catchTxt}`;
  }

  function renderSyncPanel(data) {
    if (!data) return;
    const s = data.sync || {};
    const m = data.master || {};
    const auto = data.autosync || {};
    const aCfg = auto.config || {};
    const aState = auto.state || {};
    const isRunning = Boolean(s.running);

    if (typeof root.onNioxSyncRunningChange === 'function' && lastRunningState !== isRunning) {
      lastRunningState = isRunning;
      root.onNioxSyncRunningChange(isRunning);
    }

    if ($('sync-media-val')) $('sync-media-val').textContent = m.media_human || '0 B';
    const c = m.catalog_counts || {};
    if ($('sync-catalog-val')) {
      $('sync-catalog-val').textContent =
        `M:${c.movies ?? 0} • S:${c.series ?? 0} • E:${c.episodes ?? 0}`;
    }
    if ($('sync-transferred-val')) {
      $('sync-transferred-val').textContent = s.downloaded_bytes || '0 B';
    }
    if ($('sync-unsynced-val')) {
      const qCount = Number(auto.unsynced_logs ?? 0);
      $('sync-unsynced-val').textContent = qCount === 0
        ? '0 Pending (Synced)'
        : `${qCount} Queued Safe`;
    }

    const pct = Number(s.percent || 0);
    const fill = $('sync-progress-fill');
    if (fill) {
      fill.style.width = `${pct}%`;
      fill.classList.toggle('is-running', isRunning);
    }
    if ($('sync-pct-label')) $('sync-pct-label').textContent = `${pct}%`;
    if ($('sync-speed-label')) $('sync-speed-label').textContent = isRunning ? (s.speed || '0 B/s') : 'Idle';
    if ($('sync-mode-title')) $('sync-mode-title').textContent = s.mode || 'Ready to sync';
    if ($('sync-current-item')) $('sync-current-item').textContent = s.current_item || 'Choose a sync mode below.';
    if ($('sync-counters-label')) {
      $('sync-counters-label').textContent =
        `${s.done_items ?? 0} / ${s.total_items ?? 0} items • ${s.downloaded_count ?? 0} new • ${s.cached_count ?? 0} cached` +
        (s.failed_count ? ` • ${s.failed_count} failed` : '');
    }
    if ($('sync-summary-label')) $('sync-summary-label').textContent = s.summary || '--';
    if ($('sync-log-viewer')) $('sync-log-viewer').textContent = s.log || 'No cloud sync logs yet.';

    updateStageStepper(s.phase, isRunning, s.exit_code);

    document.querySelectorAll('.sync-btn').forEach((btn) => {
      btn.disabled = isRunning;
    });
    if ($('sync-stop-btn')) {
      if (isRunning) ctx.show($('sync-stop-btn'));
      else ctx.hide($('sync-stop-btn'));
    }

    const pill = $('sync-status-pill');
    if (pill) {
      if (isRunning) {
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
    }

    const netPill = $('autosync-net-pill');
    if (netPill) {
      if (aState.online) {
        netPill.className = 'pill pill-ok';
        netPill.textContent = 'Internet Online';
      } else if (aState.last_checked_at) {
        netPill.className = 'pill pill-warn';
        netPill.textContent = 'Offline (Data Safe)';
      } else {
        netPill.className = 'pill pill-neutral';
        netPill.textContent = auto.cron_installed ? 'Cron Active' : 'Standby';
      }
    }

    if ($('autosync-last-ads')) {
      $('autosync-last-ads').textContent = aState.last_ads_sync_at
        ? `${aState.last_ads_sync_at} (${aState.last_ads_status || 'ok'})`
        : (aState.last_ads_status || 'Not run yet');
    }
    if ($('autosync-last-ott')) {
      $('autosync-last-ott').textContent = aState.last_ott_sync_at
        ? `${aState.last_ott_sync_at} (${aState.last_ott_status || 'ok'})`
        : (aState.last_ott_status || 'Not run yet');
    }
    if ($('autosync-cron-preview')) $('autosync-cron-preview').textContent = auto.cron_preview || '--';
    if ($('autosync-log-viewer')) $('autosync-log-viewer').textContent = auto.log || 'No auto-sync cron events yet.';

    renderScheduleSummary(aCfg);

    const form = $('autosync-form');
    if (form && !form.dataset.dirty && aCfg && Object.keys(aCfg).length) {
      if ($('as-ads-enabled')) $('as-ads-enabled').checked = Boolean(aCfg.ads_enabled);
      if ($('as-ads-interval')) $('as-ads-interval').value = aCfg.ads_interval || '5m';
      if ($('as-ott-enabled')) $('as-ott-enabled').checked = Boolean(aCfg.ott_enabled);
      if ($('as-ott-interval')) $('as-ott-interval').value = aCfg.ott_interval || '24h';
      if ($('as-ott-hour')) $('as-ott-hour').value = String(aCfg.ott_hour ?? 2);
      if ($('as-ott-mode')) $('as-ott-mode').value = aCfg.ott_mode || 'full';
      if ($('as-catch-up')) $('as-catch-up').checked = aCfg.catch_up_on_reconnect !== false;
    }
  }

  async function refresh() {
    if (!ctx) return;
    try {
      const data = await ctx.apiGet('/api/sync/status');
      renderSyncPanel(data);
    } catch {
      // Auth/errors handled by apiGet
    }
  }

  function wireEvents() {
    if (initialized) return;
    initialized = true;

    document.querySelectorAll('.sync-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/sync/start', { mode: btn.dataset.mode });
          ctx.showToast(res.message || 'Cloud sync started.');
          await refresh();
        } catch (err) {
          ctx.showToast(err.message, true);
        }
      });
    });

    if ($('sync-stop-btn')) {
      $('sync-stop-btn').addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/sync/stop', {});
          ctx.showToast(res.message || 'Stopping sync...');
          await refresh();
        } catch (err) {
          const msg = String(err.message || '');
          ctx.showToast(
            msg.includes('Endpoint not found')
              ? 'Stop Sync needs UI service restart: run sudo systemctl restart nioxon-ui'
              : msg,
            true
          );
        }
      });
    }

    if ($('sync-toggle-log-btn') && $('sync-log-viewer')) {
      $('sync-toggle-log-btn').addEventListener('click', () => {
        const logEl = $('sync-log-viewer');
        const isHidden = logEl.classList.contains('hidden');
        if (isHidden) {
          ctx.show(logEl);
          $('sync-toggle-log-btn').textContent = 'Hide Live Sync Console';
        } else {
          ctx.hide(logEl);
          $('sync-toggle-log-btn').textContent = 'Show Live Sync Console';
        }
      });
    }

    const form = $('autosync-form');
    if (form) {
      form.querySelectorAll('input, select').forEach((el) => {
        el.addEventListener('change', () => { form.dataset.dirty = '1'; });
        el.addEventListener('input', () => { form.dataset.dirty = '1'; });
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        ctx.clearToast();
        const btn = $('as-save-btn');
        if (btn) btn.disabled = true;
        try {
          const res = await ctx.apiPost('/api/sync/autosync', {
            ads_enabled: $('as-ads-enabled').checked,
            ads_interval: $('as-ads-interval').value,
            ott_enabled: $('as-ott-enabled').checked,
            ott_interval: $('as-ott-interval').value,
            ott_hour: Number($('as-ott-hour').value || 2),
            ott_mode: $('as-ott-mode').value,
            catch_up_on_reconnect: $('as-catch-up').checked,
          });
          delete form.dataset.dirty;
          renderSyncPanel({ autosync: res });
          ctx.showToast(res.message || 'Auto-Sync cron schedule saved.');
          await refresh();
        } catch (err) {
          ctx.showToast(err.message, true);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }
  }

  root.NioxSyncPanel = {
    init(sharedContext) {
      ctx = sharedContext;
      wireEvents();
      refresh();
    },
    refresh,
  };
})(typeof window !== 'undefined' ? window : globalThis);
