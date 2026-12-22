/**
 * Dedicated Cloud Catalog, Video, Ads & Auto-Sync Cron Controller (`sync-panel.js`)
 * Keeps local ad logs & telemetry queued safely while offline and flushes
 * automatically via cron/watchdog whenever USB Wi-Fi internet reconnects.
 */
(function (root) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let ctx = null;
  let initialized = false;

  function renderSyncPanel(data) {
    if (!data) return;
    const s = data.sync || {};
    const m = data.master || {};
    const auto = data.autosync || {};
    const aCfg = auto.config || {};
    const aState = auto.state || {};

    if ($('sync-media-val')) $('sync-media-val').textContent = m.media_human || '0 B';
    const c = m.catalog_counts || {};
    if ($('sync-catalog-val')) {
      $('sync-catalog-val').textContent =
        `M:${c.movies ?? 0} • S:${c.series ?? 0} • E:${c.episodes ?? 0} • Sl:${c.sliders ?? 0}`;
    }
    if ($('sync-unsynced-val')) {
      const qCount = Number(auto.unsynced_logs ?? 0);
      $('sync-unsynced-val').textContent = qCount === 0
        ? '0 Pending (All Synced)'
        : `${qCount} Queued Safe`;
    }

    const pct = Number(s.percent || 0);
    if ($('sync-progress-fill')) $('sync-progress-fill').style.width = `${pct}%`;
    if ($('sync-pct-label')) $('sync-pct-label').textContent = `${pct}%`;
    if ($('sync-current-item')) $('sync-current-item').textContent = s.current_item || 'Idle';
    if ($('sync-summary-label')) $('sync-summary-label').textContent = s.summary || (s.mode || '--');
    if ($('sync-log-viewer')) $('sync-log-viewer').textContent = s.log || 'No cloud sync logs yet.';

    document.querySelectorAll('.sync-btn').forEach((btn) => {
      btn.disabled = Boolean(s.running);
    });

    const pill = $('sync-status-pill');
    if (pill) {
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
    }

    // Auto-Sync Cron Status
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
        netPill.textContent = auto.cron_installed ? 'Cron Active' : 'Not Configured';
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
    if ($('autosync-cron-preview')) {
      $('autosync-cron-preview').textContent = auto.cron_preview || '--';
    }
    if ($('autosync-log-viewer')) {
      $('autosync-log-viewer').textContent = auto.log || 'No auto-sync cron events yet.';
    }

    // Populate form inputs only if not actively edited by user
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
