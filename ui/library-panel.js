/**
 * Dedicated Offline Media Library Manager (`library-panel.js`)
 * Lists Movies, Web-Series Episodes, Masala Shorts, and Ads Creatives from MySQL,
 * checks exact local disk presence/size, and allows per-item Cloud Fetch or local file deletion.
 */
(function (root) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let ctx = null;
  let initialized = false;
  let activeType = 'all';
  let activeStatus = 'all';
  let searchQuery = '';
  let searchTimer = null;

  function makePill(text, cls) {
    const span = document.createElement('span');
    span.className = `pill ${cls}`;
    span.textContent = text;
    return span;
  }

  function renderSummary(data) {
    const tot = data.totals || {};
    const sum = data.summary || {};
    if ($('lib-total-val')) $('lib-total-val').textContent = String(tot.total ?? 0);
    if ($('lib-ready-val')) $('lib-ready-val').textContent = String(tot.downloaded ?? 0);
    if ($('lib-missing-val')) $('lib-missing-val').textContent = String(tot.missing ?? 0);
    if ($('lib-size-val')) $('lib-size-val').textContent = tot.size_human || '0 B';

    const map = {
      all: `All (${tot.total ?? 0})`,
      movies: `Movies (${sum.movies?.downloaded ?? 0}/${sum.movies?.total ?? 0})`,
      series: `Web-Series (${sum.series?.downloaded ?? 0}/${sum.series?.total ?? 0})`,
      masala: `Masala (${sum.masala?.downloaded ?? 0}/${sum.masala?.total ?? 0})`,
      ads: `Ads (${sum.ads?.downloaded ?? 0}/${sum.ads?.total ?? 0})`,
    };
    document.querySelectorAll('.lib-cat-btn').forEach((btn) => {
      const cat = btn.dataset.cat;
      if (map[cat]) btn.textContent = map[cat];
      btn.classList.toggle('active', cat === activeType);
    });
  }

  function renderRows(items) {
    const tbody = $('lib-table-body');
    if (!tbody) return;
    tbody.replaceChildren();

    if (!items || !items.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'muted small';
      td.textContent = 'No matching media items found in database.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const catBadgeCls = {
      movies: 'sync-badge-blue',
      series: 'sync-badge-purple',
      masala: 'sync-badge-indigo',
      ads: 'sync-badge-green',
    };

    items.forEach((item) => {
      const tr = document.createElement('tr');

      // 1. Type / Media Kind
      const tdType = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = `sync-mode-badge ${catBadgeCls[item.category] || 'sync-badge-blue'}`;
      badge.textContent = (item.item_type || item.category || 'MEDIA').toUpperCase();
      tdType.appendChild(badge);
      if (item.media_kind) {
        const kind = document.createElement('div');
        kind.className = 'muted small';
        kind.textContent = item.media_kind;
        tdType.appendChild(kind);
      }

      // 2. Title & Subtitle & Path
      const tdTitle = document.createElement('td');
      tdTitle.style.whiteSpace = 'normal';
      tdTitle.style.minWidth = '210px';
      const strong = document.createElement('strong');
      strong.textContent = item.title || `#${item.id}`;
      tdTitle.appendChild(strong);
      if (item.subtitle) {
        const sub = document.createElement('div');
        sub.className = 'muted small';
        sub.textContent = item.subtitle;
        tdTitle.appendChild(sub);
      }
      const pathHint = document.createElement('div');
      pathHint.className = 'muted small lib-path-code';
      pathHint.textContent = item.local_path || item.source_url || 'No media URL linked';
      tdTitle.appendChild(pathHint);

      // 3. Offline Status
      const tdStatus = document.createElement('td');
      tdStatus.appendChild(
        item.downloaded
          ? makePill(`Offline Ready`, 'pill-ok')
          : makePill(`Cloud Only`, 'pill-warn')
      );

      // 4. Local File Size
      const tdSize = document.createElement('td');
      tdSize.textContent = item.downloaded ? (item.size_human || '0 B') : '--';

      // 5. Actions (Fetch from Cloud / Delete Local)
      const tdAct = document.createElement('td');
      const actWrap = document.createElement('div');
      actWrap.className = 'row-actions';

      const fetchBtn = document.createElement('button');
      fetchBtn.type = 'button';
      fetchBtn.className = item.downloaded ? 'btn btn-ghost btn-sm' : 'btn btn-primary btn-sm';
      fetchBtn.textContent = item.downloaded ? 'Re-Fetch' : 'Fetch from Cloud';
      fetchBtn.disabled = !item.has_source;
      fetchBtn.addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/library/fetch', {
            type: item.item_type,
            id: item.id,
          });
          ctx.showToast(res.message || `Fetching "${item.title}" from cloud...`);
          if (typeof root.onNioxSyncRunningChange === 'function') {
            root.onNioxSyncRunningChange(true);
          }
          if ($('lib-active-banner')) {
            $('lib-active-banner').textContent = `Downloading "${item.title}" — check Cloud Sync progress or wait a moment and Refresh.`;
            ctx.show($('lib-active-banner'));
          }
          setTimeout(() => refresh(), 3000);
        } catch (err) {
          ctx.showToast(err.message, true);
        }
      });
      actWrap.appendChild(fetchBtn);

      if (item.downloaded) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger btn-sm';
        delBtn.textContent = 'Delete File';
        delBtn.addEventListener('click', () => {
          ctx.openConfirmModal(
            'Delete Local Media File?',
            `Remove offline file for "${item.title}" (${item.size_human}) from server disk? Database record stays safe as Cloud Only and can be re-downloaded anytime.`,
            async () => {
              ctx.clearToast();
              try {
                const res = await ctx.apiPost('/api/library/delete-local', {
                  type: item.item_type,
                  id: item.id,
                });
                ctx.showToast(res.message || 'Deleted local media file.');
                await refresh();
              } catch (err) {
                ctx.showToast(err.message, true);
              }
            }
          );
        });
        actWrap.appendChild(delBtn);
      }

      tdAct.appendChild(actWrap);
      tr.append(tdType, tdTitle, tdStatus, tdSize, tdAct);
      tbody.appendChild(tr);
    });
  }

  async function refresh() {
    if (!ctx) return;
    const btn = $('lib-refresh-btn');
    if (btn) btn.disabled = true;
    try {
      const q = new URLSearchParams({
        type: activeType,
        status: activeStatus,
        search: searchQuery,
      });
      const data = await ctx.apiGet(`/api/library?${q.toString()}`);
      renderSummary(data);
      renderRows(data.items || []);
    } catch (err) {
      const tbody = $('lib-table-body');
      if (tbody) {
        tbody.replaceChildren();
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.className = 'muted small';
        td.textContent = err.message || 'Unable to load media library yet.';
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function wireEvents() {
    if (initialized) return;
    initialized = true;

    document.querySelectorAll('.lib-cat-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeType = btn.dataset.cat || 'all';
        refresh();
      });
    });

    if ($('lib-status-filter')) {
      $('lib-status-filter').addEventListener('change', () => {
        activeStatus = $('lib-status-filter').value || 'all';
        refresh();
      });
    }

    if ($('lib-search-input')) {
      $('lib-search-input').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          searchQuery = $('lib-search-input').value.trim();
          refresh();
        }, 250);
      });
    }

    if ($('lib-refresh-btn')) {
      $('lib-refresh-btn').addEventListener('click', () => refresh());
    }

    if ($('lib-fetch-missing-btn')) {
      $('lib-fetch-missing-btn').addEventListener('click', async () => {
        ctx.clearToast();
        try {
          const res = await ctx.apiPost('/api/library/fetch', {
            type: activeType,
            missing_only: true,
          });
          ctx.showToast(res.message || `Started downloading missing ${activeType} items.`);
          if (typeof root.onNioxSyncRunningChange === 'function') {
            root.onNioxSyncRunningChange(true);
          }
          if (typeof ctx.openTab === 'function') {
            ctx.openTab('sync');
          }
        } catch (err) {
          ctx.showToast(err.message, true);
        }
      });
    }
  }

  root.NioxLibraryPanel = {
    init(sharedContext) {
      ctx = sharedContext;
      wireEvents();
      refresh();
    },
    refresh,
  };
})(typeof window !== 'undefined' ? window : globalThis);
