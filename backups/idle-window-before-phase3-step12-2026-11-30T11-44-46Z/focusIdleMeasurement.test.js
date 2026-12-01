/**
 * Phase 3 Step 9 — focus / idle measurement safety (no invented working time).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  idleWindowsFromRows,
  OPEN_IDLE_EXTEND_MAX_MS,
  subtractIntervals,
  unionIntervalSeconds,
} from '../src/services/analytics.js';
import { classifyWorkKind } from '../src/services/workUnderstanding.js';
import { mapPhaseToCategory } from '../src/services/weeklyTimeReport.js';

const HOUR = 3600_000;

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

test('orphan open idle older than OPEN_IDLE_EXTEND_MAX_MS does not subtract future time', () => {
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const stale = now - OPEN_IDLE_EXTEND_MAX_MS - HOUR;
  const windows = idleWindowsFromRows([
    { started_at: new Date(stale).toISOString(), ended_at: null },
  ], now);
  assert.deepEqual(windows, []);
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

test('OPEN_IDLE_EXTEND_MAX_MS is at most 30 minutes (Step 9 safety net)', () => {
  assert.ok(OPEN_IDLE_EXTEND_MAX_MS <= 30 * 60 * 1000);
  assert.ok(OPEN_IDLE_EXTEND_MAX_MS >= 5 * 60 * 1000);
});
