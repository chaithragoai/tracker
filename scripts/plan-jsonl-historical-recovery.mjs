#!/usr/bin/env node
/**
 * Phase 3 — plan only. Does NOT POST events or mutate Postgres / JSONL.
 *
 * Usage:
 *   node scripts/plan-jsonl-historical-recovery.mjs
 *   node scripts/plan-jsonl-historical-recovery.mjs --since 2026-11-11T07:43:55.068Z
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const sinceArg = process.argv.includes('--since')
  ? process.argv[process.argv.indexOf('--since') + 1]
  : '2026-11-11T07:43:55.068Z';
const sinceMs = Date.parse(sinceArg);
if (Number.isNaN(sinceMs)) {
  console.error('Invalid --since');
  process.exit(2);
}

const jsonlPath = path.join(
  os.homedir(),
  'Library/Application Support/MacActivityTracker/events.jsonl',
);

if (!fs.existsSync(jsonlPath)) {
  console.error('Missing', jsonlPath);
  process.exit(1);
}

const st = fs.statSync(jsonlPath);
const types = new Map();
const days = new Map();
let total = 0;
let afterCutoff = 0;
let sessionStartedAfter = 0;
let sessionEndedAfter = 0;
let first = null;
let last = null;
const sampleIds = [];

const text = fs.readFileSync(jsonlPath, 'utf8');
for (const line of text.split('\n')) {
  if (!line.trim()) continue;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    continue;
  }
  total += 1;
  const ts = ev.timestamp || '';
  const t = ev.type || '?';
  types.set(t, (types.get(t) || 0) + 1);
  const day = String(ts).slice(0, 10);
  if (day) days.set(day, (days.get(day) || 0) + 1);
  if (!first) first = ts;
  last = ts;
  const ms = Date.parse(ts);
  if (!Number.isNaN(ms) && ms > sinceMs) {
    afterCutoff += 1;
    if (t === 'sessionStarted') {
      sessionStartedAfter += 1;
      if (sampleIds.length < 5) sampleIds.push(ev.id);
    }
    if (t === 'sessionEnded' || t === 'appDeactivated') sessionEndedAfter += 1;
  }
}

const plan = {
  source: jsonlPath,
  bytes: st.size,
  mtime: st.mtime.toISOString(),
  preserved: true,
  note: 'events.jsonl is an archive beside HTTP sink — NOT a retry queue. Do not truncate.',
  cutoffExclusive: sinceArg,
  totals: {
    lines: total,
    afterCutoff,
    sessionStartedAfterCutoff: sessionStartedAfter,
    sessionEndedOrDeactivatedAfterCutoff: sessionEndedAfter,
    expectedAppSessionsUpperBound: sessionStartedAfter,
  },
  coverage: { first, last, distinctDays: days.size },
  types: Object.fromEntries([...types.entries()].sort((a, b) => b[1] - a[1])),
  daysAfterCutoff: Object.fromEntries(
    [...days.entries()].filter(([d]) => d >= sinceArg.slice(0, 10)).sort(),
  ),
  dedup: {
    mechanism: 'INSERT INTO events … ON CONFLICT DO NOTHING (primary key = event.id)',
    projection: 'sessionStarted → app_sessions upsert; duplicates skip projection when event not inserted',
    attribution: 'device_id from authenticated Device header only — never body.device_id',
  },
  supportedReplayMethod: {
    method: 'POST /api/events with Authorization: Device <id> <secret>, body = original JSONL objects (or batch)',
    order: 'Chronological by timestamp; prefer sessionStarted/sessionEnded pairs',
    doNot: [
      'Blind bulk replay without dry-run id intersection against Postgres',
      'Delete or truncate events.jsonl',
      'Treat JSONL as automatic outbox drain',
    ],
  },
  sampleEventIdsAfterCutoff: sampleIds,
  approvalRequired: true,
  status: 'PLAN_ONLY — awaiting explicit approval before any replay',
};

console.log(JSON.stringify(plan, null, 2));
