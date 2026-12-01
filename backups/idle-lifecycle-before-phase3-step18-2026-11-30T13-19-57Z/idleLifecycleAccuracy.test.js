/**
 * Phase 3 Step 16 — genuine idle full subtract vs historical-orphan cap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  idleWindowsFromRows,
  isHistoricalOrphanIdle,
  IDLE_CONTRIBUTION_MAX_MS,
  COLLECTOR_STALE_MS,
  subtractIntervals,
  unionIntervalSeconds,
  activeBrowsingSeconds,
  buildAnalytics,
} from '../src/services/analytics.js';

const DAY_FROM = Date.parse('2026-11-29T18:30:00.000Z');
const DAY_TO = Date.parse('2026-11-30T18:30:00.000Z');
const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const min = (m) => T0 + m * 60_000;

function measured(focus, idleRows, nowMs, opts = {}) {
  const idle = idleWindowsFromRows(idleRows, nowMs, {
    fromMs: DAY_FROM,
    toMs: DAY_TO,
    ...opts,
  });
  return unionIntervalSeconds(subtractIntervals(focus, idle));
}

test('genuine 30-minute closed idle subtracts fully', () => {
  const focus = [[min(0), min(40)]];
  const idleRows = [{
    started_at: new Date(min(5)).toISOString(),
    ended_at: new Date(min(35)).toISOString(),
  }];
  assert.equal(measured(focus, idleRows, min(40)), 10 * 60);
});

test('genuine 1-hour closed idle subtracts fully (not capped at 30m)', () => {
  const focus = [[min(0), min(70)]];
  const idleRows = [{
    started_at: new Date(min(5)).toISOString(),
    ended_at: new Date(min(65)).toISOString(),
  }];
  assert.equal(measured(focus, idleRows, min(70)), 10 * 60);
});

test('genuine 2-hour closed idle subtracts fully', () => {
  const focus = [[min(0), min(130)]];
  const idleRows = [{
    started_at: new Date(min(5)).toISOString(),
    ended_at: new Date(min(125)).toISOString(),
  }];
  assert.equal(measured(focus, idleRows, min(130)), 10 * 60);
});

test('active open idle over 30 minutes still subtracts while agent is fresh', () => {
  const now = min(90);
  const focus = [[min(0), now]];
  const idleRows = [{
    started_at: new Date(min(5)).toISOString(),
    ended_at: null,
  }];
  const secs = measured(focus, idleRows, now, { macLastEventAtMs: now - 60_000 });
  // 5 min before idle + nothing after → 5 min work
  assert.equal(secs, 5 * 60);
});

test('historical multi-week orphan does not wipe today focus', () => {
  const focus = [[
    Date.parse('2026-11-30T06:56:00.000Z'),
    Date.parse('2026-11-30T08:00:00.000Z'),
  ]];
  const idleRows = [{
    started_at: '2026-10-15T09:46:38.709Z',
    ended_at: '2026-11-30T11:06:29.995Z',
  }];
  assert.equal(isHistoricalOrphanIdle(idleRows[0], { fromMs: DAY_FROM }), true);
  const idle = idleWindowsFromRows(idleRows, Date.parse('2026-11-30T12:00:00.000Z'), {
    fromMs: DAY_FROM,
    toMs: DAY_TO,
  });
  // Cap from Oct 15 → no overlap with today's afternoon focus after range clip
  assert.equal(idle.length, 0);
  assert.equal(unionIntervalSeconds(subtractIntervals(focus, idle)), 64 * 60);
});

test('stale open idle after agent disconnect freezes at last Mac event', () => {
  const now = min(120);
  const lastMac = min(40);
  const focus = [[min(0), now]];
  const idleRows = [{
    started_at: new Date(min(5)).toISOString(),
    ended_at: null,
  }];
  const idle = idleWindowsFromRows(idleRows, now, {
    fromMs: DAY_FROM,
    toMs: DAY_TO,
    macLastEventAtMs: lastMac,
    agentStaleMs: COLLECTOR_STALE_MS,
  });
  // Idle 5→40 only; focus after lastMac not subtracted by open idle
  assert.equal(unionIntervalSeconds(idle), 35 * 60);
  const active = unionIntervalSeconds(subtractIntervals(focus, idle));
  assert.equal(active, (5 + (120 - 40)) * 60);
});

test('same-day long idle is not classified as historical orphan', () => {
  const row = {
    started_at: new Date(min(0)).toISOString(),
    ended_at: new Date(min(120)).toISOString(),
  };
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: DAY_FROM }), false);
});

test('overlapping genuine idle intervals merge without double subtraction', () => {
  const focus = [[min(0), min(60)]];
  const idleRows = [
    { started_at: new Date(min(10)).toISOString(), ended_at: new Date(min(25)).toISOString() },
    { started_at: new Date(min(20)).toISOString(), ended_at: new Date(min(35)).toISOString() },
  ];
  assert.equal(measured(focus, idleRows, min(60)), 35 * 60); // 60 − 25
});

test('browser active browsing uses idle-excluded Chrome focus with full 1h idle', () => {
  const idle = idleWindowsFromRows([{
    started_at: new Date(min(10)).toISOString(),
    ended_at: new Date(min(70)).toISOString(),
  }], min(90), { fromMs: DAY_FROM, toMs: DAY_TO });
  const chromeActive = subtractIntervals([[min(0), min(90)]], idle);
  const tabs = [[min(0), min(90)]];
  assert.equal(activeBrowsingSeconds(tabs, chromeActive), 30 * 60); // 90 − 60 idle
});

test('buildAnalytics genuine long idle reduces tracked app without inventing time', () => {
  const result = buildAnalytics({
    appSessions: [{
      id: 'c1',
      app_name: 'Cursor',
      bundle_identifier: 'com.todesktop.230313mzl4w4u92',
      started_at: new Date(min(0)).toISOString(),
      ended_at: new Date(min(120)).toISOString(),
    }],
    tabSessions: [],
    idlePeriods: [{
      started_at: new Date(min(10)).toISOString(),
      ended_at: new Date(min(100)).toISOString(),
    }],
    fromMs: DAY_FROM,
    toMs: DAY_TO,
    nowMs: min(120),
    macLastEventAtMs: min(120),
  });
  assert.equal(result.summary.totalTrackedAppSeconds, 30 * 60); // 120 − 90
});
