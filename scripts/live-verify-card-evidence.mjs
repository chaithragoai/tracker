/**
 * Live verification for evidence-based sticky attribution (ACS-42 ↔ IP-16).
 * Inserts temporary tab/app rows, exercises evidence-align API, checks PG + reports.
 * Does not modify Paca credentials. Cleans up only live-ev-* session rows.
 */
import { spawnSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:8787';

function q(sql) {
  const r = spawnSync(
    'docker',
    ['exec', '-i', 'mac-activity-tracker-postgres', 'psql', '-U', 'tracker', '-d', 'mac_activity_tracker', '-t', '-A', '-c', sql],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
}

async function j(path, opts) {
  const r = await fetch(BASE + path, opts);
  const body = await r.json();
  if (!r.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(body)}`);
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const beforeIp16 = q(`SELECT id||'|'||started_at||'|'||ended_at||'|'||closed_reason FROM paca_attribution_intervals WHERE id='0627b3c7-3c0a-4af9-be83-e63c19f279ee'`);
const beforeOpen = q(`SELECT id||'|'||card_key||'|'||started_at FROM paca_attribution_intervals WHERE ended_at IS NULL`);
console.log('BEFORE_IP16', beforeIp16);
console.log('BEFORE_OPEN', beforeOpen);

const now = Date.now();
const t0 = new Date(now - 150_000).toISOString();
const t1 = new Date(now - 30_000).toISOString();
const tabId = `live-ev-tab-ip-${now}`;
const sessId = `live-ev-sess-ip-${now}`;

q(`INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds, engagement_score)
   VALUES ('${tabId}', 'Chrome', 'Mac Activity Tracker', 'http://127.0.0.1:8787/', '127.0.0.1', '${t0}', '${t1}', 120, 3)`);
q(`INSERT INTO app_sessions (id, app_name, bundle_identifier, window_title, started_at, ended_at, duration_seconds, was_idle)
   VALUES ('${sessId}', 'Google Chrome', 'com.google.Chrome', '', '${t0}', '${t1}', 120, 0)`);

const a1 = await j('/api/paca/attribution/evidence-align', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ dwellMs: 1000, cooldownMs: 0, lookbackMs: 180000 }),
});
console.log('ALIGN1', { switched: a1.switched, reason: a1.reason, cardKey: a1.cardKey, from: a1.fromCardKey });
await sleep(1200);
const a2 = await j('/api/paca/attribution/evidence-align', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ dwellMs: 1000, cooldownMs: 0, lookbackMs: 180000 }),
});
console.log('ALIGN2', { switched: a2.switched, reason: a2.reason, cardKey: a2.cardKey, from: a2.fromCardKey, note: a2.note });

const sticky = await j('/api/paca/attribution');
console.log('STICKY_AFTER_IP', sticky.state?.cardKey, sticky.state?.activeIntervalId);

console.log('RECENT_INTERVALS');
console.log(q(`SELECT id||'|'||card_key||'|'||started_at||'|'||COALESCE(ended_at,'OPEN')||'|'||COALESCE(closed_reason,'') FROM paca_attribution_intervals ORDER BY started_at DESC LIMIT 5`));

const afterIp16 = q(`SELECT id||'|'||started_at||'|'||ended_at||'|'||closed_reason FROM paca_attribution_intervals WHERE id='0627b3c7-3c0a-4af9-be83-e63c19f279ee'`);
console.log('IP16_HIST_UNCHANGED', afterIp16 === beforeIp16, afterIp16);

const cw = await j('/api/reports/card-wise?from=2026-11-20&to=2026-11-20');
console.log('CARDWISE', cw.cards?.map((c) => ({ k: c.cardKey, tot: c.totalSeconds, phases: c.phases })));
console.log('EXCLUDED', cw.excluded);

const wr = await j('/api/paca/weekly-report');
for (const c of (wr.cards || []).filter((x) => x.cardKey === 'ACS-42' || x.cardKey === 'IP-16')) {
  console.log('WEEKLY', c.cardKey, 'attr', c.attributedSeconds, 'day20', c.dailyCategorySeconds?.['2026-11-20']);
}
console.log('WEEKLY_OM', {
  eligible: wr.originalMeasured?.eligibleSeconds,
  uncertain: wr.originalMeasured?.uncertainSeconds,
  measured: wr.originalMeasured?.measuredActiveSeconds,
});

q(`UPDATE tab_sessions SET ended_at='${new Date(now - 5_000).toISOString()}' WHERE id='${tabId}'`);
const tabAcs = `live-ev-tab-acs-${now}`;
const t2 = new Date(now - 25_000).toISOString();
q(`INSERT INTO tab_sessions (id, browser, title, url, domain, started_at, ended_at, duration_seconds, engagement_score)
   VALUES ('${tabAcs}', 'Chrome', 'Schedule app context (10)', 'https://chatgpt.com/c/live-verify', 'chatgpt.com', '${t2}', NULL, 0, 2)`);

await sleep(500);
const b1 = await j('/api/paca/attribution/evidence-align', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ dwellMs: 1000, cooldownMs: 0, lookbackMs: 180000 }),
});
console.log('BACK1', { switched: b1.switched, reason: b1.reason, cardKey: b1.cardKey });
await sleep(1200);
const b2 = await j('/api/paca/attribution/evidence-align', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ dwellMs: 1000, cooldownMs: 0, lookbackMs: 180000 }),
});
console.log('BACK2', { switched: b2.switched, reason: b2.reason, cardKey: b2.cardKey, from: b2.fromCardKey });

const sticky2 = await j('/api/paca/attribution');
console.log('STICKY_AFTER_ACS', sticky2.state?.cardKey);
console.log('OPEN_COUNT', q(`SELECT COUNT(*) FROM paca_attribution_intervals WHERE ended_at IS NULL`));

q(`DELETE FROM tab_sessions WHERE id LIKE 'live-ev-tab-%'`);
q(`DELETE FROM app_sessions WHERE id LIKE 'live-ev-sess-%'`);
console.log('CLEANED_TEMP_SESSIONS');
