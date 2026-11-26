/**
 * Regression: Weekly + Card-wise must reflect measured time under an explicit
 * eligible sticky when Mode B evidence is weak (multi In Progress).
 * Strong contrary evidence still wins; ambiguous / unassigned stay separate.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { bootPgTestDb, shutdownPgTestDb, hasDatabaseUrl } from './pgTestHelper.js';
import { getLocalContext } from '../src/db/pg/database.js';
import {
  selectPacaTask,
  clearPacaTask,
  getAttributionState,
} from '../src/services/pacaAttribution.js';
import {
  resolveSliceCardAttribution,
  resolveCardAttribution,
  scoreCardsFromEvidence,
  loadCardEvidenceLexicon,
  STRONG_THRESHOLD,
  MARGIN,
} from '../src/services/cardEvidenceAttribution.js';
import {
  buildWeeklyTimeReport,
  localDayBounds,
} from '../src/services/weeklyTimeReport.js';
import { buildCardWiseTimeReport } from '../src/services/cardWiseTimeReport.js';

const hasDb = hasDatabaseUrl();

const SYN_ACS = {
  pacaTaskId: 'syn-rpt-acs',
  cardKey: 'ACS-42',
  title: 'Create Designs for AI Scehdule Management Application',
  projectName: 'AI Contractor Schedule',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const SYN_IP = {
  pacaTaskId: 'syn-rpt-ip',
  cardKey: 'IP-16',
  title: 'Develop an Agent for Daily Activity Status Report',
  projectName: 'Internal Projects',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const SYN_ZERO = {
  pacaTaskId: 'syn-rpt-zero',
  cardKey: 'ZZ-0',
  title: 'Zero hour stub',
  projectName: 'Internal Projects',
  status: 'In Progress',
  statusCategory: 'inprogress',
};

// Past day with no live open sessions/idle overlapping (open 2026 rows would
// otherwise clip across a far-future local day and inflate totals).
const DAY = '2020-06-15';
const lexicon = loadCardEvidenceLexicon();

let db;
let supportDir = null;
let savedSticky = null;
let employeeId = null;

test.before(async () => {
  if (!hasDb) return;
  process.env.TRACKER_SKIP_BACKUP = '1';
  db = await bootPgTestDb();
  supportDir = process.env.TRACKER_SUPPORT_DIR;
  savedSticky = await getAttributionState(db);
  employeeId = getLocalContext().employeeId;
});

test.after(async () => {
  if (!hasDb || !db) return;
  try {
    await wipe();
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
  } catch { /* best-effort */ }
  await shutdownPgTestDb(supportDir);
});

async function wipe() {
  if (!db) return;
  const st = await getAttributionState(db);
  if (st?.pacaTaskId && String(st.pacaTaskId).startsWith('syn-rpt-')) {
    await clearPacaTask(db, { nowMs: Date.now() });
  }
  for (const id of [SYN_ACS.pacaTaskId, SYN_IP.pacaTaskId, SYN_ZERO.pacaTaskId]) {
    await db.prepare('DELETE FROM paca_attribution_intervals WHERE paca_task_id = ?').run(id);
  }
  await db.prepare(`DELETE FROM app_sessions WHERE id LIKE 'syn-rpt-%'`).run();
  await db.prepare(`DELETE FROM tab_sessions WHERE id LIKE 'syn-rpt-%'`).run();
  await db.prepare(`DELETE FROM idle_periods WHERE id LIKE 'syn-rpt-%'`).run();
}

async function insertInterval({ id, task, startMs, endMs }) {
  await db.prepare(`
    INSERT INTO paca_attribution_intervals
      (id, employee_id, paca_task_id, card_key, title, project_name, status_label, started_at, ended_at, closed_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    employeeId,
    task.pacaTaskId,
    task.cardKey,
    task.title,
    task.projectName,
    'In Progress',
    new Date(startMs).toISOString(),
    endMs == null ? null : new Date(endMs).toISOString(),
    endMs == null ? null : 'switch',
  );
}

async function insertApp({ id, startMs, endMs, title = null }) {
  const dur = Math.round((endMs - startMs) / 1000);
  await db.prepare(`
    INSERT INTO app_sessions
      (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds, was_idle)
    VALUES (?, 'Cursor', 'com.todesktop.cursor', ?, ?, ?, ?, 0)
  `).run(id, title, new Date(startMs).toISOString(), new Date(endMs).toISOString(), dur);
}

function cardOf(report, key) {
  return (report.cards || []).find((c) => c.cardKey === key) || null;
}

test(
  'Mode B: weak evidence with covering sticky → sticky fallback (not uncertain)',
  { skip: !hasDb },
  async () => {
    const covering = [{
      pacaTaskId: SYN_IP.pacaTaskId,
      cardKey: 'IP-16',
      title: SYN_IP.title,
      projectName: SYN_IP.projectName,
    }];
    const t0 = Date.parse('2020-06-15T10:00:00.000Z');
    const resolved = await resolveSliceCardAttribution(db, {
      startMs: t0,
      endMs: t0 + 60_000,
      covering,
      candidates: [SYN_ACS, SYN_IP],
      nowMs: t0 + 60_000,
      cutoffMs: Date.parse('2019-01-01T00:00:00.000Z'),
    });
    assert.equal(resolved.decision, 'sticky');
    assert.equal(resolved.card.cardKey, 'IP-16');
    assert.equal(resolved.reason, 'mode_b_sticky_fallback_weak_evidence');
  },
);

test(
  'Mode B: strong evidence for another card still wins over sticky',
  { skip: !hasDb },
  async () => {
    await wipe();
    const t0 = Date.parse('2020-06-15T11:00:00.000Z');
    await db.prepare(`
      INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
      VALUES (?, 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', ?, ?, 60)
    `).run('syn-rpt-tab-ip', new Date(t0).toISOString(), new Date(t0 + 60_000).toISOString());

    const covering = [{
      pacaTaskId: SYN_ACS.pacaTaskId,
      cardKey: 'ACS-42',
      title: SYN_ACS.title,
    }];
    const resolved = await resolveSliceCardAttribution(db, {
      startMs: t0,
      endMs: t0 + 60_000,
      covering,
      candidates: [SYN_ACS, SYN_IP],
      nowMs: t0 + 60_000,
      cutoffMs: Date.parse('2019-01-01T00:00:00.000Z'),
    });
    assert.equal(resolved.decision, 'attribute');
    assert.equal(resolved.card.cardKey, 'IP-16');
    await wipe();
  },
);

test('scoring: conflicting strong evidence stays ambiguous (no card)', () => {
  const { scores } = scoreCardsFromEvidence(
    [SYN_ACS, SYN_IP],
    {
      tabs: [
        { title: 'Schedule Management', url: 'http://127.0.0.1:5173/', domain: '127.0.0.1' },
        { title: 'Mac Activity Tracker', url: 'http://127.0.0.1:8787/', domain: '127.0.0.1' },
      ],
      apps: [],
      aiSessions: [],
    },
    lexicon,
  );
  const resolved = resolveCardAttribution({
    scores,
    stickyPacaTaskId: SYN_ACS.pacaTaskId,
    multiCandidate: true,
  });
  assert.equal(resolved.decision, 'ambiguous');
  assert.equal(resolved.card, null);
});

test(
  'weekly + card-wise: dual sticky switch; each card gets own time; previous stops; idle excluded; no dups',
  { skip: !hasDb },
  async () => {
    await wipe();
    const bounds = localDayBounds(DAY);
    const nowMs = bounds.fromMs + 12 * 3600_000;

    // Phase A: ACS sticky 10:00–10:10 with 10 min Cursor (no idle)
    const acs0 = bounds.fromMs + 10 * 3600_000;
    const acs1 = acs0 + 10 * 60_000;
    // Phase B: IP sticky 10:10–10:20 with 10 min Cursor
    const ip0 = acs1;
    const ip1 = ip0 + 10 * 60_000;
    // Phase C: ACS sticky 10:20–10:25 with 5 min Cursor
    const acs2 = ip1;
    const acs3 = acs2 + 5 * 60_000;
    // Idle 2 min inside IP window (10:14–10:16) → IP measured 8 min not 10
    const idle0 = ip0 + 4 * 60_000;
    const idle1 = ip0 + 6 * 60_000;

    await insertInterval({
      id: crypto.randomUUID(),
      task: SYN_ACS,
      startMs: acs0,
      endMs: acs1,
    });
    await insertInterval({
      id: crypto.randomUUID(),
      task: SYN_IP,
      startMs: ip0,
      endMs: ip1,
    });
    await insertInterval({
      id: crypto.randomUUID(),
      task: SYN_ACS,
      startMs: acs2,
      endMs: acs3,
    });

    await insertApp({ id: 'syn-rpt-app-acs1', startMs: acs0, endMs: acs1, title: 'a.ts — work — Cursor' });
    await insertApp({ id: 'syn-rpt-app-ip', startMs: ip0, endMs: ip1, title: 'b.ts — work — Cursor' });
    await insertApp({ id: 'syn-rpt-app-acs2', startMs: acs2, endMs: acs3, title: 'c.ts — work — Cursor' });
    await db.prepare(`
      INSERT INTO idle_periods (id, started_at, ended_at, duration_seconds, interrupted_session_id)
      VALUES (?, ?, ?, ?, ?)
    `).run('syn-rpt-idle', new Date(idle0).toISOString(), new Date(idle1).toISOString(), 120, 'syn-rpt-app-ip');

    // Unassigned hour with no sticky covering
    await insertApp({
      id: 'syn-rpt-app-unas',
      startMs: bounds.fromMs + 2 * 3600_000,
      endMs: bounds.fromMs + 2 * 3600_000 + 180_000,
      title: null,
    });

    const candidates = [SYN_ACS, SYN_IP, SYN_ZERO];
    // Force Mode B on this isolated past day (production cutoff stays unchanged).
    const evidenceCutoffMs = bounds.fromMs - 1000;
    const weekly = await buildWeeklyTimeReport(db, {
      fromLocal: DAY,
      toLocal: DAY,
      nowMs,
      evidenceCandidates: candidates,
      evidenceCutoffMs,
    });
    const cardwise = await buildCardWiseTimeReport(db, {
      fromLocal: DAY,
      toLocal: DAY,
      nowMs,
      evidenceCandidates: candidates,
      evidenceCutoffMs,
    });

    const wAcs = cardOf(weekly, 'ACS-42');
    const wIp = cardOf(weekly, 'IP-16');
    const wZero = cardOf(weekly, 'ZZ-0');
    assert.ok(wAcs, 'weekly lists ACS-42');
    assert.ok(wIp, 'weekly lists IP-16');
    // ACS: 10m + 5m = 900s (weak evidence → sticky fallback)
    assert.ok(wAcs.attributedSeconds >= 880 && wAcs.attributedSeconds <= 920, `ACS attributed ${wAcs.attributedSeconds}`);
    // IP: 10m wall − 2m idle = 480s
    assert.ok(wIp.attributedSeconds >= 460 && wIp.attributedSeconds <= 500, `IP attributed ${wIp.attributedSeconds}`);
    // Zero-hour stub may appear in weekly allocator list with 0 — must not have recorded time
    if (wZero) assert.equal(wZero.attributedSeconds, 0);

    // Previous-card freeze: IP window seconds must not inflate ACS beyond ~900
    assert.ok(wAcs.attributedSeconds < 1000, 'ACS must not include IP sticky window');
    assert.ok(wIp.attributedSeconds < 600, 'IP must not include ACS windows');

    const cAcs = cardOf(cardwise, 'ACS-42');
    const cIp = cardOf(cardwise, 'IP-16');
    const cZero = cardOf(cardwise, 'ZZ-0');
    assert.ok(cAcs, 'card-wise lists ACS-42');
    assert.ok(cIp, 'card-wise lists IP-16');
    assert.equal(cZero, null, 'zero-hour card hidden from card-wise');
    assert.ok(cAcs.totalSeconds >= 880 && cAcs.totalSeconds <= 920, `card-wise ACS ${cAcs.totalSeconds}`);
    assert.ok(cIp.totalSeconds >= 460 && cIp.totalSeconds <= 500, `card-wise IP ${cIp.totalSeconds}`);

    // Consistency: weekly attributed ≈ card-wise totals for same day/scope
    assert.ok(Math.abs(wAcs.attributedSeconds - cAcs.totalSeconds) <= 2);
    assert.ok(Math.abs(wIp.attributedSeconds - cIp.totalSeconds) <= 2);

    // Unassigned kept separate (not on cards)
    assert.ok((weekly.originalMeasured?.unassignedSeconds || 0) >= 170, 'unassigned preserved');
    assert.ok((cardwise.excluded?.unassignedSeconds || 0) >= 170);

    // No double-count: card totals + excluded ≈ measured (allow small seam)
    const cardsSum = (cardwise.cards || []).reduce((s, c) => s + (c.totalSeconds || 0), 0);
    const excl = cardwise.excluded || {};
    const exclSum = (excl.unassignedSeconds || 0) + (excl.ambiguousSeconds || 0)
      + (excl.uncertainSeconds || 0) + (excl.statusChangeUncertainSeconds || 0);
    assert.ok(
      Math.abs(cardsSum + exclSum - (cardwise.measuredActiveSeconds || 0)) <= 2,
      `partition mismatch cards=${cardsSum} excl=${exclSum} measured=${cardwise.measuredActiveSeconds}`,
    );

    await wipe();
  },
);

test(
  'ambiguous strong conflict stays off both cards in reports',
  { skip: !hasDb },
  async () => {
    await wipe();
    const bounds = localDayBounds(DAY);
    const nowMs = bounds.fromMs + 14 * 3600_000;
    const t0 = bounds.fromMs + 13 * 3600_000;
    const t1 = t0 + 5 * 60_000;

    await insertInterval({
      id: crypto.randomUUID(),
      task: SYN_ACS,
      startMs: t0,
      endMs: t1,
    });
    await insertApp({ id: 'syn-rpt-app-amb', startMs: t0, endMs: t1 });
    await db.prepare(`
      INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
      VALUES
        ('syn-rpt-tab-a', 'Chrome', 'Schedule Management', 'http://127.0.0.1:5173/', '127.0.0.1', ?, ?, 150),
        ('syn-rpt-tab-b', 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', ?, ?, 150)
    `).run(
      new Date(t0).toISOString(), new Date(t1).toISOString(),
      new Date(t0).toISOString(), new Date(t1).toISOString(),
    );

    const weekly = await buildWeeklyTimeReport(db, {
      fromLocal: DAY,
      toLocal: DAY,
      nowMs,
      evidenceCandidates: [SYN_ACS, SYN_IP],
      evidenceCutoffMs: bounds.fromMs - 1000,
    });
    // Ambiguous slice must not land as attributed on ACS (or IP)
    const wAcs = cardOf(weekly, 'ACS-42');
    const amb = weekly.originalMeasured?.ambiguousSeconds || 0;
    assert.ok(amb >= 250, `expected ambiguous pool, got ${amb}`);
    // ACS may have 0 attributed from this slice
    assert.ok((wAcs?.attributedSeconds || 0) < 60, 'ambiguous must not dump onto sticky');

    await wipe();
  },
);
