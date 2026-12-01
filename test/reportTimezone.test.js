/**
 * Phase 3 Step 20 — Asia/Kolkata report bounds + card-wise day param.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REPORT_TIMEZONE,
  istMidnightUtcMs,
  localDayBounds,
  formatLocalDate,
  addLocalDays,
  mondayOfLocalWeek,
  weekBoundsLocal,
  customRangeBoundsLocal,
  isValidLocalDate,
} from '../src/services/weeklyTimeReport.js';
import { resolveCardWiseRange } from '../src/services/cardWiseTimeReport.js';
import {
  idleWindowsFromRows,
  isHistoricalOrphanIdle,
  unionIntervalSeconds,
  activeBrowsingSeconds,
  subtractIntervals,
} from '../src/services/analytics.js';

test('REPORT_TIMEZONE is Asia/Kolkata', () => {
  assert.equal(REPORT_TIMEZONE, 'Asia/Kolkata');
});

test('Nov 30 2026 IST day bounds are 18:30Z prior → 18:30Z', () => {
  const b = localDayBounds('2026-11-30');
  assert.equal(b.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(b.toIso, '2026-11-30T18:30:00.000Z');
  assert.equal(b.timeZone, 'Asia/Kolkata');
  assert.equal(new Date(b.fromMs).toISOString(), '2026-11-29T18:30:00.000Z');
});

test('Dec 1 2026 IST day bounds', () => {
  const b = localDayBounds('2026-12-01');
  assert.equal(b.fromIso, '2026-11-30T18:30:00.000Z');
  assert.equal(b.toIso, '2026-12-01T18:30:00.000Z');
});

test('midnight IST boundary: event just before/after maps to correct civil day', () => {
  const before = Date.parse('2026-11-29T18:29:59.000Z');
  const after = Date.parse('2026-11-29T18:30:00.000Z');
  assert.equal(formatLocalDate(before), '2026-11-29');
  assert.equal(formatLocalDate(after), '2026-11-30');
});

test('weekBoundsLocal Monday–Sunday uses IST midnights', () => {
  const w = weekBoundsLocal('2026-12-01');
  assert.equal(w.weekStartLocal, '2026-11-30');
  assert.equal(w.weekEndLocal, '2026-12-06');
  assert.equal(w.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(w.toIso, '2026-12-06T18:30:00.000Z');
  assert.equal(w.timeZone, 'Asia/Kolkata');
  assert.deepEqual(w.days[0], '2026-11-30');
});

test('mondayOfLocalWeek for Sunday IST date returns prior Monday', () => {
  assert.equal(mondayOfLocalWeek('2026-12-06'), '2026-11-30');
});

test('customRangeBoundsLocal IST exclusive end', () => {
  const r = customRangeBoundsLocal('2026-11-30', '2026-12-01');
  assert.equal(r.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(r.toIso, '2026-12-01T18:30:00.000Z');
  assert.deepEqual(r.days, ['2026-11-30', '2026-12-01']);
});

test('bounds identical regardless of process timezone simulation', () => {
  // Civil math must not depend on host offset — fixed UTC ms.
  assert.equal(istMidnightUtcMs('2026-11-30'), Date.parse('2026-11-29T18:30:00.000Z'));
  assert.equal(addLocalDays('2026-11-30', 1), '2026-12-01');
});

test('card-wise resolve: day param selects that IST day', async () => {
  const range = await resolveCardWiseRange({}, { day: '2026-11-30', nowMs: Date.parse('2026-12-01T10:00:00+05:30') });
  assert.equal(range.preset, 'day');
  assert.equal(range.fromLocal, '2026-11-30');
  assert.equal(range.toLocal, '2026-11-30');
  assert.equal(range.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(range.toIso, '2026-11-30T18:30:00.000Z');
});

test('card-wise resolve: from/to precedence over day', async () => {
  const range = await resolveCardWiseRange({}, {
    day: '2026-11-30',
    fromLocal: '2026-12-01',
    toLocal: '2026-12-01',
    nowMs: Date.now(),
  });
  assert.equal(range.preset, 'custom');
  assert.equal(range.fromLocal, '2026-12-01');
});

test('card-wise resolve: invalid day throws (no silent today)', async () => {
  await assert.rejects(
    () => resolveCardWiseRange({}, { day: 'not-a-date', nowMs: Date.now() }),
    /invalid/,
  );
});

test('card-wise resolve: today preset uses IST civil today', async () => {
  const nowMs = Date.parse('2026-12-01T02:00:00.000Z'); // 07:30 IST Dec 1
  const range = await resolveCardWiseRange({}, { preset: 'today', nowMs });
  assert.equal(range.fromLocal, '2026-12-01');
  assert.equal(range.fromIso, '2026-11-30T18:30:00.000Z');
});

test('overnight idle across IST midnight subtracts on both days', () => {
  const prev = localDayBounds('2026-11-30');
  const cur = localDayBounds('2026-12-01');
  const row = {
    started_at: new Date(prev.toMs - 3600_000).toISOString(),
    ended_at: new Date(cur.fromMs + 3600_000).toISOString(),
  };
  assert.equal(isHistoricalOrphanIdle(row, { fromMs: cur.fromMs }), false);
  const end = Date.parse(row.ended_at);
  assert.equal(unionIntervalSeconds(idleWindowsFromRows([row], end, {
    fromMs: prev.fromMs, toMs: prev.toMs,
  })), 3600);
  assert.equal(unionIntervalSeconds(idleWindowsFromRows([row], end, {
    fromMs: cur.fromMs, toMs: cur.toMs,
  })), 3600);
});

test('browser active browsing uses IST day idle window', () => {
  const day = localDayBounds('2026-12-01');
  const idleStart = day.fromMs + 3600_000;
  const idle = idleWindowsFromRows([{
    started_at: new Date(idleStart).toISOString(),
    ended_at: new Date(idleStart + 1800_000).toISOString(),
  }], idleStart + 1800_000, { fromMs: day.fromMs, toMs: day.toMs });
  const chrome = subtractIntervals([[day.fromMs, day.fromMs + 7200_000]], idle);
  assert.equal(activeBrowsingSeconds([[day.fromMs, day.fromMs + 7200_000]], chrome), 5400);
});

test('analytics day buckets use IST civil keys across midnight', async () => {
  const { bucketInterval, intervalForBucket } = await import('../src/services/analytics.js');
  const start = Date.parse('2026-11-29T18:00:00.000Z'); // 23:30 IST Nov 29
  const end = Date.parse('2026-11-29T19:00:00.000Z'); // 00:30 IST Nov 30
  const buckets = bucketInterval([start, end], 'day');
  assert.equal(buckets.length, 2);
  assert.equal(buckets[0].key, '2026-11-29');
  assert.equal(buckets[1].key, '2026-11-30');
  const nov30 = intervalForBucket(
    { started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString() },
    start, end, end, 'day', '2026-11-30',
  );
  assert.ok(nov30);
  assert.equal(nov30[0], Date.parse('2026-11-29T18:30:00.000Z'));
});

test('parseRange bare YYYY-MM-DD uses IST day bounds (not UTC midnight)', async () => {
  const { parseRange } = await import('../src/services/analytics.js');
  const r = parseRange({ from: '2026-11-30', to: '2026-11-30' });
  assert.equal(r.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(r.toIso, '2026-11-30T18:30:00.000Z');
  const d1 = parseRange({ from: '2026-12-01', to: '2026-12-01' });
  assert.equal(d1.fromIso, '2026-11-30T18:30:00.000Z');
  assert.equal(d1.toIso, '2026-12-01T18:30:00.000Z');
});

test('parseRange preserves explicit ISO instants', async () => {
  const { parseRange } = await import('../src/services/analytics.js');
  const r = parseRange({
    from: '2026-11-29T18:30:00.000Z',
    to: '2026-11-30T18:29:59.999Z',
  });
  assert.equal(r.fromIso, '2026-11-29T18:30:00.000Z');
  assert.equal(r.toIso, '2026-11-30T18:29:59.999Z');
});

test('invalid calendar dates are rejected', () => {
  assert.equal(isValidLocalDate('2026-13-40'), false);
  assert.equal(isValidLocalDate('2026-02-30'), false);
  assert.equal(isValidLocalDate('not-a-date'), false);
  assert.equal(isValidLocalDate('2026-11-30'), true);
  assert.throws(() => localDayBounds('2026-13-40'), /invalid_local_date/);
});
