/**
 * Phase 1 — card-based work tracking (manual cards + timers).
 * Paca / Claude / Cursor / ChatGPT integrations are stubbed in the schema only.
 * No conversation contents, passwords, cookies, or secrets are stored.
 */
import { unionIntervalSeconds, clippedSessionSeconds, formatDuration } from './analytics.js';
import { classifyWorkKind } from './workUnderstanding.js';
import { getLocalContext } from '../db/pg/database.js';
import { formatLocalDate, istMidnightUtcMs } from './reportTimezone.js';

export const UNASSIGNED_KEY = 'unassigned';
export const CARD_STATUSES = new Set(['open', 'in_progress', 'paused', 'done']);
export const TIMER_STATUSES = new Set(['idle', 'running', 'paused']);
export const INTEGRATION_SOURCES = ['manual', 'paca', 'claude', 'cursor', 'chatgpt'];

const SENSITIVE_META_RE = /api[_-]?key|password|passwd|secret|token|cookie|credential|authorization|bearer/i;

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

async function ensureRuntime(db) {
  const { employeeId } = getLocalContext();
  const row = await db.prepare('SELECT * FROM work_card_runtime WHERE employee_id = ?').get(employeeId);
  if (row) return row;
  await db.prepare(`
    INSERT INTO work_card_runtime (employee_id, selected_card_id, timer_status, active_interval_id, updated_at)
    VALUES (?, NULL, 'idle', NULL, ?)
    ON CONFLICT (employee_id) DO NOTHING
  `).run(employeeId, nowIso());
  return await db.prepare('SELECT * FROM work_card_runtime WHERE employee_id = ?').get(employeeId);
}

async function setRuntime(db, patch, nowMs = Date.now()) {
  const { employeeId } = getLocalContext();
  const cur = await ensureRuntime(db);
  const next = {
    selected_card_id: patch.selected_card_id !== undefined ? patch.selected_card_id : cur.selected_card_id,
    timer_status: patch.timer_status ?? cur.timer_status,
    active_interval_id: patch.active_interval_id !== undefined ? patch.active_interval_id : cur.active_interval_id,
  };
  await db.prepare(`
    UPDATE work_card_runtime
    SET selected_card_id = ?, timer_status = ?, active_interval_id = ?, updated_at = ?
    WHERE employee_id = ?
  `).run(next.selected_card_id, next.timer_status, next.active_interval_id, nowIso(nowMs), employeeId);
  return await ensureRuntime(db);
}

/** Strip secrets / credentials from user-supplied metadata before persistence. */
export function sanitizeCardMetadata(input) {
  if (input == null) return {};
  let obj = input;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch {
      return {};
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_META_RE.test(k)) continue;
    if (typeof v === 'string' && SENSITIVE_META_RE.test(v) && v.length > 8) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeCardMetadata(v);
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v == null) {
      out[k] = v;
    }
  }
  return out;
}

export function defaultIntegrationStub() {
  return {
    integrations: {
      paca: { linked: false, externalId: null },
      claude: { linked: false, externalId: null },
      cursor: { linked: false, externalId: null },
      chatgpt: { linked: false, externalId: null },
    },
  };
}

function parseMeta(row) {
  try {
    return JSON.parse(row.metadata_json || '{}');
  } catch {
    return {};
  }
}

function mapCard(row) {
  if (!row) return null;
  return {
    id: row.id,
    cardKey: row.card_key,
    title: row.title,
    status: row.status,
    source: row.source,
    externalRef: row.external_ref,
    metadata: parseMeta(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listCards(db, { status } = {}) {
  const rows = status
    ? await db.prepare('SELECT * FROM work_cards WHERE status = ? ORDER BY updated_at DESC LIMIT 500').all(status)
    : await db.prepare('SELECT * FROM work_cards ORDER BY updated_at DESC LIMIT 500').all();
  return rows.map(mapCard);
}

export async function getCard(db, id) {
  return mapCard(await db.prepare('SELECT * FROM work_cards WHERE id = ?').get(id));
}

export async function getCardByKey(db, cardKey) {
  return mapCard(await db.prepare('SELECT * FROM work_cards WHERE card_key = ?').get(cardKey));
}

export async function createCard(db, body = {}) {
  const cardKey = String(body.cardKey || body.card_key || body.id || '').trim();
  const title = String(body.title || '').trim();
  if (!cardKey) throw new Error('card_key_required');
  if (!title) throw new Error('title_required');
  if (cardKey.toLowerCase() === UNASSIGNED_KEY) throw new Error('reserved_card_key');
  if (await getCardByKey(db, cardKey)) throw new Error('card_key_exists');

  const source = INTEGRATION_SOURCES.includes(body.source) ? body.source : 'manual';
  const id = body.uuid || crypto.randomUUID();
  const meta = {
    ...defaultIntegrationStub(),
    ...sanitizeCardMetadata(body.metadata),
  };
  // Ensure integration stubs always present for future Paca/Claude/Cursor/ChatGPT wiring
  meta.integrations = { ...defaultIntegrationStub().integrations, ...(meta.integrations || {}) };

  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO work_cards (id, employee_id, card_key, title, status, source, external_ref, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    employeeId,
    cardKey,
    title,
    body.status && CARD_STATUSES.has(body.status) ? body.status : 'open',
    source,
    body.externalRef || body.external_ref || null,
    JSON.stringify(meta)
  );
  return await getCard(db, id);
}

export async function updateCard(db, id, patch = {}) {
  const cur = await db.prepare('SELECT * FROM work_cards WHERE id = ?').get(id);
  if (!cur) return null;
  let cardKey = cur.card_key;
  if (patch.cardKey != null || patch.card_key != null) {
    cardKey = String(patch.cardKey ?? patch.card_key).trim();
    if (!cardKey) throw new Error('card_key_required');
    if (cardKey.toLowerCase() === UNASSIGNED_KEY) throw new Error('reserved_card_key');
    const other = await getCardByKey(db, cardKey);
    if (other && other.id !== id) throw new Error('card_key_exists');
  }
  const title = patch.title != null ? String(patch.title).trim() : cur.title;
  if (!title) throw new Error('title_required');
  const status = patch.status && CARD_STATUSES.has(patch.status) ? patch.status : cur.status;
  const source = patch.source && INTEGRATION_SOURCES.includes(patch.source) ? patch.source : cur.source;
  const externalRef = patch.externalRef !== undefined || patch.external_ref !== undefined
    ? (patch.externalRef ?? patch.external_ref)
    : cur.external_ref;
  let meta = parseMeta(cur);
  if (patch.metadata != null) {
    meta = { ...meta, ...sanitizeCardMetadata(patch.metadata) };
    meta.integrations = { ...defaultIntegrationStub().integrations, ...(meta.integrations || {}) };
  }
  await db.prepare(`
    UPDATE work_cards
    SET card_key = ?, title = ?, status = ?, source = ?, external_ref = ?, metadata_json = ?,
        updated_at = ?
    WHERE id = ?
  `).run(cardKey, title, status, source, externalRef, JSON.stringify(meta), nowIso(), id);
  return await getCard(db, id);
}

export async function deleteCard(db, id) {
  const runtime = await ensureRuntime(db);
  if (runtime.selected_card_id === id) {
    await closeActiveInterval(db, 'delete', Date.now());
    await setRuntime(db, { selected_card_id: null, timer_status: 'idle', active_interval_id: null });
  }
  // Keep timer history but detach (ON DELETE SET NULL on intervals)
  return (await db.prepare('DELETE FROM work_cards WHERE id = ?').run(id)).changes > 0;
}

export async function getTimerState(db, nowMs = Date.now()) {
  const runtime = await ensureRuntime(db);
  let activeInterval = null;
  if (runtime.active_interval_id) {
    activeInterval = await db.prepare('SELECT * FROM work_card_timer_intervals WHERE id = ?').get(runtime.active_interval_id);
  }
  const selected = runtime.selected_card_id ? await getCard(db, runtime.selected_card_id) : null;
  let runningSeconds = 0;
  if (runtime.timer_status === 'running' && activeInterval?.started_at) {
    runningSeconds = Math.max(0, (nowMs - Date.parse(activeInterval.started_at)) / 1000);
  }
  return {
    selectedCardId: runtime.selected_card_id,
    selectedCard: selected,
    timerStatus: runtime.timer_status,
    activeIntervalId: runtime.active_interval_id,
    activeInterval: activeInterval
      ? {
          id: activeInterval.id,
          cardId: activeInterval.card_id,
          startedAt: activeInterval.started_at,
          endedAt: activeInterval.ended_at,
        }
      : null,
    runningSeconds,
    updatedAt: runtime.updated_at,
  };
}

export async function selectCard(db, cardId, { nowMs = Date.now() } = {}) {
  if (cardId == null || cardId === '' || cardId === UNASSIGNED_KEY) {
    // Deselect — pause if running so time stays attributed to previous card
    if ((await ensureRuntime(db)).timer_status === 'running') {
      await pauseTimer(db, { nowMs });
    }
    await setRuntime(db, { selected_card_id: null }, nowMs);
    return await getTimerState(db, nowMs);
  }
  const card = await getCard(db, cardId);
  if (!card) throw new Error('card_not_found');
  await setRuntime(db, { selected_card_id: cardId }, nowMs);
  return await getTimerState(db, nowMs);
}

async function closeActiveInterval(db, reason, nowMs) {
  const runtime = await ensureRuntime(db);
  if (!runtime.active_interval_id) return null;
  const row = await db.prepare('SELECT * FROM work_card_timer_intervals WHERE id = ?').get(runtime.active_interval_id);
  if (row && !row.ended_at) {
    await db.prepare(`
      UPDATE work_card_timer_intervals
      SET ended_at = ?, closed_reason = ?
      WHERE id = ?
    `).run(nowIso(nowMs), reason, row.id);
  }
  return row;
}

async function openInterval(db, cardId, nowMs) {
  const id = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO work_card_timer_intervals (id, card_id, started_at, ended_at, closed_reason)
    VALUES (?, ?, ?, NULL, NULL)
  `).run(id, cardId, nowIso(nowMs));
  return id;
}

async function setCardStatus(db, cardId, status) {
  if (!cardId) return;
  await db.prepare(`
    UPDATE work_cards SET status = ?, updated_at = ? WHERE id = ?
  `).run(status, nowIso(), cardId);
}

/** Start timer on a card (selects it). Closes any other running interval first. */
export async function startTimer(db, cardId, { nowMs = Date.now() } = {}) {
  const card = await getCard(db, cardId);
  if (!card) throw new Error('card_not_found');
  const runtime = await ensureRuntime(db);
  if (runtime.timer_status === 'running' && runtime.selected_card_id === cardId) {
    return await getTimerState(db, nowMs);
  }
  if (runtime.timer_status === 'running') {
    await closeActiveInterval(db, 'switch', nowMs);
    if (runtime.selected_card_id && runtime.selected_card_id !== cardId) {
      await setCardStatus(db, runtime.selected_card_id, 'paused');
    }
  } else if (runtime.timer_status === 'paused' && runtime.selected_card_id === cardId) {
    // Resume path via start
    return await resumeTimer(db, { nowMs });
  } else if (runtime.active_interval_id) {
    await closeActiveInterval(db, 'restart', nowMs);
  }
  const intervalId = await openInterval(db, cardId, nowMs);
  await setCardStatus(db, cardId, 'in_progress');
  await setRuntime(db, {
    selected_card_id: cardId,
    timer_status: 'running',
    active_interval_id: intervalId,
  }, nowMs);
  return await getTimerState(db, nowMs);
}

export async function pauseTimer(db, { nowMs = Date.now() } = {}) {
  const runtime = await ensureRuntime(db);
  if (runtime.timer_status !== 'running') {
    return await getTimerState(db, nowMs);
  }
  await closeActiveInterval(db, 'pause', nowMs);
  if (runtime.selected_card_id) await setCardStatus(db, runtime.selected_card_id, 'paused');
  await setRuntime(db, { timer_status: 'paused', active_interval_id: null }, nowMs);
  return await getTimerState(db, nowMs);
}

export async function resumeTimer(db, { nowMs = Date.now() } = {}) {
  const runtime = await ensureRuntime(db);
  const cardId = runtime.selected_card_id;
  if (!cardId) throw new Error('no_card_selected');
  if (runtime.timer_status === 'running') return await getTimerState(db, nowMs);
  if (runtime.timer_status !== 'paused' && runtime.timer_status !== 'idle') {
    throw new Error('cannot_resume');
  }
  // idle + selected → treat as start
  const intervalId = await openInterval(db, cardId, nowMs);
  await setCardStatus(db, cardId, 'in_progress');
  await setRuntime(db, {
    selected_card_id: cardId,
    timer_status: 'running',
    active_interval_id: intervalId,
  }, nowMs);
  return await getTimerState(db, nowMs);
}

/** Switch to another card: pause current measured interval, start the new card. */
export async function switchCard(db, cardId, { nowMs = Date.now() } = {}) {
  const card = await getCard(db, cardId);
  if (!card) throw new Error('card_not_found');
  const runtime = await ensureRuntime(db);
  if (runtime.selected_card_id === cardId && runtime.timer_status === 'running') {
    return await getTimerState(db, nowMs);
  }
  if (runtime.timer_status === 'running') {
    await closeActiveInterval(db, 'switch', nowMs);
    if (runtime.selected_card_id) await setCardStatus(db, runtime.selected_card_id, 'paused');
  }
  const intervalId = await openInterval(db, cardId, nowMs);
  await setCardStatus(db, cardId, 'in_progress');
  await setRuntime(db, {
    selected_card_id: cardId,
    timer_status: 'running',
    active_interval_id: intervalId,
  }, nowMs);
  return await getTimerState(db, nowMs);
}

export async function listTimerIntervals(db, cardId) {
  if (cardId === null) {
    return await db.prepare(`
      SELECT * FROM work_card_timer_intervals WHERE card_id IS NULL ORDER BY started_at ASC
    `).all();
  }
  return await db.prepare(`
    SELECT * FROM work_card_timer_intervals WHERE card_id = ? ORDER BY started_at ASC
  `).all(cardId);
}

/** Measured wall-clock seconds for a card (exclusive union of timer intervals). */
export async function measuredSecondsForCard(db, cardId, { nowMs = Date.now(), fromMs = null, toMs = null } = {}) {
  const rows = await listTimerIntervals(db, cardId);
  const intervals = [];
  for (const row of rows) {
    const a0 = Date.parse(row.started_at);
    let a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
    if (!Number.isFinite(a0) || !Number.isFinite(a1) || a1 <= a0) continue;
    if (fromMs != null || toMs != null) {
      const lo = fromMs != null ? fromMs : a0;
      const hi = toMs != null ? toMs : a1;
      const s = Math.max(a0, lo);
      const e = Math.min(a1, hi);
      if (e > s) intervals.push([s, e]);
    } else {
      intervals.push([a0, a1]);
    }
  }
  return unionIntervalSeconds(intervals);
}

async function loadSessionsOverlapping(db, intervals, nowMs) {
  if (!intervals.length) return { apps: [], tabs: [] };
  const minStart = new Date(Math.min(...intervals.map((i) => i[0]))).toISOString();
  const maxEnd = new Date(Math.max(...intervals.map((i) => i[1]))).toISOString();
  const apps = await db.prepare(`
    SELECT * FROM app_sessions
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at ASC
    LIMIT 5000
  `).all(maxEnd, minStart);
  const tabs = await db.prepare(`
    SELECT * FROM tab_sessions
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at ASC
    LIMIT 5000
  `).all(maxEnd, minStart);
  return { apps, tabs };
}

function clipSessionsToWindows(sessions, windows, nowMs, fromMs, toMs) {
  const out = [];
  const pieces = [];
  for (const session of sessions) {
    for (const [w0, w1] of windows) {
      const rangeFrom = fromMs != null ? Math.max(fromMs, w0) : w0;
      const rangeTo = toMs != null ? Math.min(toMs, w1) : w1;
      if (rangeTo <= rangeFrom) continue;
      const { seconds, interval, incomplete } = clippedSessionSeconds(session, rangeFrom, rangeTo, nowMs);
      if (seconds > 0 && interval) {
        pieces.push(interval);
        out.push({
          id: session.id,
          appName: session.app_name,
          bundleId: session.bundle_identifier,
          windowTitle: session.window_title || null,
          domain: session.domain || null,
          title: session.title || null,
          url: session.url || null,
          startedAt: session.started_at,
          endedAt: session.ended_at,
          seconds,
          incomplete: !!incomplete,
          confidence: incomplete ? 'uncertain' : 'inferred',
        });
      }
    }
  }
  return { items: out, exclusiveSeconds: unionIntervalSeconds(pieces) };
}

async function timerWindows(db, cardId, nowMs, fromMs, toMs) {
  const rows = await listTimerIntervals(db, cardId);
  const windows = [];
  for (const row of rows) {
    const a0 = Date.parse(row.started_at);
    let a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
    if (!Number.isFinite(a0) || a1 <= a0) continue;
    if (fromMs != null) {
      const s = Math.max(a0, fromMs);
      const e = toMs != null ? Math.min(a1, toMs) : a1;
      if (e > s) windows.push([s, e]);
    } else if (toMs != null) {
      const s = a0;
      const e = Math.min(a1, toMs);
      if (e > s) windows.push([s, e]);
    } else {
      windows.push([a0, a1]);
    }
  }
  return windows;
}

/**
 * All card timer windows merged (for unassigned = activity outside these).
 */
async function allCardTimerWindows(db, nowMs, fromMs, toMs) {
  const rows = await db.prepare('SELECT * FROM work_card_timer_intervals WHERE card_id IS NOT NULL').all();
  const windows = [];
  for (const row of rows) {
    const a0 = Date.parse(row.started_at);
    let a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
    if (!Number.isFinite(a0) || a1 <= a0) continue;
    let s = a0;
    let e = a1;
    if (fromMs != null) s = Math.max(s, fromMs);
    if (toMs != null) e = Math.min(e, toMs);
    if (e > s) windows.push([s, e]);
  }
  // merge
  windows.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const w of windows) {
    if (!merged.length || w[0] > merged[merged.length - 1][1]) merged.push([...w]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], w[1]);
  }
  return merged;
}

/** Subtract merged covered windows from a range → unassigned windows. */
function invertWindows(covered, fromMs, toMs) {
  if (fromMs == null || toMs == null || toMs <= fromMs) return [];
  const gaps = [];
  let cursor = fromMs;
  for (const [a, b] of covered) {
    if (a > cursor) gaps.push([cursor, Math.min(a, toMs)]);
    cursor = Math.max(cursor, b);
    if (cursor >= toMs) break;
  }
  if (cursor < toMs) gaps.push([cursor, toMs]);
  return gaps.filter(([a, b]) => b > a);
}

function phaseBreakdownFromEvidence(appItems, tabItems) {
  const apps = appItems.map((a) => ({
    app_name: a.appName,
    bundle_identifier: a.bundleId,
    window_title: a.windowTitle,
    started_at: a.startedAt,
    ended_at: a.endedAt,
    project_hint: null,
  }));
  const tabs = tabItems.map((t) => ({
    domain: t.domain,
    title: t.title,
    url: t.url,
    started_at: t.startedAt,
    ended_at: t.endedAt,
    engagement_score: 1,
  }));
  if (!apps.length && !tabs.length) {
    return {
      reliable: false,
      reason: 'No overlapping app/tab evidence during measured timer windows.',
      phases: [],
      classification: null,
    };
  }
  const classified = classifyWorkKind({ appSessions: apps, tabEvidence: tabs, events: [], notes: [] });
  const confidence = classified.confidence || 'low';
  const reliable = confidence === 'medium' || confidence === 'high';
  // Approximate phase seconds by proportional exclusive app time (inferred, not measured)
  const totalInf = appItems.reduce((s, x) => s + (x.seconds || 0), 0);
  const phases = [];
  if (reliable && classified.category && classified.category !== 'uncertain') {
    phases.push({
      phase: classified.category,
      label: classified.kindLabel || classified.category,
      confidence,
      factType: 'inferred',
      note: 'Phase inferred from apps/tabs overlapping measured timer windows; not double-counted into measured time.',
    });
  }
  return {
    reliable,
    reason: reliable
      ? null
      : 'Phase breakdown shown only when classification confidence is medium or high.',
    confidence,
    category: classified.category || null,
    kindLabel: classified.kindLabel || null,
    signals: (classified.signals || []).slice(0, 12),
    phases,
    evidenceAppSecondsApprox: totalInf,
  };
}

export async function getCardDetails(db, cardId, { nowMs = Date.now(), from = null, to = null } = {}) {
  const card = await getCard(db, cardId);
  if (!card) return null;
  const fromMs = from ? Date.parse(from) : null;
  const toMs = to ? Date.parse(to) : null;
  const measured = await measuredSecondsForCard(db, cardId, { nowMs, fromMs, toMs });
  const windows = await timerWindows(db, cardId, nowMs, fromMs, toMs);
  let appEv = { items: [], exclusiveSeconds: 0 };
  let tabEv = { items: [], exclusiveSeconds: 0 };
  if (windows.length) {
    const { apps, tabs } = await loadSessionsOverlapping(db, windows, nowMs);
    appEv = clipSessionsToWindows(apps, windows, nowMs, fromMs, toMs);
    tabEv = clipSessionsToWindows(tabs, windows, nowMs, fromMs, toMs);
  }
  const phase = phaseBreakdownFromEvidence(appEv.items, tabEv.items);
  const intervals = (await listTimerIntervals(db, cardId)).map((row) => ({
    id: row.id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    closedReason: row.closed_reason,
    seconds: (() => {
      const a0 = Date.parse(row.started_at);
      const a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
      return Number.isFinite(a0) && a1 > a0 ? (a1 - a0) / 1000 : 0;
    })(),
    confidence: 'measured',
  }));

  return {
    card,
    time: {
      measuredSeconds: measured,
      measuredLabel: formatDuration(measured),
      inferredAppSeconds: appEv.exclusiveSeconds,
      inferredAppLabel: formatDuration(appEv.exclusiveSeconds),
      inferredTabSeconds: tabEv.exclusiveSeconds,
      inferredTabLabel: formatDuration(tabEv.exclusiveSeconds),
      // Authoritative tracked time for the card is measured (timer). Inferred is evidence only.
      totalTrackedSeconds: measured,
      totalTrackedLabel: formatDuration(measured),
      note: 'Measured time uses exclusive union of Start/Pause/Resume/Switch intervals. Inferred app/tab time is evidence overlapping those windows and is not added on top of measured time.',
    },
    timerIntervals: intervals,
    evidence: {
      apps: appEv.items.slice(0, 40).map((x) => ({
        ...x,
        startedAtLocalHint: 'display_local',
      })),
      tabs: tabEv.items.slice(0, 40),
    },
    phaseBreakdown: phase,
    timerState: await getTimerState(db, nowMs),
  };
}

export async function getUnassignedDetails(db, { nowMs = Date.now(), from = null, to = null } = {}) {
  const fromMs = from ? Date.parse(from) : istMidnightUtcMs(formatLocalDate(nowMs));
  const toMs = to ? Date.parse(to) : nowMs;
  const covered = await allCardTimerWindows(db, nowMs, fromMs, toMs);
  const gaps = invertWindows(covered, fromMs, toMs);
  const { apps, tabs } = await loadSessionsOverlapping(db, gaps.length ? gaps : [[fromMs, toMs]], nowMs);
  const appEv = clipSessionsToWindows(apps, gaps, nowMs, fromMs, toMs);
  const tabEv = clipSessionsToWindows(tabs, gaps, nowMs, fromMs, toMs);
  const phase = phaseBreakdownFromEvidence(appEv.items, tabEv.items);

  return {
    card: {
      id: null,
      cardKey: UNASSIGNED_KEY,
      title: 'Unassigned',
      status: 'open',
      source: 'manual',
      externalRef: null,
      metadata: {},
    },
    time: {
      measuredSeconds: 0,
      measuredLabel: formatDuration(0),
      inferredAppSeconds: appEv.exclusiveSeconds,
      inferredAppLabel: formatDuration(appEv.exclusiveSeconds),
      inferredTabSeconds: tabEv.exclusiveSeconds,
      inferredTabLabel: formatDuration(tabEv.exclusiveSeconds),
      totalTrackedSeconds: appEv.exclusiveSeconds,
      totalTrackedLabel: formatDuration(appEv.exclusiveSeconds),
      confidence: 'inferred',
      note: 'Unassigned activity is inferred from app/tab sessions outside any card timer window (or when no card was selected). It is not measured timer time.',
    },
    evidence: {
      apps: appEv.items.slice(0, 40),
      tabs: tabEv.items.slice(0, 40),
    },
    phaseBreakdown: phase,
    timerState: await getTimerState(db, nowMs),
  };
}

export async function listCardsWithSummary(db, { nowMs = Date.now() } = {}) {
  const cards = await listCards(db);
  const state = await getTimerState(db, nowMs);
  const summarized = [];
  for (const c of cards) {
    const measuredSeconds = await measuredSecondsForCard(db, c.id, { nowMs });
    summarized.push({
      ...c,
      measuredSeconds,
      measuredLabel: formatDuration(measuredSeconds),
      selected: state.selectedCardId === c.id,
    });
  }
  return {
    cards: summarized,
    timerState: state,
    unassigned: {
      cardKey: UNASSIGNED_KEY,
      title: 'Unassigned',
      note: 'Activity with no selected card (or outside card timer windows) is attributed here.',
    },
  };
}
