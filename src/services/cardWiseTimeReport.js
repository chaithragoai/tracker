/**
 * Card-wise Time Report — measured app-focus attributed to exactly one sticky
 * Paca card, classified into phases. Does not invent time, write to Paca, or
 * change attribution. Ambiguous / unassigned / status-change-uncertain slices
 * are excluded from every card. Single-card phase-uncertain time is Unclassified.
 *
 * Reuses Weekly Time Report measurement + sticky attribution helpers.
 */

import { unionIntervalSeconds } from './analytics.js';
import { ALLOCATOR_CATEGORY_KEYS } from './pacaTimeAllocator.js';
import {
  deriveStatusCoverage,
  intervalOverlapSeconds,
} from './pacaStatusHistory.js';
import {
  REPORT_TIMEZONE,
  formatLocalDate,
  addLocalDays,
  istMidnightUtcMs,
  localDayBounds,
  measuredActiveIntervals,
  loadAttributionWindows,
  cardsCovering,
  splitByBoundaries,
  classifySegment,
  mapPhaseToCategory,
} from './weeklyTimeReport.js';
import {
  EVIDENCE_ATTRIBUTION_FROM_MS,
  listEvidenceEligibleCandidates,
  resolveSliceCardAttribution,
} from './cardEvidenceAttribution.js';
import { getAttributionState } from './pacaAttribution.js';

/** Max inclusive calendar days for one card-wise query (safety cap). */
export const CARD_WISE_MAX_DAYS = 400;

export const CARD_WISE_PHASE_KEYS = Object.freeze([
  ...ALLOCATOR_CATEGORY_KEYS,
  'unclassified',
]);

export const CARD_WISE_PHASE_LABELS = Object.freeze({
  planning: 'Planning',
  development: 'Development',
  debugging: 'Debugging',
  testing: 'Testing / QA',
  documentation: 'Documentation',
  research: 'Research',
  miscellaneous: 'Miscellaneous',
  unclassified: 'Unclassified',
});

function emptyPhases() {
  return Object.fromEntries(CARD_WISE_PHASE_KEYS.map((k) => [k, 0]));
}

function listLocalDaysInclusive(fromLocal, toLocal) {
  const fromMs = istMidnightUtcMs(fromLocal);
  const toMs = istMidnightUtcMs(toLocal);
  if (toMs < fromMs) throw new Error('end_before_start');
  const days = [];
  let cursor = String(fromLocal).trim();
  const endDay = String(toLocal).trim();
  while (istMidnightUtcMs(cursor) <= istMidnightUtcMs(endDay)) {
    days.push(cursor);
    cursor = addLocalDays(cursor, 1);
    if (days.length > CARD_WISE_MAX_DAYS) throw new Error('range_too_long');
  }
  if (!days.length) throw new Error('invalid_range_dates');
  return days;
}

function rangeBounds(fromLocal, toLocal) {
  const days = listLocalDaysInclusive(fromLocal, toLocal);
  const fromMs = istMidnightUtcMs(days[0]);
  const toMs = istMidnightUtcMs(addLocalDays(days[days.length - 1], 1));
  return {
    fromLocal: days[0],
    toLocal: days[days.length - 1],
    days,
    dayCount: days.length,
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    timeZone: REPORT_TIMEZONE,
  };
}

/**
 * Resolve Asia/Kolkata date bounds for day / presets / custom / all-history.
 *
 * Precedence:
 * 1. fromLocal + toLocal → custom range
 * 2. day (YYYY-MM-DD) → that single IST day
 * 3. preset today | yesterday | 7d | all
 * 4. default today
 *
 * Invalid day/from/to formats throw (do not silently fall back to today).
 */
export async function resolveCardWiseRange(db, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const today = formatLocalDate(nowMs);
  const preset = String(options.preset || options.range || '').toLowerCase();

  if (options.fromLocal && options.toLocal) {
    return { ...rangeBounds(options.fromLocal, options.toLocal), preset: 'custom', nowMs };
  }
  if (options.fromLocal || options.toLocal) {
    throw new Error('invalid_range_dates');
  }

  if (options.day != null && options.day !== '') {
    const day = String(options.day).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('invalid_range_dates');
    // Validate civil date via istMidnightUtcMs
    istMidnightUtcMs(day);
    return { ...rangeBounds(day, day), preset: 'day', nowMs, day };
  }

  if (preset === 'today') {
    return { ...rangeBounds(today, today), preset: 'today', nowMs };
  }
  if (preset === 'yesterday') {
    const day = addLocalDays(today, -1);
    return { ...rangeBounds(day, day), preset: 'yesterday', nowMs };
  }
  if (preset === '7d' || preset === 'last7' || preset === 'last_7_days') {
    const start = addLocalDays(today, -6);
    return { ...rangeBounds(start, today), preset: '7d', nowMs };
  }
  if (preset === 'all' || preset === 'all_history') {
    let minIso = null;
    try {
      const attr = await db.prepare(`
        SELECT MIN(started_at) AS min_at FROM paca_attribution_intervals
      `).get();
      if (attr?.min_at) minIso = attr.min_at;
    } catch { /* ignore */ }
    try {
      const apps = await db.prepare(`
        SELECT MIN(started_at) AS min_at FROM app_sessions
      `).get();
      if (apps?.min_at && (!minIso || String(apps.min_at) < String(minIso))) {
        minIso = apps.min_at;
      }
    } catch { /* ignore */ }
    if (!minIso) {
      return { ...rangeBounds(today, today), preset: 'all', nowMs, emptyHistory: true };
    }
    const fromLocal = formatLocalDate(Date.parse(minIso));
    return { ...rangeBounds(fromLocal, today), preset: 'all', nowMs };
  }

  if (preset && preset !== 'today') {
    // Unknown preset — do not silently return today
    throw new Error('invalid_range_dates');
  }

  return { ...rangeBounds(today, today), preset: 'today', nowMs };
}

function sumPhases(phases) {
  return CARD_WISE_PHASE_KEYS.reduce((s, k) => s + (phases[k] || 0), 0);
}

/**
 * Build card-wise measured time report for a local date range.
 */
export async function buildCardWiseTimeReport(db, options = {}) {
  const range = await resolveCardWiseRange(db, options);
  const { fromMs, toMs, days, nowMs } = range;

  const weekAttr = await loadAttributionWindows(db, fromMs, toMs, nowMs);
  const statusCoverage = await deriveStatusCoverage(db, fromMs, toMs, nowMs);

  const boundarySet = new Set();
  for (const w of weekAttr) {
    boundarySet.add(w.startMs);
    boundarySet.add(w.endMs);
  }
  for (const w of statusCoverage.uncertainChange) {
    boundarySet.add(w.startMs);
    boundarySet.add(w.endMs);
  }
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

  const sliceHasStatusChangeUncertain = (t0, t1) => statusCoverage.uncertainChange.some(
    (w) => intervalOverlapSeconds(t0, t1, w.startMs, w.endMs) > 0,
  );

  /** @type {Map<string, { pacaTaskId: string, cardKey: string|null, title: string|null, byDay: Map<string, ReturnType<typeof emptyPhases>> }>} */
  const cards = new Map();

  function ensureCard(w) {
    if (!w?.pacaTaskId) return null;
    let row = cards.get(w.pacaTaskId);
    if (!row) {
      row = {
        pacaTaskId: w.pacaTaskId,
        cardKey: w.cardKey || null,
        title: w.title || null,
        byDay: new Map(),
      };
      cards.set(w.pacaTaskId, row);
    } else {
      row.cardKey = row.cardKey || w.cardKey || null;
      row.title = row.title || w.title || null;
    }
    return row;
  }

  function addSeconds(card, localDate, phaseKey, secs) {
    if (!(secs > 0) || !card || !phaseKey) return;
    let day = card.byDay.get(localDate);
    if (!day) {
      day = emptyPhases();
      card.byDay.set(localDate, day);
    }
    day[phaseKey] += secs;
  }

  let excludedUnassignedSeconds = 0;
  let excludedAmbiguousSeconds = 0;
  let excludedUncertainSeconds = 0;
  let excludedStatusChangeSeconds = 0;
  let measuredActiveSeconds = 0;

  for (const localDate of days) {
    const dayBound = localDayBounds(localDate);
    const dayEnd = Math.min(dayBound.toMs, toMs);
    const dayStart = Math.max(dayBound.fromMs, fromMs);
    if (!(dayEnd > dayStart)) continue;

    const pieces = await measuredActiveIntervals(db, dayStart, dayEnd, nowMs);
    measuredActiveSeconds += unionIntervalSeconds(pieces.map((p) => [p.startMs, p.endMs]));

    for (const piece of pieces) {
      const slices = splitByBoundaries(piece, boundaries);
      for (const slice of slices) {
        const secs = slice.seconds;
        if (!(secs > 0)) continue;

        if (sliceHasStatusChangeUncertain(slice.startMs, slice.endMs)) {
          excludedStatusChangeSeconds += secs;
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
          excludedUnassignedSeconds += secs;
          continue;
        }
        if (resolved.decision === 'ambiguous') {
          excludedAmbiguousSeconds += secs;
          continue;
        }
        if (resolved.decision === 'uncertain') {
          // Mode B uncertain without sticky fallback (no covering sticky / unresolved).
          // Weak evidence WITH covering sticky is resolved as decision=sticky upstream.
          excludedUncertainSeconds += secs;
          continue;
        }

        const w = resolved.card;
        if (!w?.pacaTaskId) {
          excludedUncertainSeconds += secs;
          continue;
        }
        const card = ensureCard(w);
        const classified = await classifySegment(db, slice, { pacaTaskId: w.pacaTaskId });
        const catKey = mapPhaseToCategory(classified.phase);
        addSeconds(card, localDate, catKey || 'unclassified', secs);
      }
    }
  }

  measuredActiveSeconds = Math.round(measuredActiveSeconds);
  excludedUnassignedSeconds = Math.round(excludedUnassignedSeconds);
  excludedAmbiguousSeconds = Math.round(excludedAmbiguousSeconds);
  excludedUncertainSeconds = Math.round(excludedUncertainSeconds);
  excludedStatusChangeSeconds = Math.round(excludedStatusChangeSeconds);

  const cardRows = [];
  let overallTotalSeconds = 0;
  const overallPhases = emptyPhases();

  for (const card of cards.values()) {
    const dayRows = [];
    const totals = emptyPhases();
    for (const localDate of [...card.byDay.keys()].sort()) {
      const phases = emptyPhases();
      const src = card.byDay.get(localDate);
      for (const k of CARD_WISE_PHASE_KEYS) {
        phases[k] = Math.round(src[k] || 0);
        totals[k] += phases[k];
      }
      const dayTotal = sumPhases(phases);
      if (dayTotal <= 0) continue;
      dayRows.push({
        localDate,
        phases,
        totalSeconds: dayTotal,
      });
    }
    if (!dayRows.length) continue;

    for (const k of CARD_WISE_PHASE_KEYS) {
      totals[k] = Math.round(totals[k]);
      overallPhases[k] += totals[k];
    }
    const grandTotalSeconds = sumPhases(totals);
    overallTotalSeconds += grandTotalSeconds;
    const daySum = dayRows.reduce((s, d) => s + d.totalSeconds, 0);

    cardRows.push({
      pacaTaskId: card.pacaTaskId,
      cardKey: card.cardKey || card.pacaTaskId,
      title: card.title || null,
      datesWorked: dayRows.length,
      totalSeconds: grandTotalSeconds,
      phases: totals,
      days: dayRows,
      reconciliation: {
        daySumEqualsCardTotal: Math.abs(daySum - grandTotalSeconds) <= 0,
        phaseSumEqualsCardTotal: Math.abs(sumPhases(totals) - grandTotalSeconds) <= 0,
      },
    });
  }

  cardRows.sort((a, b) => b.totalSeconds - a.totalSeconds
    || String(a.cardKey).localeCompare(String(b.cardKey)));

  const cardsPhaseSum = cardRows.reduce((s, c) => s + c.totalSeconds, 0);
  const excludedTotal = excludedUnassignedSeconds
    + excludedAmbiguousSeconds
    + excludedUncertainSeconds
    + excludedStatusChangeSeconds;

  return {
    range: {
      preset: range.preset,
      fromLocal: range.fromLocal,
      toLocal: range.toLocal,
      fromIso: range.fromIso,
      toIso: range.toIso,
      dayCount: days.length,
    },
    phaseKeys: [...CARD_WISE_PHASE_KEYS],
    phaseLabels: { ...CARD_WISE_PHASE_LABELS },
    cards: cardRows,
    overall: {
      cardCount: cardRows.length,
      totalSeconds: overallTotalSeconds,
      phases: overallPhases,
    },
    excluded: {
      unassignedSeconds: excludedUnassignedSeconds,
      ambiguousSeconds: excludedAmbiguousSeconds,
      uncertainSeconds: excludedUncertainSeconds,
      statusChangeUncertainSeconds: excludedStatusChangeSeconds,
      totalSeconds: excludedTotal,
      note: 'Excluded from every card: unassigned (no sticky), ambiguous (multiple cards), evidence-uncertain (multi-IP weak/conflict), and status-change-uncertain slices.',
    },
    measuredActiveSeconds,
    reconciliation: {
      cardsTotalEqualsOverall: Math.abs(cardsPhaseSum - overallTotalSeconds) <= 0,
      // Measured wall may exceed card totals because excluded slices stay off cards.
      measuredMinusExcludedApproxCards: Math.abs(
        (measuredActiveSeconds - excludedTotal) - overallTotalSeconds,
      ) <= 1,
    },
    limitations: {
      testingAndQaNotSeparable: true,
      testingAndQaNote:
        'Testing and QA are stored as one phase category (testing / “Testing / QA”). '
        + 'They cannot be split without guessing.',
      unclassifiedIsPhaseUncertainOnly: true,
      unclassifiedNote:
        'Unclassified is single-card attributed time whose phase could not be classified reliably. '
        + 'Unassigned and ambiguous measured time are not shown on any card.',
      aiAddsNoWorkingTime: true,
      noSchemaChange: true,
    },
    empty: cardRows.length === 0,
  };
}
