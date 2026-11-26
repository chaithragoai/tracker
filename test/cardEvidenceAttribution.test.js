import test from 'node:test';
import assert from 'node:assert/strict';
import { getLocalContext } from '../src/db/pg/database.js';
import { bootPgTestDb, shutdownPgTestDb } from './pgTestHelper.js';
import {
  selectPacaTask,
  clearPacaTask,
  getAttributionState,
} from '../src/services/pacaAttribution.js';
import {
  scoreCardsFromEvidence,
  resolveCardAttribution,
  resolveSliceCardAttribution,
  maybeAlignStickyFromEvidence,
  resetEvidenceAlignStateForTests,
  loadCardEvidenceLexicon,
  EVIDENCE_ATTRIBUTION_FROM_MS,
  STRONG_THRESHOLD,
  MARGIN,
} from '../src/services/cardEvidenceAttribution.js';
import { buildWeeklyTimeReport } from '../src/services/weeklyTimeReport.js';
import crypto from 'node:crypto';

const ACS42 = {
  pacaTaskId: '2eaeba7e-5169-4508-88ca-d651c1b52b0a',
  cardKey: 'ACS-42',
  title: 'Create Designs for AI Scehdule Management Application',
  projectName: 'AI Contractor Schedule',
  status: 'In Progress',
  statusCategory: 'inprogress',
};

const IP16 = {
  pacaTaskId: 'aa77e86b-0b60-485b-b39d-2a010d0e8b47',
  cardKey: 'IP-16',
  title: 'Develop an Agent for Daily Activity Status Report',
  projectName: 'Internal Projects',
  status: 'In Progress',
  statusCategory: 'inprogress',
};

/** Synthetic cards — never collide with real Paca ids */
const SYN_ACS = {
  pacaTaskId: 'syn-acs-evidence-test',
  cardKey: 'ACS-42',
  title: 'Create Designs for AI Scehdule Management Application',
  projectName: 'AI Contractor Schedule',
  status: 'In Progress',
  statusCategory: 'inprogress',
};
const SYN_IP = {
  pacaTaskId: 'syn-ip-evidence-test',
  cardKey: 'IP-16',
  title: 'Develop an Agent for Daily Activity Status Report',
  projectName: 'Internal Projects',
  status: 'In Progress',
  statusCategory: 'inprogress',
};

const lexicon = loadCardEvidenceLexicon();

let db;
let savedSticky = null;
let supportDir = null;

test.before(async () => {
  process.env.TRACKER_SKIP_BACKUP = '1';
  // Credential-safe boot: seed a copy of live /data so initPostgres does not rotate secrets.
  db = await bootPgTestDb();
  supportDir = process.env.TRACKER_SUPPORT_DIR;
  savedSticky = await getAttributionState(db);
});

test.after(async () => {
  // Restore prior sticky if we changed it during synthetic tests
  try {
    await clearPacaTask(db, { nowMs: Date.now() });
    if (savedSticky?.active && savedSticky.pacaTaskId && savedSticky.cardKey && savedSticky.title) {
      // Only restore real (non-synthetic) sticky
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
    // best-effort restore
  }
  await shutdownPgTestDb(supportDir);
});

async function wipeSynthetic() {
  const st = await getAttributionState(db);
  if (st?.pacaTaskId && String(st.pacaTaskId).startsWith('syn-')) {
    await clearPacaTask(db, { nowMs: Date.now() });
  }
  const ids = [SYN_ACS.pacaTaskId, SYN_IP.pacaTaskId];
  for (const id of ids) {
    await db.prepare('DELETE FROM paca_attribution_intervals WHERE paca_task_id = ?').run(id);
  }
  await db.prepare(`DELETE FROM tab_sessions WHERE id LIKE 'syn-ev-%'`).run();
  await db.prepare(`DELETE FROM app_sessions WHERE id LIKE 'syn-ev-%'`).run();
  resetEvidenceAlignStateForTests();
}

test('Schedule Management tab evidence scores ACS-42 as clear winner', () => {
  const { scores } = scoreCardsFromEvidence(
    [ACS42, IP16],
    {
      tabs: [{
        title: 'Schedule Management',
        url: 'http://127.0.0.1:5173/executive/reliability',
        domain: '127.0.0.1',
      }],
      apps: [{ app_name: 'Google Chrome', window_title: '', project_hint: '' }],
      aiSessions: [],
    },
    lexicon,
  );
  assert.equal(scores[0].cardKey, 'ACS-42');
  assert.ok(scores[0].score >= STRONG_THRESHOLD);
  assert.ok(scores[0].score - (scores[1]?.score || 0) >= MARGIN);
  const resolved = resolveCardAttribution({
    scores,
    stickyPacaTaskId: IP16.pacaTaskId,
    multiCandidate: true,
  });
  assert.equal(resolved.decision, 'attribute');
  assert.equal(resolved.card.cardKey, 'ACS-42');
});

test('Activity Tracker :8787 evidence scores IP-16 as clear winner', () => {
  const { scores } = scoreCardsFromEvidence(
    [ACS42, IP16],
    {
      tabs: [{
        title: 'Mac Activity Tracker',
        url: 'http://127.0.0.1:8787/',
        domain: '127.0.0.1',
      }],
      apps: [{ app_name: 'Google Chrome' }],
      aiSessions: [],
    },
    lexicon,
  );
  assert.equal(scores[0].cardKey, 'IP-16');
  assert.ok(scores[0].score >= STRONG_THRESHOLD);
  const resolved = resolveCardAttribution({
    scores,
    stickyPacaTaskId: ACS42.pacaTaskId,
    multiCandidate: true,
  });
  assert.equal(resolved.decision, 'attribute');
  assert.equal(resolved.card.cardKey, 'IP-16');
});

test('Cursor open alone does not assign a card', () => {
  const { scores, cursorOnly } = scoreCardsFromEvidence(
    [ACS42, IP16],
    {
      tabs: [],
      apps: [{ app_name: 'Cursor', window_title: '', project_hint: '' }],
      aiSessions: [],
    },
    lexicon,
  );
  assert.equal(cursorOnly, true);
  assert.ok(scores.every((s) => s.score === 0));
  const resolved = resolveCardAttribution({
    scores,
    stickyPacaTaskId: ACS42.pacaTaskId,
    multiCandidate: true,
  });
  assert.equal(resolved.decision, 'uncertain');
});

test('Conflicting strong Schedule + Tracker evidence is ambiguous', () => {
  const { scores } = scoreCardsFromEvidence(
    [ACS42, IP16],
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
    stickyPacaTaskId: ACS42.pacaTaskId,
    multiCandidate: true,
  });
  assert.equal(resolved.decision, 'ambiguous');
  assert.equal(resolved.card, null);
  assert.equal(resolved.reason, 'conflicting_strong_evidence');
});

test('workspace basename tracker supports IP-16', () => {
  const { scores } = scoreCardsFromEvidence(
    [ACS42, IP16],
    {
      tabs: [],
      apps: [{ app_name: 'Cursor', window_title: 'main.swift — tracker — Cursor', project_hint: 'tracker' }],
      aiSessions: [{
        title: null,
        metadata_json: JSON.stringify({ workspace_root_basenames: 'tracker' }),
      }],
    },
    lexicon,
  );
  assert.equal(scores[0].cardKey, 'IP-16');
  assert.ok(scores[0].score >= STRONG_THRESHOLD);
});

test('pre-cutoff sticky; post-cutoff Tracker tab → IP-16; unclear → sticky fallback', async () => {
  await wipeSynthetic();
  // Far-future window avoids overlapping live production tabs in PG
  const cutoff = Date.parse('2099-06-01T10:00:00.000Z');
  const pre = cutoff - 60_000;
  const post = cutoff + 60_000;

  // Do not call selectPacaTask with synthetic timestamps — that would close the
  // real sticky interval with a far-future ended_at. Covering is injected directly.
  const covering = [{
    pacaTaskId: SYN_ACS.pacaTaskId,
    cardKey: 'ACS-42',
    title: SYN_ACS.title,
    inProgress: true,
    reliableAttribution: true,
  }];
  const candidates = [SYN_ACS, SYN_IP];

  const legacy = await resolveSliceCardAttribution(db, {
    startMs: pre,
    endMs: pre + 30_000,
    covering,
    candidates,
    nowMs: post,
    cutoffMs: cutoff,
  });
  assert.equal(legacy.mode, 'legacy');
  assert.equal(legacy.decision, 'sticky');
  assert.equal(legacy.card.cardKey, 'ACS-42');

  await db.prepare(`
    INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
    VALUES (?, 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', ?, ?, 30)
  `).run('syn-ev-tab-ip', new Date(post).toISOString(), new Date(post + 30_000).toISOString());

  const modeB = await resolveSliceCardAttribution(db, {
    startMs: post,
    endMs: post + 30_000,
    covering,
    candidates,
    nowMs: post + 30_000,
    cutoffMs: cutoff,
  });
  assert.equal(modeB.mode, 'mode_b');
  assert.equal(modeB.decision, 'attribute');
  assert.equal(modeB.card.cardKey, 'IP-16');

  await db.prepare(`DELETE FROM tab_sessions WHERE id = 'syn-ev-tab-ip'`).run();
  await db.prepare(`
    INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds)
    VALUES (?, 'Cursor', 'com.cursor', '', ?, ?, 60)
  `).run('syn-ev-app1', new Date(post + 40_000).toISOString(), new Date(post + 100_000).toISOString());

  const unclear = await resolveSliceCardAttribution(db, {
    startMs: post + 40_000,
    endMs: post + 100_000,
    covering,
    candidates,
    nowMs: post + 100_000,
    cutoffMs: cutoff,
  });
  // Weak evidence with an explicit covering sticky → sticky fallback (not evidence-uncertain)
  assert.equal(unclear.decision, 'sticky');
  assert.equal(unclear.card?.cardKey, 'ACS-42');
  assert.equal(unclear.reason, 'mode_b_sticky_fallback_weak_evidence');

  await wipeSynthetic();
});

test('live align switches sticky after dwell; return trip; no duplicate open intervals; history preserved', async () => {
  await wipeSynthetic();
  // Use wall-clock now so selectPacaTask cannot stamp real intervals with year-2099 ends
  const t0 = Date.now();

  await clearPacaTask(db, { nowMs: t0 - 1000 });
  await selectPacaTask(db, SYN_ACS, { nowMs: t0 - 500 });
  await clearPacaTask(db, { nowMs: t0 - 400 });
  const histBefore = await db.prepare(`
    SELECT id, card_key, closed_reason FROM paca_attribution_intervals
    WHERE paca_task_id = ? ORDER BY started_at DESC LIMIT 1
  `).get(SYN_ACS.pacaTaskId);
  assert.ok(histBefore, 'expected historical interval');
  assert.equal(histBefore.closed_reason, 'clear');

  await selectPacaTask(db, SYN_ACS, { nowMs: t0 });
  await db.prepare(`
    INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
    VALUES (?, 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', ?, NULL, 0)
  `).run('syn-ev-tab-live', new Date(t0 + 1_000).toISOString());

  const early = await maybeAlignStickyFromEvidence(db, {
    nowMs: t0 + 10_000,
    tasks: [SYN_ACS, SYN_IP],
    dwellMs: 90_000,
    cooldownMs: 0,
    lookbackMs: 120_000,
    force: true,
  });
  assert.equal(early.switched, false);
  assert.ok(['dwell_started', 'dwell_pending'].includes(early.reason), early.reason);

  const switched = await maybeAlignStickyFromEvidence(db, {
    nowMs: t0 + 100_000,
    tasks: [SYN_ACS, SYN_IP],
    dwellMs: 90_000,
    cooldownMs: 0,
    lookbackMs: 120_000,
    force: true,
  });
  assert.equal(switched.switched, true);
  assert.equal(switched.cardKey, 'IP-16');
  assert.equal(switched.reason, 'evidence_switch');

  const state = await getAttributionState(db);
  assert.equal(state.cardKey, 'IP-16');

  const closedAcs = await db.prepare(`
    SELECT closed_reason, ended_at FROM paca_attribution_intervals
    WHERE paca_task_id = ? AND closed_reason = 'evidence_switch'
    ORDER BY started_at DESC LIMIT 1
  `).get(SYN_ACS.pacaTaskId);
  assert.ok(closedAcs?.ended_at);
  assert.equal(closedAcs.closed_reason, 'evidence_switch');

  const openN = await db.prepare(
    `SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE ended_at IS NULL AND paca_task_id IN (?, ?)`,
  ).get(SYN_ACS.pacaTaskId, SYN_IP.pacaTaskId);
  assert.equal(Number(openN.n), 1);

  // Return to Schedule
  resetEvidenceAlignStateForTests();
  await db.prepare(`DELETE FROM tab_sessions WHERE id = 'syn-ev-tab-live'`).run();
  await db.prepare(`
    INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds)
    VALUES (?, 'Chrome', 'Schedule app context (10)', 'https://chatgpt.com/c/x', 'chatgpt.com', ?, NULL, 0)
  `).run('syn-ev-tab-acs', new Date(t0 + 200_000).toISOString());

  await maybeAlignStickyFromEvidence(db, {
    nowMs: t0 + 210_000,
    tasks: [SYN_ACS, SYN_IP],
    dwellMs: 90_000,
    cooldownMs: 0,
    lookbackMs: 120_000,
    force: true,
  });
  const back = await maybeAlignStickyFromEvidence(db, {
    nowMs: t0 + 310_000,
    tasks: [SYN_ACS, SYN_IP],
    dwellMs: 90_000,
    cooldownMs: 0,
    lookbackMs: 120_000,
    force: true,
  });
  assert.equal(back.switched, true);
  assert.equal(back.cardKey, 'ACS-42');

  const openN2 = await db.prepare(
    `SELECT COUNT(*)::int AS n FROM paca_attribution_intervals WHERE ended_at IS NULL AND paca_task_id IN (?, ?)`,
  ).get(SYN_ACS.pacaTaskId, SYN_IP.pacaTaskId);
  assert.equal(Number(openN2.n), 1);

  const histAfter = await db.prepare(
    'SELECT card_key, closed_reason FROM paca_attribution_intervals WHERE id = ?',
  ).get(histBefore.id);
  assert.equal(histAfter.card_key, 'ACS-42');
  assert.equal(histAfter.closed_reason, 'clear');

  await wipeSynthetic();
});

test('weekly report post-cutoff attributes Tracker focus to IP-16 not sticky ACS-42', async () => {
  await wipeSynthetic();
  const post = Date.parse('2099-06-03T08:00:00.000Z');
  assert.ok(post > EVIDENCE_ATTRIBUTION_FROM_MS);
  const localDate = '2099-06-03';

  // Inject sticky covering via a real-now select, then only synthetic far-future sessions
  await clearPacaTask(db, { nowMs: Date.now() });
  await selectPacaTask(db, SYN_ACS, { nowMs: Date.now() });
  // Backdate the open synthetic interval to cover the 2099 window without touching real cards
  await db.prepare(`
    UPDATE paca_attribution_intervals
    SET started_at = ?
    WHERE paca_task_id = ? AND ended_at IS NULL
  `).run(new Date(post - 60_000).toISOString(), SYN_ACS.pacaTaskId);

  const sessId = `syn-ev-sess-${crypto.randomUUID().slice(0, 8)}`;
  const tabId = `syn-ev-tab-${crypto.randomUUID().slice(0, 8)}`;

  await db.prepare(`
    INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds, was_idle)
    VALUES (?, 'Google Chrome', 'com.google.Chrome', '', ?, ?, 120, 0)
  `).run(sessId, new Date(post).toISOString(), new Date(post + 120_000).toISOString());

  await db.prepare(`
    INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds, engagement_score)
    VALUES (?, 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', ?, ?, 120, 2)
  `).run(tabId, new Date(post).toISOString(), new Date(post + 120_000).toISOString());

  const report = await buildWeeklyTimeReport(db, {
    fromLocal: localDate,
    toLocal: localDate,
    nowMs: post + 180_000,
    evidenceCandidates: [SYN_ACS, SYN_IP],
  });

  const acs = (report.cards || []).find((c) => c.pacaTaskId === SYN_ACS.pacaTaskId);
  const ip = (report.cards || []).find((c) => c.pacaTaskId === SYN_IP.pacaTaskId);
  assert.ok((ip?.attributedSeconds || 0) > 0, `IP-16 should receive time, got ${ip?.attributedSeconds}`);
  assert.equal(acs?.attributedSeconds || 0, 0, 'sticky ACS should not keep post-cutoff tracker slice');

  await db.prepare('DELETE FROM app_sessions WHERE id = ?').run(sessId);
  await db.prepare('DELETE FROM tab_sessions WHERE id = ?').run(tabId);
  await wipeSynthetic();
});
