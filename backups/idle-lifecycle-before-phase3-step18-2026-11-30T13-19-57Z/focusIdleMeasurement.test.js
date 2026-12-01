/**
 * Phase 3 Step 9/12 — focus / idle measurement safety (no invented working time).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  idleWindowsFromRows,
  OPEN_IDLE_EXTEND_MAX_MS,
  IDLE_CONTRIBUTION_MAX_MS,
  clampIdleEndMs,
  subtractIntervals,
  mergeIntervals,
  unionIntervalSeconds,
} from '../src/services/analytics.js';
import { classifyWorkKind } from '../src/services/workUnderstanding.js';
import { mapPhaseToCategory } from '../src/services/weeklyTimeReport.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

test('genuine open idle within cap extends to now (HID-idle still subtracts)', () => {
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const start = now - 10 * 60_000; // 10 min open idle
  const windows = idleWindowsFromRows([
    { started_at: new Date(start).toISOString(), ended_at: null },
  ], now);
  assert.equal(windows.length, 1);
  assert.equal(windows[0][0], start);
  assert.equal(windows[0][1], now);
});

test('stale open idle with disconnected agent freezes (does not wipe future focus)', () => {
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const dayFrom = Date.parse('2026-11-29T18:30:00.000Z');
  const staleStart = now - OPEN_IDLE_EXTEND_MAX_MS - HOUR;
  const lastMac = now - 2 * HOUR; // agent stale
  const windows = idleWindowsFromRows([
    { started_at: new Date(staleStart).toISOString(), ended_at: null },
  ], now, { fromMs: dayFrom, macLastEventAtMs: lastMac, agentStaleMs: 15 * 60 * 1000 });
  // Frozen at lastMac; if lastMac <= start, window empty
  assert.ok(windows.length === 0 || windows[0][1] <= lastMac + 1);
});

test('only the latest open idle may extend; older open orphans ignored', () => {
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const older = now - 20 * 60_000;
  const newer = now - 5 * 60_000;
  const windows = idleWindowsFromRows([
    { started_at: new Date(older).toISOString(), ended_at: null },
    { started_at: new Date(newer).toISOString(), ended_at: null },
  ], now);
  assert.equal(windows.length, 1);
  assert.equal(windows[0][0], newer);
  assert.equal(windows[0][1], now);
});

test('closed idle windows subtract only their span — later focus remains', () => {
  const focus = [[Date.parse('2026-11-30T11:00:00.000Z'), Date.parse('2026-11-30T11:10:00.000Z')]];
  const idle = idleWindowsFromRows([
    {
      started_at: '2026-11-30T11:02:00.000Z',
      ended_at: '2026-11-30T11:04:00.000Z',
    },
  ], Date.parse('2026-11-30T12:00:00.000Z'));
  const active = subtractIntervals(focus, idle);
  const secs = unionIntervalSeconds(active);
  assert.equal(secs, 8 * 60); // 10 min focus − 2 min idle
});

test('multi-week closed idle does not wipe today measured focus (Step 12)', () => {
  const dayFrom = Date.parse('2026-11-29T18:30:00.000Z');
  const dayTo = Date.parse('2026-11-30T18:30:00.000Z');
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const focus = [[
    Date.parse('2026-11-30T06:56:00.000Z'),
    Date.parse('2026-11-30T08:00:00.000Z'),
  ]]; // ~64 min Cursor-like focus today
  const idle = idleWindowsFromRows([
    {
      started_at: '2026-10-15T09:46:38.709Z',
      ended_at: '2026-11-30T11:06:29.995Z',
    },
  ], now, { fromMs: dayFrom, toMs: dayTo });
  // Cap from Oct 15 start → contribution ends Oct 15 + 30m — no overlap with today
  assert.equal(idle.length, 0);
  const active = subtractIntervals(focus, idle);
  assert.equal(unionIntervalSeconds(active), 64 * 60);
});

test('exactly 30-minute closed idle is fully subtracted', () => {
  const start = Date.parse('2026-11-30T11:00:00.000Z');
  const end = start + IDLE_CONTRIBUTION_MAX_MS;
  const windows = idleWindowsFromRows([
    { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString() },
  ], end + HOUR);
  assert.equal(windows.length, 1);
  assert.equal(windows[0][1] - windows[0][0], IDLE_CONTRIBUTION_MAX_MS);
});

test('in-range closed idle longer than 30m is NOT clamped (genuine)', () => {
  const dayFrom = Date.parse('2026-11-29T18:30:00.000Z');
  const start = Date.parse('2026-11-30T10:00:00.000Z');
  const end = start + 2 * HOUR;
  const windows = idleWindowsFromRows([
    { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString() },
  ], end, { fromMs: dayFrom });
  assert.equal(windows.length, 1);
  assert.equal(windows[0][0], start);
  assert.equal(windows[0][1], end);
});

test('historical orphan closed idle longer than 30m IS clamped from started_at', () => {
  const dayFrom = Date.parse('2026-11-29T18:30:00.000Z');
  const start = Date.parse('2026-10-15T09:46:38.709Z');
  const end = Date.parse('2026-11-30T11:06:29.995Z');
  const windows = idleWindowsFromRows([
    { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString() },
  ], end, { fromMs: dayFrom, toMs: Date.parse('2026-11-30T18:30:00.000Z') });
  // Cap ends in October → no overlap with Nov 30 local day after range clip
  assert.deepEqual(windows, []);
});

test('overlapping idle periods merge — no double subtraction', () => {
  const focus = [[Date.parse('2026-11-30T11:00:00.000Z'), Date.parse('2026-11-30T11:20:00.000Z')]];
  const idle = idleWindowsFromRows([
    { started_at: '2026-11-30T11:02:00.000Z', ended_at: '2026-11-30T11:08:00.000Z' },
    { started_at: '2026-11-30T11:05:00.000Z', ended_at: '2026-11-30T11:10:00.000Z' },
  ], Date.parse('2026-11-30T12:00:00.000Z'));
  const merged = mergeIntervals(idle);
  assert.equal(merged.length, 1);
  assert.equal(merged[0][1] - merged[0][0], 8 * 60_000); // 11:02–11:10
  const secs = unionIntervalSeconds(subtractIntervals(focus, idle));
  assert.equal(secs, 12 * 60); // 20 − 8
});

test('idle windows clip to reporting period', () => {
  const start = Date.parse('2026-11-30T11:50:00.000Z');
  const end = start + 20 * 60_000;
  const fromMs = Date.parse('2026-11-30T12:00:00.000Z');
  const toMs = Date.parse('2026-11-30T13:00:00.000Z');
  const windows = idleWindowsFromRows([
    { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString() },
  ], end, { fromMs, toMs });
  // Idle 11:50–12:10 clipped to range → 12:00–12:10
  assert.equal(windows.length, 1);
  assert.equal(windows[0][0], fromMs);
  assert.equal(windows[0][1], end);
});

test('clampIdleEndMs never extends past request; caps long spans', () => {
  const start = Date.parse('2026-10-15T09:46:38.709Z');
  const end = Date.parse('2026-11-30T11:06:29.995Z');
  const capped = clampIdleEndMs(start, end);
  assert.equal(capped, start + IDLE_CONTRIBUTION_MAX_MS);
  assert.equal(clampIdleEndMs(start, start + 5 * 60_000), start + 5 * 60_000);
});

test('zero-duration session interval contributes no working seconds', () => {
  const t = Date.parse('2026-11-30T11:00:00.000Z');
  const secs = unionIntervalSeconds([[t, t]]);
  assert.equal(secs, 0);
});

test('app-activation-only Cursor session without evidence stays uncertain (no invented phase time)', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Cursor', window_title: null }],
    tabEvidence: [],
  });
  assert.equal(classified.phase, 'uncertain');
  assert.equal(mapPhaseToCategory(classified.phase), null);
});

test('OPEN_IDLE_EXTEND_MAX_MS / IDLE_CONTRIBUTION_MAX_MS are 30 minutes', () => {
  assert.equal(OPEN_IDLE_EXTEND_MAX_MS, 30 * 60 * 1000);
  assert.equal(IDLE_CONTRIBUTION_MAX_MS, OPEN_IDLE_EXTEND_MAX_MS);
});

test('daily-style exclusive focus minus capped idle reconciles without inventing seconds', () => {
  const fromMs = Date.parse('2026-11-30T00:00:00.000Z');
  const toMs = Date.parse('2026-11-30T23:59:59.000Z');
  const now = toMs;
  const focus = [
    [Date.parse('2026-11-30T10:00:00.000Z'), Date.parse('2026-11-30T11:00:00.000Z')],
    [Date.parse('2026-11-30T13:00:00.000Z'), Date.parse('2026-11-30T14:00:00.000Z')],
  ];
  const idle = idleWindowsFromRows([
    { started_at: '2026-10-01T00:00:00.000Z', ended_at: '2026-11-30T12:00:00.000Z' },
    { started_at: '2026-11-30T13:10:00.000Z', ended_at: '2026-11-30T13:15:00.000Z' },
  ], now, { fromMs, toMs });
  const active = subtractIntervals(focus, idle);
  // Mega idle capped away from today; only 5 min afternoon idle subtracts → 115 min
  assert.equal(unionIntervalSeconds(active), 115 * 60);
});
