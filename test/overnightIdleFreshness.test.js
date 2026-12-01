/**
 * Phase 3 Step 18 — overnight idle across IST midnight + check-in freshness.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  idleWindowsFromRows,
  isHistoricalOrphanIdle,
  HISTORICAL_ORPHAN_MIN_WALL_MS,
  IDLE_CONTRIBUTION_MAX_MS,
  COLLECTOR_STALE_MS,
  subtractIntervals,
  unionIntervalSeconds,
  activeBrowsingSeconds,
  buildAnalytics,
} from '../src/services/analytics.js';
import { localDayBounds } from '../src/services/weeklyTimeReport.js';

const PREV = localDayBounds('2026-11-29');
const CUR = localDayBounds('2026-11-30');
const HOUR = 3600_000;
const MIN = 60_000;

function idleSecs(row, day, nowMs, opts = {}) {
  const wins = idleWindowsFromRows([row], nowMs, {
    fromMs: day.fromMs,
    toMs: day.toMs,
    ...opts,
  });
  return unionIntervalSeconds(wins);
}

function overnightRow(preMs, postMs) {
  const start = CUR.fromMs - preMs;
  const end = CUR.fromMs + postMs;
  return {
    started_at: new Date(start).toISOString(),
    ended_at: new Date(end).toISOString(),
  };
}

test('HISTORICAL_ORPHAN_MIN_WALL_MS is 24 hours (overnight stays genuine)', () => {
  assert.equal(HISTORICAL_ORPHAN_MIN_WALL_MS, 24 * HOUR);
  assert.ok(HISTORICAL_ORPHAN_MIN_WALL_MS > 8 * HOUR);
  assert.ok(HISTORICAL_ORPHAN_MIN_WALL_MS > IDLE_CONTRIBUTION_MAX_MS);
});

test('genuine 1-hour overnight idle subtracts on both prev and cur IST days', () => {
  const row = overnightRow(30 * MIN, 30 * MIN);
  const end = Date.parse(row.ended_at);
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs }), false);
  assert.equal(idleSecs(row, PREV, end), 1800);
  assert.equal(idleSecs(row, CUR, end), 1800);
});

test('genuine 2-hour overnight idle subtracts on both days', () => {
  const row = overnightRow(HOUR, HOUR);
  const end = Date.parse(row.ended_at);
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs }), false);
  assert.equal(idleSecs(row, PREV, end), 3600);
  assert.equal(idleSecs(row, CUR, end), 3600);
});

test('genuine 8-hour overnight idle (1h pre / 7h post) subtracts on both days', () => {
  const row = overnightRow(HOUR, 7 * HOUR);
  const end = Date.parse(row.ended_at);
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs }), false);
  assert.equal(idleSecs(row, PREV, end), 3600);
  assert.equal(idleSecs(row, CUR, end), 7 * 3600);
});

test('genuine 8-hour overnight (2h pre / 6h post) subtracts full intersection on cur day', () => {
  const row = overnightRow(2 * HOUR, 6 * HOUR);
  const end = Date.parse(row.ended_at);
  assert.equal(idleSecs(row, PREV, end), 2 * 3600);
  assert.equal(idleSecs(row, CUR, end), 6 * 3600);
});

test('genuine same-day 1-hour and 2-hour closed idle subtract fully', () => {
  const t0 = Date.parse('2026-11-30T10:00:00.000Z');
  const row1h = {
    started_at: new Date(t0).toISOString(),
    ended_at: new Date(t0 + HOUR).toISOString(),
  };
  const row2h = {
    started_at: new Date(t0).toISOString(),
    ended_at: new Date(t0 + 2 * HOUR).toISOString(),
  };
  assert.equal(idleSecs(row1h, CUR, t0 + HOUR), 3600);
  assert.equal(idleSecs(row2h, CUR, t0 + 2 * HOUR), 7200);
  assert.equal(isHistoricalOrphanIdle(row2h, { fromMs: CUR.fromMs }), false);
});

test('historical October-to-November mega-orphan does not wipe today', () => {
  const row = {
    started_at: '2026-10-15T09:46:38.709Z',
    ended_at: '2026-11-30T11:06:29.995Z',
  };
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs }), true);
  const focus = [[
    Date.parse('2026-11-30T06:56:00.000Z'),
    Date.parse('2026-11-30T08:00:00.000Z'),
  ]];
  const idle = idleWindowsFromRows([row], Date.parse('2026-11-30T12:00:00.000Z'), {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
  });
  assert.equal(idle.length, 0);
  assert.equal(unionIntervalSeconds(subtractIntervals(focus, idle)), 64 * 60);
});

test('open idle 30/45/120 minutes with fresh check-in and stale Mac still subtracts', () => {
  const idleStart = Date.parse('2026-11-30T10:00:00.000Z');
  for (const mins of [30, 45, 120]) {
    const now = idleStart + mins * MIN;
    const row = { started_at: new Date(idleStart).toISOString(), ended_at: null };
    const secs = idleSecs(row, CUR, now, {
      checkInLastAtMs: now - 30_000, // fresh check-in
      macLastEventAtMs: idleStart, // frozen at idleStarted
      agentStaleMs: COLLECTOR_STALE_MS,
    });
    assert.equal(secs, mins * 60, `expected ${mins}m open idle subtracted`);
  }
});

test('open idle with genuinely stale check-ins freezes (no unlimited subtract)', () => {
  const idleStart = Date.parse('2026-11-30T10:00:00.000Z');
  const lastCheckIn = idleStart + 10 * MIN;
  const now = idleStart + 120 * MIN;
  const row = { started_at: new Date(idleStart).toISOString(), ended_at: null };
  const idle = idleWindowsFromRows([row], now, {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    checkInLastAtMs: lastCheckIn,
    macLastEventAtMs: idleStart,
    agentStaleMs: COLLECTOR_STALE_MS,
  });
  assert.equal(unionIntervalSeconds(idle), 10 * 60);
  const focus = [[idleStart - 5 * MIN, now]];
  const measured = unionIntervalSeconds(subtractIntervals(focus, idle));
  // 5m before idle + (120-10)m after freeze = 5 + 110 = 115m
  assert.equal(measured, 115 * 60);
});

test('temporary check-in interruption then recovery resumes open-idle subtract', () => {
  const idleStart = Date.parse('2026-11-30T10:00:00.000Z');
  const row = { started_at: new Date(idleStart).toISOString(), ended_at: null };
  const interruptedAt = idleStart + 40 * MIN;
  const duringGap = idleStart + 50 * MIN;
  const now = idleStart + 90 * MIN;
  const recoveredAt = now - 30_000; // check-in resumed near now

  const during = idleWindowsFromRows([row], duringGap, {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    checkInLastAtMs: interruptedAt, // age 10m < 15m → still fresh
    agentStaleMs: COLLECTOR_STALE_MS,
  });
  assert.equal(unionIntervalSeconds(during), 50 * 60);

  const staleGap = idleWindowsFromRows([row], idleStart + 60 * MIN, {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    checkInLastAtMs: interruptedAt, // age 20m > 15m → freeze at interruptedAt
    agentStaleMs: COLLECTOR_STALE_MS,
  });
  assert.equal(unionIntervalSeconds(staleGap), 40 * 60);

  const recovered = idleWindowsFromRows([row], now, {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    checkInLastAtMs: recoveredAt,
    agentStaleMs: COLLECTOR_STALE_MS,
  });
  assert.equal(unionIntervalSeconds(recovered), 90 * 60);
});

test('daily reconciliation: exclusive focus minus overnight idle does not invent seconds', () => {
  const row = overnightRow(HOUR, HOUR);
  const end = Date.parse(row.ended_at);
  const focusPrev = [[PREV.toMs - 2 * HOUR, PREV.toMs]];
  const focusCur = [[CUR.fromMs, CUR.fromMs + 3 * HOUR]];
  const idlePrev = idleWindowsFromRows([row], end, { fromMs: PREV.fromMs, toMs: PREV.toMs });
  const idleCur = idleWindowsFromRows([row], end, { fromMs: CUR.fromMs, toMs: CUR.toMs });
  const mPrev = unionIntervalSeconds(subtractIntervals(focusPrev, idlePrev));
  const mCur = unionIntervalSeconds(subtractIntervals(focusCur, idleCur));
  assert.equal(mPrev, 3600); // 2h focus − 1h idle
  assert.equal(mCur, 2 * 3600); // 3h focus − 1h idle
  assert.equal(
    mPrev + mCur + idleSecs(row, PREV, end) + idleSecs(row, CUR, end),
    5 * 3600,
  );
});

test('active browsing excludes full overnight idle on current day', () => {
  const row = overnightRow(30 * MIN, 90 * MIN); // 2h total, 1.5h on cur
  const end = Date.parse(row.ended_at);
  const idle = idleWindowsFromRows([row], end, { fromMs: CUR.fromMs, toMs: CUR.toMs });
  assert.equal(unionIntervalSeconds(idle), 90 * 60);
  const chromeFocus = subtractIntervals([[CUR.fromMs, CUR.fromMs + 3 * HOUR]], idle);
  const tabs = [[CUR.fromMs, CUR.fromMs + 3 * HOUR]];
  assert.equal(activeBrowsingSeconds(tabs, chromeFocus), (3 * HOUR - 90 * MIN) / 1000);
});

test('buildAnalytics overnight idle reduces tracked app on cur day without inventing time', () => {
  const row = overnightRow(HOUR, 2 * HOUR);
  const end = Date.parse(row.ended_at);
  const result = buildAnalytics({
    appSessions: [{
      id: 'c1',
      app_name: 'Cursor',
      bundle_identifier: 'com.todesktop.230313mzl4w4u92',
      started_at: new Date(CUR.fromMs).toISOString(),
      ended_at: new Date(CUR.fromMs + 4 * HOUR).toISOString(),
    }],
    tabSessions: [],
    idlePeriods: [row],
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    nowMs: end,
    checkInLastAtMs: end,
  });
  // 4h focus − 2h idle = 2h
  assert.equal(result.summary.totalTrackedAppSeconds, 2 * 3600);
});

test('pre-range closed idle under 24h wall is not an orphan (uncertain → genuine)', () => {
  const start = CUR.fromMs - 3 * HOUR;
  const end = CUR.fromMs + HOUR;
  const row = {
    started_at: new Date(start).toISOString(),
    ended_at: new Date(end).toISOString(),
  };
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs }), false);
  assert.equal(idleSecs(row, CUR, end), 3600);
});

test('ancient open idle skipped even with fresh check-in (orphan protection)', () => {
  const row = {
    started_at: '2026-10-15T09:46:38.709Z',
    ended_at: null,
  };
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: CUR.fromMs, nowMs: now }), true);
  const idle = idleWindowsFromRows([row], now, {
    fromMs: CUR.fromMs,
    toMs: CUR.toMs,
    checkInLastAtMs: now - 30_000,
  });
  assert.deepEqual(idle, []);
});
