import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db/database.js';
import { getLocalContext } from '../src/db/pg/database.js';
import {
  bootPgTestDb,
  shutdownPgTestDb,
  hasDatabaseUrl,
} from './pgTestHelper.js';
import {
  selectPacaTask,
  clearPacaTask,
  getAttributionState,
  getPacaTaskAttributionReport,
  getUnassignedAttributionReport,
  suggestPacaTasksFromEvidence,
  aggregateWorkPhases,
  formatPhaseDuration,
  mapCategoryToWorkPhase,
  ensureWorkPhaseSummary,
  evidenceIntervalMs,
} from '../src/services/pacaAttribution.js';

function tempDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-paca-attr-')), 't.sqlite');
}

/** Synthetic cards — never collide with real Paca ids */
const TASK_A = {
  pacaTaskId: 'syn-attr-uuid-a',
  cardKey: 'IP-16',
  title: 'Daily Activity Status Report',
  projectName: 'Internal Projects',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const TASK_B = {
  pacaTaskId: 'syn-attr-uuid-b',
  cardKey: 'PDMVP-1',
  title: 'Other task',
  projectName: 'PDM',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const SM1 = {
  pacaTaskId: 'syn-attr-sm1',
  cardKey: 'SM-1',
  title: 'Initial Assesment of the Schedule Management Document',
  projectName: 'Schedule Managment',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const LOOKBACK = {
  pacaTaskId: 'syn-attr-sm1-lookback',
  cardKey: 'SM-1',
  title: 'Schedule Management',
  status: 'In Progress',
  statusCategory: 'inprogress',
};

const hasDb = hasDatabaseUrl();
let db;
let savedSticky = null;
let supportDir = null;

test.before(async () => {
  if (!hasDb) return;
  process.env.TRACKER_SKIP_BACKUP = '1';
  db = await bootPgTestDb();
  supportDir = process.env.TRACKER_SUPPORT_DIR;
  savedSticky = await getAttributionState(db);
});

test.after(async () => {
  if (!hasDb || !db) return;
  try {
    await wipeSynthetic();
    await clearPacaTask(db, { nowMs: Date.now() });
    if (savedSticky?.active && savedSticky.pacaTaskId && savedSticky.cardKey && savedSticky.title) {
      if (!String(savedSticky.pacaTaskId).startsWith('syn-')) {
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
  db = null;
});

async function wipeSynthetic() {
  if (!db) return;
  const st = await getAttributionState(db);
  if (st?.pacaTaskId && String(st.pacaTaskId).startsWith('syn-attr-')) {
    await clearPacaTask(db, { nowMs: Date.now() });
  }
  const ids = [TASK_A.pacaTaskId, TASK_B.pacaTaskId, SM1.pacaTaskId, LOOKBACK.pacaTaskId];
  for (const id of ids) {
    await db.prepare('DELETE FROM paca_attribution_intervals WHERE paca_task_id = ?').run(id);
  }
  await db.prepare(`DELETE FROM app_sessions WHERE id LIKE 'syn-attr-%'`).run();
  await db.prepare(`DELETE FROM tab_sessions WHERE id LIKE 'syn-attr-%'`).run();
  await db.prepare(`DELETE FROM idle_periods WHERE id LIKE 'syn-attr-%'`).run();
  await db.prepare(`DELETE FROM ai_messages WHERE id LIKE 'syn-attr-%'`).run();
  await db.prepare(`DELETE FROM ai_sessions WHERE id LIKE 'syn-attr-%'`).run();
}

function requireDb() {
  if (!hasDb) {
    throw new Error('DATABASE_URL required for PostgreSQL attribution tests');
  }
  return db;
}

async function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

async function get(sql, ...params) {
  return db.prepare(sql).get(...params);
}

// ——— Legacy SQLite schema smoke (does not need PG context) ———

test('migration v7 adds attribution tables without wiping', () => {
  const sqlite = openDatabase(tempDb());
  const ver = sqlite.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v;
  assert.ok(ver >= 7);
  const tables = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name);
  assert.ok(tables.includes('paca_attribution_state'));
  assert.ok(tables.includes('paca_attribution_intervals'));
  assert.ok(tables.includes('work_cards'));
  closeDatabase(sqlite);
});

// ——— Pure unit tests (no DB) ———

test('formatPhaseDuration uses readable units', () => {
  assert.equal(formatPhaseDuration(45), '45 sec');
  assert.equal(formatPhaseDuration(45 * 60), '45 min');
  assert.equal(formatPhaseDuration(2 * 3600), '2 hr');
  assert.equal(formatPhaseDuration(3600 + 15 * 60), '1 hr 15 min');
});

test('mapCategoryToWorkPhase keeps low-confidence as uncertain', () => {
  assert.equal(mapCategoryToWorkPhase('coding', { confidence: 'low', reliable: false }), 'uncertain');
  assert.equal(mapCategoryToWorkPhase('coding', { confidence: 'medium', reliable: true }), 'development');
  assert.equal(mapCategoryToWorkPhase('research', { confidence: 'medium', reliable: true }), 'research');
  assert.equal(mapCategoryToWorkPhase('debugging', { confidence: 'high', reliable: true }), 'debugging');
  assert.equal(mapCategoryToWorkPhase('testing', { confidence: 'medium', reliable: true }), 'testing');
  assert.equal(mapCategoryToWorkPhase('documentation', { confidence: 'medium', reliable: true }), 'documentation');
  assert.equal(mapCategoryToWorkPhase('uncertain', { confidence: 'medium', reliable: true }), 'uncertain');
});

test('aggregateWorkPhases: Cursor-only without evidence stays Uncertain; total exclusive', async () => {
  const t0 = Date.parse('2020-06-19T10:00:00.000Z');
  const apps = [{
    appName: 'Cursor',
    bundleId: 'com.todesktop.cursor',
    windowTitle: null,
    startedAt: '2020-06-19T10:00:00.000Z',
    endedAt: '2020-06-19T10:10:00.000Z',
    intervalStartMs: t0,
    intervalEndMs: t0 + 10 * 60 * 1000,
    seconds: 600,
  }];
  const summary = await aggregateWorkPhases(apps, []);
  assert.equal(summary.totalSeconds, 600);
  assert.equal(summary.uncertain.seconds, 600);
  assert.equal(summary.rows.find((r) => r.key === 'development').seconds, 0);
  assert.ok(summary.estimate);
});

test('aggregateWorkPhases: code-file title → Development; overlapping intervals not double-counted in total', async () => {
  const t0 = Date.parse('2020-06-19T11:00:00.000Z');
  const apps = [
    {
      appName: 'Cursor',
      bundleId: 'com.todesktop.cursor',
      windowTitle: 'agent.ts — tracker — Cursor',
      startedAt: '2020-06-19T11:00:00.000Z',
      endedAt: '2020-06-19T11:30:00.000Z',
      intervalStartMs: t0,
      intervalEndMs: t0 + 30 * 60 * 1000,
      seconds: 1800,
    },
    {
      appName: 'Cursor',
      bundleId: 'com.todesktop.cursor',
      windowTitle: 'agent.ts — tracker — Cursor',
      startedAt: '2020-06-19T11:15:00.000Z',
      endedAt: '2020-06-19T11:45:00.000Z',
      intervalStartMs: t0 + 15 * 60 * 1000,
      intervalEndMs: t0 + 45 * 60 * 1000,
      seconds: 1800,
    },
  ];
  const summary = await aggregateWorkPhases(apps, []);
  assert.equal(summary.totalSeconds, 45 * 60);
  const dev = summary.rows.find((r) => r.key === 'development');
  assert.equal(dev.seconds, 45 * 60);
  assert.equal(summary.uncertain.seconds, 0);
  assert.match(summary.totalLabel, /45 min|hr/);
});

test('aggregateWorkPhases: always exposes six phase rows plus uncertain', async () => {
  const summary = await aggregateWorkPhases([], []);
  assert.equal(summary.rows.length, 6);
  assert.deepEqual(summary.rows.map((r) => r.label), [
    'Planning', 'Development', 'Debugging', 'Testing/QA', 'Documentation', 'Research',
  ]);
  assert.equal(summary.uncertain.label, 'Uncertain');
  assert.equal(summary.totalSeconds, 0);
});

test('measured activity with only low-confidence evidence fills Uncertain and Total', async () => {
  const t0 = Date.parse('2020-06-19T13:00:00.000Z');
  const apps = [
    {
      appName: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      windowTitle: 'New Tab',
      startedAt: '2020-06-19T13:00:00.000Z',
      endedAt: '2020-06-19T13:05:00.000Z',
      intervalStartMs: t0,
      intervalEndMs: t0 + 5 * 60 * 1000,
      seconds: 300,
    },
    {
      appName: 'Cursor',
      bundleId: 'com.todesktop.cursor',
      windowTitle: null,
      startedAt: '2020-06-19T13:05:00.000Z',
      endedAt: '2020-06-19T13:08:00.000Z',
      intervalStartMs: t0 + 5 * 60 * 1000,
      intervalEndMs: t0 + 8 * 60 * 1000,
      seconds: 180,
    },
  ];
  const summary = ensureWorkPhaseSummary(await aggregateWorkPhases(apps, []), { measuredSeconds: 480 });
  assert.equal(summary.rows.length, 6);
  assert.ok(summary.rows.every((r) => r.seconds === 0));
  assert.equal(summary.uncertain.seconds, 480);
  assert.equal(summary.totalSeconds, 480);
  assert.equal(summary.uncertain.label, 'Uncertain');
  assert.match(summary.totalLabel, /8 min/);
});

test('ensureWorkPhaseSummary recovers when interval fields missing but measuredSeconds set', async () => {
  const apps = [{
    appName: 'Cursor',
    startedAt: '2020-06-19T14:00:00.000Z',
    endedAt: '2020-06-19T14:08:00.000Z',
    seconds: 480,
  }];
  assert.ok(evidenceIntervalMs(apps[0]));
  const raw = await aggregateWorkPhases(apps, []);
  assert.ok(raw.totalSeconds >= 480 - 1);
  const ensured = ensureWorkPhaseSummary(null, { measuredSeconds: 480 });
  assert.equal(ensured.rows.length, 6);
  assert.equal(ensured.uncertain.seconds, 480);
  assert.equal(ensured.totalSeconds, 480);
});

test('pacaAttribution module exports load without duplicate identifier errors', async () => {
  const mod = await import('../src/services/pacaAttribution.js');
  assert.equal(typeof mod.getPacaTaskAttributionReport, 'function');
  assert.equal(typeof mod.selectPacaTask, 'function');
  assert.equal(typeof mod.getUnassignedAttributionReport, 'function');
});

test('ChatGPT domain alone is not forced to Planning phase', async () => {
  const phases = await aggregateWorkPhases(
    [{
      appName: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      windowTitle: null,
      startedAt: '2020-06-28T12:00:00.000Z',
      endedAt: '2020-06-28T12:20:00.000Z',
      seconds: 1200,
      intervalStartMs: Date.parse('2020-06-28T12:00:00.000Z'),
      intervalEndMs: Date.parse('2020-06-28T12:20:00.000Z'),
    }],
    [{
      domain: 'chatgpt.com',
      title: 'ChatGPT',
      url: 'https://chatgpt.com/',
      startedAt: '2020-06-28T12:00:00.000Z',
      endedAt: '2020-06-28T12:20:00.000Z',
      engagementScore: 1,
      intervalStartMs: Date.parse('2020-06-28T12:00:00.000Z'),
      intervalEndMs: Date.parse('2020-06-28T12:20:00.000Z'),
    }],
  );
  const planning = phases.rows.find((r) => r.key === 'planning');
  assert.equal(planning?.seconds || 0, 0);
});

// ——— PostgreSQL-backed attribution scenarios ———

test(
  'sticky select / switch / clear attributes app time without double-count',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-19T10:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      assert.equal((await getAttributionState(db)).cardKey, 'IP-16');

      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-app1', 'Cursor', 'com.todesktop.cursor', 'report.ts — tracker — Cursor',
        '2020-06-19T10:05:00.000Z', '2020-06-19T10:25:00.000Z', 1200);
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?)
      `, 'syn-attr-app2', 'Cursor', 'com.todesktop.cursor',
        '2020-06-19T10:15:00.000Z', '2020-06-19T10:30:00.000Z', 900);

      const t1 = Date.parse('2020-06-19T10:40:00.000Z');
      await selectPacaTask(db, TASK_B, { nowMs: t1 });
      assert.equal((await getAttributionState(db)).cardKey, 'PDMVP-1');

      const reportA = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, { nowMs: t1 });
      assert.equal(reportA.measuredSeconds, 25 * 60);
      assert.ok(reportA.tools.apps.includes('Cursor'));
      assert.equal(reportA.attribution, 'sticky_selection');

      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?)
      `, 'syn-attr-app-early', 'Safari', 'com.apple.Safari',
        '2020-06-19T09:00:00.000Z', '2020-06-19T09:30:00.000Z', 1800);
      const un = await getUnassignedAttributionReport(db, {
        nowMs: t1,
        fromMs: Date.parse('2020-06-19T08:00:00.000Z'),
        toMs: t1,
      });
      assert.ok(un.evidence.apps.some((a) => a.appName === 'Safari'));
      assert.ok(!un.evidence.apps.some((a) => a.appName === 'Cursor'));

      await clearPacaTask(db, { nowMs: t1 });
      assert.equal((await getAttributionState(db)).active, false);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'no silent attribution without selection',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?)
      `, 'syn-attr-x', 'Cursor', 'com.cursor', '2020-06-19T11:00:00.000Z', '2020-06-19T11:10:00.000Z', 600);
      const report = await getPacaTaskAttributionReport(db, 'syn-attr-missing', {
        nowMs: Date.parse('2020-06-19T12:00:00.000Z'),
      });
      assert.equal(report.measuredSeconds, 0);
      assert.equal(report.attribution, 'none');
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'report includes workPhaseSummary for sticky task with measured low-confidence apps',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-19T15:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-low1', 'Google Chrome', 'com.google.Chrome', 'New Tab',
        '2020-06-19T15:01:00.000Z', '2020-06-19T15:09:00.000Z', 480);
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, {
        nowMs: Date.parse('2020-06-19T15:20:00.000Z'),
      });
      assert.ok(report.measuredSeconds > 0);
      assert.ok(report.workPhaseSummary);
      assert.equal(report.workPhaseSummary.rows.length, 6);
      assert.ok(report.workPhaseSummary.uncertain.seconds > 0);
      assert.equal(report.workPhaseSummary.totalSeconds, report.measuredSeconds);
      assert.ok(report.evidence.apps[0].intervalStartMs);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'measured sticky time excludes idle; resume keeps active before/after',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-20T10:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-cursor-idle', 'Cursor', 'com.todesktop.cursor', 'agent.ts — tracker — Cursor',
        '2020-06-20T10:00:00.000Z', '2020-06-20T10:30:00.000Z', 1800, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
        VALUES (?, ?, ?, ?, ?)
      `, 'syn-attr-idle-mid', '2020-06-20T10:10:00.000Z', '2020-06-20T10:20:00.000Z', 600, 'syn-attr-cursor-idle');
      const nowMs = Date.parse('2020-06-20T10:40:00.000Z');
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, { nowMs });
      assert.equal(report.measuredSeconds, 20 * 60);
      assert.equal(report.selectionSeconds, 40 * 60);
      assert.equal(report.evidence.apps.length, 2);
      assert.ok(report.evidence.apps.every((a) => a.seconds === 10 * 60));
      assert.equal(report.workPhaseSummary.totalSeconds, 20 * 60);
      const phaseSum = report.workPhaseSummary.rows.reduce((s, r) => s + r.seconds, 0)
        + report.workPhaseSummary.uncertain.seconds;
      assert.ok(phaseSum <= 20 * 60 + 0.001);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'open idle (missing idleEnded) is excluded through now',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-20T11:00:00.000Z');
      const nowMs = Date.parse('2020-06-20T11:25:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-open-idle-app', 'Cursor', 'com.todesktop.cursor',
        '2020-06-20T11:00:00.000Z', null, null, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
        VALUES (?, ?, ?, ?, ?)
      `, 'syn-attr-idle-open', '2020-06-20T11:05:00.000Z', null, null, 'syn-attr-open-idle-app');
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, { nowMs });
      assert.equal(report.measuredSeconds, 5 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'sleep/wake: closed pre-sleep session + post-wake session; gap not measured',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-20T12:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, end_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-pre-sleep', 'Cursor', 'com.todesktop.cursor',
        '2020-06-20T12:00:00.000Z', '2020-06-20T12:10:00.000Z', 600, 'system_sleep');
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?)
      `, 'syn-attr-idle-pre-sleep', '2020-06-20T12:08:00.000Z', '2020-06-20T12:10:00.000Z', 120);
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, end_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-post-wake', 'Cursor', 'com.todesktop.cursor',
        '2020-06-20T12:40:00.000Z', '2020-06-20T12:50:00.000Z', 600, 'app_switch');
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, {
        nowMs: Date.parse('2020-06-20T13:00:00.000Z'),
      });
      assert.equal(report.measuredSeconds, 18 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'task switch while idle: measured stays per selection; idle excluded from both',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-20T14:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-switch-idle-app', 'Cursor', 'com.todesktop.cursor',
        '2020-06-20T14:00:00.000Z', '2020-06-20T14:40:00.000Z', 2400, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
        VALUES (?, ?, ?, ?, ?)
      `, 'syn-attr-idle-across-switch', '2020-06-20T14:10:00.000Z', '2020-06-20T14:30:00.000Z', 1200, 'syn-attr-switch-idle-app');
      const switchMs = Date.parse('2020-06-20T14:20:00.000Z');
      await selectPacaTask(db, TASK_B, { nowMs: switchMs });
      const nowMs = Date.parse('2020-06-20T14:50:00.000Z');
      const reportA = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, { nowMs });
      const reportB = await getPacaTaskAttributionReport(db, TASK_B.pacaTaskId, { nowMs });
      assert.equal(reportA.measuredSeconds, 10 * 60);
      assert.equal(reportA.selectionSeconds, 20 * 60);
      assert.equal(reportB.measuredSeconds, 10 * 60);
      assert.equal(reportA.measuredSeconds + reportB.measuredSeconds, 20 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'unassigned measured time also excludes idle',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const nowMs = Date.parse('2020-06-20T16:00:00.000Z');
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-unassigned-idle', 'Safari', 'com.apple.Safari',
        '2020-06-20T15:00:00.000Z', '2020-06-20T15:30:00.000Z', 1800, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?)
      `, 'syn-attr-idle-un', '2020-06-20T15:10:00.000Z', '2020-06-20T15:20:00.000Z', 600);
      const un = await getUnassignedAttributionReport(db, {
        nowMs,
        fromMs: Date.parse('2020-06-20T14:00:00.000Z'),
        toMs: nowMs,
      });
      assert.equal(un.measuredSeconds, 20 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'app switch after resume: only active segments count',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-20T17:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-cursor-then-idle', 'Cursor', 'com.todesktop.cursor',
        '2020-06-20T17:00:00.000Z', '2020-06-20T17:25:00.000Z', 1500, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?)
      `, 'syn-attr-idle-resume', '2020-06-20T17:05:00.000Z', '2020-06-20T17:15:00.000Z', 600);
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?)
      `, 'syn-attr-chrome-after', 'Google Chrome', 'com.google.Chrome',
        '2020-06-20T17:25:00.000Z', '2020-06-20T17:35:00.000Z', 600);
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, {
        nowMs: Date.parse('2020-06-20T17:40:00.000Z'),
      });
      assert.equal(report.measuredSeconds, 25 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'Paca attribution: active before and after idle; stale open orphan does not wipe measured',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      const t0 = Date.parse('2020-06-22T10:00:00.000Z');
      await selectPacaTask(db, TASK_A, { nowMs: t0 });
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
        VALUES (?, ?, ?, ?, ?)
      `, 'syn-attr-orphan-old', '2020-06-15T09:00:00.000Z', null, null, 'old-sess');
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds, was_idle)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-paca-cursor', 'Cursor', 'com.todesktop.cursor', 'agent.ts — tracker — Cursor',
        '2020-06-22T10:00:00.000Z', '2020-06-22T10:30:00.000Z', 1800, 1);
      await run(`
        INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
        VALUES (?, ?, ?, ?, ?)
      `, 'syn-attr-paca-idle-mid', '2020-06-22T10:10:00.000Z', '2020-06-22T10:20:00.000Z', 600, 'syn-attr-paca-cursor');
      const nowMs = Date.parse('2020-06-22T11:00:00.000Z');
      const report = await getPacaTaskAttributionReport(db, TASK_A.pacaTaskId, { nowMs });
      assert.equal(report.measuredSeconds, 20 * 60);
      assert.equal(report.evidence.apps.length, 2);
      assert.equal(report.workPhaseSummary.totalSeconds, 20 * 60);
      assert.equal(report.selectionSeconds, 60 * 60);
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'suggestions only when card key appears in title or URL',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    try {
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-s1', 'Cursor', 'com.cursor', 'WIP IP-16 agent — tracker — Cursor',
        '2020-06-19T12:00:00.000Z', '2020-06-19T12:05:00.000Z', 300);
      await run(`
        INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-tab1', 'Chrome', 'Something else', 'https://example.com/docs', 'example.com',
        '2020-06-19T12:01:00.000Z', '2020-06-19T12:02:00.000Z', 60);
      const out = await suggestPacaTasksFromEvidence(
        db,
        [TASK_A, TASK_B],
        { nowMs: Date.parse('2020-06-19T12:30:00.000Z'), lookbackMs: 2 * 3600 * 1000 }
      );
      assert.equal(out.suggestions.length, 1);
      assert.equal(out.suggestions[0].cardKey, 'IP-16');
      assert.equal(out.suggestions[0].evidenceType, 'window_title');
      assert.ok(!out.suggestions.some((s) => s.cardKey === 'PDMVP-1'));
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'explicit SM-1 select attributes Chrome/ChatGPT/Cursor focus; does not rewrite prior intervals',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    const { employeeId } = getLocalContext();
    try {
      const t0 = Date.parse('2020-06-28T10:00:00.000Z');
      const t1 = Date.parse('2020-06-28T10:30:00.000Z');
      const t2 = Date.parse('2020-06-28T11:00:00.000Z');

      await selectPacaTask(db, TASK_A, { nowMs: t0 - 3600_000 });
      await clearPacaTask(db, { nowMs: t0 - 1800_000 });
      const priorIntervals = (await get(
        'SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE paca_task_id = ?',
        TASK_A.pacaTaskId,
      )).n;
      assert.equal(priorIntervals, 1);

      await run(`
        INSERT INTO ai_sessions (
          id, employee_id, provider, source, channel, external_conversation_id, title,
          started_at, ended_at, paca_task_id, metadata_json, created_at
        ) VALUES (?, ?, 'chatgpt', 'live_dom', 'chatgpt_live', 'conv-sm1', 'Project Requirement Explanation',
          ?, NULL, NULL, '{}', ?)
      `, 'syn-attr-ais-open', employeeId, new Date(t0).toISOString(), new Date(t0).toISOString());
      await run(`
        INSERT INTO ai_sessions (
          id, employee_id, provider, source, channel, external_conversation_id, title,
          started_at, ended_at, paca_task_id, metadata_json, created_at
        ) VALUES (?, ?, 'chatgpt', 'live_dom', 'chatgpt_live', 'conv-old', 'Old',
          ?, NULL, ?, '{}', ?)
      `, 'syn-attr-ais-linked', employeeId, new Date(t0).toISOString(), TASK_A.pacaTaskId, new Date(t0).toISOString());

      await selectPacaTask(db, SM1, { nowMs: t0 });
      assert.equal((await getAttributionState(db)).cardKey, 'SM-1');
      assert.equal((await getAttributionState(db)).active, true);
      assert.equal(
        (await get('SELECT paca_task_id FROM ai_sessions WHERE id = ?', 'syn-attr-ais-open')).paca_task_id,
        SM1.pacaTaskId,
      );
      assert.equal(
        (await get('SELECT paca_task_id FROM ai_sessions WHERE id = ?', 'syn-attr-ais-linked')).paca_task_id,
        TASK_A.pacaTaskId,
      );

      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-chrome-sm1', 'Google Chrome', 'com.google.Chrome', null,
        new Date(t0 + 60_000).toISOString(), new Date(t1).toISOString(), 29 * 60);
      await run(`
        INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds, engagement_score)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-tab-cg', 'Chrome', 'Planning chat', 'https://chatgpt.com/c/abc', 'chatgpt.com',
        new Date(t0 + 60_000).toISOString(), new Date(t1).toISOString(), 29 * 60, 1);
      await run(`
        INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, 'syn-attr-cursor-sm1', 'Cursor', 'com.todesktop.x', 'notes.md — schedule — Cursor',
        new Date(t1).toISOString(), new Date(t2).toISOString(), 30 * 60);

      const report = await getPacaTaskAttributionReport(db, SM1.pacaTaskId, { nowMs: t2 });
      assert.ok(report.measuredSeconds >= 58 * 60);
      assert.ok(report.tools.apps.includes('Google Chrome'));
      assert.ok(report.tools.apps.includes('Cursor'));
      // toolsUsed maps domains through websiteDisplayName (chatgpt.com → ChatGPT)
      assert.ok(report.tools.domains.includes('ChatGPT'));
      assert.equal(report.attribution, 'sticky_selection');
      assert.equal(
        (await get('SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE paca_task_id = ?', TASK_A.pacaTaskId)).n,
        1,
      );
      assert.equal(
        (await get(
          'SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE paca_task_id = ? AND ended_at IS NULL',
          SM1.pacaTaskId,
        )).n,
        1,
      );
    } finally {
      await wipeSynthetic();
    }
  }
);

test(
  'sticky lookback: Planning from task-linked AI; measured/unassigned intervals unchanged',
  { skip: !hasDb },
  async () => {
    requireDb();
    await wipeSynthetic();
    const { employeeId } = getLocalContext();
    try {
      const t0 = Date.parse('2020-06-28T10:50:00.000Z');
      const t2 = Date.parse('2020-06-28T11:30:00.000Z');

      await selectPacaTask(db, LOOKBACK, { nowMs: t0 });

      await run(`
        INSERT INTO ai_sessions (
          id, employee_id, provider, source, channel, title, started_at, ended_at, paca_task_id, created_at
        ) VALUES (
          'syn-attr-ai-sm1', ?, 'chatgpt', 'live_dom', 'chatgpt_live', 'Project Requirement Explanation',
          '2020-06-28T10:30:00.000Z', NULL, ?, '2020-06-28T10:30:00.000Z'
        )
      `, employeeId, LOOKBACK.pacaTaskId);
      await run(`
        INSERT INTO ai_messages (
          id, session_id, role, content_redacted, content_length, content_hash, occurred_at
        ) VALUES (
          'syn-attr-msg-plan', 'syn-attr-ai-sm1', 'user',
          'Help me write the requirements specification and architecture plan for Schedule Management',
          80, 'hash-plan', '2020-06-28T10:40:00.000Z'
        )
      `);
      await run(`
        INSERT INTO app_sessions (
          id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds
        ) VALUES (
          'syn-attr-chrome-lb', 'Google Chrome', 'com.google.Chrome', NULL,
          '2020-06-28T11:00:00.000Z', '2020-06-28T11:30:00.000Z', 1800
        )
      `);
      await run(`
        INSERT INTO tab_sessions (
          id, browser, title, url, domain, started_at, ended_at, duration_seconds, engagement_score
        ) VALUES (
          'syn-attr-tab-lb', 'Chrome', 'ChatGPT', 'https://chatgpt.com/c/sm1', 'chatgpt.com',
          '2020-06-28T11:00:00.000Z', '2020-06-28T11:30:00.000Z', 1800, 1
        )
      `);

      await clearPacaTask(db, { nowMs: t2 });
      await run(`
        INSERT INTO app_sessions (
          id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds
        ) VALUES (
          'syn-attr-chrome-unas', 'Finder', 'com.apple.finder', NULL,
          '2020-06-28T11:30:00.000Z', '2020-06-28T12:00:00.000Z', 1800
        )
      `);

      const nowMs = Date.parse('2020-06-28T12:00:00.000Z');
      const report = await getPacaTaskAttributionReport(db, LOOKBACK.pacaTaskId, { nowMs });
      const unassigned = await getUnassignedAttributionReport(db, {
        fromMs: t0,
        toMs: nowMs,
        nowMs,
      });

      assert.equal(report.attribution, 'sticky_selection');
      assert.ok(report.measuredSeconds >= 1800 - 2);
      assert.equal(
        (await get('SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE paca_task_id = ?', LOOKBACK.pacaTaskId)).n,
        1,
      );

      const planning = report.workPhaseSummary.rows.find((r) => r.key === 'planning');
      assert.ok(
        (planning?.seconds || 0) > 0,
        `expected Planning from lookback, got ${JSON.stringify(report.workPhaseSummary.rows)}`,
      );
      assert.ok(Math.abs(report.workPhaseSummary.totalSeconds - report.measuredSeconds) < 2);
      assert.ok(unassigned.measuredSeconds >= 1800 - 2);
    } finally {
      await wipeSynthetic();
    }
  }
);
