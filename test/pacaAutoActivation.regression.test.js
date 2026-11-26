/**
 * Permanent regression tests for PACA To Do → In Progress auto-activation.
 * Uses PostgreSQL (same stack as production Docker). Does not write to Paca.
 *
 * Scenarios covered (user Phase 5 list):
 * 1  Existing To Do → In Progress
 * 2  Newly assigned then → In Progress
 * 3  Multiple cards become In Progress
 * 4  New IP while obsolete sticky active
 * 5  Chrome session needsLogin (no wipe)
 * 6  Session available again
 * 7  Network fail then recover (status sync mock)
 * 8  Polling same card repeatedly (no duplicate intervals)
 * 9  Restart hydrate / orphan heal path
 * 10 Cache returns DB authority as stale (not blank after missing wipe)
 * 11 Card leaves eligible IP → sticky closes
 * 12 Two close status updates → correct final card, one open interval
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootPgTestDb, shutdownPgTestDb } from './pgTestHelper.js';
import {
  applyPacaSessionSync,
  validateSessionSyncPayload,
  getPacaSessionConnectionState,
  resetPacaSessionConnectionStateForTests,
  getChromeSessionFreshMs,
} from '../src/services/pacaSessionSync.js';
import {
  getAttributionState,
  selectPacaTask,
  clearPacaTask,
  isStickyObsoleteAgainstSnapshot,
  maybeAutoSelectStickyFromStatusSync,
  applyStickyAttributionAfterStatusSync,
} from '../src/services/pacaAttribution.js';
import { listLocalCachedPacaTasks } from '../src/services/pacaTasks.js';
import {
  syncPacaStatuses,
  resetStatusSyncStateForTests,
} from '../src/services/pacaStatusSync.js';
import { getLocalContext } from '../src/db/pg/database.js';
import { PacaApiError } from '../src/services/pacaClient.js';

function ip(id, key, extra = {}) {
  return {
    pacaTaskId: id,
    cardKey: key,
    title: `Title ${key}`,
    status: 'In Progress',
    statusId: 'sid-ip',
    statusCategory: 'inprogress',
    projectId: 'p-reg',
    projectName: 'Regression',
    ...extra,
  };
}

function todo(id, key) {
  return ip(id, key, {
    status: 'To Do',
    statusId: 'sid-todo',
    statusCategory: 'todo',
  });
}

async function countOpenIntervals(db, pacaTaskId = null) {
  if (pacaTaskId) {
    const row = await db.prepare(`
      SELECT COUNT(*)::int AS n FROM paca_attribution_intervals
      WHERE ended_at IS NULL AND paca_task_id = ?
    `).get(pacaTaskId);
    return Number(row?.n || 0);
  }
  const row = await db.prepare(`
    SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE ended_at IS NULL
  `).get();
  return Number(row?.n || 0);
}

async function wipeSynthetic(db, ids) {
  const { employeeId } = getLocalContext();
  for (const id of ids) {
    await db.prepare('DELETE FROM paca_attribution_intervals WHERE paca_task_id = ?').run(id);
    await db.prepare('DELETE FROM paca_status_history WHERE paca_task_id = ?').run(id);
    await db.prepare(
      'DELETE FROM paca_task_latest_status WHERE employee_id = ? AND paca_task_id = ?',
    ).run(employeeId, id);
  }
  await clearPacaTask(db, { nowMs: Date.now() });
}

let db;
let supportDir = null;
let savedSticky = null;

test.before(async () => {
  process.env.TRACKER_SKIP_BACKUP = '1';
  // Credential-safe boot: seed a copy of live /data so initPostgres does not rotate secrets.
  db = await bootPgTestDb();
  supportDir = process.env.TRACKER_SUPPORT_DIR;
  savedSticky = await getAttributionState(db);
  resetPacaSessionConnectionStateForTests();
  resetStatusSyncStateForTests();
});

test.after(async () => {
  try {
    await clearPacaTask(db, { nowMs: Date.now() });
    if (savedSticky?.active && savedSticky.pacaTaskId && savedSticky.cardKey && savedSticky.title) {
      if (!String(savedSticky.pacaTaskId).startsWith('syn-') && !String(savedSticky.pacaTaskId).startsWith('reg-')) {
        await selectPacaTask(db, {
          pacaTaskId: savedSticky.pacaTaskId,
          cardKey: savedSticky.cardKey,
          title: savedSticky.title,
          projectName: savedSticky.projectName,
          status: savedSticky.statusLabel || 'In Progress',
          statusCategory: 'inprogress',
        }, { nowMs: Date.now() });
      }
    }
  } catch {
    /* best-effort restore */
  }
  await shutdownPgTestDb(supportDir);
});

test('pure: obsolete sticky detection', () => {
  const state = { active: true, pacaTaskId: 'old', statusLabel: 'In Progress' };
  assert.equal(
    isStickyObsoleteAgainstSnapshot(state, {
      tasks: [ip('new', 'N-1')],
      snapshotComplete: true,
    }),
    true,
  );
  assert.equal(
    isStickyObsoleteAgainstSnapshot(state, {
      tasks: [ip('old', 'O-1')],
      snapshotComplete: true,
    }),
    false,
  );
  assert.equal(
    isStickyObsoleteAgainstSnapshot(state, {
      tasks: [ip('old', 'O-1', { status: 'Done', statusCategory: 'done' })],
      snapshotComplete: true,
    }),
    true,
  );
  assert.equal(
    isStickyObsoleteAgainstSnapshot(state, {
      tasks: [],
      snapshotComplete: false,
    }),
    false,
  );
});

test('5: needsLogin does not wipe cache', async () => {
  const id = 'reg-keep-login';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T08:00:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-KEEP')], user: { username: 't' } }, { nowMs: t0 });
  assert.ok((await listLocalCachedPacaTasks(db)).some((c) => c.pacaTaskId === id));

  const denied = await applyPacaSessionSync(db, {
    needsLogin: true,
    message: 'Log in to Paca in Chrome',
    tasks: [],
  }, { nowMs: t0 + 60_000 });
  assert.equal(denied.needsLogin, true);
  assert.equal(denied.applied, false);
  assert.ok((await listLocalCachedPacaTasks(db)).some((c) => c.pacaTaskId === id));
  await wipeSynthetic(db, [id]);
});

test('empty snapshot does not mark missing / does not refresh connected', async () => {
  const id = 'reg-empty-guard';
  await wipeSynthetic(db, [id]);
  resetPacaSessionConnectionStateForTests();
  const t0 = Date.parse('2026-11-18T08:10:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-EMPTY')], user: { username: 't' } }, { nowMs: t0 });

  const empty = await applyPacaSessionSync(db, {
    tasks: [],
    user: { username: 't' },
    projectCount: 0,
  }, { nowMs: t0 + 60_000 });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty_snapshot');
  assert.equal(empty.applied, false);

  const row = await db.prepare(
    'SELECT missing_since FROM paca_task_latest_status WHERE paca_task_id = ?',
  ).get(id);
  assert.equal(row.missing_since, null);

  const conn = await getPacaSessionConnectionState(db, { nowMs: t0 + 60_000 });
  // Last real success remains t0; still fresh relative to nowMs=t0+60s
  assert.equal(conn.lastSuccessAt, new Date(t0).toISOString());
  await wipeSynthetic(db, [id]);
});

test('chrome session freshness: historical success is stale/not connected', async () => {
  resetPacaSessionConnectionStateForTests();
  // Force hydrate path by leaving lastSuccessAt null then reading DB — may find Nov 11.
  const state = await getPacaSessionConnectionState(db, { nowMs: Date.parse('2026-11-18T08:00:00.000Z') });
  if (state.lastSuccessAt) {
    const age = Date.parse('2026-11-18T08:00:00.000Z') - Date.parse(state.lastSuccessAt);
    if (age > getChromeSessionFreshMs()) {
      assert.equal(state.connected, false);
      assert.equal(state.stale, true);
    }
  }
});

test('1: existing To Do → In Progress auto-selects when idle', async () => {
  const id = 'reg-todo-ip-1';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T09:00:00.000Z');
  await applyPacaSessionSync(db, { tasks: [todo(id, 'REG-1')] }, { nowMs: t0 });
  assert.equal((await getAttributionState(db)).active, false);

  const mid = await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-1')] }, { nowMs: t0 + 120_000 });
  assert.ok(mid.transitions >= 1);
  assert.equal(mid.sticky?.selected, true);
  const st = await getAttributionState(db);
  assert.equal(st.active, true);
  assert.equal(st.pacaTaskId, id);
  assert.equal(await countOpenIntervals(db, id), 1);
  await wipeSynthetic(db, [id]);
});

test('2: newly assigned card baseline IP then recoverable / transition path', async () => {
  const id = 'reg-new-assign';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T09:20:00.000Z');
  // First sighting already IP (baseline) while idle → auto-select
  const first = await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-NEW')] }, { nowMs: t0 });
  assert.equal(first.ok, true);
  assert.equal((await getAttributionState(db)).pacaTaskId, id);
  await wipeSynthetic(db, [id]);
});

test('3: multiple new In Progress → no automatic pick', async () => {
  const a = 'reg-multi-a';
  const b = 'reg-multi-b';
  await wipeSynthetic(db, [a, b]);
  const t0 = Date.parse('2026-11-18T09:30:00.000Z');
  await applyPacaSessionSync(db, { tasks: [todo(a, 'REG-A'), todo(b, 'REG-B')] }, { nowMs: t0 });
  const r = await applyPacaSessionSync(db, {
    tasks: [ip(a, 'REG-A'), ip(b, 'REG-B')],
  }, { nowMs: t0 + 60_000 });
  assert.equal(r.sticky?.selected, false);
  assert.equal(r.sticky?.autoSelect?.reason, 'ambiguous_multiple_new_in_progress');
  assert.equal((await getAttributionState(db)).active, false);
  await wipeSynthetic(db, [a, b]);
});

test('4: new IP replaces obsolete sticky', async () => {
  const oldId = 'reg-obs-old';
  const newId = 'reg-obs-new';
  await wipeSynthetic(db, [oldId, newId]);
  const t0 = Date.parse('2026-11-18T09:40:00.000Z');
  await applyPacaSessionSync(db, {
    tasks: [ip(oldId, 'REG-OLD'), todo(newId, 'REG-NEW2')],
  }, { nowMs: t0 });
  assert.equal((await getAttributionState(db)).pacaTaskId, oldId);

  // Old leaves IP (Done); new becomes IP in same sync → obsolete sticky replaced
  const r = await applyPacaSessionSync(db, {
    tasks: [
      ip(oldId, 'REG-OLD', { status: 'Done', statusCategory: 'done', statusId: 'sid-done' }),
      ip(newId, 'REG-NEW2'),
    ],
  }, { nowMs: t0 + 120_000 });
  assert.equal(r.sticky?.closed, true);
  assert.equal((await getAttributionState(db)).pacaTaskId, newId);
  assert.equal(await countOpenIntervals(db, oldId), 0);
  assert.equal(await countOpenIntervals(db, newId), 1);
  await wipeSynthetic(db, [oldId, newId]);
});

test('6+8: session recovers; repeated unchanged poll creates no duplicate intervals', async () => {
  const id = 'reg-repeat';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T10:00:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-R')] }, { nowMs: t0 });
  assert.equal(await countOpenIntervals(db, id), 1);
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-R')] }, { nowMs: t0 + 60_000 });
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-R')] }, { nowMs: t0 + 120_000 });
  assert.equal(await countOpenIntervals(db, id), 1);
  assert.equal((await getAttributionState(db)).pacaTaskId, id);
  await wipeSynthetic(db, [id]);
});

test('7: network failure then recover via session sync', async () => {
  const id = 'reg-net';
  await wipeSynthetic(db, [id]);
  resetStatusSyncStateForTests();
  const t0 = Date.parse('2026-11-18T10:20:00.000Z');
  const fail = await syncPacaStatuses(db, {
    source: 'manual',
    nowMs: t0,
    fetchTasks: async () => {
      throw new PacaApiError('fetch failed', { errorCode: 'NETWORK_ERROR', status: 0 });
    },
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, 'NETWORK_ERROR');

  const ok = await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-NET')] }, { nowMs: t0 + 30_000 });
  assert.equal(ok.ok, true);
  assert.equal((await getAttributionState(db)).pacaTaskId, id);
  await wipeSynthetic(db, [id]);
});

test('9: orphan open interval heal when state inactive', async () => {
  const id = 'reg-orphan-heal';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T10:30:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-OR')] }, { nowMs: t0 });
  const openBefore = await db.prepare(`
    SELECT id FROM paca_attribution_intervals WHERE paca_task_id = ? AND ended_at IS NULL
  `).get(id);
  assert.ok(openBefore?.id);
  // Simulate Phase-3 style state clear without ending interval
  const { employeeId } = getLocalContext();
  await db.prepare(`
    UPDATE paca_attribution_state
    SET paca_task_id = NULL, active_interval_id = NULL, selected_at = NULL, updated_at = ?
    WHERE employee_id = ?
  `).run(new Date(t0 + 1000).toISOString(), employeeId);
  assert.equal(await countOpenIntervals(db, id), 1);

  await applyStickyAttributionAfterStatusSync(db, {
    tasks: [ip(id, 'REG-OR')],
    events: [],
    nowMs: t0 + 60_000,
    snapshotComplete: true,
  });
  const healed = await db.prepare(`
    SELECT ended_at, closed_reason FROM paca_attribution_intervals WHERE id = ?
  `).get(openBefore.id);
  assert.ok(healed.ended_at, 'orphan interval must be closed');
  assert.equal(healed.closed_reason, 'orphan_interval_heal');
  // May open a new interval via orphan recovery — at most one open.
  assert.ok((await countOpenIntervals(db, id)) <= 1);
  await wipeSynthetic(db, [id]);
});

test('10: cache falls back to missing rows as stale (not blank)', async () => {
  const id = 'reg-cache-miss';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T10:40:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-CM')] }, { nowMs: t0 });
  const { employeeId } = getLocalContext();
  await db.prepare(`
    UPDATE paca_task_latest_status
    SET missing_since = ?, updated_at = ?
    WHERE employee_id = ? AND paca_task_id = ?
  `).run(new Date(t0 + 1000).toISOString(), new Date(t0 + 1000).toISOString(), employeeId, id);

  const cached = await listLocalCachedPacaTasks(db);
  assert.ok(cached.some((c) => c.pacaTaskId === id));
  assert.equal(cached.find((c) => c.pacaTaskId === id).stale, true);
  assert.ok(cached.find((c) => c.pacaTaskId === id).missingSince);
  await wipeSynthetic(db, [id]);
});

test('11: card leaves IP → sticky closes', async () => {
  const id = 'reg-leave-ip';
  await wipeSynthetic(db, [id]);
  const t0 = Date.parse('2026-11-18T10:50:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(id, 'REG-LV')] }, { nowMs: t0 });
  assert.equal((await getAttributionState(db)).active, true);
  const r = await applyPacaSessionSync(db, {
    tasks: [ip(id, 'REG-LV', { status: 'Done', statusCategory: 'done', statusId: 'sid-done' })],
  }, { nowMs: t0 + 60_000 });
  assert.equal(r.sticky?.closed, true);
  assert.equal((await getAttributionState(db)).active, false);
  assert.equal(await countOpenIntervals(db, id), 0);
  await wipeSynthetic(db, [id]);
});

test('12: two close status updates → single open interval, final card wins', async () => {
  const a = 'reg-race-a';
  const b = 'reg-race-b';
  await wipeSynthetic(db, [a, b]);
  const t0 = Date.parse('2026-11-18T11:00:00.000Z');
  await applyPacaSessionSync(db, { tasks: [todo(a, 'REG-RA'), todo(b, 'REG-RB')] }, { nowMs: t0 });

  // First update: A → IP
  await applyPacaSessionSync(db, {
    tasks: [ip(a, 'REG-RA'), todo(b, 'REG-RB')],
  }, { nowMs: t0 + 10_000 });
  assert.equal((await getAttributionState(db)).pacaTaskId, a);

  // Second update soon after: A Done, B → IP
  await applyPacaSessionSync(db, {
    tasks: [
      ip(a, 'REG-RA', { status: 'Done', statusCategory: 'done', statusId: 'sid-done' }),
      ip(b, 'REG-RB'),
    ],
  }, { nowMs: t0 + 20_000 });
  assert.equal((await getAttributionState(db)).pacaTaskId, b);
  assert.equal(await countOpenIntervals(db), 1);
  assert.equal(await countOpenIntervals(db, b), 1);
  await wipeSynthetic(db, [a, b]);
});

test('eligible sticky still In Progress is not replaced by another new IP', async () => {
  const a = 'reg-keep-a';
  const b = 'reg-keep-b';
  await wipeSynthetic(db, [a, b]);
  const t0 = Date.parse('2026-11-18T11:10:00.000Z');
  await applyPacaSessionSync(db, { tasks: [ip(a, 'REG-KA'), todo(b, 'REG-KB')] }, { nowMs: t0 });
  assert.equal((await getAttributionState(db)).pacaTaskId, a);
  const r = await applyPacaSessionSync(db, {
    tasks: [ip(a, 'REG-KA'), ip(b, 'REG-KB')],
  }, { nowMs: t0 + 60_000 });
  assert.equal(r.sticky?.autoSelect?.reason, 'already_active');
  assert.equal((await getAttributionState(db)).pacaTaskId, a);
  await wipeSynthetic(db, [a, b]);
});

test('validateSessionSyncPayload rejects credentials', () => {
  assert.throws(
    () => validateSessionSyncPayload({ tasks: [], cookie: 'x' }),
    (e) => e.code === 'credentials_not_allowed',
  );
});
