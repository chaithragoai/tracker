/**
 * Step C (+ G) — Weekly time-report data service (Mon–Sun).
 *
 * Aggregates idle-excluded exclusive measured app-focus for a local week,
 * attributes segments via sticky Paca intervals (reliable attribution proxy),
 * then runs the pure story-point allocator. Does not invent time, write to Paca,
 * or rewrite submitted report snapshots.
 *
 * Status history (Step G): local poll observations may mark inter-poll status
 * changes as review-required and may document inferred In Progress between two
 * In Progress observations. History before the first observation is unknown.
 */

import {
  clippedSessionSeconds,
  idleWindowsFromRows,
  mergeIntervals,
  subtractIntervals,
  unionIntervalSeconds,
} from './analytics.js';
import { getLocalContext } from '../db/pg/database.js';
import { classifyWorkKind, queryAiEvidenceForWindow } from './workUnderstanding.js';
import {
  ALLOCATOR_CATEGORY_KEYS,
  allocateTimeByStoryPoints,
} from './pacaTimeAllocator.js';
import { listManualStoryPoints } from './pacaCardOverrides.js';
import { validateStoryPoints } from './pacaStoryPoints.js';
import {
  deriveStatusCoverage,
  intervalOverlapSeconds,
  listStatusHistory,
} from './pacaStatusHistory.js';
import {
  shouldEndStickyAttribution,
  isInProgressStatus,
} from './pacaStatusRules.js';
import {
  EVIDENCE_ATTRIBUTION_FROM_MS,
  listEvidenceEligibleCandidates,
  resolveSliceCardAttribution,
} from './cardEvidenceAttribution.js';
import { getAttributionState } from './pacaAttribution.js';

function emptyCategories() {
  return Object.fromEntries(ALLOCATOR_CATEGORY_KEYS.map((k) => [k, 0]));
}

/** Parse YYYY-MM-DD as a local calendar date (not UTC midnight). */
export function parseLocalDate(dayStr) {
  const m = String(dayStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error('invalid_local_date');
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Monday (local) of the week containing the given local day. */
export function mondayOfLocalWeek(dayStrOrDate) {
  const d = typeof dayStrOrDate === 'string'
    ? parseLocalDate(dayStrOrDate)
    : new Date(dayStrOrDate.getFullYear(), dayStrOrDate.getMonth(), dayStrOrDate.getDate());
  const dow = d.getDay(); // 0=Sun … 6=Sat
  const delta = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + delta);
  return formatLocalDate(d);
}

/**
 * Monday–Sunday local week with safe UTC ms bounds.
 * fromMs inclusive, toMs exclusive (next Monday local 00:00).
 */
export function weekBoundsLocal(weekStartOrDay, { nowMs = Date.now() } = {}) {
  const weekStartLocal = mondayOfLocalWeek(weekStartOrDay || formatLocalDate(new Date(nowMs)));
  const start = parseLocalDate(weekStartLocal);
  const days = [];
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    days.push(formatLocalDate(d));
  }
  const fromMs = start.getTime();
  const toMs = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7).getTime();
  return {
    mode: 'weekly',
    weekStartLocal,
    weekEndLocal: days[6],
    days,
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
}

/** Max inclusive days for custom range reports (same allocator rules as weekly). */
export const CUSTOM_RANGE_MAX_DAYS = 62;

/**
 * Inclusive local From–To date range (same ms convention as weekBoundsLocal).
 * Does not snap to calendar weeks.
 */
export function customRangeBoundsLocal(fromLocal, toLocal, { nowMs = Date.now() } = {}) {
  const fromStr = String(fromLocal || '').trim();
  const toStr = String(toLocal || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr) || !/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
    throw new Error('invalid_custom_range_dates');
  }
  const start = parseLocalDate(fromStr);
  const end = parseLocalDate(toStr);
  if (end.getTime() < start.getTime()) {
    throw new Error('end_before_start');
  }
  const days = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const endMs = end.getTime();
  while (cursor.getTime() <= endMs) {
    days.push(formatLocalDate(cursor));
    cursor.setDate(cursor.getDate() + 1);
    if (days.length > CUSTOM_RANGE_MAX_DAYS) {
      throw new Error('custom_range_too_long');
    }
  }
  if (!days.length) throw new Error('invalid_custom_range_dates');
  const fromMs = start.getTime();
  const toMs = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1).getTime();
  // Cap open end to now for live clips (same as week path via measuredActiveIntervals)
  void nowMs;
  return {
    mode: 'custom',
    weekStartLocal: days[0],
    weekEndLocal: days[days.length - 1],
    days,
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
}

export function localDayBounds(dayStr) {
  const start = parseLocalDate(dayStr);
  const fromMs = start.getTime();
  const toMs = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime();
  return { localDate: dayStr, fromMs, toMs };
}

export function mapPhaseToCategory(phase) {
  if (!phase || phase === 'uncertain') return null;
  if (ALLOCATOR_CATEGORY_KEYS.includes(phase)) return phase;
  return null;
}

function isInProgressLabel(label) {
  return /in\s*progress/i.test(String(label || ''));
}

/**
 * Measured active intervals in [fromMs, toMs): exclusive app-focus minus idle.
 * AI evidence is never used as duration.
 */
export async function measuredActiveIntervals(db, fromMs, toMs, nowMs) {
  if (!(toMs > fromMs)) return [];
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const apps = await db.prepare(`
    SELECT * FROM app_sessions
    WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
    ORDER BY started_at ASC
    LIMIT 8000
  `).all(toIso, fromIso);
  const idleRows = await db.prepare(`
    SELECT started_at, ended_at FROM idle_periods
    WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
    ORDER BY started_at ASC
    LIMIT 8000
  `).all(toIso, fromIso);
  let macLastEventAtMs = null;
  let checkInLastAtMs = null;
  try {
    const { deviceId } = getLocalContext();
    const status = await db.prepare(
      'SELECT last_mac_event_at FROM tracker_status WHERE device_id = ?',
    ).get(deviceId);
    const t = status?.last_mac_event_at ? Date.parse(status.last_mac_event_at) : NaN;
    if (Number.isFinite(t)) macLastEventAtMs = t;
    const device = await db.prepare(
      'SELECT last_check_in_at FROM devices WHERE id = ?',
    ).get(deviceId);
    const cin = device?.last_check_in_at ? Date.parse(device.last_check_in_at) : NaN;
    if (Number.isFinite(cin)) checkInLastAtMs = cin;
  } catch {
    macLastEventAtMs = null;
    checkInLastAtMs = null;
  }
  const idle = idleWindowsFromRows(idleRows, nowMs, {
    fromMs, toMs, macLastEventAtMs, checkInLastAtMs,
  });

  const raw = [];
  for (const session of apps) {
    const { interval } = clippedSessionSeconds(session, fromMs, toMs, nowMs);
    if (!interval) continue;
    const active = subtractIntervals([interval], idle);
    for (const [a0, a1] of active) {
      raw.push({
        startMs: a0,
        endMs: a1,
        session,
      });
    }
  }

  // Build exclusive timeline pieces (no double-count), keep a representative session per slice
  const merged = mergeIntervals(raw.map((r) => [r.startMs, r.endMs]));
  const pieces = [];
  for (const [m0, m1] of merged) {
    // Pick session overlapping the midpoint for classification context
    const mid = (m0 + m1) / 2;
    const hit = raw.find((r) => r.startMs <= mid && r.endMs > mid) || raw[0];
    pieces.push({
      startMs: m0,
      endMs: m1,
      seconds: (m1 - m0) / 1000,
      session: hit?.session || null,
    });
  }
  return pieces;
}

/**
 * Clip sticky windows when status history shows leave-IP / terminal after last
 * confirmed previous status. Does not mutate stored intervals.
 */
async function clipEndForStatusHistory(db, pacaTaskId, windowStartMs, windowEndMs) {
  let hist = [];
  try {
    hist = await listStatusHistory(db, { pacaTaskId, limit: 500 });
  } catch {
    return windowEndMs;
  }
  let clipMs = windowEndMs;
  for (const row of hist) {
    if (row.kind !== 'transition') continue;
    const obsMs = Date.parse(row.observedAt);
    if (!Number.isFinite(obsMs) || obsMs < windowStartMs) continue;
    const prev = {
      statusName: row.previousStatusName,
      statusCategory: row.meta?.previousStatusCategory || null,
    };
    const next = {
      statusName: row.statusName,
      statusCategory: row.meta?.statusCategory || null,
    };
    if (!isInProgressStatus(prev)) continue;
    const decision = shouldEndStickyAttribution(next);
    if (!decision.end) continue;
    const prevSeen = Date.parse(row.meta?.previousLastSeenAt || '');
    const endAt = Number.isFinite(prevSeen) ? prevSeen : obsMs;
    if (Number.isFinite(endAt) && endAt < clipMs) clipMs = endAt;
  }
  return clipMs;
}

export async function loadAttributionWindows(db, fromMs, toMs, nowMs) {
  let rows = [];
  try {
    rows = await db.prepare(`
      SELECT * FROM paca_attribution_intervals
      WHERE started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC
    `).all(new Date(toMs).toISOString(), new Date(fromMs).toISOString());
  } catch {
    rows = [];
  }
  const windows = [];
  for (const row of rows) {
    const a0 = Date.parse(row.started_at);
    let a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
    if (!Number.isFinite(a0) || !Number.isFinite(a1) || a1 <= a0) continue;
    // Open sticky only: clip at leave-IP/terminal so Done+open does not keep allocating.
    // Closed historical intervals keep stored ended_at (do not rewrite history).
    if (!row.ended_at) {
      a1 = await clipEndForStatusHistory(db, row.paca_task_id, a0, a1);
      if (!(a1 > a0)) continue;
    }
    const c0 = Math.max(a0, fromMs);
    const c1 = Math.min(a1, toMs);
    if (c1 <= c0) continue;
    windows.push({
      startMs: c0,
      endMs: c1,
      pacaTaskId: row.paca_task_id,
      cardKey: row.card_key,
      title: row.title,
      projectName: row.project_name,
      statusLabel: row.status_label,
      inProgress: isInProgressLabel(row.status_label),
      reliableAttribution: true,
    });
  }
  return windows;
}

export function cardsCovering(windows, t0, t1) {
  const map = new Map();
  for (const w of windows) {
    if (w.endMs <= t0 || w.startMs >= t1) continue;
    if (!map.has(w.pacaTaskId)) {
      map.set(w.pacaTaskId, w);
    } else {
      const prev = map.get(w.pacaTaskId);
      map.set(w.pacaTaskId, {
        ...prev,
        inProgress: prev.inProgress || w.inProgress,
      });
    }
  }
  return [...map.values()];
}

export function splitByBoundaries(piece, boundaries) {
  const points = new Set([piece.startMs, piece.endMs]);
  for (const b of boundaries) {
    if (b > piece.startMs && b < piece.endMs) points.add(b);
  }
  const sorted = [...points].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b > a) out.push({ startMs: a, endMs: b, seconds: (b - a) / 1000, session: piece.session });
  }
  return out;
}

/**
 * Load tab_sessions overlapping [startMs, endMs) for phase classification.
 * Same evidence surface as attribution aggregateWorkPhases (tabs + app), so
 * weekly/card-wise do not silently drop browser context and force Uncertain.
 */
export async function loadTabEvidenceForWindow(db, startMs, endMs) {
  if (!(endMs > startMs) || !db) return [];
  const fromIso = new Date(startMs).toISOString();
  const toIso = new Date(endMs).toISOString();
  let rows = [];
  try {
    rows = await db.prepare(`
      SELECT domain, title, url, started_at, ended_at, engagement_score, duration_seconds
      FROM tab_sessions
      WHERE started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC
      LIMIT 500
    `).all(toIso, fromIso);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    const t0 = Date.parse(row.started_at);
    const t1 = row.ended_at ? Date.parse(row.ended_at) : endMs;
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) continue;
    if (!(t0 < endMs && t1 > startMs)) continue;
    const overlapStart = Math.max(t0, startMs);
    const overlapEnd = Math.min(t1, endMs);
    const seconds = Math.max(0, (overlapEnd - overlapStart) / 1000);
    if (!(seconds > 0)) continue;
    out.push({
      domain: row.domain || null,
      title: row.title || null,
      url: row.url || null,
      started_at: row.started_at,
      ended_at: row.ended_at,
      engagement_score: row.engagement_score ?? 0,
      seconds,
      duration_seconds: seconds,
    });
  }
  return out;
}

export async function classifySegment(db, segment, { pacaTaskId = null } = {}) {
  const session = segment.session;
  if (!session) {
    return { phase: 'uncertain', category: 'uncertain', confidence: 'low' };
  }
  const aiEvidence = await queryAiEvidenceForWindow(
    db,
    segment.startMs,
    segment.endMs,
    pacaTaskId ? { pacaTaskId } : {},
  );
  // Include overlapping tabs — attribution already does this; omitting them made
  // weekly/card-wise report Uncertain/Unclassified while attribution showed Planning.
  const tabEvidence = await loadTabEvidenceForWindow(db, segment.startMs, segment.endMs);
  const classified = classifyWorkKind({
    appSessions: [session],
    tabEvidence,
    events: [],
    notes: [],
    aiEvidence,
  });
  return {
    phase: classified.phase || 'uncertain',
    category: classified.category,
    confidence: classified.confidence,
  };
}

/**
 * Build time-report dataset for a Monday–Sunday local week, or an explicit
 * custom From–To local date range (same attribution / allocation rules).
 */
export async function buildWeeklyTimeReport(db, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const week = (options.fromLocal && options.toLocal)
    ? customRangeBoundsLocal(options.fromLocal, options.toLocal, { nowMs })
    : weekBoundsLocal(options.weekStartLocal || options.day || formatLocalDate(new Date(nowMs)), { nowMs });
  const mapUncertain = options.mapUncertainToMiscellaneous === true;

  const manualSp = await listManualStoryPoints(db);
  const overrideById = new Map();
  if (Array.isArray(options.cards)) {
    for (const c of options.cards) {
      if (c?.pacaTaskId) overrideById.set(c.pacaTaskId, c);
    }
  }

  const weekAttr = await loadAttributionWindows(db, week.fromMs, week.toMs, nowMs);
  const statusCoverage = await deriveStatusCoverage(db, week.fromMs, week.toMs, nowMs);
  const boundarySet = new Set();
  for (const w of weekAttr) {
    boundarySet.add(w.startMs);
    boundarySet.add(w.endMs);
  }
  for (const w of statusCoverage.uncertainChange) {
    boundarySet.add(w.startMs);
    boundarySet.add(w.endMs);
  }
  for (const w of statusCoverage.inferredInProgress) {
    boundarySet.add(w.startMs);
    boundarySet.add(w.endMs);
  }
  // Split at evidence Mode B cutoff so pre-cutoff keeps sticky-only attribution
  const evidenceCutoffMs = Number.isFinite(options.evidenceCutoffMs)
    ? options.evidenceCutoffMs
    : EVIDENCE_ATTRIBUTION_FROM_MS;
  if (Number.isFinite(evidenceCutoffMs)) {
    boundarySet.add(evidenceCutoffMs);
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  const evidenceCandidates = await listEvidenceEligibleCandidates(db, {
    tasks: options.evidenceCandidates || null,
  });
  let stickySelectedAtMs = null;
  try {
    const st = await getAttributionState(db);
    if (st?.selectedAt) stickySelectedAtMs = Date.parse(st.selectedAt);
  } catch {
    stickySelectedAtMs = null;
  }

  const weekCategorySeconds = emptyCategories();
  let weekUncertainSeconds = 0;
  let weekAmbiguousSeconds = 0;
  let weekUnassignedSeconds = 0;
  let weekEligibleSeconds = 0;
  let weekStatusChangeUncertainSeconds = 0;

  const taskHasInferredIp = (taskId, t0, t1) => statusCoverage.inferredInProgress.some(
    (w) => w.pacaTaskId === taskId && intervalOverlapSeconds(t0, t1, w.startMs, w.endMs) > 0,
  );
  const sliceHasStatusChangeUncertain = (t0, t1) => statusCoverage.uncertainChange.some(
    (w) => intervalOverlapSeconds(t0, t1, w.startMs, w.endMs) > 0,
  );

  const cardMeta = new Map(); // pacaTaskId → meta
  const ensureCard = (w) => {
    if (!w?.pacaTaskId) return;
    const prev = cardMeta.get(w.pacaTaskId) || {
      pacaTaskId: w.pacaTaskId,
      cardKey: w.cardKey,
      title: w.title,
      projectName: w.projectName || null,
      inProgress: false,
      reliableAttribution: false,
      statusInferredInProgress: false,
      attributedSeconds: 0,
    };
    prev.inProgress = prev.inProgress || !!w.inProgress;
    prev.reliableAttribution = true;
    prev.cardKey = prev.cardKey || w.cardKey;
    prev.title = prev.title || w.title;
    cardMeta.set(w.pacaTaskId, prev);
  };
  for (const w of weekAttr) ensureCard(w);
  // Status-inferred IP never invents attribution alone; only annotates known cards.
  for (const w of statusCoverage.inferredInProgress) {
    const meta = cardMeta.get(w.pacaTaskId);
    if (!meta) continue;
    meta.statusInferredInProgress = true;
    meta.inProgress = true;
  }

  const days = [];
  /** @type {Map<string, Record<string, ReturnType<typeof emptyCategories>>>} */
  const cardDayCategories = new Map(); // pacaTaskId → localDate → categorySeconds

  function addCardDayCategory(pacaTaskId, localDate, catKey, secs) {
    if (!pacaTaskId || !catKey || !(secs > 0)) return;
    let byDay = cardDayCategories.get(pacaTaskId);
    if (!byDay) {
      byDay = {};
      cardDayCategories.set(pacaTaskId, byDay);
    }
    if (!byDay[localDate]) byDay[localDate] = emptyCategories();
    byDay[localDate][catKey] += secs;
  }

  for (const localDate of week.days) {
    const dayBound = localDayBounds(localDate);
    const dayEnd = Math.min(dayBound.toMs, week.toMs);
    const dayStart = Math.max(dayBound.fromMs, week.fromMs);
    const dayCats = emptyCategories();
    let dayMeasured = 0;
    let dayEligible = 0;
    let dayAmbiguous = 0;
    let dayUnassigned = 0;
    let dayUncertain = 0;
    let dayStatusChangeUncertain = 0;

    if (dayEnd > dayStart) {
      const pieces = await measuredActiveIntervals(db, dayStart, dayEnd, nowMs);
      dayMeasured = Math.round(unionIntervalSeconds(pieces.map((p) => [p.startMs, p.endMs])));

      for (const piece of pieces) {
        const slices = splitByBoundaries(piece, boundaries);
        for (const slice of slices) {
          const secs = slice.seconds;
          if (!(secs > 0)) continue;

          // Exact status-change time between polls is unknown → review, not allocated
          if (sliceHasStatusChangeUncertain(slice.startMs, slice.endMs)) {
            dayStatusChangeUncertain += secs;
            weekStatusChangeUncertainSeconds += secs;
            const coveringForMeta = cardsCovering(weekAttr, slice.startMs, slice.endMs);
            for (const c of coveringForMeta) ensureCard(c);
            continue;
          }

          const covering = cardsCovering(weekAttr, slice.startMs, slice.endMs);

          const resolved = await resolveSliceCardAttribution(db, {
            startMs: slice.startMs,
            endMs: slice.endMs,
            covering,
            candidates: evidenceCandidates,
            nowMs,
            stickySelectedAtMs,
            cutoffMs: evidenceCutoffMs,
          });

          if (resolved.decision === 'unassigned') {
            dayUnassigned += secs;
            weekUnassignedSeconds += secs;
            continue;
          }

          if (resolved.decision === 'ambiguous') {
            dayAmbiguous += secs;
            weekAmbiguousSeconds += secs;
            for (const c of covering) ensureCard(c);
            continue;
          }

          if (resolved.decision === 'uncertain') {
            dayUncertain += secs;
            weekUncertainSeconds += secs;
            for (const c of covering) ensureCard(c);
            continue;
          }

          // sticky | attribute — exactly one card; classified → eligible; else review
          const card = resolved.card;
          if (!card?.pacaTaskId) {
            dayUncertain += secs;
            weekUncertainSeconds += secs;
            continue;
          }
          ensureCard(card);
          const meta = cardMeta.get(card.pacaTaskId);
          if (taskHasInferredIp(card.pacaTaskId, slice.startMs, slice.endMs)) {
            meta.statusInferredInProgress = true;
            meta.inProgress = true;
          }
          meta.attributedSeconds += secs;

          const classified = await classifySegment(db, slice, { pacaTaskId: card.pacaTaskId });
          const catKey = mapPhaseToCategory(classified.phase);
          if (catKey) {
            // Mutually exclusive with uncertain/ambiguous/unassigned/status-change
            dayEligible += secs;
            weekEligibleSeconds += secs;
            dayCats[catKey] += secs;
            weekCategorySeconds[catKey] += secs;
            addCardDayCategory(card.pacaTaskId, localDate, catKey, secs);
          } else {
            dayUncertain += secs;
            weekUncertainSeconds += secs;
          }
        }
      }
    }

    const roundCats = emptyCategories();
    for (const k of ALLOCATOR_CATEGORY_KEYS) roundCats[k] = Math.round(dayCats[k]);
    const dayEligibleR = Math.round(dayEligible);
    const dayAmbiguousR = Math.round(dayAmbiguous);
    const dayUnassignedR = Math.round(dayUnassigned);
    const dayUncertainR = Math.round(dayUncertain);
    const dayStatusChangeR = Math.round(dayStatusChangeUncertain);
    days.push({
      localDate,
      weekday: parseLocalDate(localDate).toLocaleDateString('en-US', { weekday: 'long' }),
      measuredActiveSeconds: dayMeasured,
      eligibleSeconds: dayEligibleR,
      ambiguousSeconds: dayAmbiguousR,
      unassignedSeconds: dayUnassignedR,
      uncertainSeconds: dayUncertainR,
      statusChangeUncertainSeconds: dayStatusChangeR,
      // Day review bucket (measured partition; excludes allocated story-point estimates)
      reviewRequiredSeconds: dayAmbiguousR + dayUnassignedR + dayUncertainR + dayStatusChangeR,
      categories: roundCats,
    });
  }

  // Round week category buckets once for the allocator (integer seconds)
  for (const k of ALLOCATOR_CATEGORY_KEYS) {
    weekCategorySeconds[k] = Math.round(weekCategorySeconds[k]);
  }
  weekUncertainSeconds = Math.round(weekUncertainSeconds);
  weekAmbiguousSeconds = Math.round(weekAmbiguousSeconds);
  weekUnassignedSeconds = Math.round(weekUnassignedSeconds);
  weekEligibleSeconds = Math.round(weekEligibleSeconds);
  weekStatusChangeUncertainSeconds = Math.round(weekStatusChangeUncertainSeconds);

  const weekMeasuredPieces = await measuredActiveIntervals(db, week.fromMs, week.toMs, nowMs);
  const measuredActiveSeconds = Math.round(
    unionIntervalSeconds(weekMeasuredPieces.map((p) => [p.startMs, p.endMs])),
  );

  // Build allocator card list with story points
  const allocatorCards = [];
  for (const meta of cardMeta.values()) {
    const ov = overrideById.get(meta.pacaTaskId);
    const manual = manualSp.get(meta.pacaTaskId);
    const spRaw = ov?.storyPoints ?? manual?.manualStoryPoints ?? null;
    allocatorCards.push({
      pacaTaskId: meta.pacaTaskId,
      cardKey: ov?.cardKey || meta.cardKey,
      title: ov?.title || meta.title,
      storyPoints: spRaw,
      inProgress: meta.inProgress,
      reliableAttribution: meta.reliableAttribution,
      statusInferredInProgress: !!meta.statusInferredInProgress,
      attributedSeconds: meta.attributedSeconds,
    });
  }

  const allocation = allocateTimeByStoryPoints({
    unit: 'seconds',
    categorySeconds: weekCategorySeconds,
    uncertainSeconds: weekUncertainSeconds,
    mapUncertainToMiscellaneous: mapUncertain,
    ambiguousSeconds: weekAmbiguousSeconds,
    unassignedSeconds: weekUnassignedSeconds,
    cards: allocatorCards,
  });

  // Status-change uncertainty is review-only and never silently assigned to cards
  if (weekStatusChangeUncertainSeconds > 0) {
    allocation.review.parts.push({
      reason: 'status_change_uncertain',
      seconds: weekStatusChangeUncertainSeconds,
    });
    allocation.review.totalSeconds += weekStatusChangeUncertainSeconds;
  }

  // Measured partition (mutually exclusive; no double-count):
  // measured ≈ eligible(classified) + uncertain + ambiguous + unassigned + statusChange
  const reviewRequiredFromMeasuredSeconds = weekUncertainSeconds
    + weekAmbiguousSeconds
    + weekUnassignedSeconds
    + weekStatusChangeUncertainSeconds;
  const partsSumSeconds = weekEligibleSeconds + reviewRequiredFromMeasuredSeconds;

  const originalMeasured = {
    measuredActiveSeconds,
    // Classified single-card attributed seconds only (allocator category pool).
    // Does NOT include uncertain classification — that stays in review.
    eligibleSeconds: weekEligibleSeconds,
    ambiguousSeconds: weekAmbiguousSeconds,
    unassignedSeconds: weekUnassignedSeconds,
    uncertainSeconds: weekUncertainSeconds,
    statusChangeUncertainSeconds: weekStatusChangeUncertainSeconds,
    reviewRequiredSeconds: reviewRequiredFromMeasuredSeconds,
    categorySeconds: { ...weekCategorySeconds },
    note: 'Idle-excluded exclusive measured active time, partitioned before story-point allocation. '
      + 'eligibleSeconds = classified attributed categories only; uncertain/ambiguous/unassigned/'
      + 'status-change seconds are review-required and never counted as eligible. '
      + 'AI events add no seconds. Allocated hours are estimates and are not added to measured.',
  };

  const reviewTotal = allocation.review.totalSeconds;
  const allocated = allocation.allocatedTotalSeconds;
  const dayMeasuredSum = days.reduce((s, d) => s + d.measuredActiveSeconds, 0);
  const hasStatusObservations = statusCoverage.observationCount > 0;
  // Allow ±1s: day unions vs week union can differ by a rounding second at midnight seams.
  const measuredPartsMatch = Math.abs(partsSumSeconds - measuredActiveSeconds) <= 1;

  return {
    mode: week.mode || 'weekly',
    week: {
      mode: week.mode || 'weekly',
      weekStartLocal: week.weekStartLocal,
      weekEndLocal: week.weekEndLocal,
      days: week.days,
      fromMs: week.fromMs,
      toMs: week.toMs,
      fromIso: week.fromIso,
      toIso: week.toIso,
    },
    originalMeasured,
    days,
    cards: allocatorCards.map((c) => {
      const sp = validateStoryPoints(c.storyPoints);
      const isManual = /^MANUAL-\d+$/i.test(String(c.pacaTaskId || ''));
      // Manual tasks do not invent Paca story points; SP attention applies to Paca cards only.
      const needsAttention = !isManual && c.reliableAttribution && !sp.ok;
      const rawDays = cardDayCategories.get(c.pacaTaskId) || {};
      const dailyCategorySeconds = {};
      for (const localDate of week.days) {
        const cats = emptyCategories();
        const src = rawDays[localDate];
        if (src) {
          for (const k of ALLOCATOR_CATEGORY_KEYS) cats[k] = Math.round(src[k] || 0);
        }
        dailyCategorySeconds[localDate] = cats;
      }
      return {
        ...c,
        storyPoints: sp.ok ? sp.value : null,
        needsAttention,
        attentionLabel: needsAttention ? 'Needs attention' : null,
        allocatable: !isManual && (c.inProgress || c.reliableAttribution) && sp.ok,
        isManual: isManual || undefined,
        source: isManual ? 'manual' : undefined,
        status: isManual ? (c.status || 'Manual') : c.status,
        // Measured attributed+classified seconds per local day (not story-point estimates)
        dailyCategorySeconds,
      };
    }),
    allocation,
    review: allocation.review,
    needsAttention: allocation.needsAttention,
    reconciliation: {
      measuredActiveSeconds,
      dayMeasuredSum,
      dayMeasuredMatchesExclusive: Math.abs(dayMeasuredSum - measuredActiveSeconds) <= 1,
      eligibleSeconds: weekEligibleSeconds,
      reviewRequiredFromMeasuredSeconds,
      // allocation.review may also include no_allocatable_cards (eligible pool moved to review
      // when no card can receive SP split). That is not an extra measured second.
      reviewTotalSeconds: reviewTotal,
      allocatedTotalSeconds: allocated,
      partsSumSeconds,
      // Primary invariant: exclusive partition of measured active time
      measuredEqualsEligiblePlusReview: measuredPartsMatch,
      allocationMatches: allocation.reconciliation.matches,
      invariantNote:
        'measuredActiveSeconds = eligibleSeconds + reviewRequiredFromMeasuredSeconds '
        + '(±1s). eligibleSeconds is classified attributed time only; review covers uncertain, '
        + 'ambiguous, unassigned, and status-change. Allocated story-point totals are estimates '
        + 'drawn from eligibleSeconds and must not invent measured time.',
    },
    statusHistory: {
      observationCount: statusCoverage.observationCount,
      taskCount: statusCoverage.taskCount,
      earliestObservationMs: statusCoverage.earliestObservationMs,
      inferredInProgressIntervals: statusCoverage.inferredInProgress.length,
      uncertainChangeIntervals: statusCoverage.uncertainChange.length,
      statusChangeUncertainSeconds: weekStatusChangeUncertainSeconds,
      unknownBeforeFirst: true,
      notes: statusCoverage.notes,
    },
    limitations: {
      historicalPacaStatusMissing: !hasStatusObservations,
      historicalPacaStatusPartial: hasStatusObservations,
      historicalPacaStatusNote: hasStatusObservations
        ? 'Local status history exists from polling onward. Periods before the first observation '
          + 'are unknown. In Progress between two In Progress polls is inferred; inter-poll status '
          + 'changes are review-required. Sticky attribution remains the fallback for card assignment.'
        : 'No local Paca status observations yet. In Progress is inferred from sticky attribution '
          + 'status_label when present; any sticky interval counts as reliable task attribution.',
      aiAddsNoWorkingTime: true,
      allocationIsEstimate: true,
      submittedSnapshotsImmutable: true,
    },
    empty: measuredActiveSeconds === 0 && allocatorCards.length === 0,
  };
}
