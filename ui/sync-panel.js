/**
 * Dedicated Cloud Catalog, Video, Ads & Queue Worker Monitor (`sync-panel.js`)
 * Monitors both the dispatcher job and durable Supervisor `media-sync` worker jobs
 * with HTTP Range .part resumption for low-speed bus connections.
 */
(function (root) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const STAGE_ORDER = ['catalog', 'database', 'media', 'done'];
  let ctx = null;
  let initialized = false;
  let lastBusyState = false;

  function updateStageStepper(phase, isBusy, exitCode) {
    let mapped = phase || 'idle';
    if (mapped === 'hls') mapped = 'media';
    if (mapped === 'ads') mapped = isBusy ? 'media' : 'done';
    if (!isBusy && exitCode === 0) mapped = 'done';

    const activeIdx = STAGE_ORDER.indexOf(mapped);
    document.querySelectorAll('.sync-step').forEach((el) => {
      const idx = STAGE_ORDER.indexOf(el.dataset.stage);
      el.classList.remove('is-active', 'is-done');
      if (mapped === 'done' && exitCode === 0 && !isBusy) {
        el.classList.add('is-done');
      } else if (activeIdx >= 0) {
        if (idx < activeIdx) el.classList.add('is-done');
        else if (idx === activeIdx && (isBusy || idx > 0)) el.classList.add('is-active');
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

  function renderQueueSection(q) {
    const counts = q?.counts || {};
    const pending = Number(counts.pending || 0);
    const downloading = Number(counts.downloading || 0);
    const completed = Number(counts.completed || 0);
    const failed = Number(counts.failed || 0) + Number(counts.paused || 0);
    const missing404 = Number(counts.missing_404 || 0);

    if ($('q-active-count')) $('q-active-count').textContent = `${downloading} active • ${pending} queued`;
    if ($('q-done-count')) $('q-done-count').textContent = String(completed);
    if ($('q-fail-count')) $('q-fail-count').textContent = String(failed);
    if ($('q-404-count')) $('q-404-count').textContent = String(missing404);

    const wPill = $('queue-worker-pill');
    if (wPill) {
      if (!q?.table_ready) {
        wPill.className = 'pill pill-warn';
        wPill.textContent = 'Run Migrations';
      } else if (q.worker_active && downloading > 0) {
        wPill.className = 'pill pill-running';
        wPill.textContent = `Workers Active • ${q.total_speed_human || '0 B/s'}`;
      } else if (q.worker_active) {
        wPill.className = 'pill pill-ok';
        wPill.textContent = 'Workers Ready';
      } else {
        wPill.className = 'pill pill-neutral';
        wPill.textContent = 'Worker On-Demand';
      }
    }

    // Active Download Cards
    const activeBox = $('q-active-list');
    if (activeBox) {
      activeBox.replaceChildren();
      (q?.active_jobs || []).forEach((job) => {
        const card = document.createElement('div');
        card.className = 'stat-box';

        const head = document.createElement('div');
        head.className = 'sync-progress-head';
        const title = document.createElement('strong');
        title.className = 'small';
        title.textContent = `${job.title} (${job.category})`;
        const right = document.createElement('span');
        right.className = 'small muted';
        right.textContent = `${job.bytes_human} / ${job.total_human} (${job.progress_pct}%) • ${job.speed_human}`;
        head.append(title, right);

        const track = document.createElement('div');
        track.className = 'progress-track';
        const fill = document.createElement('div');
        fill.className = 'progress-fill sync-fill-animated is-running';
        fill.style.width = `${Number(job.progress_pct || 0)}%`;
        track.appendChild(fill);

        card.append(head, track);
        activeBox.appendChild(card);
      });
    }

    // Recent Queue History Table (Safe DOM construction)
    const tbody = $('q-recent-body');
    if (tbody) {
      tbody.replaceChildren();
      const recent = q?.recent_jobs || [];
      if (!recent.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.className = 'muted small';
        td.textContent = 'No media queue tasks yet. Start a sync above to dispatch jobs.';
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }

      const statusCls = {
        completed: 'pill-ok',
        downloading: 'pill-running',
        pending: 'pill-ready',
        paused: 'pill-warn',
        failed: 'pill-fail',
        missing_404: 'pill-warn',
      };

      recent.forEach((job) => {
        const tr = document.createElement('tr');

        const tdTitle = document.createElement('td');
        tdTitle.style.whiteSpace = 'normal';
        tdTitle.textContent = job.title || `#${job.id}`;

        const tdCat = document.createElement('td');
        tdCat.textContent = job.category || '--';

        const tdStat = document.createElement('td');
        const pill = document.createElement('span');
        pill.className = `pill ${statusCls[job.status] || 'pill-neutral'}`;
        pill.textContent = job.status === 'missing_404' ? '404 Origin' : job.status;
        tdStat.appendChild(pill);

        const tdProg = document.createElement('td');
        tdProg.textContent = `${job.progress_pct ?? 0}% (${job.bytes_human || '0 B'})`;

        const tdErr = document.createElement('td');
        tdErr.style.whiteSpace = 'normal';
        tdErr.className = 'muted small';
        tdErr.textContent = job.last_error || job.updated_at || '--';

        tr.append(tdTitle, tdCat, tdStat, tdProg, tdErr);
        tbody.appendChild(tr);
      });
    }
  }

  function renderSyncPanel(data) {
    if (!data) return;
    const s = data.sync || {};
    const m = data.master || {};
    const auto = data.autosync || {};
    const q = data.queue || {};
    const aCfg = auto.config || {};
    const aState = auto.state || {};
    const qCounts = q.counts || {};
    const queueActiveCount = Number(qCounts.downloading || 0) + Number(qCounts.pending || 0);
    const isRunning = Boolean(s.running);
    const isBusy = isRunning || queueActiveCount > 0;

    if (typeof root.onNioxSyncRunningChange === 'function' && lastBusyState !== isBusy) {
      lastBusyState = isBusy;
      root.onNioxSyncRunningChange(isBusy);
    }

    if ($('sync-media-val')) $('sync-media-val').textContent = m.media_human || '0 B';
    const c = m.catalog_counts || {};
    if ($('sync-catalog-val')) {
      $('sync-catalog-val').textContent = `M:${c.movies ?? 0} • S:${c.series ?? 0} • E:${c.episodes ?? 0}`;
    }
    if ($('sync-transferred-val')) {
      $('sync-transferred-val').textContent = queueActiveCount > 0
        ? (q.bytes_downloaded_human || s.downloaded_bytes || '0 B')
        : (s.downloaded_bytes || q.bytes_downloaded_human || '0 B');
    }
    if ($('sync-unsynced-val')) {
      const qCount = Number(auto.unsynced_logs ?? 0);
      $('sync-unsynced-val').textContent = qCount === 0 ? '0 Pending (Synced)' : `${qCount} Queued Safe`;
    }

    // Derive combined progress from active queue tasks if dispatcher finished
    const totalJobs = Number(qCounts.completed || 0) + queueActiveCount + Number(qCounts.failed || 0) + Number(qCounts.missing_404 || 0);
    let pct = Number(s.percent || 0);
    let phase = s.phase;
    let currentMsg = s.current_item || 'Choose a sync mode below.';
    let liveSpeed = isRunning ? (s.speed || '0 B/s') : (q.total_speed_human || 'Idle');

    if (!isRunning && queueActiveCount > 0 && totalJobs > 0) {
      pct = Math.min(99, Math.max(5, Math.floor(((totalJobs - queueActiveCount) / totalJobs) * 100)));
      phase = 'media';
      const firstActive = (q.active_jobs || [])[0];
      currentMsg = firstActive
        ? `Worker: ${firstActive.title} (${firstActive.progress_pct}%)`
        : `${queueActiveCount} background job(s) remaining...`;
    }

    const fill = $('sync-progress-fill');
    if (fill) {
      fill.style.width = `${pct}%`;
      fill.classList.toggle('is-running', isBusy);
    }
    if ($('sync-pct-label')) $('sync-pct-label').textContent = `${pct}%`;
    if ($('sync-speed-label')) $('sync-speed-label').textContent = isBusy ? liveSpeed : 'Idle';
    if ($('sync-mode-title')) {
      $('sync-mode-title').textContent = isRunning ? (s.mode || 'Syncing...') : (queueActiveCount > 0 ? 'Background Media Workers Active' : (s.mode || 'Ready to sync'));
    }
    if ($('sync-current-item')) $('sync-current-item').textContent = currentMsg;
    if ($('sync-counters-label')) {
      $('sync-counters-label').textContent = totalJobs > 0
        ? `Queue: ${qCounts.completed || 0}/${totalJobs} done • ${qCounts.downloading || 0} active • ${qCounts.pending || 0} pending`
        : `${s.done_items ?? 0} / ${s.total_items ?? 0} items • ${s.downloaded_count ?? 0} new • ${s.cached_count ?? 0} cached`;
    }
    if ($('sync-summary-label')) $('sync-summary-label').textContent = s.summary || '--';
    if ($('sync-log-viewer')) $('sync-log-viewer').textContent = s.log || 'No cloud sync logs yet.';

    updateStageStepper(phase, isBusy, s.exit_code);
    renderQueueSection(q);

    document.querySelectorAll('.sync-btn').forEach((btn) => {
      btn.disabled = isRunning;
    });
    if ($('sync-stop-btn')) {
      if (isBusy) ctx.show($('sync-stop-btn'));
      else ctx.hide($('sync-stop-btn'));
    }

    const pill = $('sync-status-pill');
    if (pill) {
      if (isBusy) {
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
          ctx.showToast(res.message || 'Cloud sync queued.');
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
          ctx.showToast(res.message || 'Paused sync queue.');
          await refresh();
        } catch (err) {
          ctx.showToast(err.message, true);
        }
      });
    }

    if ($('sync-retry-failed-btn')) {
      $('sync-retry-failed-btn').addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/sync/retry-failed', {});
          ctx.showToast(res.message || 'Re-queued failed/paused items.');
          await refresh();
        } catch (err) {
          ctx.showToast(err.message, true);
        }
      });
    }

    if ($('sync-pause-queue-btn')) {
      $('sync-pause-queue-btn').addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/sync/pause', {});
          ctx.showToast(res.message || 'Queue paused safely.');
          await refresh();
        } catch (err) {
          ctx.showToast(err.message, true);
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
