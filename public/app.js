/* Mac Activity Tracker dashboard — real data only via /api/analytics + existing endpoints */

const PALETTE = ['#5b8cff', '#3dd6c6', '#a78bfa', '#f59e0b', '#f07178', '#34d399', '#60a5fa', '#fb7185', '#c084fc', '#94a3b8'];
const VIEW_TITLES = {
  overview: 'Overview',
  apps: 'App Usage',
  browser: 'Browser Activity',
  weekly: 'Weekly Time Report',
  reports: 'Reports & Privacy',
};

const WEEKLY_CAT_KEYS = [
  'planning',
  'development',
  'debugging',
  'testing',
  'documentation',
  'research',
  'miscellaneous',
];

const WEEKLY_CAT_LABELS = {
  planning: 'Planning',
  development: 'Development',
  debugging: 'Debugging',
  testing: 'QA/Testing',
  documentation: 'Documentation',
  research: 'Research',
  miscellaneous: 'Miscellaneous',
};

const state = {
  rangeKey: 'today',
  from: null,
  to: null,
  analytics: null,
  charts: {},
  managerDevices: [],
  managerSelectedId: null,
  cards: [],
  cardsTimer: null,
  cardsSelectedId: null,
  cardsDetailId: null,
  cardsSwitchArmed: false,
  pacaTasks: [],
  pacaAttribution: null,
  weeklyWeekStart: null,
  weeklyMode: 'weekly', // 'weekly' | 'custom'
  weeklyCustomFrom: null,
  weeklyCustomTo: null,
  weeklyReport: null,
  weeklyLoading: false,
  /** Per-card edited category hours (decimal); draft until local submit */
  weeklyEdits: {},
  /** Per-card daily hour overrides { [taskId]: { [localDate]: { [cat]: number } } } */
  weeklyDailyEdits: {},
  /** Pending (unsaved) cell draft values keyed by task|date|cat */
  weeklyPendingCells: {},
  /** Currently open cell editor { taskId, localDate, category } or null */
  weeklyCellEditing: null,
  /** Expanded card ids { [taskId]: true }; default collapsed */
  weeklyExpandedCards: {},
  weeklyDirty: false,
  weeklySubmitting: false,
  weeklyDailySaving: false,
  /** Cell currently being saved { taskId, localDate, category } or null */
  weeklyDailySavingCell: null,
};

function pad(n) { return String(n).padStart(2, '0'); }

/** Dashboard reporting calendar — Asia/Kolkata (matches server reportTimezone.js). */
const DASHBOARD_TZ = 'Asia/Kolkata';
const DASHBOARD_UTC_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function formatIstYmd(dateOrMs = Date.now()) {
  const ms = dateOrMs instanceof Date ? dateOrMs.getTime() : Number(dateOrMs);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DASHBOARD_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function istBoundsForYmd(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const fromMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - DASHBOARD_UTC_OFFSET_MS;
  const toMs = fromMs + 24 * 60 * 60 * 1000 - 1;
  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    labelDay: `${m[1]}-${m[2]}-${m[3]}`,
  };
}

/** Add civil days to an IST YYYY-MM-DD without depending on the browser timezone. */
function addIstDays(ymd, delta) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(delta || 0)));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function localDayBounds(date = new Date()) {
  return istBoundsForYmd(formatIstYmd(date));
}

function setRangePreset(key) {
  state.rangeKey = key;
  const now = new Date();
  if (key === 'today') {
    const b = localDayBounds(now);
    state.from = b.from;
    state.to = b.to;
  } else if (key === 'yesterday') {
    const b = istBoundsForYmd(addIstDays(formatIstYmd(now), -1));
    state.from = b.from;
    state.to = b.to;
  } else if (key === '7d') {
    const todayYmd = formatIstYmd(now);
    const end = istBoundsForYmd(todayYmd);
    const s = istBoundsForYmd(addIstDays(todayYmd, -6));
    state.from = s.from;
    state.to = end.to;
  }
  // custom: keep existing from/to until Apply
  document.querySelectorAll('.chip[data-range]').forEach((el) => {
    el.classList.toggle('active', el.dataset.range === key);
  });
  document.getElementById('custom-range').classList.toggle('hidden', key !== 'custom');
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function mins(sec) {
  // Prefer the same duration format as Overview metrics (not raw "12.3 min").
  return formatDuration(sec);
}

function row(html) {
  const div = document.createElement('div');
  div.className = 'row';
  div.innerHTML = html;
  return div;
}

function outcomeClass(o) {
  return `outcome-${o || 'unknown'}`;
}

function destroyChart(key) {
  if (state.charts[key]) {
    state.charts[key].destroy();
    delete state.charts[key];
  }
}

function donutConfig(labels, values, colors) {
  return {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{
        data: values,
        backgroundColor: colors,
        borderColor: '#0b1220',
        borderWidth: 2,
        hoverOffset: 6,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '68%',
      plugins: {
        legend: {
          position: 'bottom',
          labels: { color: '#8b9bb3', boxWidth: 12, padding: 14, font: { family: 'DM Sans', size: 11 } },
        },
        tooltip: {
          callbacks: {
            label(ctx) {
              const v = ctx.parsed || 0;
              const sum = ctx.dataset.data.reduce((a, b) => a + b, 0) || 1;
              const pct = ((v / sum) * 100).toFixed(1);
              return ` ${ctx.label}: ${formatDuration(v)} (${pct}%)`;
            },
          },
        },
      },
    },
  };
}

function renderDonut(canvasId, emptyId, centerId, items, chartKey, centerTotalLabel, exclusiveTotalSeconds) {
  const canvas = document.getElementById(canvasId);
  const empty = document.getElementById(emptyId);
  const center = centerId ? document.getElementById(centerId) : null;
  destroyChart(chartKey);

  if (!items || !items.length) {
    canvas.style.display = 'none';
    if (center) center.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  canvas.style.display = 'block';
  empty.classList.add('hidden');
  const top = items.slice(0, 8);
  const rest = items.slice(8);
  const labels = top.map((i) => i.name);
  const values = top.map((i) => i.seconds);
  if (rest.length) {
    labels.push('Other');
    values.push(rest.reduce((s, i) => s + i.seconds, 0));
  }
  const colors = labels.map((_, i) => PALETTE[i % PALETTE.length]);
  state.charts[chartKey] = new Chart(canvas.getContext('2d'), donutConfig(labels, values, colors));
  if (center) {
    // Prefer exclusive Overview total so the donut center matches the metric cards
    // (summing ranked slices can still exceed exclusive wall-clock when orphans overlap).
    const total = exclusiveTotalSeconds != null
      ? exclusiveTotalSeconds
      : items.reduce((s, i) => s + i.seconds, 0);
    center.innerHTML = `${formatDuration(total)}<span>${centerTotalLabel}</span>`;
  }
}

function renderBar(canvasId, emptyId, points, chartKey) {
  const canvas = document.getElementById(canvasId);
  const empty = document.getElementById(emptyId);
  destroyChart(chartKey);
  if (!points || !points.length) {
    canvas.style.display = 'none';
    empty.classList.remove('hidden');
    return;
  }
  canvas.style.display = 'block';
  empty.classList.add('hidden');
  state.charts[chartKey] = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels: points.map((p) => {
        if (p.key.length === 10) return p.key.slice(5);
        return p.key.slice(11, 16);
      }),
      datasets: [{
        label: 'App time',
        data: points.map((p) => p.seconds),
        backgroundColor: 'rgba(91, 140, 255, 0.75)',
        borderRadius: 6,
        maxBarThickness: 28,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label(ctx) { return ` ${formatDuration(ctx.parsed.y)}`; },
          },
        },
      },
      scales: {
        x: {
          ticks: { color: '#8b9bb3', maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
          grid: { color: 'rgba(148,163,184,0.08)' },
        },
        y: {
          ticks: {
            color: '#8b9bb3',
            callback(v) { return formatDuration(v); },
          },
          grid: { color: 'rgba(148,163,184,0.08)' },
        },
      },
    },
  });
}

function renderRankList(el, items, emptyText) {
  el.innerHTML = '';
  if (!items || !items.length) {
    el.appendChild(row(`<div class="meta">${emptyText}</div>`));
    return;
  }
  for (const item of items.slice(0, 10)) {
    const pct = Number(item.percent || 0);
    const div = document.createElement('div');
    div.className = 'rank-row';
    div.innerHTML = `
      <div class="rank-name">${escapeHtml(item.name)}${item.incomplete ? ' <span class="muted tiny">(open)</span>' : ''}</div>
      <div class="rank-meta">${formatDuration(item.seconds)} · ${pct.toFixed(1)}%</div>
      <div class="bar" aria-hidden="true"><i style="width:${Math.min(100, pct)}%"></i></div>`;
    el.appendChild(div);
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyAnalytics(data) {
  state.analytics = data;
  const s = data.summary;
  document.getElementById('metric-total-app').textContent = formatDuration(s.totalTrackedAppSeconds);
  // Primary browser KPI: active browsing (tabs ∩ Chrome focus − idle). Raw tab time is diagnostic only.
  const activeBrowse = s.totalActiveBrowsingSeconds != null
    ? s.totalActiveBrowsingSeconds
    : s.totalBrowserSeconds;
  const rawTabs = s.totalBrowserTabSeconds != null ? s.totalBrowserTabSeconds : s.totalBrowserSeconds;
  const chromeFocus = s.totalBrowserForegroundSeconds;
  document.getElementById('metric-browser').textContent = formatDuration(activeBrowse);
  const browserHint = document.getElementById('metric-browser-hint');
  if (browserHint) {
    const parts = [
      `Raw tab time ${formatDuration(rawTabs)} (diagnostic)`,
    ];
    if (chromeFocus != null) parts.push(`Chrome focus ${formatDuration(chromeFocus)}`);
    parts.push('do not add to app/PACA time');
    browserHint.textContent = parts.join(' · ');
  }
  document.getElementById('metric-top-app').textContent = s.topApplication ? s.topApplication.name : '—';
  document.getElementById('metric-top-app-time').textContent = s.topApplication
    ? `${formatDuration(s.topApplication.seconds)} · ${s.topApplication.percent.toFixed(1)}% of app time`
    : 'No app sessions recorded';
  document.getElementById('metric-app-count').textContent = String(s.appCount);
  document.getElementById('metric-site-count').textContent = `${s.websiteCount} websites with tab time`;

  const note = document.getElementById('open-session-note');
  const openApps = data.notes?.openSessions?.apps || 0;
  const openTabs = data.notes?.openSessions?.tabs || 0;
  if (openApps || openTabs) {
    note.classList.remove('hidden');
    const heal = data.notes?.staleSessionHeal;
    const healNote = heal && (heal.tabsHealed || heal.appsHealed)
      ? ` Closed ${heal.appsHealed || 0} stale app and ${heal.tabsHealed || 0} stale tab orphans at last collector activity.`
      : '';
    note.textContent = `Some sessions are still open (${openApps} apps, ${openTabs} tabs). Open time clips to the collector activity ceiling (freezes if Mac/Chrome is stale).${healNote}`;
  } else {
    note.classList.add('hidden');
  }

  document.getElementById('range-label').textContent =
    `${new Date(data.range.from).toLocaleString()} → ${new Date(data.range.to).toLocaleString()}`;
  document.getElementById('timeline-mode-label').textContent =
    data.range.bucketMode === 'day' ? 'App activity by day' : 'App activity by hour (UTC buckets)';

  renderDonut('chart-apps', 'empty-apps', 'chart-apps-center', data.applications.items, 'apps', 'app time', s.totalTrackedAppSeconds);
  const rawTabTotal = s.totalBrowserTabSeconds != null ? s.totalBrowserTabSeconds : s.totalBrowserSeconds;
  renderDonut('chart-sites', 'empty-sites', 'chart-sites-center', data.websites.items, 'sites', 'raw tab time', rawTabTotal);
  renderDonut('chart-categories', 'empty-categories', null, data.categories.items, 'categories', '');
  renderBar('chart-timeline', 'empty-timeline', data.usageOverTime, 'timeline');
  renderDonut('chart-apps-lg', 'empty-apps-lg', null, data.applications.items, 'appsLg', '');
  renderDonut('chart-sites-lg', 'empty-sites-lg', null, data.websites.items, 'sitesLg', '');

  renderRankList(document.getElementById('top-apps'), data.applications.items, 'No application usage in this range.');
  renderRankList(document.getElementById('top-sites'), data.websites.items, 'No website usage in this range.');
  renderRankList(document.getElementById('apps-detail'), data.applications.items, 'No application usage in this range.');
  renderRankList(document.getElementById('sites-detail'), data.websites.items, 'No website usage in this range.');
}

async function loadAnalytics() {
  const params = new URLSearchParams({ from: state.from, to: state.to });
  const data = await fetch(`/api/analytics?${params}`).then((r) => {
    if (!r.ok) throw new Error(`analytics ${r.status}`);
    return r.json();
  });
  applyAnalytics(data);
}

async function loadStatusAndLists() {
  const params = new URLSearchParams({ from: state.from, to: state.to, limit: '100' });

  const dayForWeekly = formatIstYmd(new Date(state.to));
  const [status, health, events, weekly] = await Promise.all([
    fetch('/api/status').then((r) => r.json()),
    fetch('/api/tracking/health').then((r) => r.json()).catch(() => ({})),
    fetch(`/api/events?${params}`).then((r) => r.json()),
    fetch(`/api/summary/weekly?day=${dayForWeekly}`).then((r) => r.json()),
  ]);

  const pill = document.getElementById('status-pill');
  pill.textContent = status.status || 'unknown';
  pill.className = `pill ${status.status || ''}`;
  const healthEl = document.getElementById('health-line');
  if (healthEl) {
    const ext = health.extension_connected ? 'Chrome: connected' : 'Chrome: not recently seen';
    const mac = health.last_mac_event_at ? `Mac last event ${new Date(health.last_mac_event_at).toLocaleTimeString()}` : 'Mac: no recent events';
    healthEl.textContent = `${ext} · ${mac}`;
  }
  document.getElementById('current-app').textContent =
    status.current_app_name ? `${status.current_app_name}` : 'No frontmost app recorded';
  document.getElementById('current-tab').textContent =
    status.current_tab_title
      ? `${status.current_tab_title}${status.current_tab_url ? ` · ${status.current_tab_url}` : ''}`
      : 'No active tab recorded';

  const opsEl = document.getElementById('ops-list');
  if (opsEl) {
  opsEl.innerHTML = '';
  const ops = (events.events || []).filter((e) =>
    ['click', 'search', 'formSubmit', 'navigation', 'download', 'upload', 'operation'].includes(e.type)
  );
  for (const e of ops.slice(0, 40)) {
    let semantic = '';
    try { semantic = JSON.parse(e.metadata_json || '{}').semantic || ''; } catch { /* ignore */ }
    opsEl.appendChild(row(
      `<div><strong>${escapeHtml(e.type)}</strong> <span class="${outcomeClass(e.outcome)}">${escapeHtml(e.outcome)}</span> ${escapeHtml(semantic)}</div>
       <div class="meta">${escapeHtml(e.timestamp)}</div>`
    ));
  }
  if (!ops.length) opsEl.appendChild(row('<div class="meta">No browser operations in this filter.</div>'));
  }

  void weekly; // weekly summary API kept for other consumers; Reports panel no longer displays it
}

function setCardsMsg(text, isError = false) {
  const el = document.getElementById('cards-msg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? 'var(--danger, #b91c1c)' : '';
}

function setPacaMsg(text, isError = false) {
  const el = document.getElementById('paca-msg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? 'var(--danger, #b91c1c)' : '';
}

function stickyTaskEligible(t) {
  const cat = String(t?.statusCategory || '').toLowerCase();
  if (cat === 'inprogress') return true;
  if (cat === 'done') return false;
  if (cat) return false;
  return /in\s*progress/i.test(String(t?.status || ''));
}

/** Local story-points display helpers (Work Cards + Weekly). Never writes to Paca. */
function formatStoryPointsLabel(taskOrCard) {
  const sp = taskOrCard?.storyPoints;
  if (sp != null && Number.isFinite(Number(sp)) && Number(sp) > 0) {
    return String(sp);
  }
  return null;
}

function storyPointsEditorHtml(pacaTaskId, currentSp, { alwaysOpen = false } = {}) {
  const id = escapeHtml(pacaTaskId);
  const val = currentSp != null ? escapeHtml(String(currentSp)) : '';
  const label = formatStoryPointsLabel({ storyPoints: currentSp });
  const display = label
    ? `<span class="sp-current" data-sp-display="${id}">${label}</span>`
    : `<span class="sp-current weekly-attention" data-sp-display="${id}">Needs attention</span>`;
  const formHidden = alwaysOpen || !label ? '' : ' hidden';
  const editHidden = alwaysOpen || !label ? ' hidden' : '';
  return `
    <div class="sp-editor" data-sp-editor="${id}">
      <div class="sp-display-row">
        <span class="muted tiny">Story points</span>
        ${display}
        <button type="button" class="btn btn-ghost sp-edit-btn${editHidden}" data-sp-edit="${id}">Edit</button>
      </div>
      <div class="weekly-sp-form${formHidden}" data-sp-form="${id}">
        <input type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="&gt; 0"
          data-sp-input="${id}" value="${val}"
          aria-label="Story points" />
        <button type="button" class="btn btn-primary" data-sp-save="${id}">Save</button>
        <button type="button" class="btn btn-ghost${alwaysOpen || !label ? ' hidden' : ''}" data-sp-cancel="${id}">Cancel</button>
      </div>
      <p class="muted tiny bad sp-error hidden" data-sp-error="${id}" role="alert"></p>
    </div>
  `;
}

function setStoryPointsError(pacaTaskId, message) {
  const err = document.querySelector(`[data-sp-error="${CSS.escape(String(pacaTaskId))}"]`);
  if (!err) return;
  if (message) {
    err.textContent = message;
    err.classList.remove('hidden');
  } else {
    err.textContent = '';
    err.classList.add('hidden');
  }
}

async function saveLocalStoryPoints(pacaTaskId, {
  cardKey = null,
  title = null,
  reloadWeekly = false,
  reloadPaca = false,
} = {}) {
  const input = document.querySelector(`input[data-sp-input="${CSS.escape(String(pacaTaskId))}"]`);
  const raw = input?.value;
  setStoryPointsError(pacaTaskId, '');
  if (raw == null || String(raw).trim() === '') {
    setStoryPointsError(pacaTaskId, 'Enter a story-point value greater than 0.');
    return false;
  }
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0) {
    setStoryPointsError(pacaTaskId, 'Story points must be a number greater than 0.');
    return false;
  }
  try {
    const res = await fetch(`/api/paca/tasks/${encodeURIComponent(pacaTaskId)}/story-points`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storyPoints: n, cardKey, title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || 'save_failed');
    }
    const display = document.querySelector(`[data-sp-display="${CSS.escape(String(pacaTaskId))}"]`);
    if (display) {
      display.textContent = String(data.manualStoryPoints ?? n);
      display.classList.remove('weekly-attention');
    }
    const form = document.querySelector(`[data-sp-form="${CSS.escape(String(pacaTaskId))}"]`);
    const editBtn = document.querySelector(`[data-sp-edit="${CSS.escape(String(pacaTaskId))}"]`);
    form?.classList.add('hidden');
    editBtn?.classList.remove('hidden');
    if (input) input.value = String(data.manualStoryPoints ?? n);
    // Update in-memory task list so list refresh keeps the value until next fetch
    const task = (state.pacaTasks || []).find((t) => t.pacaTaskId === pacaTaskId);
    if (task) {
      task.storyPoints = data.manualStoryPoints ?? n;
      task.storyPointsSource = 'manual';
      task.needsAttention = false;
      task.allocatable = true;
    }
    if (reloadWeekly && state.weeklyWeekStart) {
      await loadWeeklyReport(state.weeklyWeekStart);
    } else if (reloadPaca) {
      await loadPacaPreview();
    }
    return true;
  } catch (err) {
    setStoryPointsError(pacaTaskId, `Could not save: ${err.message || err}`);
    return false;
  }
}

function updatePacaActiveLabel(attr) {
  state.pacaAttribution = attr || null;
  const el = document.getElementById('paca-active-label');
  const clearBtn = document.getElementById('btn-paca-clear');
  if (el) {
    if (attr?.active) {
      el.textContent = `${attr.cardKey} — ${attr.title || ''}`;
      el.title = 'Sticky attribution active for new activity';
    } else if (attr?.ineligibleReason) {
      el.textContent = attr.ineligibleMessage
        || `${attr.cardKey || 'Card'} no longer eligible — activity stays Unassigned`;
      el.title = attr.ineligibleMessage || attr.ineligibleReason;
    } else {
      el.textContent = 'None — activity stays Unassigned';
      el.title = '';
    }
  }
  if (clearBtn) clearBtn.disabled = !attr?.active;
}

function renderPacaSyncLabel(sync, chromeSession = null) {
  const el = document.getElementById('paca-sync-label');
  if (!el) return;
  if (chromeSession?.needsLogin) {
    el.textContent = 'Paca login required in Chrome';
    el.classList.add('bad');
    return;
  }
  // Fresh Chrome session only — never present a week-old sync as live.
  if (chromeSession?.connected && chromeSession?.lastSuccessAt && !chromeSession?.stale) {
    const when = new Date(chromeSession.lastSuccessAt);
    const label = Number.isFinite(when.getTime()) ? when.toLocaleString() : chromeSession.lastSuccessAt;
    el.textContent = `Chrome session sync ${label}`
      + (chromeSession.taskCount != null ? ` · ${chromeSession.taskCount} card(s)` : '');
    el.classList.remove('bad');
    return;
  }
  if (chromeSession?.stale && chromeSession?.lastSuccessAt) {
    const when = new Date(chromeSession.lastSuccessAt);
    const label = Number.isFinite(when.getTime()) ? when.toLocaleString() : chromeSession.lastSuccessAt;
    el.textContent = `Chrome session last success ${label} (stale — open Paca / Sync)`;
    el.classList.add('bad');
    // Fall through to also surface poll error when present.
  }
  if (!sync) {
    if (!(chromeSession?.stale && chromeSession?.lastSuccessAt)) {
      el.textContent = 'Sync status unavailable';
      el.classList.remove('bad');
    }
    return;
  }
  if (sync.running || sync.inFlight) {
    el.textContent = 'Sync in progress…';
    el.classList.remove('bad');
    return;
  }
  if (sync.lastRun?.status === 'error') {
    el.textContent = `Error — ${sync.lastRun.errorMessage || sync.lastRun.errorCode || 'sync failed'}`
      + (chromeSession?.stale ? ' · Chrome session stale' : '');
    el.classList.add('bad');
    return;
  }
  if (sync.lastSuccessAt) {
    const when = new Date(sync.lastSuccessAt);
    const label = Number.isFinite(when.getTime()) ? when.toLocaleString() : sync.lastSuccessAt;
    el.textContent = sync.stale
      ? `Last sync ${label} (stale — refresh)`
      : `Last sync ${label}`;
    el.classList.toggle('bad', !!sync.stale);
    return;
  }
  el.textContent = sync.configured === false
    ? 'Not configured — use Chrome Paca login + extension sync'
    : 'Not synced yet — open Paca in Chrome or Sync statuses';
  el.classList.remove('bad');
}

async function syncPacaStatusesManual() {
  const btn = document.getElementById('btn-paca-status-sync');
  const weeklyBtn = document.getElementById('btn-weekly-status-sync');
  if (btn) btn.disabled = true;
  if (weeklyBtn) weeklyBtn.disabled = true;
  renderPacaSyncLabel({ running: true, inFlight: true });
  setPacaMsg('Syncing Paca statuses locally (read-only)…');
  setWeeklyMsg('Syncing Paca statuses locally (read-only)…');
  try {
    const res = await fetch('/api/paca/status-sync', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    renderPacaSyncLabel(data.sync || data);
    if (res.status === 409) {
      setPacaMsg(data.message || 'Sync already running', true);
      setWeeklyMsg(data.message || 'Sync already running', true);
      return data;
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.message || data.reason || `HTTP ${res.status}`);
    }
    const stickyNote = data.sticky?.selected
      ? ` Auto-selected ${data.sticky.autoSelect?.cardKey || data.sticky.orphanRecovery?.cardKey || 'card'}.`
      : (data.sticky?.autoSelect?.reason === 'already_active'
        ? ' Existing sticky left unchanged.'
        : (data.sticky?.autoSelect?.reason === 'ambiguous_multiple_new_in_progress'
          ? ' Multiple new In Progress cards — pick one with Set active.'
          : ''));
    const summary = `Status sync saved locally: ${data.taskCount || 0} task(s), `
      + `${data.transitions || 0} transition(s), ${data.baselines || 0} baseline(s).`
      + `${stickyNote} Nothing sent to Paca.`;
    setPacaMsg(summary);
    setWeeklyMsg(summary);
    // Refresh Work Cards so new / transitioned cards appear immediately.
    await loadPacaPreview();
    return data;
  } catch (err) {
    setPacaMsg(`Status sync failed: ${err.message || err}`, true);
    setWeeklyMsg(`Status sync failed: ${err.message || err}`, true);
    const st = await fetch('/api/paca/status-sync').then((r) => r.json()).catch(() => null);
    renderPacaSyncLabel(st);
    // Still refresh list — may show last-synced cache while live Paca is down.
    await loadPacaPreview().catch(() => {});
    return null;
  } finally {
    if (btn) btn.disabled = false;
    if (weeklyBtn) weeklyBtn.disabled = false;
  }
}

async function syncStatusesThenReloadWeekly() {
  const result = await syncPacaStatusesManual();
  if (!result || result.ok === false) return result;
  if (state.weeklyMode === 'custom' && state.weeklyCustomFrom && state.weeklyCustomTo) {
    await loadCustomRangeReport(state.weeklyCustomFrom, state.weeklyCustomTo);
    } else {
    await loadWeeklyReport(state.weeklyWeekStart || mondayLocalFromDate(new Date()));
  }
  return result;
}

async function loadPacaPreview() {
  const statusEl = document.getElementById('paca-status-label');
  const listEl = document.getElementById('paca-task-list');
  if (statusEl) statusEl.textContent = 'Checking…';
  if (listEl) listEl.innerHTML = '<div class="meta">Loading Paca tasks…</div>';

  let statusHttp = 0;
  const status = await fetch('/api/paca/status')
    .then(async (r) => {
      statusHttp = r.status;
      const body = await r.json().catch(() => ({}));
      return { ...body, _httpStatus: r.status };
    })
    .catch((err) => ({
      configured: false,
      connected: false,
      error: 'network_error',
      message: String(err.message || err),
      _httpStatus: 0,
    }));

  renderPacaSyncLabel(status.statusSync, status.chromeSession);

  const routeMissing = statusHttp === 404
    || status.error === 'not_found'
    || (status.configured === undefined && status.connected === undefined && status.error === 'not_found');

  const chromeSession = status.chromeSession || null;
  const viaChrome = !!(status.connectedViaChromeSession || (chromeSession?.connected && !chromeSession?.needsLogin));
  const needsPacaLogin = !!chromeSession?.needsLogin;

  if (statusEl) {
    if (routeMissing) {
      statusEl.textContent = 'Paca routes missing — restart the Tracker server to load the latest code';
    } else if (viaChrome) {
      const who = chromeSession?.username ? ` as ${chromeSession.username}` : '';
      statusEl.textContent = `Connected via Chrome session${who}`;
    } else if (needsPacaLogin) {
      statusEl.textContent = 'Paca login required — sign in at paca.goai.solutions in Chrome';
    } else if (status.configured === false) {
      statusEl.textContent = 'Use Chrome Paca login (extension sync) or set PACA_API_KEY in server/.env';
    } else if (status.connected) {
      const who = status.user?.username ? ` as ${status.user.username}` : '';
      statusEl.textContent = `Connected via API key${who}`;
    } else {
      statusEl.textContent = `Not connected — ${status.message || status.error || 'log in to Paca in Chrome'}`;
    }
  }

  if (routeMissing) {
    if (listEl) {
      listEl.innerHTML = '<div class="meta">Your Tracker server is still running an older build without Paca. Restart it from the server folder.</div>';
    }
    return;
  }

  // Always load my-tasks: live API-key when available, otherwise last synced cache (Chrome session or prior).
  const data = await fetch('/api/paca/my-tasks').then(async (r) => {
    const body = await r.json().catch(() => ({}));
    if (!r.ok && !(Array.isArray(body.tasks) && body.tasks.length)) {
      throw new Error(body.message || body.error || `HTTP ${r.status}`);
    }
    return body;
  }).catch((err) => {
    setPacaMsg(String(err.message || err), true);
    return null;
  });

  if (!data || !listEl) {
    if (listEl) {
      listEl.innerHTML = needsPacaLogin
        ? '<div class="meta">Log in to Paca in Google Chrome (same profile as this extension), then wait for sync or click Sync statuses.</div>'
        : '<div class="meta">Cannot reach Paca and no local synced cards are available.</div>';
    }
    return;
  }

  state.pacaTasks = data.tasks || [];
  updatePacaActiveLabel(data.attribution || null);
  renderPacaSyncLabel(data.statusSync || status.statusSync, chromeSession || data.chromeSession);

  listEl.innerHTML = '';
  const tasks = state.pacaTasks;
  const activeId = data.attribution?.pacaTaskId;
  const idleSticky = !data.attribution?.active || !data.attribution?.pacaTaskId;
  const ipCount = tasks.filter((t) => stickyTaskEligible(t)).length;
  const stale = data.stale || data.live === false || (!status.connected && !viaChrome);
  if (needsPacaLogin) {
    setPacaMsg(
      `Paca login required in Chrome. Showing ${tasks.length} cached card(s) until you sign in at paca.goai.solutions.`,
      true,
    );
  } else if (stale) {
    setPacaMsg(
      data.note
        || `Showing ${tasks.length} last-synced card(s). `
          + (viaChrome
            ? 'Chrome session sync will refresh assigned cards automatically.'
            : 'Log in to Paca in Chrome (extension) or use Sync statuses.'),
      true,
    );
  } else if (viaChrome) {
    setPacaMsg(
      !tasks.length
        ? 'No tasks are currently assigned to you in Paca.'
        : `Showing ${tasks.length} assigned Paca task(s) via Chrome session. Nothing is written to Paca.`,
    );
  } else {
    setPacaMsg(
      !tasks.length
        ? 'No tasks are currently assigned to you in Paca.'
        : idleSticky && ipCount > 0
          ? `${tasks.length} assigned task(s). Sticky is idle — ChatGPT/Chrome/Cursor time is Unassigned until you click Set active on the card you are working (e.g. SM-1). Nothing is written to Paca.`
          : `Showing ${tasks.length} assigned Paca task(s). Select one to attribute new activity. Nothing is written to Paca.`,
    );
  }

  if (!tasks.length) {
    listEl.appendChild(row('<div class="meta">No assigned Paca tasks found.</div>'));
    return;
  }

  const attr = data.attribution || null;
  for (const t of tasks) {
    const isActive = activeId && t.pacaTaskId === activeId;
    const eligible = stickyTaskEligible(t);
    const wasIneligible = !isActive && attr?.ineligibleReason && attr?.cardKey && attr.cardKey === t.cardKey;
    const statusNote = isActive
      ? ' · ACTIVE'
      : wasIneligible
        ? ' · not eligible (sticky ended)'
        : (!eligible ? ' · not eligible for sticky' : '');
    const div = row(
      `<div>
         <strong>${escapeHtml(t.cardKey || t.pacaTaskId)}</strong>
         <span class="muted tiny"> · ${escapeHtml(t.status || 'unknown')}${statusNote}</span>
         <div>${escapeHtml(t.title || '')}</div>
         <div class="meta">${escapeHtml(t.projectName || 'Project')} · assignee ${escapeHtml(t.assignee?.displayName || t.assignee?.username || 'you')}</div>
         ${storyPointsEditorHtml(t.pacaTaskId, t.storyPoints, { alwaysOpen: t.needsAttention || t.storyPoints == null })}
       </div>`
    );
    if (isActive) div.classList.add('row-selected');
    const actions = document.createElement('div');
    actions.className = 'actions';
    const selectBtn = document.createElement('button');
    selectBtn.className = isActive ? 'btn' : 'btn btn-primary';
    selectBtn.textContent = isActive ? 'Active' : (eligible ? 'Set active' : 'Not eligible');
    selectBtn.disabled = !!isActive || !eligible;
    selectBtn.title = eligible
      ? 'Attribute new activity to this In Progress card'
      : 'Sticky attribution requires an In Progress Paca status';
    selectBtn.onclick = async (e) => {
      e.stopPropagation();
      await setActivePacaTask(t);
    };
    const detailBtn = document.createElement('button');
    detailBtn.className = 'btn';
    detailBtn.textContent = 'Details';
    detailBtn.onclick = async (e) => {
      e.stopPropagation();
      await showPacaAttributionDetail(t);
    };
    actions.appendChild(selectBtn);
    actions.appendChild(detailBtn);
    div.appendChild(actions);
    div.style.cursor = 'pointer';
    div.onclick = (ev) => {
      if (ev.target.closest('.sp-editor, button, input')) return;
      showPacaAttributionDetail(t);
    };
    listEl.appendChild(div);
  }

  if (data.errors?.length) {
    setPacaMsg(
      `Loaded ${tasks.length} task(s); ${data.errors.length} project(s) had read errors (still read-only).`,
      true
    );
  }

  if (activeId) {
    const active = tasks.find((t) => t.pacaTaskId === activeId);
    if (active) await showPacaAttributionDetail(active);
  }
}

async function setActivePacaTask(t) {
  const res = await fetch('/api/paca/attribution/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task: t }),
  }).then((r) => r.json());
  if (res.error) {
    setPacaMsg(res.error, true);
    return;
  }
  updatePacaActiveLabel(res.state);
  setPacaMsg(
    `Active task: ${t.cardKey}. New Cursor/Chrome/ChatGPT app focus is attributed here until you clear or switch. `
    + 'Open ChatGPT chats without a task link are attached to this card for classification only (no extra time). Nothing is written to Paca.',
  );
  await loadPacaPreview();
}

async function clearActivePacaTask() {
  const res = await fetch('/api/paca/attribution/clear', { method: 'POST' }).then((r) => r.json());
  updatePacaActiveLabel(res.state);
  setPacaMsg('Cleared. New activity is Unassigned until you select a Paca task.');
  await loadPacaPreview();
}

async function showPacaAttributionDetail(t) {
  const panel = document.getElementById('paca-task-detail');
  if (!panel || !t?.pacaTaskId) return;
  panel.innerHTML = '<p class="muted tiny">Loading attribution…</p>';
  const report = await fetch(`/api/paca/attribution/${encodeURIComponent(t.pacaTaskId)}`)
    .then((r) => r.json())
    .catch((err) => ({ error: String(err.message || err) }));
  if (report.error) {
    panel.innerHTML = `<p class="muted tiny">${escapeHtml(report.error)}</p>`;
    return;
  }
  const tools = report.tools || {};
  const measuredSec = Number(report.measuredSeconds) || 0;
  let summary = report.workPhaseSummary || report.phaseBreakdown?.workPhaseSummary || null;
  // Fallback when an older server omitted workPhaseSummary but measured activity exists.
  if (!summary || !Array.isArray(summary.rows) || !summary.rows.length) {
    const zero = (label, key) => ({ key, label, seconds: 0, durationLabel: '0 sec', estimate: true });
    const uncertainSec = measuredSec;
    summary = {
      rows: [
        zero('Planning', 'planning'),
        zero('Development', 'development'),
        zero('Debugging', 'debugging'),
        zero('Testing/QA', 'testing'),
        zero('Documentation', 'documentation'),
        zero('Research', 'research'),
      ],
      uncertain: {
        key: 'uncertain',
        label: 'Uncertain',
        seconds: uncertainSec,
        durationLabel: measuredSec > 0
          ? (measuredSec >= 3600
            ? `${Math.floor(measuredSec / 3600)} hr${Math.floor((measuredSec % 3600) / 60) ? ` ${Math.floor((measuredSec % 3600) / 60)} min` : ''}`
            : measuredSec >= 60 ? `${Math.floor(measuredSec / 60)} min` : `${Math.round(measuredSec)} sec`)
          : '0 sec',
        estimate: true,
      },
      totalSeconds: measuredSec,
      totalLabel: report.measuredLabel || (measuredSec > 0 ? `${Math.floor(measuredSec / 60)} min` : '0 sec'),
      note: measuredSec > 0
        ? 'Measured activity is present but no confident phase was inferred — time is listed under Uncertain. Phase rows are estimates; Total matches exclusive measured app-focus.'
        : 'No measured app activity for this task yet. Select it as active and work to accumulate time.',
    };
  }
  const phaseRows = [...(summary.rows || []), summary.uncertain].filter(Boolean);
  const phaseSummaryHtml = `
    <div class="phase-summary-list">${phaseRows.map((r) =>
      `<div class="phase-summary-row"><span>${escapeHtml(r.label)}</span><span>${escapeHtml(r.durationLabel || '0 sec')}</span></div>`
    ).join('')}
    <div class="phase-summary-row phase-summary-total"><span>Total</span><span>${escapeHtml(summary.totalLabel || report.measuredLabel || '0 sec')}</span></div>
    </div>
    <p class="muted tiny">${escapeHtml(summary.note || 'Phase times are estimates. Uncertain holds low-confidence activity. Total is exclusive measured app-focus.')}</p>`;

  const appEv = (report.evidence?.apps || []).slice(0, 8).map((a) =>
    `<div class="row"><div class="meta">${escapeHtml(a.appName || 'App')} · ${escapeHtml(formatDuration(a.seconds))} · ${escapeHtml(a.confidence || '')}${a.windowTitle ? ` · ${escapeHtml(a.windowTitle)}` : ''}</div></div>`
  ).join('') || '<div class="meta">No overlapping app sessions during selection yet.</div>';

  panel.innerHTML = `
    <div class="card-details-head">
      <strong>${escapeHtml(t.cardKey || report.cardKey || '')}</strong> — ${escapeHtml(t.title || report.title || '')}
      <div class="muted tiny">Paca source of truth · local attribution only · no AI chat contents</div>
    </div>
    <div class="card-time-grid">
      <div><div class="muted tiny">Measured (app focus)</div><div><strong>${escapeHtml(report.measuredLabel || '0s')}</strong></div></div>
      <div><div class="muted tiny">Selection clock</div><div>${escapeHtml(report.selectionLabel || '0s')}</div></div>
      <div><div class="muted tiny">Paca status</div><div>${escapeHtml(t.status || report.statusLabel || '—')}</div></div>
    </div>
    <p class="muted tiny">${escapeHtml(report.measuredNote || '')}</p>
    <p class="muted tiny">${escapeHtml(report.selectionNote || '')}</p>
    <h4 class="tiny">Work Phase Summary <span class="muted">(estimates)</span></h4>
    ${phaseSummaryHtml}
    <h4 class="tiny">Tools (observed)</h4>
    <p class="tiny">Apps: ${escapeHtml((tools.apps || []).join(', ') || '—')}</p>
    <p class="tiny">Sites: ${escapeHtml((tools.domains || []).join(', ') || '—')}</p>
    <h4 class="tiny">Activity evidence</h4>
    <div class="list compact">${appEv}</div>
  `;
}

async function showUnassignedAttribution() {
  const panel = document.getElementById('paca-task-detail');
  if (!panel) return;
  const report = await fetch('/api/paca/attribution/unassigned').then((r) => r.json());
  const phase = report.phaseBreakdown || {};
  panel.innerHTML = `
    <div class="card-details-head">
      <strong>Unassigned</strong>
      <div class="muted tiny">Activity outside sticky Paca selection — not guessed into a task</div>
      </div>
    <div class="card-time-grid">
      <div><div class="muted tiny">App focus (inferred bucket)</div><div><strong>${escapeHtml(report.measuredLabel || '0s')}</strong></div></div>
      <div><div class="muted tiny">Confidence</div><div>${escapeHtml(report.confidence || 'inferred')}</div></div>
    </div>
    <p class="muted tiny">${escapeHtml(report.note || '')}</p>
    <p class="muted tiny">${escapeHtml(phase.note || '')}</p>
  `;
}

async function loadPacaSuggestions() {
  const root = document.getElementById('paca-suggestions');
  if (!root) return;
  root.innerHTML = '<div class="meta">Looking for task IDs in recent titles/URLs…</div>';
  const data = await fetch('/api/paca/attribution/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tasks: state.pacaTasks || [] }),
    }).then((r) => r.json());
    root.innerHTML = '';
  setPacaMsg(data.note || '');
  const suggestions = data.suggestions || [];
  if (!suggestions.length) {
    root.appendChild(row('<div class="meta">No task IDs found in recent window titles or URLs.</div>'));
    return;
  }
  for (const s of suggestions) {
    const div = row(
      `<div><strong>${escapeHtml(s.cardKey)}</strong> · ${escapeHtml(s.confidence)} · ${escapeHtml(s.evidenceType)}
       <div class="meta">${escapeHtml(s.snippet || '')}</div>
       <div class="meta">${escapeHtml(s.note || '')}</div></div>`
    );
    const btn = document.createElement('button');
    btn.className = 'btn btn-primary';
    btn.textContent = 'Set active';
    btn.onclick = async () => {
      const task = (state.pacaTasks || []).find((t) => t.pacaTaskId === s.pacaTaskId || t.cardKey === s.cardKey);
      if (task) await setActivePacaTask(task);
      else setPacaMsg('Suggested task is not in your current assigned list.', true);
    };
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.appendChild(btn);
    div.appendChild(actions);
    root.appendChild(div);
  }
}

function updateCardsTimerBar(timerState) {
  state.cardsTimer = timerState || null;
  const selected = timerState?.selectedCard;
  const label = document.getElementById('cards-selected-label');
  const statusEl = document.getElementById('cards-timer-status');
  if (label) {
    label.textContent = selected
      ? `${selected.cardKey} — ${selected.title}`
      : 'None (Unassigned)';
  }
  if (statusEl) {
    const st = timerState?.timerStatus || 'idle';
    const run = timerState?.runningSeconds
      ? ` · ${formatDuration(timerState.runningSeconds)} this segment`
      : '';
    statusEl.textContent = `${st}${run}`;
  }
  const hasSelected = !!timerState?.selectedCardId;
  const running = timerState?.timerStatus === 'running';
  const paused = timerState?.timerStatus === 'paused';
  const startBtn = document.getElementById('btn-card-start');
  const pauseBtn = document.getElementById('btn-card-pause');
  const resumeBtn = document.getElementById('btn-card-resume');
  const switchBtn = document.getElementById('btn-card-switch');
  if (startBtn) startBtn.disabled = !hasSelected || running;
  if (pauseBtn) pauseBtn.disabled = !running;
  if (resumeBtn) resumeBtn.disabled = !hasSelected || running;
  if (switchBtn) switchBtn.disabled = !(state.cards || []).length;
  if (state.cardsSwitchArmed && switchBtn) {
    switchBtn.textContent = 'Click a card to switch';
    switchBtn.classList.add('btn-primary');
  } else if (switchBtn) {
    switchBtn.textContent = 'Switch Card';
    switchBtn.classList.remove('btn-primary');
  }
}

function formatLocalDateTime(iso) {
  if (!iso) return 'open';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

async function loadWorkCards() {
  const data = await fetch('/api/cards').then((r) => r.json());
  state.cards = data.cards || [];
  updateCardsTimerBar(data.timerState);
  const root = document.getElementById('card-list');
  if (!root) return;
  root.innerHTML = '';
  for (const c of state.cards) {
    const selected = data.timerState?.selectedCardId === c.id;
    const div = row(
      `<div>
         <strong>${escapeHtml(c.cardKey)}</strong>
         <span class="muted tiny"> · ${escapeHtml(c.status)}${selected ? ' · selected' : ''}</span>
         <div>${escapeHtml(c.title)}</div>
         <div class="meta">Measured ${escapeHtml(c.measuredLabel || '0s')} · source ${escapeHtml(c.source || 'manual')}</div>
       </div>`
    );
    if (selected) div.classList.add('row-selected');
    const actions = document.createElement('div');
    actions.className = 'actions';
    const selectBtn = document.createElement('button');
    selectBtn.className = 'btn';
    selectBtn.textContent = selected ? 'Selected' : 'Select';
    selectBtn.disabled = selected && !state.cardsSwitchArmed;
    selectBtn.onclick = async () => {
      if (state.cardsSwitchArmed) {
        state.cardsSwitchArmed = false;
        const res = await fetch('/api/cards/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cardId: c.id }),
        }).then((r) => r.json());
        if (res.error) {
          setCardsMsg(res.error, true);
          return;
        }
        setCardsMsg(`Switched to ${c.cardKey}`);
        await loadWorkCards();
        await loadCardDetails(c.id);
        return;
      }
      await fetch('/api/cards/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: c.id }),
      });
      setCardsMsg(`Selected ${c.cardKey} — use Start to track time`);
      await loadWorkCards();
      await loadCardDetails(c.id);
    };
    const detailsBtn = document.createElement('button');
    detailsBtn.className = 'btn';
    detailsBtn.textContent = 'Details';
    detailsBtn.onclick = () => loadCardDetails(c.id);
    const startBtn = document.createElement('button');
    startBtn.className = 'btn btn-primary';
    startBtn.textContent = 'Start';
    startBtn.onclick = async () => {
      const res = await fetch(`/api/cards/${encodeURIComponent(c.id)}/start`, { method: 'POST' }).then((r) => r.json());
      if (res.error) setCardsMsg(res.error, true);
      else setCardsMsg(`In progress: ${c.cardKey}`);
      await loadWorkCards();
      await loadCardDetails(c.id);
    };
    actions.appendChild(selectBtn);
    actions.appendChild(startBtn);
    actions.appendChild(detailsBtn);
    div.appendChild(actions);
    root.appendChild(div);
  }
  if (!state.cards.length) {
    root.appendChild(row('<div class="meta">No work cards yet. Create one with an ID and title.</div>'));
  }
  if (state.cardsDetailId) {
    await loadCardDetails(state.cardsDetailId);
  }
}

async function loadCardDetails(cardId) {
  state.cardsDetailId = cardId;
  const panel = document.getElementById('card-details');
  if (!panel) return;
  const qs = state.from && state.to
    ? `?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`
    : '';
  const data = await fetch(`/api/cards/${encodeURIComponent(cardId)}${qs}`).then((r) => r.json());
  if (data.error) {
    panel.innerHTML = `<p class="muted tiny">${escapeHtml(data.error)}</p>`;
    return;
  }
  const c = data.card;
  const t = data.time || {};
  const phase = data.phaseBreakdown || {};
  const intervals = data.timerIntervals || [];
  const apps = data.evidence?.apps || [];
  const tabs = data.evidence?.tabs || [];

  let phaseHtml = '';
  if (phase.reliable && phase.phases?.length) {
    phaseHtml = `<ul class="tiny">${phase.phases.map((p) =>
      `<li><strong>${escapeHtml(p.label || p.phase)}</strong> · ${escapeHtml(p.confidence)} · ${escapeHtml(p.note || '')}</li>`
    ).join('')}</ul>`;
  } else {
    phaseHtml = `<p class="muted tiny">${escapeHtml(phase.reason || 'Phase breakdown unavailable until reliable evidence exists.')}</p>`;
  }

  panel.innerHTML = `
    <div class="card-details-head">
      <strong>${escapeHtml(c.cardKey)}</strong> — ${escapeHtml(c.title)}
      <div class="muted tiny">Status ${escapeHtml(c.status)} · source ${escapeHtml(c.source)} · times shown in your local timezone</div>
    </div>
    <div class="card-time-grid">
      <div><div class="muted tiny">Measured (timer)</div><div><strong>${escapeHtml(t.measuredLabel || '0s')}</strong></div></div>
      <div><div class="muted tiny">Inferred apps (evidence)</div><div>${escapeHtml(t.inferredAppLabel || '0s')}</div></div>
      <div><div class="muted tiny">Inferred tabs (evidence)</div><div>${escapeHtml(t.inferredTabLabel || '0s')}</div></div>
    </div>
    <p class="muted tiny">${escapeHtml(t.note || '')}</p>
    <h4 class="tiny">Timer intervals</h4>
    <div class="list compact">${intervals.length
      ? intervals.map((iv) =>
        `<div class="row"><div class="meta">${escapeHtml(formatLocalDateTime(iv.startedAt))} → ${escapeHtml(formatLocalDateTime(iv.endedAt))} · ${escapeHtml(formatDuration(iv.seconds))} · measured${iv.closedReason ? ` · ${escapeHtml(iv.closedReason)}` : ''}</div></div>`
      ).join('')
      : '<div class="meta">No timer intervals yet. Press Start.</div>'}</div>
    <h4 class="tiny">Activity evidence</h4>
    <div class="list compact">${apps.length
      ? apps.slice(0, 12).map((a) =>
        `<div class="row"><div><strong>${escapeHtml(a.appName || 'App')}</strong> <span class="muted tiny">${escapeHtml(a.confidence)}</span><div class="meta">${escapeHtml(formatDuration(a.seconds))} · ${escapeHtml(formatLocalDateTime(a.startedAt))}${a.windowTitle ? ` · ${escapeHtml(a.windowTitle)}` : ''}</div></div></div>`
      ).join('')
      : '<div class="meta">No overlapping app sessions during timer windows.</div>'}</div>
    ${tabs.length ? `<div class="list compact" style="margin-top:0.5rem">${tabs.slice(0, 8).map((tb) =>
      `<div class="row"><div class="meta">${escapeHtml(tb.domain || tb.title || 'tab')} · ${escapeHtml(formatDuration(tb.seconds))} · ${escapeHtml(tb.confidence)}</div></div>`
    ).join('')}</div>` : ''}
    <h4 class="tiny">Phase breakdown</h4>
    ${phaseHtml}
  `;
}

async function loadUnassignedDetails() {
  state.cardsDetailId = null;
  const panel = document.getElementById('card-details');
  if (!panel) return;
  const qs = state.from && state.to
    ? `?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`
    : '';
  const data = await fetch(`/api/cards/unassigned${qs}`).then((r) => r.json());
  const t = data.time || {};
  const apps = data.evidence?.apps || [];
  panel.innerHTML = `
    <div class="card-details-head">
      <strong>Unassigned</strong>
      <div class="muted tiny">Activity outside card timer windows · local times</div>
    </div>
    <div class="card-time-grid">
      <div><div class="muted tiny">Inferred app time</div><div><strong>${escapeHtml(t.inferredAppLabel || '0s')}</strong></div></div>
      <div><div class="muted tiny">Confidence</div><div>${escapeHtml(t.confidence || 'inferred')}</div></div>
    </div>
    <p class="muted tiny">${escapeHtml(t.note || '')}</p>
    <div class="list compact">${apps.length
      ? apps.slice(0, 15).map((a) =>
        `<div class="row"><div><strong>${escapeHtml(a.appName || 'App')}</strong><div class="meta">${escapeHtml(formatDuration(a.seconds))} · ${escapeHtml(formatLocalDateTime(a.startedAt))}</div></div></div>`
      ).join('')
      : '<div class="meta">No unassigned app activity in this range.</div>'}</div>
  `;
}

async function loadSettings() {
  const s = await fetch('/api/settings').then((r) => r.json());
  document.getElementById('ai-consent').checked = !!s.aiConsent;
  document.getElementById('ai-enabled').checked = !!s.aiSummariesEnabled;
  document.getElementById('ai-enabled').disabled = !s.aiConsent;
  document.getElementById('consent-cursor').checked = !!s.cursorCaptureConsent;
  document.getElementById('consent-chatgpt-live').checked = !!s.chatgptLiveCaptureConsent;
  const prPilotConsentEl = document.getElementById('consent-prpilot');
  if (prPilotConsentEl) prPilotConsentEl.checked = !!s.prPilotCaptureConsent;
  document.getElementById('consent-chatgpt-export').checked = !!s.chatgptExportImportConsent;
  document.getElementById('excluded-domains').value = (s.excludedDomains || []).join(', ');
  document.getElementById('excluded-bundles').value = (s.excludedBundleIdentifiers || []).join(', ');
  document.getElementById('btn-pause').textContent = s.pauseTracking ? 'Resume tracking flag' : 'Pause tracking flag';
  document.getElementById('btn-pause-ai').textContent = s.pauseAiCapture ? 'Resume AI capture' : 'Pause AI capture';
  await loadCollectorStatus().catch(() => {});
  return s;
}

async function loadCollectorStatus() {
  const el = document.getElementById('collector-status');
  if (!el) return;
  const [ai, health] = await Promise.all([
    fetch('/api/ai-capture/status').then((r) => r.json()).catch(() => null),
    fetch('/api/tracking/health').then((r) => r.json()).catch(() => null),
  ]);
  if (!ai) {
    el.innerHTML = '<span class="bad">Could not load AI capture status (is the server running?).</span>';
    return;
  }
  const row = (label, ok, detail) =>
    `<div class="row"><span class="${ok ? 'ok' : 'off'}">${ok ? 'On' : 'Off'}</span><span><strong>${escapeHtml(label)}</strong> — ${escapeHtml(detail)}</span></div>`;
  const macOk = !!(health && (health.last_mac_event_at || health.extension_connected != null));
  const extOk = !!(health && health.extension_connected);
  const parts = [
    row('Mac app focus', macOk, health?.last_mac_event_at ? `last event ${health.last_mac_event_at}` : 'waiting for mac-agent'),
    row('Chrome tabs', extOk, extOk ? 'extension connected' : 'extension not connected — reload the Tracker extension'),
    row('Cursor Hooks', !!ai.allowCursor, ai.allowCursor
      ? `consent on${ai.evidenceCounts?.cursorSessions != null ? `; ${ai.evidenceCounts.cursorSessions} session(s) stored` : ''}`
      : (ai.pauseAiCapture ? 'paused' : 'enable Cursor consent')),
    row('ChatGPT live', !!ai.allowChatgptLive, ai.allowChatgptLive
      ? `consent on — open chatgpt.com with the Tracker extension${ai.evidenceCounts?.chatgptLiveSessions != null ? `; ${ai.evidenceCounts.chatgptLiveSessions} session(s)` : ''}`
      : (ai.pauseAiCapture ? 'paused' : 'enable live ChatGPT consent + reload extension')),
    row('PR Pilot live', !!ai.allowPrPilot, ai.allowPrPilot
      ? `consent on — open prpilot.goai.solutions with the Tracker extension${ai.evidenceCounts?.prPilotSessions != null ? `; ${ai.evidenceCounts.prPilotSessions} session(s)` : ''}`
      : (ai.pauseAiCapture ? 'paused' : 'enable PR Pilot consent + reload extension')),
    row('ChatGPT ZIP import UI', false, 'removed from the dashboard (ongoing capture only)'),
  ];
  el.innerHTML = parts.join('');
}

function captureHealthBadgeLabel(status) {
  const map = {
    healthy: 'Healthy',
    stale: 'Stale',
    disconnected: 'Disconnected',
    not_installed: 'Not installed',
    no_activity_observed: 'No activity observed',
    unknown: 'Unknown',
  };
  return map[status] || status || 'Unknown';
}

function renderCaptureHealth(data) {
  const el = document.getElementById('capture-health');
  if (!el) return;
  if (!data || data.error) {
    el.innerHTML = `<p class="bad">Could not load capture health${data?.message ? `: ${escapeHtml(data.message)}` : ''}.</p>`;
    return;
  }

  const blocks = [
    {
      name: 'Mac Agent',
      part: data.macAgent,
      lines: [
        ['Device', data.macAgent?.deviceId ? `${String(data.macAgent.deviceId).slice(0, 8)}…` : '—'],
        ['Running', data.macAgent?.running === true ? 'yes' : data.macAgent?.running === false ? 'no' : 'unknown'],
        ['Last check-in', data.macAgent?.lastCheckInAtIst || '—'],
        ['Last app-focus', data.macAgent?.lastAppFocusAtIst || '—'],
      ],
    },
    {
      name: 'Cursor Hooks',
      part: data.cursorHooks,
      lines: [
        ['Config', data.cursorHooks?.hooksJsonExists === true ? 'present' : data.cursorHooks?.hooksJsonExists === false ? 'missing' : 'unknown'],
        ['Forwarder', data.cursorHooks?.forwarderExists === true ? 'present' : data.cursorHooks?.forwarderExists === false ? 'missing' : '—'],
        ['Last success', data.cursorHooks?.lastSuccessAtIst || (data.cursorHooks?.neverProduced ? 'never' : '—')],
        ['Last failure', data.cursorHooks?.lastFailureAtIst
          ? `${data.cursorHooks.lastFailureAtIst}${data.cursorHooks.lastFailureResult ? ` (${data.cursorHooks.lastFailureResult})` : ''}`
          : '—'],
      ],
    },
    {
      name: 'Chrome Extension',
      part: data.chromeExtension,
      lines: [
        ['Last seen', data.chromeExtension?.lastSeenAtIst || '—'],
        ['Last Chrome event', data.chromeExtension?.lastChromeEventAtIst || '—'],
        ['Pending outbox', data.chromeExtension?.pendingOutboxCount == null ? 'not reported' : String(data.chromeExtension.pendingOutboxCount)],
        ['Last heartbeat fail', data.chromeExtension?.lastFailureAtIst
          ? `${data.chromeExtension.lastFailureAtIst}${data.chromeExtension.lastFailureReason ? ` (${data.chromeExtension.lastFailureReason})` : ''}`
          : (data.chromeExtension?.lastUploadError || '—')],
      ],
    },
    {
      name: 'Server & PostgreSQL',
      part: data.server,
      lines: [
        ['Server', data.server?.serverReachable ? 'reachable' : 'unreachable'],
        ['PostgreSQL', data.server?.postgresConnected ? 'connected' : 'disconnected'],
        ['Last ingest', data.server?.lastIngestAtIst || '—'],
        ['Report TZ', data.server?.reportingTimezone || data.reportingTimezone || 'Asia/Kolkata'],
      ],
    },
  ];

  el.innerHTML = blocks.map(({ name, part, lines }) => {
    const status = part?.status || 'unknown';
    const detail = part?.detail || '';
    const meta = lines.map(([k, v]) => `<span><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</span>`).join('');
    return `<div class="capture-health-item" data-status="${escapeHtml(status)}">
      <div class="ch-top">
        <div class="ch-name">${escapeHtml(name)}</div>
        <span class="capture-health-badge ${escapeHtml(status)}">${escapeHtml(captureHealthBadgeLabel(status))}</span>
      </div>
      <p class="ch-detail">${escapeHtml(detail)}</p>
      <div class="capture-health-meta">${meta}</div>
    </div>`;
  }).join('');

  const generated = data.generatedAtIst ? `Updated ${data.generatedAtIst}` : '';
  if (generated) {
    el.insertAdjacentHTML('beforeend', `<p class="muted tiny" style="grid-column:1/-1;margin:0.25rem 0 0">${escapeHtml(generated)}</p>`);
  }
}

async function loadCaptureHealth() {
  const el = document.getElementById('capture-health');
  if (!el) return;
  try {
    const res = await fetch('/api/capture/health');
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    renderCaptureHealth(data);
  } catch (err) {
    renderCaptureHealth({ error: true, message: err.message || String(err) });
  }
}

async function refreshAll() {
  await Promise.all([loadAnalytics(), loadStatusAndLists(), loadCaptureHealth()]);
  const active = document.querySelector('.nav-item.active')?.dataset?.view;
}

function fmtTs(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function statusBadge(status) {
  const label = String(status || 'unknown').replace(/_/g, ' ');
  return `<span class="status-badge ${escapeHtml(status || 'unknown')}">${escapeHtml(label)}</span>`;
}

function showManagerError(msg) {
  const el = document.getElementById('manager-error');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function loadManager() {
  const loading = document.getElementById('manager-loading');
  const empty = document.getElementById('manager-empty');
  const tbody = document.getElementById('manager-tbody');
  loading?.classList.remove('hidden');
  showManagerError('');
  try {
    const q = document.getElementById('mgr-q')?.value?.trim() || '';
    const status = document.getElementById('mgr-status')?.value || '';
    const sort = document.getElementById('mgr-sort')?.value || 'last_check_in_at';
    const params = new URLSearchParams({
      from: state.from,
      to: state.to,
      sort,
      order: 'desc',
    });
    if (q) params.set('q', q);
    if (status) params.set('status', status);

    const [summaryRes, listRes] = await Promise.all([
      fetch(`/api/manager/summary?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`),
      fetch(`/api/manager/devices?${params}`),
    ]);
    if (!summaryRes.ok || !listRes.ok) {
      const errBody = await (summaryRes.ok ? listRes : summaryRes).json().catch(() => ({}));
      throw new Error(errBody.message || `Manager API failed (${summaryRes.status}/${listRes.status})`);
    }
    const summary = await summaryRes.json();
    const list = await listRes.json();
    state.managerDevices = list.devices || [];

    document.getElementById('mgr-total').textContent = String(summary.counts?.total_enrolled ?? 0);
    document.getElementById('mgr-online').textContent = String(summary.counts?.online ?? 0);
    document.getElementById('mgr-activity-stale').textContent = String(summary.counts?.activity_stale ?? 0);
    const attention = (summary.counts?.needs_attention || 0)
      + (summary.counts?.offline || 0)
      + (summary.counts?.stale_checkin || 0);
    document.getElementById('mgr-attention').textContent = String(attention);

    const th = summary.thresholds || list.thresholds || {};
    document.getElementById('manager-threshold-note').textContent =
      `Online ≤ ${Math.round((th.online_checkin_seconds || 300) / 60)}m check-in · `
      + `Activity stale > ${Math.round((th.activity_stale_seconds || 900) / 60)}m · `
      + `Offline > ${Math.round((th.offline_checkin_seconds || 1800) / 60)}m. Idle ≠ offline.`;

    tbody.innerHTML = '';
    if (!state.managerDevices.length) {
      empty?.classList.remove('hidden');
    } else {
      empty?.classList.add('hidden');
      for (const d of state.managerDevices) {
        const tr = document.createElement('tr');
        tr.dataset.deviceId = d.id;
        tr.innerHTML = `
          <td><strong>${escapeHtml(d.display_name || d.id)}</strong><div class="muted tiny mono">${escapeHtml(d.id.slice(0, 8))}…</div></td>
          <td>${escapeHtml([d.os, d.os_version].filter(Boolean).join(' ') || '—')}</td>
          <td>${escapeHtml(d.employee_display_name || '—')}</td>
          <td>${statusBadge(d.status)}</td>
          <td>${escapeHtml(fmtTs(d.last_check_in_at))}</td>
          <td>${escapeHtml(fmtTs(d.last_mac_event_at))}</td>
          <td>${escapeHtml(fmtTs(d.last_chrome_event_at))}</td>
          <td>${escapeHtml(formatDuration(d.tracked_seconds_in_range || 0))}</td>
        `;
        tr.addEventListener('click', () => openManagerDetail(d.id).catch(console.error));
        tbody.appendChild(tr);
      }
    }
  } catch (err) {
    showManagerError(err.message || String(err));
    tbody.innerHTML = '';
    empty?.classList.add('hidden');
  } finally {
    loading?.classList.add('hidden');
  }
}

async function openManagerDetail(deviceId) {
  state.managerSelectedId = deviceId;
  document.getElementById('manager-list-card')?.classList.add('hidden');
  document.getElementById('manager-summary-cards')?.classList.add('hidden');
  const card = document.getElementById('manager-detail-card');
  card?.classList.remove('hidden');
  document.getElementById('manager-detail-title').textContent = 'Loading device…';
  showManagerError('');
  try {
    const params = new URLSearchParams({ from: state.from, to: state.to, limit: '40' });
    const res = await fetch(`/api/manager/devices/${encodeURIComponent(deviceId)}?${params}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `Detail failed (${res.status})`);
    }
    const data = await res.json();
    const d = data.device;
    document.getElementById('manager-detail-title').textContent = d.display_name || d.id;
    document.getElementById('manager-detail-meta').innerHTML = `
      ${statusBadge(d.status)} · ${escapeHtml(d.enrollment_status)} · ${escapeHtml(d.os || 'OS unknown')}
      ${d.employee_display_name ? ` · Employee: ${escapeHtml(d.employee_display_name)}` : ''}
      <br/>Check-in: ${escapeHtml(fmtTs(d.last_check_in_at))} · Mac: ${escapeHtml(fmtTs(d.last_mac_event_at))} · Chrome: ${escapeHtml(fmtTs(d.last_chrome_event_at))}
      <br/>Tracked in range: ${escapeHtml(formatDuration(d.tracked_seconds_in_range || 0))}
      ${(d.status_reasons || []).length ? `<br/>${escapeHtml((d.status_reasons || []).join(' · '))}` : ''}
    `;

    const appsEl = document.getElementById('manager-detail-apps');
    appsEl.innerHTML = (data.applications || []).length
      ? data.applications.map((a) => `<div class="row"><div>${escapeHtml(a.name)}</div><div class="meta">${escapeHtml(formatDuration(a.seconds))}</div></div>`).join('')
      : '<div class="muted tiny">No app sessions in this range for this device.</div>';

    const sitesEl = document.getElementById('manager-detail-sites');
    sitesEl.innerHTML = (data.websites || []).length
      ? data.websites.map((s) => `<div class="row"><div>${escapeHtml(s.name)}</div><div class="meta">${escapeHtml(formatDuration(s.seconds))}</div></div>`).join('')
      : '<div class="muted tiny">No website sessions in this range for this device.</div>';

    const evEl = document.getElementById('manager-detail-events');
    evEl.innerHTML = (data.events || []).length
      ? data.events.map((e) => `<div class="row"><div>${escapeHtml(e.type)} · ${escapeHtml(e.app_name || e.source || '')}</div><div class="meta">${escapeHtml(e.timestamp)}</div></div>`).join('')
      : '<div class="muted tiny">No events in this range.</div>';

    const issues = [
      ...(data.gaps || []).map((g) => ({ kind: 'gap', ...g })),
      ...(data.errors || []).map((e) => ({ kind: 'error', ...e })),
    ];
    const issueEl = document.getElementById('manager-detail-issues');
    issueEl.innerHTML = issues.length
      ? issues.map((i) => `<div class="row"><div>${escapeHtml(i.kind)} · ${escapeHtml(i.type || i.metadata?.reason || '')}</div><div class="meta">${escapeHtml(i.timestamp)}</div></div>`).join('')
      : '<div class="muted tiny">No gaps or failures in this range.</div>';
  } catch (err) {
    showManagerError(err.message || String(err));
  }
}

function closeManagerDetail() {
  state.managerSelectedId = null;
  document.getElementById('manager-detail-card')?.classList.add('hidden');
  document.getElementById('manager-list-card')?.classList.remove('hidden');
  document.getElementById('manager-summary-cards')?.classList.remove('hidden');
}

function hoursFromSeconds(seconds) {
  const s = Number(seconds) || 0;
  return (Math.round((s / 3600) * 100) / 100).toFixed(2);
}

function mondayLocalFromDate(date = new Date()) {
  const ymd = formatIstYmd(date);
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const delta = dow === 0 ? -6 : 1 - dow;
  const monday = new Date(Date.UTC(y, m - 1, d + delta));
  return `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
}

function shiftWeekStart(weekStart, deltaWeeks) {
  const [y, m, d] = String(weekStart).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaWeeks * 7));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function setWeeklyMsg(text, isError = false) {
  const el = document.getElementById('weekly-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('bad', !!isError);
}

function setWeeklySubmitMsg(text, isError = false) {
  const el = document.getElementById('weekly-submit-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('bad', !!isError);
}

function hoursDisplay(hours) {
  const n = Number(hours);
  if (!Number.isFinite(n)) return '—';
  return n.toFixed(2);
}

function emptyWeeklyCatHours() {
  return Object.fromEntries(WEEKLY_CAT_KEYS.map((k) => [k, 0]));
}

function weeklyExpandStorageKey(weekStart) {
  return `tracker.weeklyExpanded.${weekStart || 'none'}`;
}

function loadWeeklyExpandedCards(weekStart) {
  try {
    const raw = sessionStorage.getItem(weeklyExpandStorageKey(weekStart));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistWeeklyExpandedCards(weekStart) {
  try {
    sessionStorage.setItem(
      weeklyExpandStorageKey(weekStart),
      JSON.stringify(state.weeklyExpandedCards || {}),
    );
  } catch {
    /* ignore quota */
  }
}

function pendingCellKey(taskId, localDate, category) {
  return `${taskId}|${localDate}|${category}`;
}

function initWeeklyEditsFromReport(report) {
  const edits = {};
  const daily = {};
  const weekDays = report?.week?.days || [];
  for (const card of report?.editableCards || []) {
    const hours = emptyWeeklyCatHours();
    const editedDaily = card.editedDailyCategoryHours || {};
    const measured = card.dailyCategorySeconds || {};
    const hasDaily = Object.keys(editedDaily).length > 0;
    // Week total = sum of seven effective daily values (never story-point allocation).
    for (const k of WEEKLY_CAT_KEYS) {
      let sum = 0;
      for (const d of weekDays) {
        if (editedDaily[d] && Object.prototype.hasOwnProperty.call(editedDaily[d], k)
          && Number.isFinite(Number(editedDaily[d][k]))) {
          sum += Number(editedDaily[d][k]);
        } else {
          const sec = Number(measured?.[d]?.[k] || 0);
          if (sec > 0) sum += sec / 3600;
        }
      }
      hours[k] = sum;
    }
    edits[card.pacaTaskId] = hours;
    if (hasDaily) daily[card.pacaTaskId] = JSON.parse(JSON.stringify(editedDaily));
  }
  state.weeklyEdits = edits;
  state.weeklyDailyEdits = daily;
  state.weeklyCellEditing = null;
  state.weeklyPendingCells = {};
  const weekStart = report?.week?.weekStartLocal;
  state.weeklyExpandedCards = loadWeeklyExpandedCards(weekStart);
  state.weeklyDirty = false;
}

/** Format a daily hour value for the editor input (stable decimals). */
function dailyHoursInputValue(hours) {
  if (hours == null || hours === '') return '';
  const n = Number(hours);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 10000) / 10000);
}

/** Committed (saved/measured) hours — ignores in-progress editor pending text. */
function committedDailyHours(card, localDate, category) {
  const override = state.weeklyDailyEdits?.[card.pacaTaskId]?.[localDate]?.[category];
  if (override != null && Number.isFinite(Number(override))) return Number(override);
  const fromCard = card.editedDailyCategoryHours?.[localDate]?.[category];
  if (fromCard != null && Number.isFinite(Number(fromCard))) return Number(fromCard);
  const sec = Number(card.dailyCategorySeconds?.[localDate]?.[category] || 0);
  if (sec > 0) return Math.round((sec / 3600) * 10000) / 10000;
  return null;
}

/** Effective display hours for one day/category cell (number or null for —). */
function effectiveDailyHours(card, localDate, category) {
  const pending = state.weeklyPendingCells[pendingCellKey(card.pacaTaskId, localDate, category)];
  if (pending != null && pending !== '') {
    const checked = parseWeeklyHoursInput(pending);
    if (checked.ok) return checked.hours;
  }
  return committedDailyHours(card, localDate, category);
}

/** True when editor value differs from the last committed value. */
function dailyCellIsDirty(card, localDate, category) {
  const key = pendingCellKey(card.pacaTaskId, localDate, category);
  if (!(key in state.weeklyPendingCells)) return false;
  const pending = state.weeklyPendingCells[key];
  const checked = parseWeeklyHoursInput(pending == null || String(pending).trim() === '' ? '0' : pending);
  if (!checked.ok) return true;
  const committed = committedDailyHours(card, localDate, category);
  const committedNum = committed == null ? 0 : committed;
  return Math.abs(checked.hours - committedNum) > 1e-9;
}

/**
 * Week total for one card/category = sum of the seven effective daily values.
 * Empty cells ("—") count as 0. Pending editor text is included while typing.
 * Does not use story-point allocation or a separate weekly field.
 */
function weekTotalFromDailies(card, category, dayList) {
  let sum = 0;
  for (const d of dayList) {
    const h = effectiveDailyHours(card, d, category);
    if (h != null && Number.isFinite(Number(h))) sum += Number(h);
  }
  return sum;
}

/** Sum of all phase week totals for one card (same source as the Week total column). */
function cardWeekTotalHours(card, dayList) {
  let sum = 0;
  for (const k of WEEKLY_CAT_KEYS) {
    sum += weekTotalFromDailies(card, k, dayList);
  }
  return sum;
}

/**
 * True when the card has attributed working time in the selected week that
 * displays as more than 0.00 hrs (same math as the header total).
 * Status / In Progress is intentionally ignored.
 */
function cardHasRecordedWeekTime(card, meta, dayList) {
  const cardForHours = {
    ...card,
    dailyCategorySeconds: card.dailyCategorySeconds || meta?.dailyCategorySeconds || null,
    editedDailyCategoryHours: card.editedDailyCategoryHours || meta?.editedDailyCategoryHours || null,
  };
  const hours = cardWeekTotalHours(cardForHours, dayList);
  if (!Number.isFinite(hours) || hours <= 0) return false;
  // Match the visible "0.00 hrs" threshold so tiny float noise stays hidden.
  return Number(hoursDisplay(hours)) > 0;
}

/** Clear the weekly card table so prior-week rows never linger during reload. */
function clearWeeklyAllocationTable(message = 'Loading…') {
  const head = document.getElementById('weekly-day-head');
  const body = document.getElementById('weekly-day-body');
  const legacyBody = document.getElementById('weekly-alloc-body');
  if (head) head.innerHTML = '';
  if (body) {
    body.innerHTML = `<tr><td class="muted tiny" colspan="10">${escapeHtml(message)}</td></tr>`;
  }
  if (legacyBody) legacyBody.innerHTML = '';
}

function parseWeeklyHoursInput(raw) {
  if (raw == null || String(raw).trim() === '') {
    return { ok: true, hours: 0 };
  }
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) return { ok: false, hours: null, reason: 'not_finite' };
  if (n < 0) return { ok: false, hours: null, reason: 'negative' };
  return { ok: true, hours: n };
}

function collectWeeklyEditedTotals() {
  const catHours = emptyWeeklyCatHours();
  let totalHours = 0;
  const invalid = [];
  for (const [taskId, cats] of Object.entries(state.weeklyEdits || {})) {
    for (const k of WEEKLY_CAT_KEYS) {
      const checked = parseWeeklyHoursInput(cats[k]);
      if (!checked.ok) {
        invalid.push({ pacaTaskId: taskId, category: k, reason: checked.reason });
        continue;
      }
      catHours[k] += checked.hours;
      totalHours += checked.hours;
    }
  }
  return { catHours, totalHours, invalid };
}

function parseLocalYmd(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function formatFriendlyDateRange(fromLocal, toLocal, { currentWeek = false } = {}) {
  const a = parseLocalYmd(fromLocal);
  const b = parseLocalYmd(toLocal);
  if (!a || !b) return `${fromLocal || '—'} → ${toLocal || '—'}`;
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  let range;
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) {
    range = `${a.getDate()} ${months[a.getMonth()]} – ${b.getDate()} ${months[b.getMonth()]} ${a.getFullYear()}`;
  } else if (a.getFullYear() === b.getFullYear()) {
    range = `${a.getDate()} ${months[a.getMonth()]} – ${b.getDate()} ${months[b.getMonth()]} ${a.getFullYear()}`;
  } else {
    range = `${a.getDate()} ${months[a.getMonth()]} ${a.getFullYear()} – ${b.getDate()} ${months[b.getMonth()]} ${b.getFullYear()}`;
  }
  return currentWeek ? `Current Week · ${range}` : range;
}

function formatLocalSubmittedAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

function shortDayHeader(localDate) {
  const d = parseLocalYmd(localDate);
  if (!d) return localDate;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getDate()} ${months[d.getMonth()]} · ${wd}`;
}

function dayHeaderParts(localDate) {
  const d = parseLocalYmd(localDate);
  if (!d) return { day: localDate, mon: '', wd: '' };
  return {
    day: String(d.getDate()),
    mon: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()],
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()],
  };
}

function dayCellHours(seconds) {
  const s = Number(seconds) || 0;
  if (s <= 0) return '—';
  return hoursFromSeconds(s);
}

function setWeeklyWarn(text) {
  const el = document.getElementById('weekly-warn');
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = text;
}

function updateWeeklyChrome(report) {
  const mode = report?.mode || report?.week?.mode || state.weeklyMode || 'weekly';
  state.weeklyMode = mode;
  const modeBadge = document.getElementById('weekly-mode-badge');
  if (modeBadge) {
    modeBadge.textContent = mode === 'custom' ? 'Custom range' : 'Weekly';
    modeBadge.className = mode === 'custom' ? 'weekly-mode-badge custom' : 'weekly-mode-badge';
  }
  const prev = document.getElementById('btn-weekly-prev');
  const next = document.getElementById('btn-weekly-next');
  const back = document.getElementById('btn-weekly-mode');
  const submit = document.getElementById('btn-weekly-submit');
  if (prev) prev.disabled = mode === 'custom';
  if (next) next.disabled = mode === 'custom';
  if (back) back.classList.toggle('hidden', mode !== 'custom');
  if (submit) {
    submit.disabled = mode === 'custom';
    submit.title = mode === 'custom'
      ? 'Submit is only available in Weekly (Mon–Sun) mode'
      : 'Save this week locally in Tracker';
  }
}

function renderWeeklyStatusBadge(report) {
  const el = document.getElementById('weekly-status-badge');
  if (!el) return;
  if ((report?.mode || report?.week?.mode) === 'custom') {
    el.textContent = 'Preview';
    el.className = 'weekly-status-badge unsaved';
    el.title = 'Custom range preview — not submitted';
    return;
  }
  const status = report?.persistence?.status;
  const submitted = status === 'submitted';
  const draft = status === 'draft';
  if (submitted && !state.weeklyDirty) {
    el.textContent = 'Submitted (local)';
    el.className = 'weekly-status-badge submitted';
    el.title = report.persistence.submittedAt
      ? `Saved locally at ${report.persistence.submittedAt}`
      : 'Saved in Tracker SQLite only';
  } else if (submitted && state.weeklyDirty) {
    el.textContent = 'Edited (unsaved)';
    el.className = 'weekly-status-badge unsaved';
    el.title = 'Local submission exists; current edits are not saved yet';
  } else if (draft) {
    el.textContent = 'Draft saved';
    el.className = 'weekly-status-badge unsaved';
    el.title = 'Daily hours saved locally as draft — Submit to finalize. Nothing sent to Paca.';
  } else {
    el.textContent = 'Unsaved draft';
    el.className = 'weekly-status-badge unsaved';
    el.title = 'Not submitted locally yet';
  }
}

function measuredReviewSeconds(report) {
  const om = report?.originalMeasured || {};
  if (om.reviewRequiredSeconds != null) return Number(om.reviewRequiredSeconds) || 0;
  return (Number(om.ambiguousSeconds) || 0)
    + (Number(om.unassignedSeconds) || 0)
    + (Number(om.uncertainSeconds) || 0)
    + (Number(om.statusChangeUncertainSeconds) || 0);
}

function renderWeeklyWarn(report) {
  const { invalid } = collectWeeklyEditedTotals();
  if (invalid.length) {
    setWeeklyWarn(`Fix ${invalid.length} invalid hour value(s) — use non-negative numbers only.`);
    return;
  }
  const recon = report?.reconciliation;
  if (recon && recon.measuredEqualsEligiblePlusReview === false) {
    setWeeklyWarn('Measured time does not reconcile with eligible + review buckets. Totals are shown as calculated — do not assume they match.');
    return;
  }
  if (recon && recon.allocationMatches === false) {
    setWeeklyWarn('Story-point allocation check failed. Category totals below may not match the eligible pool.');
    return;
  }
  setWeeklyWarn('');
}

/** Sum category hours across every editable card (edited/submitted when present). */
function collectOverallCategoryHours(report) {
  const { catHours, totalHours, invalid } = collectWeeklyEditedTotals();
  if (Object.keys(state.weeklyEdits || {}).length) {
    return { catHours, totalHours, invalid, source: state.weeklyDirty ? 'edited' : (report?.persistence?.status === 'submitted' ? 'submitted' : 'allocated') };
  }
  // Fall back to initial story-point allocation across all cards
  const hours = emptyWeeklyCatHours();
  let total = 0;
  const catRows = report?.allocation?.categories;
  if (catRows) {
    for (const k of WEEKLY_CAT_KEYS) {
      const sec = Number(catRows[k]?.totalSeconds) || 0;
      hours[k] = Math.round((sec / 3600) * 100) / 100;
      total += hours[k];
    }
  } else {
    const secByCat = emptyWeeklyCatHours();
    for (const card of report?.allocation?.cards || []) {
      for (const k of WEEKLY_CAT_KEYS) {
        secByCat[k] += Number(card.categories?.[k]) || 0;
      }
    }
    for (const k of WEEKLY_CAT_KEYS) {
      hours[k] = Math.round((secByCat[k] / 3600) * 100) / 100;
      total += hours[k];
    }
  }
  return { catHours: hours, totalHours: total, invalid: [], source: 'allocated' };
}

function renderWeeklyCategorySummary(report) {
  const host = document.getElementById('weekly-category-summary');
  const caption = document.getElementById('weekly-category-caption');
  if (!host) return;
  const { catHours, totalHours, invalid, source } = collectOverallCategoryHours(report);
  if (caption) {
    const srcLabel = source === 'submitted'
      ? 'from local submission'
      : source === 'edited'
        ? 'from unsaved edits'
        : 'from initial story-point allocation';
    caption.textContent = `Allocated Time by Category — ${srcLabel} across all Paca cards (estimates, not raw measured time).`;
  }
  if (invalid.length) {
    host.innerHTML = `<p class="muted tiny bad">Fix invalid hour fields below before category totals can update.</p>`;
    return;
  }
  const maxH = Math.max(totalHours, ...WEEKLY_CAT_KEYS.map((k) => catHours[k]), 0.01);
  host.innerHTML = WEEKLY_CAT_KEYS.map((k) => {
    const h = catHours[k] || 0;
    const pct = Math.min(100, Math.round((h / maxH) * 100));
    return `
      <div class="weekly-cat-card" title="Sum of ${WEEKLY_CAT_LABELS[k]} hours across all cards">
        <div class="weekly-cat-label">${WEEKLY_CAT_LABELS[k]}</div>
        <div class="weekly-cat-value">${hoursDisplay(h)} h</div>
        <div class="weekly-cat-bar" aria-hidden="true"><span style="width:${pct}%"></span></div>
      </div>
    `;
  }).join('')
    + `<div class="weekly-cat-card weekly-cat-total" title="Sum of all category hours">
        <div class="weekly-cat-label">All categories</div>
        <div class="weekly-cat-value">${hoursDisplay(totalHours)} h</div>
      </div>`;
}

function renderWeeklyNeedsReview(report) {
  const box = document.getElementById('weekly-needs-review');
  const hoursEl = document.getElementById('weekly-needs-review-hours');
  const hintEl = document.getElementById('weekly-needs-review-hint');
  if (!box || !hoursEl) return;
  const seconds = measuredReviewSeconds(report);
  const om = report?.originalMeasured || {};
  hoursEl.textContent = `${hoursFromSeconds(seconds)} h`;
  box.hidden = false;
  if (hintEl) {
    const bits = [];
    if (om.unassignedSeconds) bits.push(`${hoursFromSeconds(om.unassignedSeconds)} h unassigned`);
    if (om.uncertainSeconds) bits.push(`${hoursFromSeconds(om.uncertainSeconds)} h uncertain`);
    if (om.ambiguousSeconds) bits.push(`${hoursFromSeconds(om.ambiguousSeconds)} h ambiguous`);
    if (om.statusChangeUncertainSeconds) {
      bits.push(`${hoursFromSeconds(om.statusChangeUncertainSeconds)} h status-change`);
    }
    hintEl.textContent = bits.length
      ? `${bits.join(' · ')}. Never silently assigned to a card.`
      : 'No review-required measured time for this period.';
  }
  box.classList.toggle('is-zero', seconds <= 0);
}

function renderWeeklyAllocation(report) {
  const head = document.getElementById('weekly-day-head');
  const body = document.getElementById('weekly-day-body');
  const legacyBody = document.getElementById('weekly-alloc-body');
  if (!head || !body) return;

  const dayList = (report?.week?.days || report?.days?.map((d) => d.localDate) || []).filter(Boolean);
  // Soft-deleted manuals must never render (including stale "Manual (deleted)" rows).
  const isDeletedManualCard = (c) => !!(
    c
    && (c.manualStatus === 'deleted'
      || /Manual \(deleted\)/i.test(String(c.status || ''))
      || (c.isManual && /deleted/i.test(String(c.status || ''))))
  );
  const editableCards = [...(report?.editableCards || [])].filter((c) => !isDeletedManualCard(c));
  const metaById = Object.fromEntries(
    (report?.cards || []).filter((c) => !isDeletedManualCard(c)).map((c) => [c.pacaTaskId, c]),
  );
  const editableIds = new Set(editableCards.map((c) => c.pacaTaskId));
  for (const c of report?.cards || []) {
    if (isDeletedManualCard(c)) continue;
    // Only promote needs-attention cards that already have recorded week time.
    // Zero-hour In Progress / needs-attention stubs must not enter the table.
    if (c.needsAttention && !editableIds.has(c.pacaTaskId)) {
      const stub = {
        pacaTaskId: c.pacaTaskId,
        cardKey: c.cardKey,
        title: c.title,
        storyPoints: c.storyPoints,
        status: c.status,
        dailyCategorySeconds: c.dailyCategorySeconds || null,
        editedDailyCategoryHours: c.editedDailyCategoryHours || null,
        editedCategoryHours: emptyWeeklyCatHours(),
        allocatedCategorySeconds: emptyWeeklyCatHours(),
        needsAttentionOnly: true,
      };
      if (!cardHasRecordedWeekTime(stub, c, dayList)) continue;
      editableCards.push(stub);
      editableIds.add(c.pacaTaskId);
    }
  }

  // Dynamic week filter: only cards with > 0.00 hrs in this selected week.
  // API may still include zero-hour In Progress stubs; they must not render.
  const workedCards = editableCards.filter((card) => {
    const meta = metaById[card.pacaTaskId] || {};
    return cardHasRecordedWeekTime(card, meta, dayList);
  });

  const colCount = 1 + dayList.length + 2; // label + days + week total + SP
  head.innerHTML = `
    <tr>
      <th scope="col" class="weekly-day-grid-label">Card / Category</th>
      ${dayList.map((localDate) => {
        const p = dayHeaderParts(localDate);
        return `<th scope="col" class="weekly-day-col" data-local-date="${escapeHtml(localDate)}">
          <div class="weekly-day-num">${escapeHtml(p.day)}</div>
          <div class="weekly-day-mon">${escapeHtml(p.mon)}</div>
          <div class="weekly-day-wd">${escapeHtml(p.wd)}</div>
        </th>`;
      }).join('')}
      <th scope="col" class="weekly-day-week-total">Week total</th>
      <th scope="col" class="weekly-sp-cell">Story points</th>
    </tr>
  `;

  if (!workedCards.length) {
    body.innerHTML = `<tr><td colspan="${colCount}" class="muted tiny">${
      report?.empty
        ? 'No measured activity for this week.'
        : 'No recorded card time for this week.'
    }</td></tr>`;
    if (legacyBody) legacyBody.innerHTML = '';
    return;
  }

  const rows = [];
  const editing = state.weeklyCellEditing;
  const isCustom = (report?.mode || report?.week?.mode || state.weeklyMode) === 'custom';

  for (const card of workedCards) {
    const meta = metaById[card.pacaTaskId] || {};
    const statusLabel = card.status || meta.status || null;
    const expanded = !!state.weeklyExpandedCards[card.pacaTaskId];
    const cardLabel = card.cardKey || card.pacaTaskId;
    const isManual = !!(card.isManual || meta.isManual || card.source === 'manual'
      || /^MANUAL-\d+$/i.test(String(card.pacaTaskId || '')));
    const isActiveSticky = !!(card.activeSticky || meta.activeSticky);
    const manualBadge = isManual
      ? '<span class="weekly-manual-badge" title="Local manual task — not a Paca card">Manual</span>'
      : '';
    const activeMark = isActiveSticky
      ? '<span class="weekly-active-sticky" title="Currently attributing activity">● Active</span>'
      : '';
    let cardActions = '';
    if (isManual && !isCustom) {
      const inactive = /archived|deleted/i.test(String(statusLabel || card.status || card.manualStatus || ''));
      cardActions = `<span class="weekly-card-actions">
        ${!inactive ? `<button type="button" class="btn" data-manual-activate="${escapeHtml(card.pacaTaskId)}"
          ${isActiveSticky ? 'disabled' : ''}>${isActiveSticky ? 'Tracking' : 'Activate'}</button>` : ''}
        ${!inactive ? `<button type="button" class="btn weekly-manual-delete" data-manual-delete="${escapeHtml(card.pacaTaskId)}"
          data-manual-title="${escapeHtml(card.title || meta.title || cardLabel)}"
          title="Delete manual task (keeps historical time)">Delete</button>` : ''}
      </span>`;
    }

    const cardForHours = {
      ...card,
      dailyCategorySeconds: card.dailyCategorySeconds || meta.dailyCategorySeconds,
      editedDailyCategoryHours: card.editedDailyCategoryHours || meta.editedDailyCategoryHours,
    };
    const cardTotalHours = cardWeekTotalHours(cardForHours, dayList);
    const cardTotalLabel = `${hoursDisplay(cardTotalHours)} hrs`;
    const cardTitle = card.title || meta.title || '';

    rows.push(`
      <tr class="weekly-card-head-row${expanded ? ' is-expanded' : ' is-collapsed'}" data-paca-task-id="${escapeHtml(card.pacaTaskId)}">
        <th scope="rowgroup" class="weekly-card-head-cell">
          <button type="button"
            class="weekly-expand-btn"
            data-weekly-expand="${escapeHtml(card.pacaTaskId)}"
            aria-expanded="${expanded ? 'true' : 'false'}"
            aria-controls="weekly-cats-${escapeHtml(card.pacaTaskId)}"
            title="${expanded ? 'Collapse categories' : 'Expand categories'}">
            <span class="weekly-expand-chevron" aria-hidden="true">${expanded ? '▼' : '▶'}</span>
            <span class="sr-only">${expanded ? 'Collapse' : 'Expand'} ${escapeHtml(cardLabel)}</span>
          </button>
          <strong>${escapeHtml(cardLabel)}</strong>
          <span class="weekly-card-sep" aria-hidden="true"> – </span>
          <span class="weekly-card-title">${escapeHtml(cardTitle)}</span>
          <span class="weekly-card-sep" aria-hidden="true"> – </span>
          <span class="weekly-card-total-hours" title="Total hours across all phases this week"
            data-card-week-total="${escapeHtml(card.pacaTaskId)}"
            aria-label="Total ${escapeHtml(cardTotalLabel)} for ${escapeHtml(cardLabel)}">${escapeHtml(cardTotalLabel)}</span>
          ${manualBadge}
          ${activeMark}
          ${cardActions}
        </th>
        ${dayList.map(() => '<td class="weekly-card-head-pad"></td>').join('')}
        <td class="weekly-card-head-pad"></td>
        <td class="weekly-sp-cell">
          ${isManual
    ? '<span class="muted tiny">No Paca story points</span>'
    : storyPointsEditorHtml(card.pacaTaskId, card.storyPoints ?? meta.storyPoints, {
      alwaysOpen: meta.needsAttention || card.storyPoints == null || card.needsAttentionOnly,
    })}
        </td>
      </tr>
    `);

    for (const k of WEEKLY_CAT_KEYS) {
      const weekTotal = weekTotalFromDailies(card, k, dayList);
      const weekDisplay = hoursDisplay(weekTotal);
      if (!state.weeklyEdits[card.pacaTaskId]) state.weeklyEdits[card.pacaTaskId] = emptyWeeklyCatHours();
      state.weeklyEdits[card.pacaTaskId][k] = weekTotal;

      const dayCells = dayList.map((localDate) => {
        const hours = effectiveDailyHours(
          { ...card, dailyCategorySeconds: card.dailyCategorySeconds || meta.dailyCategorySeconds },
          localDate,
          k,
        );
        const isEditing = editing
          && editing.taskId === card.pacaTaskId
          && editing.localDate === localDate
          && editing.category === k;
        const pendingKey = pendingCellKey(card.pacaTaskId, localDate, k);
        const pendingVal = state.weeklyPendingCells[pendingKey];
        const displayText = hours == null ? '—' : hoursDisplay(hours);
        const aria = `${WEEKLY_CAT_LABELS[k] || k} on ${localDate} for ${cardLabel}`;

        if (isCustom) {
          return `<td class="weekly-day-cell" data-local-date="${escapeHtml(localDate)}">${escapeHtml(displayText)}</td>`;
        }
        if (isEditing) {
          const cardForHours = {
            ...card,
            dailyCategorySeconds: card.dailyCategorySeconds || meta.dailyCategorySeconds,
          };
          const committed = committedDailyHours(cardForHours, localDate, k);
          const val = pendingVal != null
            ? pendingVal
            : dailyHoursInputValue(committed);
          const checked = parseWeeklyHoursInput(val === '' ? '0' : val);
          const invalidCls = checked.ok || val === '' ? '' : ' invalid';
          const isSaving = !!(
            state.weeklyDailySaving
            && state.weeklyDailySavingCell?.taskId === card.pacaTaskId
            && state.weeklyDailySavingCell?.localDate === localDate
            && state.weeklyDailySavingCell?.category === k
          );
          const dirty = dailyCellIsDirty(cardForHours, localDate, k);
          const saveDisabled = isSaving || !dirty || (!checked.ok && val !== '');
          const saveLabel = isSaving ? 'Saving…' : 'Save';
          return `<td class="weekly-day-cell is-editing" data-local-date="${escapeHtml(localDate)}">
            <div class="weekly-day-edit" role="group" aria-label="Edit ${escapeHtml(aria)}">
              <input type="number" min="0" max="24" step="0.01" inputmode="decimal"
                class="weekly-day-input${invalidCls}"
                data-day-hours-input="1"
                data-hours-task="${escapeHtml(card.pacaTaskId)}"
                data-hours-cat="${escapeHtml(k)}"
                data-local-date="${escapeHtml(localDate)}"
                value="${escapeHtml(val)}"
                ${isSaving ? 'disabled' : ''}
                aria-label="${escapeHtml(aria)}" />
              <button type="button" class="btn tiny weekly-day-save" data-day-hours-save="1"
                data-hours-task="${escapeHtml(card.pacaTaskId)}"
                data-hours-cat="${escapeHtml(k)}"
                data-local-date="${escapeHtml(localDate)}"
                ${saveDisabled ? 'disabled' : ''}
                aria-busy="${isSaving ? 'true' : 'false'}">${saveLabel}</button>
              <button type="button" class="btn tiny weekly-day-cancel" data-day-hours-cancel="1"
                data-hours-task="${escapeHtml(card.pacaTaskId)}"
                data-hours-cat="${escapeHtml(k)}"
                data-local-date="${escapeHtml(localDate)}"
                ${isSaving ? 'disabled' : ''}>Cancel</button>
            </div>
          </td>`;
        }
        return `<td class="weekly-day-cell" data-local-date="${escapeHtml(localDate)}">
          <button type="button" class="weekly-day-value"
            data-day-hours-edit="1"
            data-hours-task="${escapeHtml(card.pacaTaskId)}"
            data-hours-cat="${escapeHtml(k)}"
            data-local-date="${escapeHtml(localDate)}"
            aria-label="Edit ${escapeHtml(aria)} (currently ${escapeHtml(displayText)})"
            title="Click to edit hours">${escapeHtml(displayText)}</button>
        </td>`;
      }).join('');

      rows.push(`
        <tr class="weekly-cat-row${expanded ? '' : ' is-collapsed-row'}"
          id="${k === WEEKLY_CAT_KEYS[0] ? `weekly-cats-${escapeHtml(card.pacaTaskId)}` : ''}"
          data-paca-task-id="${escapeHtml(card.pacaTaskId)}"
          data-hours-cat-row="${escapeHtml(k)}"
          ${expanded ? '' : 'hidden'}>
          <th scope="row" class="weekly-cat-label-cell">${escapeHtml(WEEKLY_CAT_LABELS[k] || k)}</th>
          ${dayCells}
          <td class="weekly-week-total-cell">
            <span class="weekly-week-total-value"
              data-hours-task="${escapeHtml(card.pacaTaskId)}"
              data-hours-cat="${escapeHtml(k)}"
              aria-label="${escapeHtml(WEEKLY_CAT_LABELS[k] || k)} week total for ${escapeHtml(cardLabel)}">${escapeHtml(weekDisplay)}</span>
            <input type="hidden"
              data-hours-task="${escapeHtml(card.pacaTaskId)}"
              data-hours-cat="${escapeHtml(k)}"
              value="${escapeHtml(weekDisplay)}" />
          </td>
          <td class="weekly-sp-spacer"></td>
        </tr>
      `);
    }
  }

  body.innerHTML = rows.join('');
  // Keep legacy body in sync for any leftover listeners (hidden)
  if (legacyBody) {
    legacyBody.innerHTML = workedCards.map((card) => {
      const edits = state.weeklyEdits[card.pacaTaskId] || emptyWeeklyCatHours();
      return WEEKLY_CAT_KEYS.map((k) => {
        const checked = parseWeeklyHoursInput(edits[k]);
        const display = checked.ok ? hoursDisplay(checked.hours) : String(edits[k] ?? '');
        return `<input type="hidden" data-hours-task="${escapeHtml(card.pacaTaskId)}" data-hours-cat="${escapeHtml(k)}" value="${escapeHtml(display)}" />`;
      }).join('');
    }).join('');
  }

  // Restore focus to open day editor
  if (editing) {
    const inp = body.querySelector(
      `input[data-day-hours-input][data-hours-task="${CSS.escape(editing.taskId)}"][data-local-date="${CSS.escape(editing.localDate)}"][data-hours-cat="${CSS.escape(editing.category)}"]`,
    );
    if (inp) {
      inp.focus();
      inp.select?.();
    }
  }
}

function renderWeeklyReview(report) {
  const list = document.getElementById('weekly-review-list');
  const empty = document.getElementById('weekly-review-empty');
  if (!list || !empty) return;
  const parts = report?.review?.parts || [];
  const total = report?.review?.totalSeconds || 0;
  if (!parts.length && total <= 0) {
    empty.hidden = false;
    empty.textContent = 'No review-required time for this week.';
    list.innerHTML = '';
    return;
  }
  empty.hidden = true;
  const labels = {
    ambiguous: 'Ambiguous (multiple cards overlapping)',
    unassigned: 'Unassigned (no sticky attribution)',
    uncertain_needs_review: 'Uncertain classification',
    no_allocatable_cards: 'Eligible time with no allocatable cards',
    eligible_without_category: 'Eligible time without category split',
    story_points_missing: 'Missing story points',
    status_change_uncertain: 'Status changed between polls (exact time unknown)',
  };
  list.innerHTML = `
    <div class="row"><strong>Review total</strong><span>${hoursFromSeconds(total)} h</span></div>
    ${parts.map((p) => `
      <div class="row">
        <span>${escapeHtml(labels[p.reason] || p.reason || 'Review')}</span>
        <span>${hoursFromSeconds(p.seconds)} h</span>
      </div>
    `).join('')}
    <p class="muted tiny" style="margin:0.5rem 0 0">This time is not silently assigned to any Paca card.</p>
  `;
}

function refreshWeeklyDerivedUi() {
  const data = state.weeklyReport;
  if (!data) return;
  updateWeeklyChrome(data);
  renderWeeklyStatusBadge(data);
  renderWeeklyWarn(data);
  renderWeeklyCategorySummary(data);
  renderWeeklyNeedsReview(data);
  renderWeeklyAllocation(data);
  renderWeeklyReview(data);
}

function applyWeeklyRangeLabels(data, fallbackFrom, fallbackTo) {
  const isCustom = (data?.mode || data?.week?.mode || state.weeklyMode) === 'custom';
  // Prefer explicit From/To when provided (custom Apply), so stale week fields cannot override.
  const ws = (isCustom && fallbackFrom)
    ? fallbackFrom
    : (data?.week?.weekStartLocal || fallbackFrom || '');
  const we = (isCustom && fallbackTo)
    ? fallbackTo
    : (data?.week?.weekEndLocal || fallbackTo || '');
  const rangeEl = document.getElementById('weekly-range-label');
  const isoEl = document.getElementById('weekly-range-iso');
  const submittedEl = document.getElementById('weekly-submitted-at');
  const boundsEl = document.getElementById('weekly-bounds-note');
  if (rangeEl) {
    rangeEl.textContent = formatFriendlyDateRange(ws, we, { currentWeek: !isCustom });
  }
  if (isoEl) isoEl.textContent = ws && we ? `${ws} → ${we}` : '';
  if (submittedEl) {
    const at = data?.persistence?.submittedAt;
    if (at && !isCustom) {
      submittedEl.hidden = false;
      submittedEl.textContent = `Submitted locally · ${formatLocalSubmittedAt(at)}`;
    } else {
      submittedEl.hidden = true;
      submittedEl.textContent = '';
    }
  }
  if (boundsEl) {
    const bits = [];
    if (isCustom) {
      bits.push('Custom range mode — not snapped to a calendar week.');
    }
    if (data?.limitations?.historicalPacaStatusMissing) {
      bits.push('In Progress history uses sticky attribution only (status timeline not stored yet).');
    }
    boundsEl.textContent = bits.join(' ');
  }
}

async function loadWeeklyReport(weekStart) {
  const start = weekStart || state.weeklyWeekStart || mondayLocalFromDate(new Date());
  state.weeklyMode = 'weekly';
  state.weeklyCustomFrom = null;
  state.weeklyCustomTo = null;
  state.weeklyWeekStart = start;
  state.weeklyLoading = true;
  // Drop prior-week rows immediately so zero-hour / other-week cards never linger.
  state.weeklyReport = null;
  clearWeeklyAllocationTable('Loading weekly report…');
  setWeeklyMsg('Loading weekly report…');
  setWeeklyWarn('');
  closeWeeklyDatePopover();
  try {
    const res = await fetch(`/api/paca/weekly-report?weekStart=${encodeURIComponent(start)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || `HTTP ${res.status}`);
    }
    state.weeklyReport = data;
    initWeeklyEditsFromReport(data);
    const ws = data.week?.weekStartLocal || start;
    const we = data.week?.weekEndLocal || '';
    applyWeeklyRangeLabels(data, ws, we);
    refreshWeeklyDerivedUi();
    setWeeklyMsg(data.empty ? 'No measured active time in this week.' : '');
    setWeeklySubmitMsg(
      data.persistence?.status === 'submitted'
        ? 'This week has a local submission. Edit hours and Submit again to replace (you will be asked to confirm). Nothing is sent to Paca.'
        : data.persistence?.status === 'draft'
          ? 'Draft daily hours are saved locally. Submit to finalize this week’s report. Nothing is sent to Paca.'
          : 'Daily Save stores a local draft. Submit finalizes the week locally. Nothing is sent to Paca.',
    );
  } catch (err) {
    state.weeklyReport = null;
    state.weeklyEdits = {};
    clearWeeklyAllocationTable('Could not load weekly report.');
    setWeeklyMsg(`Could not load weekly report: ${err.message || err}`, true);
    applyWeeklyRangeLabels(null, start, '');
  } finally {
    state.weeklyLoading = false;
  }
}

async function loadCustomRangeReport(fromLocal, toLocal) {
  state.weeklyLoading = true;
  state.weeklyReport = null;
  clearWeeklyAllocationTable('Loading custom range…');
  setWeeklyMsg('Loading custom range…');
  setWeeklyWarn('');
  try {
    const qs = new URLSearchParams({ from: fromLocal, to: toLocal });
    const res = await fetch(`/api/paca/weekly-report?${qs}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || `HTTP ${res.status}`);
    }
    state.weeklyMode = 'custom';
    state.weeklyCustomFrom = fromLocal;
    state.weeklyCustomTo = toLocal;
    state.weeklyReport = data;
    initWeeklyEditsFromReport(data);
    applyWeeklyRangeLabels(data, fromLocal, toLocal);
    refreshWeeklyDerivedUi();
    setWeeklyMsg(`Custom range ${fromLocal} → ${toLocal}.`);
    setWeeklySubmitMsg('Custom ranges are read-only previews. Use Weekly mode to submit a Monday–Sunday report locally.');
    closeWeeklyDatePopover();
  } catch (err) {
    setWeeklyMsg(`Could not load custom range: ${err.message || err}`, true);
    const errEl = document.getElementById('weekly-date-error');
    if (errEl) {
      errEl.hidden = false;
      errEl.textContent = String(err.message || err);
    }
  } finally {
    state.weeklyLoading = false;
  }
}

function openWeeklyDatePopover() {
  const pop = document.getElementById('weekly-date-popover');
  const btn = document.getElementById('btn-weekly-calendar');
  const fromInput = document.getElementById('weekly-from-date');
  const toInput = document.getElementById('weekly-to-date');
  const errEl = document.getElementById('weekly-date-error');
  if (!pop) return;
  const ws = state.weeklyCustomFrom || state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart || mondayLocalFromDate(new Date());
  const we = state.weeklyCustomTo || state.weeklyReport?.week?.weekEndLocal || ws;
  if (fromInput) fromInput.value = ws;
  if (toInput) toInput.value = we;
  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
  pop.classList.remove('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'true');
}

function closeWeeklyDatePopover() {
  const pop = document.getElementById('weekly-date-popover');
  const btn = document.getElementById('btn-weekly-calendar');
  pop?.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function applyWeeklyDatePopover() {
  const fromInput = document.getElementById('weekly-from-date');
  const toInput = document.getElementById('weekly-to-date');
  const errEl = document.getElementById('weekly-date-error');
  const from = fromInput?.value;
  const to = toInput?.value;
  if (!from || !to) {
    if (errEl) { errEl.hidden = false; errEl.textContent = 'Choose both From and To dates.'; }
    return;
  }
  if (to < from) {
    if (errEl) { errEl.hidden = false; errEl.textContent = 'End date must be on or after the start date.'; }
    return;
  }
  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
  loadCustomRangeReport(from, to).catch(console.error);
}

async function submitWeeklyReportLocal(replace = false) {
  if (state.weeklySubmitting) return;
  const report = state.weeklyReport;
  if ((report?.mode || report?.week?.mode || state.weeklyMode) === 'custom') {
    setWeeklyMsg('Cannot submit a custom range. Return to Weekly mode first.', true);
    return;
  }
  const weekStart = report?.week?.weekStartLocal || state.weeklyWeekStart;
  if (!weekStart) {
    setWeeklyMsg('No week selected.', true);
    return;
  }
  const { invalid } = collectWeeklyEditedTotals();
  if (invalid.length) {
    setWeeklyMsg(`Cannot submit: ${invalid.length} invalid hour value(s). Use non-negative numbers only.`, true);
    setWeeklySubmitMsg('Fix invalid hours before submitting.', true);
    refreshWeeklyDerivedUi();
    return;
  }
  const cards = (report?.editableCards || []).map((card) => ({
    pacaTaskId: card.pacaTaskId,
    cardKey: card.cardKey || null,
    title: card.title || null,
    storyPoints: card.storyPoints ?? null,
    categories: { ...(state.weeklyEdits[card.pacaTaskId] || emptyWeeklyCatHours()) },
    editedDailyCategoryHours: state.weeklyDailyEdits[card.pacaTaskId]
      || card.editedDailyCategoryHours
      || {},
  }));
  if (!cards.length) {
    setWeeklyMsg('Nothing to submit — no allocatable cards with editable hours.', true);
    return;
  }
  if (!replace && report?.persistence?.status === 'submitted') {
    const when = report.persistence.submittedAt || 'previously';
    const ok = window.confirm(
      `A local submission already exists for week ${weekStart} (saved ${when}).\n\nReplace it with your current edits?\n\nNothing will be sent to Paca.`,
    );
    if (!ok) {
      setWeeklyMsg('Submit cancelled — existing local report kept.');
      return;
    }
    replace = true;
  }

  state.weeklySubmitting = true;
  setWeeklyMsg(replace ? 'Replacing local submission…' : 'Saving local submission…');
  setWeeklySubmitMsg('Saving to Tracker SQLite…');
  try {
    const res = await fetch('/api/paca/weekly-report/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        weekStartLocal: weekStart,
        cards,
        replace,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.error === 'already_submitted') {
      const ok = window.confirm(
        `${data.message || 'A local submission already exists for this week.'}\n\nReplace it? Nothing will be sent to Paca.`,
      );
      if (ok) {
        state.weeklySubmitting = false;
        await submitWeeklyReportLocal(true);
        return;
      }
      setWeeklyMsg('Submit cancelled — existing local report kept.');
      setWeeklySubmitMsg('Existing local submission unchanged.', true);
      return;
    }
    if (!res.ok) {
      const detail = data.errors?.length
        ? ` (${data.errors.map((e) => `${e.category || ''}:${e.reason || ''}`).join(', ')})`
        : '';
      throw new Error((data.message || data.error || 'submit_failed') + detail);
    }
    setWeeklySubmitMsg(data.message || 'Local weekly report saved. Nothing was sent to Paca.');
    setWeeklyMsg(`Submitted locally for ${weekStart}. Reloading…`);
    await loadWeeklyReport(weekStart);
  } catch (err) {
    setWeeklyMsg(`Submit failed: ${err.message || err}`, true);
    setWeeklySubmitMsg(`Save failed: ${err.message || err}`, true);
  } finally {
    state.weeklySubmitting = false;
  }
}

async function saveWeeklyStoryPoints(pacaTaskId) {
  const card = (state.weeklyReport?.cards || []).find((c) => c.pacaTaskId === pacaTaskId)
    || (state.weeklyReport?.editableCards || []).find((c) => c.pacaTaskId === pacaTaskId);
  setWeeklyMsg('Saving story points…');
  const ok = await saveLocalStoryPoints(pacaTaskId, {
    cardKey: card?.cardKey || null,
    title: card?.title || null,
    reloadWeekly: true,
  });
  if (ok) {
    setWeeklyMsg(`Saved story points for ${card?.cardKey || pacaTaskId}. Weekly allocation refreshed.`);
  } else {
    const errEl = document.querySelector(`[data-sp-error="${CSS.escape(String(pacaTaskId))}"]`);
    setWeeklyMsg(errEl?.textContent || 'Story points not saved.', true);
  }
}

function switchView(name) {
  document.body.classList.toggle('view-weekly', name === 'weekly');
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.view === name);
  });
  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${name}`);
  });
  document.getElementById('view-title').textContent = VIEW_TITLES[name] || name;
  // Charts in hidden tabs need resize after show
  requestAnimationFrame(() => {
    Object.values(state.charts).forEach((c) => c.resize());
  });
  if (name === 'weekly') {
    if (state.weeklyMode === 'custom' && state.weeklyCustomFrom && state.weeklyCustomTo) {
      loadCustomRangeReport(state.weeklyCustomFrom, state.weeklyCustomTo).catch(console.error);
    } else {
      if (!state.weeklyWeekStart) state.weeklyWeekStart = mondayLocalFromDate(new Date());
      loadWeeklyReport(state.weeklyWeekStart).catch(console.error);
    }
  } else {
    closeWeeklyDatePopover();
  }
  if (name === 'reports') {
    loadCardWiseReport().catch(console.error);
  }
}

// Wire UI
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

document.getElementById('btn-weekly-prev')?.addEventListener('click', () => {
  if (state.weeklyMode === 'custom') return;
  state.weeklyWeekStart = shiftWeekStart(state.weeklyWeekStart || mondayLocalFromDate(new Date()), -1);
  loadWeeklyReport(state.weeklyWeekStart).catch(console.error);
});
document.getElementById('btn-weekly-next')?.addEventListener('click', () => {
  if (state.weeklyMode === 'custom') return;
  state.weeklyWeekStart = shiftWeekStart(state.weeklyWeekStart || mondayLocalFromDate(new Date()), 1);
  loadWeeklyReport(state.weeklyWeekStart).catch(console.error);
});
document.getElementById('btn-weekly-refresh')?.addEventListener('click', () => {
  if (state.weeklyMode === 'custom' && state.weeklyCustomFrom && state.weeklyCustomTo) {
    loadCustomRangeReport(state.weeklyCustomFrom, state.weeklyCustomTo).catch(console.error);
  } else {
    loadWeeklyReport(state.weeklyWeekStart || mondayLocalFromDate(new Date())).catch(console.error);
  }
});
document.getElementById('btn-weekly-status-sync')?.addEventListener('click', () => {
  syncStatusesThenReloadWeekly().catch(console.error);
});
document.getElementById('btn-weekly-calendar')?.addEventListener('click', () => {
  const pop = document.getElementById('weekly-date-popover');
  if (pop && !pop.classList.contains('hidden')) closeWeeklyDatePopover();
  else openWeeklyDatePopover();
});
document.getElementById('btn-weekly-date-cancel')?.addEventListener('click', () => closeWeeklyDatePopover());
document.getElementById('btn-weekly-date-apply')?.addEventListener('click', () => applyWeeklyDatePopover());
document.getElementById('btn-weekly-mode')?.addEventListener('click', () => {
  const start = state.weeklyWeekStart || mondayLocalFromDate(new Date());
  loadWeeklyReport(start).catch(console.error);
});
document.getElementById('btn-weekly-submit')?.addEventListener('click', () => {
  submitWeeklyReportLocal(false).catch(console.error);
});
function wireStoryPointsClicks(root, { reloadWeekly = false, reloadPaca = false } = {}) {
  if (!root) return;
  root.addEventListener('click', (ev) => {
    const editBtn = ev.target.closest('[data-sp-edit]');
    if (editBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const id = editBtn.getAttribute('data-sp-edit');
      document.querySelector(`[data-sp-form="${CSS.escape(id)}"]`)?.classList.remove('hidden');
      editBtn.classList.add('hidden');
      document.querySelector(`input[data-sp-input="${CSS.escape(id)}"]`)?.focus();
      return;
    }
    const cancelBtn = ev.target.closest('[data-sp-cancel]');
    if (cancelBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const id = cancelBtn.getAttribute('data-sp-cancel');
      document.querySelector(`[data-sp-form="${CSS.escape(id)}"]`)?.classList.add('hidden');
      document.querySelector(`[data-sp-edit="${CSS.escape(id)}"]`)?.classList.remove('hidden');
      setStoryPointsError(id, '');
      return;
    }
    const saveBtn = ev.target.closest('[data-sp-save]');
    if (!saveBtn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const id = saveBtn.getAttribute('data-sp-save');
    if (!id) return;
    if (reloadWeekly) {
      saveWeeklyStoryPoints(id).catch(console.error);
      return;
    }
    const task = (state.pacaTasks || []).find((t) => t.pacaTaskId === id);
    saveLocalStoryPoints(id, {
      cardKey: task?.cardKey || null,
      title: task?.title || null,
      reloadPaca,
    }).then((ok) => {
      if (ok) setPacaMsg(`Saved story points for ${task?.cardKey || id} (local only).`);
    }).catch(console.error);
  });
}
wireStoryPointsClicks(document.getElementById('weekly-day-body'), { reloadWeekly: true });
wireStoryPointsClicks(document.getElementById('weekly-alloc-body'), { reloadWeekly: true });
wireStoryPointsClicks(document.getElementById('paca-task-list'), { reloadPaca: true });

function captureOpenDailyEditorPending() {
  const editing = state.weeklyCellEditing;
  if (!editing) return;
  const prevInput = document.querySelector(
    `input[data-day-hours-input][data-hours-task="${CSS.escape(editing.taskId)}"][data-local-date="${CSS.escape(editing.localDate)}"][data-hours-cat="${CSS.escape(editing.category)}"]`,
  );
  if (prevInput) {
    state.weeklyPendingCells[pendingCellKey(editing.taskId, editing.localDate, editing.category)] = prevInput.value;
  }
}

function toggleWeeklyCardExpand(taskId) {
  if (!taskId) return;
  captureOpenDailyEditorPending();
  const next = { ...(state.weeklyExpandedCards || {}) };
  if (next[taskId]) delete next[taskId];
  else next[taskId] = true;
  state.weeklyExpandedCards = next;
  const weekStart = state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart;
  persistWeeklyExpandedCards(weekStart);
  if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);
}

async function saveWeeklyDailyCell(taskId, localDate, category) {
  if (state.weeklyDailySaving) {
    setWeeklyMsg('A daily save is already in progress…');
    return;
  }
  const key = pendingCellKey(taskId, localDate, category);
  const liveInput = document.querySelector(
    `input[data-day-hours-input][data-hours-task="${CSS.escape(String(taskId))}"][data-local-date="${CSS.escape(String(localDate))}"][data-hours-cat="${CSS.escape(String(category))}"]`,
  );
  if (liveInput) {
    state.weeklyPendingCells[key] = liveInput.value;
  }
  const raw = state.weeklyPendingCells[key];
  const value = raw == null || String(raw).trim() === '' ? '0' : String(raw).trim();
  const checked = parseWeeklyHoursInput(value);
  if (!checked.ok) {
    setWeeklyMsg('Invalid hours: use a non-negative number (e.g. 0.25, 1.5).', true);
    liveInput?.classList.add('invalid');
    return;
  }
  if (checked.hours > 24) {
    setWeeklyMsg('Invalid hours: a single day/category cannot exceed 24 hours.', true);
    liveInput?.classList.add('invalid');
    return;
  }
  const report = state.weeklyReport;
  if ((report?.mode || report?.week?.mode || state.weeklyMode) === 'custom') {
    setWeeklyMsg('Cannot edit daily hours in custom range mode.', true);
    return;
  }
  const weekStart = report?.week?.weekStartLocal || state.weeklyWeekStart;
  if (!weekStart) {
    setWeeklyMsg('Cannot save daily hours: no week is selected.', true);
    return;
  }
  const card = (report?.editableCards || []).find((c) => c.pacaTaskId === taskId)
    || (report?.cards || []).find((c) => c.pacaTaskId === taskId);
  if (card && !dailyCellIsDirty(card, localDate, category)) {
    setWeeklyMsg('No changes to save for this cell.');
    if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);
    return;
  }

  state.weeklyDailySaving = true;
  state.weeklyDailySavingCell = { taskId, localDate, category };
  state.weeklyCellEditing = { taskId, localDate, category };
  setWeeklyMsg('Saving daily hours (local draft)…');
  if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);

  try {
    const res = await fetch('/api/paca/weekly-report/daily-edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        weekStartLocal: weekStart,
        pacaTaskId: taskId,
        localDate,
        category,
        hours: checked.hours,
        cardKey: card?.cardKey || null,
        title: card?.title || null,
        storyPoints: card?.storyPoints ?? null,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.message || data.error || `HTTP ${res.status}`;
      if (res.status === 404 || data.error === 'not_found') {
        throw new Error(
          'Daily save endpoint unavailable (server may need a restart). Nothing was saved.',
        );
      }
      throw new Error(detail);
    }
    if (!data.ok) {
      throw new Error(data.message || data.error || 'daily_edit_failed');
    }

    // Replace this card's daily map with the server authority (avoids double-count / stale merges)
    state.weeklyDailyEdits[taskId] = JSON.parse(JSON.stringify(data.editedDailyCategoryHours || {}));
    if (data.editedCategoryHours) {
      if (!state.weeklyEdits[taskId]) state.weeklyEdits[taskId] = emptyWeeklyCatHours();
      Object.assign(state.weeklyEdits[taskId], data.editedCategoryHours);
    }
    if (card) {
      card.editedDailyCategoryHours = state.weeklyDailyEdits[taskId];
      card.editedCategoryHours = {
        ...(card.editedCategoryHours || emptyWeeklyCatHours()),
        ...(data.editedCategoryHours || {}),
      };
    }
    if (report?.persistence) {
      if (report.persistence.status !== 'submitted') {
        report.persistence.status = data.status || 'draft';
        report.persistence.hasDraft = report.persistence.status === 'draft';
      }
    }
    delete state.weeklyPendingCells[key];
    state.weeklyCellEditing = null;
    state.weeklyDailySaving = false;
    state.weeklyDailySavingCell = null;
    refreshWeeklyDerivedUi();
    const weekTotal = Number.isFinite(Number(data.weekTotalHours))
      ? Number(data.weekTotalHours)
      : (state.weeklyEdits[taskId]?.[category] ?? checked.hours);
    setWeeklyMsg(
      `Saved ${WEEKLY_CAT_LABELS[category] || category} on ${localDate}: ${hoursDisplay(checked.hours)} h (week total ${hoursDisplay(weekTotal)} h). Draft only — not submitted to Paca.`,
    );
    setWeeklySubmitMsg('Draft daily hours saved locally. Submit to finalize. Nothing is sent to Paca.');
  } catch (err) {
    // Keep editor open with the attempted value so the user can retry.
    state.weeklyCellEditing = { taskId, localDate, category };
    state.weeklyPendingCells[key] = value;
    state.weeklyDailySaving = false;
    state.weeklyDailySavingCell = null;
    if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);
    setWeeklyMsg(`Daily save failed: ${err.message || err}`, true);
  } finally {
    state.weeklyDailySaving = false;
    state.weeklyDailySavingCell = null;
  }
}

function cancelWeeklyDailyCell(taskId, localDate, category) {
  const key = pendingCellKey(taskId, localDate, category);
  delete state.weeklyPendingCells[key];
  state.weeklyCellEditing = null;
  if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);
  setWeeklyMsg('');
}

function setWeeklyManualMsg(text, isError = false) {
  const el = document.getElementById('weekly-manual-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('bad', !!isError);
}

function openWeeklyManualForm() {
  const form = document.getElementById('weekly-manual-form');
  if (!form) return;
  form.hidden = false;
  form.classList.remove('hidden');
  const title = document.getElementById('weekly-manual-title');
  const desc = document.getElementById('weekly-manual-desc');
  if (title) title.value = '';
  if (desc) desc.value = '';
  setWeeklyManualMsg('');
  title?.focus();
}

function closeWeeklyManualForm() {
  const form = document.getElementById('weekly-manual-form');
  if (!form) return;
  form.hidden = true;
  form.classList.add('hidden');
}

async function createWeeklyManualTask() {
  const titleEl = document.getElementById('weekly-manual-title');
  const descEl = document.getElementById('weekly-manual-desc');
  const saveBtn = document.getElementById('btn-weekly-manual-save');
  const title = String(titleEl?.value || '').trim();
  if (!title) {
    setWeeklyManualMsg('Title is required.', true);
    titleEl?.focus();
    return;
  }
  if (saveBtn?.disabled) return;
  if (saveBtn) saveBtn.disabled = true;
  setWeeklyManualMsg('Creating manual task…');
  try {
    const res = await fetch('/api/manual-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        description: String(descEl?.value || '').trim() || null,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 404 || data.error === 'not_found') {
        throw new Error(
          'Manual-task API not available (server may need a restart). Nothing was created.',
        );
      }
      throw new Error(data.message || data.error || `create_failed (HTTP ${res.status})`);
    }
    if (!data.ok && !data.task?.id) {
      throw new Error(data.message || data.error || 'create_failed');
    }
    closeWeeklyManualForm();
    setWeeklyManualMsg(`Created ${data.task?.id || 'manual task'} (local only).`);
    setWeeklyMsg(`Manual task ${data.task?.id} created. Activate it to start attributing activity. Nothing sent to Paca.`);
    const weekStart = state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart;
    if (state.weeklyMode === 'custom' && state.weeklyCustomFrom && state.weeklyCustomTo) {
      await loadCustomRangeReport(state.weeklyCustomFrom, state.weeklyCustomTo);
    } else {
      await loadWeeklyReport(weekStart || mondayLocalFromDate(new Date()));
    }
  } catch (err) {
    setWeeklyManualMsg(`Could not create task: ${err.message || err}`, true);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function activateWeeklyManualTask(taskId) {
  if (!taskId || state.weeklyDailySaving) return;
  setWeeklyManualMsg(`Activating ${taskId}…`);
  try {
    const res = await fetch(`/api/manual-tasks/${encodeURIComponent(taskId)}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || 'activate_failed');
    setWeeklyManualMsg(`${taskId} is now active (sticky attribution).`);
    setWeeklyMsg(`Tracking activity on ${taskId}. Previous sticky closed safely. Nothing sent to Paca.`);
    const weekStart = state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart;
    await loadWeeklyReport(weekStart || mondayLocalFromDate(new Date()));
  } catch (err) {
    setWeeklyManualMsg(`Activate failed: ${err.message || err}`, true);
    setWeeklyMsg(`Could not activate ${taskId}: ${err.message || err}`, true);
  }
}

/** Drop a soft-deleted manual from in-memory weekly UI state (immediate disappearance). */
function purgeManualTaskFromWeeklyUi(taskId) {
  if (!taskId || !state.weeklyReport) return;
  const keep = (c) => c?.pacaTaskId !== taskId;
  state.weeklyReport = {
    ...state.weeklyReport,
    editableCards: (state.weeklyReport.editableCards || []).filter(keep),
    cards: (state.weeklyReport.cards || []).filter(keep),
  };
  if (state.weeklyEdits) delete state.weeklyEdits[taskId];
  if (state.weeklyExpandedCards) delete state.weeklyExpandedCards[taskId];
  if (state.weeklyCellEditing?.pacaTaskId === taskId) state.weeklyCellEditing = null;
  renderWeeklyAllocation(state.weeklyReport);
}

async function deleteWeeklyManualTask(taskId, title) {
  if (!taskId) return;
  const label = title ? `"${title}" (${taskId})` : taskId;
  const ok = window.confirm(
    `Delete manual task ${label}?\n\n`
    + 'This removes it from active tracking. Historical attribution and weekly totals are kept.\n'
    + 'Nothing is sent to Paca.',
  );
  if (!ok) {
    setWeeklyManualMsg('Delete cancelled.');
    return;
  }
  setWeeklyManualMsg(`Deleting ${taskId}…`);
  try {
    const res = await fetch(`/api/manual-tasks/${encodeURIComponent(taskId)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 404 || data.error === 'not_found') {
        throw new Error('Delete API not available (server may need a restart).');
      }
      throw new Error(data.message || data.error || 'delete_failed');
    }
    // Remove immediately so MANUAL-### / "Manual (deleted)" never flash in the list.
    purgeManualTaskFromWeeklyUi(taskId);
    setWeeklyManualMsg(`${taskId} deleted. Historical hours preserved.`);
    setWeeklyMsg(`Deleted manual task ${taskId}. Past attributed time remains. Nothing sent to Paca.`);
    const weekStart = state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart;
    if (state.weeklyMode === 'custom' && state.weeklyCustomFrom && state.weeklyCustomTo) {
      await loadCustomRangeReport(state.weeklyCustomFrom, state.weeklyCustomTo);
    } else {
      await loadWeeklyReport(weekStart || mondayLocalFromDate(new Date()));
    }
  } catch (err) {
    setWeeklyManualMsg(`Delete failed: ${err.message || err}`, true);
    setWeeklyMsg(`Could not delete ${taskId}: ${err.message || err}`, true);
  }
}

document.getElementById('btn-weekly-add-manual')?.addEventListener('click', () => {
  const form = document.getElementById('weekly-manual-form');
  if (form && !form.classList.contains('hidden') && !form.hidden) closeWeeklyManualForm();
  else openWeeklyManualForm();
});
document.getElementById('btn-weekly-manual-cancel')?.addEventListener('click', () => {
  closeWeeklyManualForm();
  setWeeklyManualMsg('');
});
document.getElementById('btn-weekly-manual-save')?.addEventListener('click', () => {
  createWeeklyManualTask().catch(console.error);
});

document.getElementById('weekly-day-body')?.addEventListener('click', (ev) => {
  const activateBtn = ev.target.closest('[data-manual-activate]');
  if (activateBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    if (activateBtn.disabled) return;
    activateWeeklyManualTask(activateBtn.getAttribute('data-manual-activate')).catch(console.error);
    return;
  }
  const deleteBtn = ev.target.closest('[data-manual-delete]');
  if (deleteBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    deleteWeeklyManualTask(
      deleteBtn.getAttribute('data-manual-delete'),
      deleteBtn.getAttribute('data-manual-title'),
    ).catch(console.error);
    return;
  }
  const expandBtn = ev.target.closest('[data-weekly-expand]');
  if (expandBtn) {
    ev.preventDefault();
    toggleWeeklyCardExpand(expandBtn.getAttribute('data-weekly-expand'));
    return;
  }
  const editBtn = ev.target.closest('[data-day-hours-edit]');
  if (editBtn) {
    ev.preventDefault();
    const taskId = editBtn.getAttribute('data-hours-task');
    const localDate = editBtn.getAttribute('data-local-date');
    const category = editBtn.getAttribute('data-hours-cat');
    if (!taskId || !localDate || !category) return;
    // Preserve any other open editor's pending value
    if (state.weeklyCellEditing) {
      const prev = state.weeklyCellEditing;
      const prevInput = document.querySelector(
        `input[data-day-hours-input][data-hours-task="${CSS.escape(prev.taskId)}"][data-local-date="${CSS.escape(prev.localDate)}"][data-hours-cat="${CSS.escape(prev.category)}"]`,
      );
      if (prevInput) {
        state.weeklyPendingCells[pendingCellKey(prev.taskId, prev.localDate, prev.category)] = prevInput.value;
      }
    }
    const card = (state.weeklyReport?.editableCards || []).find((c) => c.pacaTaskId === taskId)
      || (state.weeklyReport?.cards || []).find((c) => c.pacaTaskId === taskId);
    const cur = card ? committedDailyHours(card, localDate, category) : null;
    const key = pendingCellKey(taskId, localDate, category);
    if (state.weeklyPendingCells[key] == null) {
      state.weeklyPendingCells[key] = dailyHoursInputValue(cur);
    }
    state.weeklyCellEditing = { taskId, localDate, category };
    if (!state.weeklyExpandedCards[taskId]) {
      state.weeklyExpandedCards[taskId] = true;
      persistWeeklyExpandedCards(state.weeklyReport?.week?.weekStartLocal || state.weeklyWeekStart);
    }
    if (state.weeklyReport) renderWeeklyAllocation(state.weeklyReport);
    return;
  }
  const saveBtn = ev.target.closest('[data-day-hours-save]');
  if (saveBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    if (saveBtn.disabled || state.weeklyDailySaving) return;
    const taskId = saveBtn.getAttribute('data-hours-task');
    const localDate = saveBtn.getAttribute('data-local-date');
    const category = saveBtn.getAttribute('data-hours-cat');
    const input = document.querySelector(
      `input[data-day-hours-input][data-hours-task="${CSS.escape(String(taskId))}"][data-local-date="${CSS.escape(String(localDate))}"][data-hours-cat="${CSS.escape(String(category))}"]`,
    );
    if (input) {
      state.weeklyPendingCells[pendingCellKey(taskId, localDate, category)] = input.value;
    }
    saveWeeklyDailyCell(taskId, localDate, category).catch(console.error);
    return;
  }
  const cancelBtn = ev.target.closest('[data-day-hours-cancel]');
  if (cancelBtn) {
    ev.preventDefault();
    cancelWeeklyDailyCell(
      cancelBtn.getAttribute('data-hours-task'),
      cancelBtn.getAttribute('data-local-date'),
      cancelBtn.getAttribute('data-hours-cat'),
    );
  }
});

document.getElementById('weekly-day-body')?.addEventListener('input', (ev) => {
  const dayInput = ev.target.closest('[data-day-hours-input]');
  if (dayInput) {
    const taskId = dayInput.getAttribute('data-hours-task');
    const cat = dayInput.getAttribute('data-hours-cat');
    const localDate = dayInput.getAttribute('data-local-date');
    if (!taskId || !cat || !localDate) return;
    state.weeklyPendingCells[pendingCellKey(taskId, localDate, cat)] = dayInput.value;
    const checked = dayInput.value.trim() === ''
      ? { ok: true, hours: 0 }
      : parseWeeklyHoursInput(dayInput.value);
    const unreasonable = checked.ok && dayInput.value.trim() !== ''
      && Number(dayInput.value) > 24;
    dayInput.classList.toggle('invalid', !checked.ok || unreasonable);
    const card = (state.weeklyReport?.editableCards || []).find((c) => c.pacaTaskId === taskId)
      || (state.weeklyReport?.cards || []).find((c) => c.pacaTaskId === taskId);
    const saveBtn = dayInput.closest('.weekly-day-edit')?.querySelector('[data-day-hours-save]');
    if (saveBtn && card) {
      const dirty = dailyCellIsDirty(card, localDate, cat);
      saveBtn.disabled = state.weeklyDailySaving || !dirty || !checked.ok || unreasonable;
    }
    return;
  }
  const input = ev.target.closest('input[data-hours-task][data-hours-cat]:not([data-day-hours-input]):not([type="hidden"])');
  if (!input) return;
  const taskId = input.getAttribute('data-hours-task');
  const cat = input.getAttribute('data-hours-cat');
  if (!taskId || !cat) return;
  if (!state.weeklyEdits[taskId]) state.weeklyEdits[taskId] = emptyWeeklyCatHours();
  state.weeklyEdits[taskId][cat] = input.value;
  state.weeklyDirty = true;
  const checked = parseWeeklyHoursInput(input.value);
  input.classList.toggle('invalid', !checked.ok);
  const data = state.weeklyReport;
  if (!data) return;
  renderWeeklyStatusBadge(data);
  renderWeeklyWarn(data);
  renderWeeklyCategorySummary(data);
  renderWeeklyNeedsReview(data);
  const { invalid } = collectWeeklyEditedTotals();
  if (invalid.length) {
    setWeeklyMsg(`Invalid hours: use non-negative numbers only (${invalid.length} issue(s)).`, true);
  } else {
    setWeeklyMsg('Draft edits updated — Submit to save locally. Nothing is sent to Paca.');
  }
});

document.getElementById('weekly-day-body')?.addEventListener('keydown', (ev) => {
  const dayInput = ev.target.closest('[data-day-hours-input]');
  if (!dayInput) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    state.weeklyPendingCells[pendingCellKey(
      dayInput.getAttribute('data-hours-task'),
      dayInput.getAttribute('data-local-date'),
      dayInput.getAttribute('data-hours-cat'),
    )] = dayInput.value;
    saveWeeklyDailyCell(
      dayInput.getAttribute('data-hours-task'),
      dayInput.getAttribute('data-local-date'),
      dayInput.getAttribute('data-hours-cat'),
    ).catch(console.error);
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    cancelWeeklyDailyCell(
      dayInput.getAttribute('data-hours-task'),
      dayInput.getAttribute('data-local-date'),
      dayInput.getAttribute('data-hours-cat'),
    );
  }
});

document.querySelectorAll('.chip[data-range]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    setRangePreset(btn.dataset.range);
    if (btn.dataset.range !== 'custom') {
      await refreshAll().catch(console.error);
    }
  });
});
document.getElementById('btn-apply-custom').addEventListener('click', async () => {
  const fromDay = document.getElementById('from-date').value;
  const toDay = document.getElementById('to-date').value;
  if (!fromDay || !toDay) return;
  const fromB = istBoundsForYmd(fromDay);
  const toB = istBoundsForYmd(toDay);
  if (!fromB || !toB) return;
  state.from = fromB.from;
  state.to = toB.to;
  state.rangeKey = 'custom';
  await refreshAll().catch(console.error);
});
document.getElementById('btn-refresh').addEventListener('click', () => refreshAll().catch(console.error));
document.getElementById('btn-capture-health-refresh')?.addEventListener('click', () => {
  loadCaptureHealth().catch(console.error);
});
document.getElementById('btn-paca-refresh')?.addEventListener('click', async () => {
  setPacaMsg('Refreshing…');
  await syncPacaStatusesManual().catch(console.error);
  await loadPacaPreview().catch(console.error);
});
document.getElementById('btn-paca-status-sync')?.addEventListener('click', async () => {
  await syncPacaStatusesManual().catch(console.error);
  await loadPacaPreview().catch(console.error);
});
document.getElementById('btn-paca-clear')?.addEventListener('click', () => {
  clearActivePacaTask().catch(console.error);
});
document.getElementById('btn-paca-suggest')?.addEventListener('click', () => {
  loadPacaSuggestions().catch(console.error);
});
document.getElementById('btn-paca-unassigned')?.addEventListener('click', () => {
  showUnassignedAttribution().catch(console.error);
});

document.getElementById('btn-card-add')?.addEventListener('click', async () => {
  const cardKey = document.getElementById('card-key-input')?.value?.trim();
  const title = document.getElementById('card-title-input')?.value?.trim();
  if (!cardKey || !title) {
    setCardsMsg('Enter both Card ID and Title.', true);
    return;
  }
  const res = await fetch('/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cardKey, title }),
  }).then((r) => r.json());
  if (res.error) {
    setCardsMsg(res.error, true);
    return;
  }
  document.getElementById('card-key-input').value = '';
  document.getElementById('card-title-input').value = '';
  setCardsMsg(`Created ${res.cardKey}`);
  await loadWorkCards();
  await loadCardDetails(res.id);
});
document.getElementById('btn-card-start')?.addEventListener('click', async () => {
  const id = state.cardsTimer?.selectedCardId;
  if (!id) return;
  const res = await fetch(`/api/cards/${encodeURIComponent(id)}/start`, { method: 'POST' }).then((r) => r.json());
  if (res.error) setCardsMsg(res.error, true);
  else setCardsMsg('Timer started — card In Progress');
  await loadWorkCards();
});
document.getElementById('btn-card-pause')?.addEventListener('click', async () => {
  await fetch('/api/cards/pause', { method: 'POST' });
  setCardsMsg('Timer paused');
  await loadWorkCards();
});
document.getElementById('btn-card-resume')?.addEventListener('click', async () => {
  const res = await fetch('/api/cards/resume', { method: 'POST' }).then((r) => r.json());
  if (res.error) setCardsMsg(res.error, true);
  else setCardsMsg('Timer resumed');
  await loadWorkCards();
});
document.getElementById('btn-card-switch')?.addEventListener('click', () => {
  state.cardsSwitchArmed = !state.cardsSwitchArmed;
  setCardsMsg(state.cardsSwitchArmed
    ? 'Switch armed — click Select on another card'
    : 'Switch cancelled');
  updateCardsTimerBar(state.cardsTimer);
});
document.getElementById('btn-unassigned')?.addEventListener('click', () => {
  loadUnassignedDetails().catch(console.error);
});

function reportDayFromRange() {
  // Local calendar day of the selected range end (not raw UTC ISO slice).
  const d = new Date(state.to);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function setCardWiseMsg(text, isError = false) {
  const el = document.getElementById('card-wise-msg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? 'var(--danger, #c44)' : '';
}

const stateCardWise = {
  preset: 'today',
  fromLocal: null,
  toLocal: null,
  lastReport: null,
};

function formatHoursMinutes(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h <= 0 && m <= 0 && s > 0) return '<1m';
  if (h <= 0) return `${m}m`;
  if (m <= 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function cardWisePhaseOrder(phaseKeys) {
  const preferred = [
    'planning',
    'development',
    'debugging',
    'testing',
    'documentation',
    'research',
    'miscellaneous',
    'unclassified',
  ];
  const keys = phaseKeys && phaseKeys.length ? phaseKeys : preferred;
  return preferred.filter((k) => keys.includes(k)).concat(keys.filter((k) => !preferred.includes(k)));
}

function renderCardWiseReport(report) {
  const list = document.getElementById('card-wise-list');
  const overall = document.getElementById('card-wise-overall');
  const rangeLabel = document.getElementById('card-wise-range-label');
  if (!list || !overall) return;

  const labels = report.phaseLabels || {};
  const phaseKeys = cardWisePhaseOrder(report.phaseKeys);
  const range = report.range || {};
  if (rangeLabel) {
    rangeLabel.textContent = `Range: ${range.fromLocal || '—'} → ${range.toLocal || '—'} (${range.dayCount || 0} day(s))`;
  }

  const o = report.overall || {};
  const excl = report.excluded || {};
  overall.innerHTML = `
    <div><strong>Overall attributed:</strong> ${escapeHtml(formatHoursMinutes(o.totalSeconds))} across ${Number(o.cardCount) || 0} card(s)</div>
    <div class="muted">Excluded from cards — unassigned ${escapeHtml(formatHoursMinutes(excl.unassignedSeconds))}, ambiguous ${escapeHtml(formatHoursMinutes(excl.ambiguousSeconds))}, status-change uncertain ${escapeHtml(formatHoursMinutes(excl.statusChangeUncertainSeconds))}</div>
  `;

  list.innerHTML = '';
  const cards = report.cards || [];
  if (!cards.length) {
    list.innerHTML = '<p class="muted">No card-attributed measured time in this range.</p>';
    return;
  }

  for (const card of cards) {
    const details = document.createElement('details');
    details.className = 'card-wise-item';
    const summary = document.createElement('summary');
    summary.innerHTML = `
      <span class="card-wise-id">${escapeHtml(card.cardKey || card.pacaTaskId)}</span>
      <span class="card-wise-title">${escapeHtml(card.title || 'Untitled')}</span>
      <span class="card-wise-meta">${escapeHtml(formatHoursMinutes(card.totalSeconds))} · ${Number(card.datesWorked) || 0} date(s)</span>
    `;
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'card-wise-detail';
    const headCells = ['Date', ...phaseKeys.map((k) => labels[k] || k), 'Total']
      .map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const rows = (card.days || []).map((d) => {
      const cells = phaseKeys.map((k) => `<td>${escapeHtml(formatHoursMinutes(d.phases?.[k] || 0))}</td>`).join('');
      return `<tr><td>${escapeHtml(d.localDate)}</td>${cells}<td><strong>${escapeHtml(formatHoursMinutes(d.totalSeconds))}</strong></td></tr>`;
    }).join('');
    const totalCells = phaseKeys.map((k) => `<td><strong>${escapeHtml(formatHoursMinutes(card.phases?.[k] || 0))}</strong></td>`).join('');
    body.innerHTML = `
      <div class="table-wrap">
        <table class="card-wise-table">
          <thead><tr>${headCells}</tr></thead>
          <tbody>${rows}</tbody>
          <tfoot>
            <tr>
              <td><strong>Card total</strong></td>
              ${totalCells}
              <td><strong>${escapeHtml(formatHoursMinutes(card.totalSeconds))}</strong></td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;
    details.appendChild(body);
    list.appendChild(details);
  }
}

async function loadCardWiseReport() {
  const list = document.getElementById('card-wise-list');
  if (!list) return;
  setCardWiseMsg('Loading card-wise report…');
  const params = new URLSearchParams();
  if (stateCardWise.preset === 'custom' && stateCardWise.fromLocal && stateCardWise.toLocal) {
    params.set('from', stateCardWise.fromLocal);
    params.set('to', stateCardWise.toLocal);
  } else {
    params.set('preset', stateCardWise.preset || 'today');
  }
  try {
    const res = await fetch(`/api/reports/card-wise?${params}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    stateCardWise.lastReport = data;
    renderCardWiseReport(data);
    setCardWiseMsg(data.empty
      ? 'No attributed card time in this range.'
      : `${data.overall?.cardCount || 0} card(s) · ${formatHoursMinutes(data.overall?.totalSeconds || 0)} attributed`);
  } catch (err) {
    list.innerHTML = '';
    stateCardWise.lastReport = null;
    setCardWiseMsg(`Could not load card-wise report: ${err.message || err}`, true);
  }
}

function formatSecondsDecimalHours(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  return (s / 3600).toFixed(2);
}

function cardWiseExportStamp(report) {
  const range = report?.range || {};
  const from = range.fromLocal || 'start';
  const to = range.toLocal || 'end';
  return `${from}_to_${to}`;
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

function csvEscape(value) {
  const s = String(value ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildCardWiseCsv(report) {
  const labels = report.phaseLabels || {};
  const phaseKeys = cardWisePhaseOrder(report.phaseKeys);
  const range = report.range || {};
  const generatedAt = new Date().toISOString();
  const lines = [];
  lines.push(['Section', 'Card ID', 'Card title', 'Date', ...phaseKeys.map((k) => labels[k] || k), 'Total hours', 'Dates worked']
    .map(csvEscape).join(','));

  for (const card of report.cards || []) {
    lines.push([
      'Card summary',
      card.cardKey || card.pacaTaskId,
      card.title || '',
      '',
      ...phaseKeys.map((k) => formatSecondsDecimalHours(card.phases?.[k] || 0)),
      formatSecondsDecimalHours(card.totalSeconds),
      Number(card.datesWorked) || 0,
    ].map(csvEscape).join(','));
  }

  for (const card of report.cards || []) {
    for (const day of card.days || []) {
      lines.push([
        'Date detail',
        card.cardKey || card.pacaTaskId,
        card.title || '',
        day.localDate,
        ...phaseKeys.map((k) => formatSecondsDecimalHours(day.phases?.[k] || 0)),
        formatSecondsDecimalHours(day.totalSeconds),
        '',
      ].map(csvEscape).join(','));
    }
    lines.push([
      'Card total',
      card.cardKey || card.pacaTaskId,
      card.title || '',
      '',
      ...phaseKeys.map((k) => formatSecondsDecimalHours(card.phases?.[k] || 0)),
      formatSecondsDecimalHours(card.totalSeconds),
      '',
    ].map(csvEscape).join(','));
  }

  const overall = report.overall || {};
  lines.push([
    'Overall total',
    '',
    '',
    '',
    ...phaseKeys.map((k) => formatSecondsDecimalHours(overall.phases?.[k] || 0)),
    formatSecondsDecimalHours(overall.totalSeconds),
    Number(overall.cardCount) || 0,
  ].map(csvEscape).join(','));

  lines.push('');
  lines.push(['Meta', 'Report range', `${range.fromLocal || ''} to ${range.toLocal || ''}`].map(csvEscape).join(','));
  lines.push(['Meta', 'Generated at (UTC)', generatedAt].map(csvEscape).join(','));
  lines.push(['Meta', 'Hours are decimal hours from the Card-wise API (no recalculation)'].map(csvEscape).join(','));

  // UTF-8 BOM helps Excel detect encoding
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function buildCardWiseHtml(report) {
  const labels = report.phaseLabels || {};
  const phaseKeys = cardWisePhaseOrder(report.phaseKeys);
  const range = report.range || {};
  const overall = report.overall || {};
  const generatedAt = new Date().toISOString();
  const phaseHeaders = phaseKeys.map((k) => `<th>${escapeHtml(labels[k] || k)}</th>`).join('');

  const summaryRows = (report.cards || []).map((card) => `
    <tr>
      <td>${escapeHtml(card.cardKey || card.pacaTaskId)}</td>
      <td>${escapeHtml(card.title || '')}</td>
      <td>${escapeHtml(formatHoursMinutes(card.totalSeconds))} (${escapeHtml(formatSecondsDecimalHours(card.totalSeconds))} h)</td>
      <td>${Number(card.datesWorked) || 0}</td>
    </tr>`).join('');

  const detailBlocks = (report.cards || []).map((card) => {
    const dayRows = (card.days || []).map((day) => `
      <tr>
        <td>${escapeHtml(day.localDate)}</td>
        ${phaseKeys.map((k) => `<td>${escapeHtml(formatSecondsDecimalHours(day.phases?.[k] || 0))}</td>`).join('')}
        <td><strong>${escapeHtml(formatSecondsDecimalHours(day.totalSeconds))}</strong></td>
      </tr>`).join('');
    const totalCells = phaseKeys.map((k) => `<td><strong>${escapeHtml(formatSecondsDecimalHours(card.phases?.[k] || 0))}</strong></td>`).join('');
    return `
      <section class="card-block">
        <h2>${escapeHtml(card.cardKey || card.pacaTaskId)} — ${escapeHtml(card.title || 'Untitled')}</h2>
        <p class="meta">Grand total: ${escapeHtml(formatHoursMinutes(card.totalSeconds))} (${escapeHtml(formatSecondsDecimalHours(card.totalSeconds))} h) · ${Number(card.datesWorked) || 0} date(s)</p>
        <table>
          <thead><tr><th>Date</th>${phaseHeaders}<th>Total (h)</th></tr></thead>
          <tbody>${dayRows || '<tr><td colspan="99">No dated rows</td></tr>'}</tbody>
          <tfoot>
            <tr>
              <td><strong>Card total</strong></td>
              ${totalCells}
              <td><strong>${escapeHtml(formatSecondsDecimalHours(card.totalSeconds))}</strong></td>
            </tr>
          </tfoot>
        </table>
      </section>`;
  }).join('\n');

  const overallPhaseCells = phaseKeys.map((k) => `<td><strong>${escapeHtml(formatSecondsDecimalHours(overall.phases?.[k] || 0))}</strong></td>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Card-wise Time Report ${escapeHtml(range.fromLocal || '')} to ${escapeHtml(range.toLocal || '')}</title>
  <style>
    body { font-family: Georgia, "Times New Roman", serif; color: #111; margin: 2rem; line-height: 1.4; }
    h1 { font-size: 1.6rem; margin: 0 0 0.35rem; }
    h2 { font-size: 1.15rem; margin: 1.5rem 0 0.5rem; }
    .meta { color: #444; font-size: 0.95rem; margin: 0.2rem 0 1rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; margin: 0.5rem 0 1rem; }
    th, td { border: 1px solid #ccc; padding: 0.4rem 0.55rem; text-align: left; }
    th { background: #f3f3f3; }
    tfoot td { background: #fafafa; }
    .card-block { page-break-inside: avoid; }
    @media print { body { margin: 0.6in; } }
  </style>
</head>
<body>
  <h1>Card-wise Time Report</h1>
  <p class="meta">
    Range: ${escapeHtml(range.fromLocal || '—')} → ${escapeHtml(range.toLocal || '—')}
    (${Number(range.dayCount) || 0} day(s))<br />
    Generated: ${escapeHtml(generatedAt)} (UTC)<br />
    Values are measured attributed hours from Tracker (same Card-wise API payload as the dashboard).
  </p>

  <h2>Card summary</h2>
  <table>
    <thead>
      <tr><th>Card ID</th><th>Card title</th><th>Total time</th><th>Dates worked</th></tr>
    </thead>
    <tbody>
      ${summaryRows || '<tr><td colspan="4">No cards in this range</td></tr>'}
    </tbody>
  </table>

  ${detailBlocks || '<p class="meta">No card detail rows.</p>'}

  <h2>Overall total</h2>
  <table>
    <thead><tr><th></th>${phaseHeaders}<th>Total (h)</th></tr></thead>
    <tbody>
      <tr>
        <td><strong>All cards</strong></td>
        ${overallPhaseCells}
        <td><strong>${escapeHtml(formatSecondsDecimalHours(overall.totalSeconds))}</strong></td>
      </tr>
    </tbody>
  </table>
  <p class="meta">Overall: ${escapeHtml(formatHoursMinutes(overall.totalSeconds))} across ${Number(overall.cardCount) || 0} card(s).</p>
</body>
</html>`;
}

function downloadCardWiseCsv() {
  const report = stateCardWise.lastReport;
  if (!report) {
    setCardWiseMsg('Load a report before downloading.', true);
    return;
  }
  const stamp = cardWiseExportStamp(report);
  const csv = buildCardWiseCsv(report);
  downloadBlob(
    `card-wise-report-${stamp}.csv`,
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
  );
  setCardWiseMsg(`Downloaded CSV for ${report.range?.fromLocal || ''} → ${report.range?.toLocal || ''}.`);
}

function downloadCardWiseHtml() {
  const report = stateCardWise.lastReport;
  if (!report) {
    setCardWiseMsg('Load a report before downloading.', true);
    return;
  }
  const stamp = cardWiseExportStamp(report);
  const html = buildCardWiseHtml(report);
  downloadBlob(
    `card-wise-report-${stamp}.html`,
    new Blob([html], { type: 'text/html;charset=utf-8' }),
  );
  setCardWiseMsg(`Downloaded HTML report for ${report.range?.fromLocal || ''} → ${report.range?.toLocal || ''}.`);
}

document.querySelectorAll('[data-card-wise-range]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.getAttribute('data-card-wise-range');
    stateCardWise.preset = preset;
    document.querySelectorAll('[data-card-wise-range]').forEach((el) => {
      el.classList.toggle('active', el === btn);
    });
    const custom = document.getElementById('card-wise-custom');
    if (custom) custom.classList.toggle('hidden', preset !== 'custom');
    if (preset === 'custom') {
      const today = localDayBounds();
      const fromEl = document.getElementById('card-wise-from');
      const toEl = document.getElementById('card-wise-to');
      if (fromEl && !fromEl.value) fromEl.value = today.labelDay;
      if (toEl && !toEl.value) toEl.value = today.labelDay;
      return;
    }
    loadCardWiseReport().catch(console.error);
  });
});
document.getElementById('btn-card-wise-apply')?.addEventListener('click', () => {
  const fromLocal = document.getElementById('card-wise-from')?.value;
  const toLocal = document.getElementById('card-wise-to')?.value;
  if (!fromLocal || !toLocal) {
    setCardWiseMsg('Choose both From and To dates.', true);
    return;
  }
  stateCardWise.preset = 'custom';
  stateCardWise.fromLocal = fromLocal;
  stateCardWise.toLocal = toLocal;
  loadCardWiseReport().catch(console.error);
});
document.getElementById('btn-card-wise-refresh')?.addEventListener('click', () => {
  loadCardWiseReport().catch(console.error);
});
document.getElementById('btn-card-wise-csv')?.addEventListener('click', () => {
  downloadCardWiseCsv();
});
document.getElementById('btn-card-wise-html')?.addEventListener('click', () => {
  downloadCardWiseHtml();
});
document.getElementById('ai-consent').addEventListener('change', (e) => {
  document.getElementById('ai-enabled').disabled = !e.target.checked;
  if (!e.target.checked) document.getElementById('ai-enabled').checked = false;
});
document.getElementById('btn-save-settings').addEventListener('click', async () => {
  const body = {
    aiConsent: document.getElementById('ai-consent').checked,
    aiSummariesEnabled: document.getElementById('ai-enabled').checked,
    cursorCaptureConsent: document.getElementById('consent-cursor').checked,
    chatgptLiveCaptureConsent: document.getElementById('consent-chatgpt-live').checked,
    prPilotCaptureConsent: !!document.getElementById('consent-prpilot')?.checked,
    chatgptExportImportConsent: document.getElementById('consent-chatgpt-export').checked,
    excludedDomains: document.getElementById('excluded-domains').value.split(',').map((s) => s.trim()).filter(Boolean),
    excludedBundleIdentifiers: document.getElementById('excluded-bundles').value.split(',').map((s) => s.trim()).filter(Boolean),
  };
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  document.getElementById('settings-msg').textContent =
    'Settings saved. AI summaries and AI capture stay off unless you explicitly consent. No conversation content is collected without the matching consent.';
  await loadSettings();
});
document.getElementById('btn-pause').addEventListener('click', async () => {
  const s = await loadSettings();
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pauseTracking: !s.pauseTracking }),
  });
  await loadSettings();
  document.getElementById('settings-msg').textContent =
    'Pause flag saved. Also use the mac-agent "pause" command and the Chrome popup to fully pause collectors.';
});
document.getElementById('btn-pause-ai').addEventListener('click', async () => {
  const s = await loadSettings();
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pauseAiCapture: !s.pauseAiCapture }),
  });
  await loadSettings();
  document.getElementById('settings-msg').textContent = s.pauseAiCapture
    ? 'AI activity capture resumed (still requires each channel’s consent).'
    : 'AI activity capture paused. No new Cursor/ChatGPT conversation content will be stored.';
});

document.getElementById('btn-refresh-collectors')?.addEventListener('click', async () => {
  await loadCollectorStatus();
  document.getElementById('settings-msg').textContent = 'Collector status refreshed.';
});

// Boot
setRangePreset('today');
const today = localDayBounds();
document.getElementById('from-date').value = today.labelDay;
document.getElementById('to-date').value = today.labelDay;

loadSettings()
  .then(refreshAll)
  .catch((err) => {
    document.getElementById('range-label').textContent = `Failed to load: ${err.message}. Is the server running?`;
  });

setInterval(() => refreshAll().catch(() => {}), 15000);
