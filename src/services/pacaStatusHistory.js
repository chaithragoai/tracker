/**
 * Step G — Local Paca status history helpers (observations / transitions).
 * Read-only relative to Paca. Does not invent history before the first observation.
 */

import crypto from 'node:crypto';
import { isInProgressStatus } from './pacaStatusRules.js';
import { getLocalContext } from '../db/pg/database.js';

export const STATUS_HISTORY_SCHEMA_NOTE = 'paca_status_history_v1';

export function isInProgressStatusName(name) {
  return isInProgressStatus({ statusName: name });
}

function statusKey(statusId, statusName) {
  return `${statusId == null ? '' : String(statusId)}|${statusName == null ? '' : String(statusName)}`;
}

export function statusesEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return statusKey(a.statusId, a.statusName) === statusKey(b.statusId, b.statusName);
}

/**
 * Apply one poll's task snapshot to local history tables.
 * @returns {{ baselines: number, transitions: number, unchanged: number, missing: number, events: Array }}
 */
export async function applyStatusSnapshot(db, tasks, {
  observedAtIso,
  pollId,
  source = 'paca_poll',
  /** When false, skip missing-from-list detection (incomplete assigned-task fetch). */
  applyMissing = true,
} = {}) {
  const observedAt = observedAtIso || new Date().toISOString();
  const seenIds = new Set();
  let baselines = 0;
  let transitions = 0;
  let unchanged = 0;
  let missing = 0;
  const events = [];
  const { employeeId } = getLocalContext();

  const getLatest = db.prepare(
    'SELECT * FROM paca_task_latest_status WHERE employee_id = ? AND paca_task_id = ?',
  );
  const upsertLatest = db.prepare(`
    INSERT INTO paca_task_latest_status (
      employee_id, paca_task_id, card_key, title, project_id, project_name,
      status_id, status_name, status_category, first_seen_at, last_seen_at, missing_since,
      last_poll_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    ON CONFLICT (employee_id, paca_task_id) DO UPDATE SET
      card_key = excluded.card_key,
      title = excluded.title,
      project_id = excluded.project_id,
      project_name = excluded.project_name,
      status_id = excluded.status_id,
      status_name = excluded.status_name,
      status_category = excluded.status_category,
      last_seen_at = excluded.last_seen_at,
      missing_since = NULL,
      last_poll_id = excluded.last_poll_id,
      updated_at = excluded.updated_at
  `);
  const insertHistory = db.prepare(`
    INSERT INTO paca_status_history (
      id, employee_id, paca_task_id, card_key, title, project_id, project_name,
      status_id, status_name, previous_status_id, previous_status_name,
      observed_at, kind, poll_id, source, meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const markMissing = db.prepare(`
    UPDATE paca_task_latest_status
    SET missing_since = COALESCE(missing_since, ?),
        last_poll_id = ?,
        updated_at = ?
    WHERE employee_id = ? AND paca_task_id = ? AND missing_since IS NULL
  `);

  const run = db.transaction(async () => {
    for (const task of tasks || []) {
      if (!task?.pacaTaskId) continue;
      const id = String(task.pacaTaskId);
      seenIds.add(id);
      const next = {
        statusId: task.statusId ?? null,
        statusName: task.status || task.statusName || null,
        statusCategory: task.statusCategory || null,
        cardKey: task.cardKey || null,
        title: task.title || null,
        projectId: task.projectId || null,
        projectName: task.projectName || null,
      };
      const prev = await getLatest.get(employeeId, id);
      const runUpsert = async (firstSeen, lastSeen) => {
        await upsertLatest.run(
          employeeId,
          id, next.cardKey, next.title, next.projectId, next.projectName,
          next.statusId, next.statusName, next.statusCategory,
          firstSeen, lastSeen, pollId || null, observedAt,
        );
      };
      if (!prev) {
        await insertHistory.run(
          `psh_${crypto.randomUUID()}`,
          employeeId,
          id,
          next.cardKey,
          next.title,
          next.projectId,
          next.projectName,
          next.statusId,
          next.statusName,
          null,
          null,
          observedAt,
          'baseline',
          pollId || null,
          source,
          JSON.stringify({
            note: 'First local observation. Not the start of In Progress in Paca.',
            schema: STATUS_HISTORY_SCHEMA_NOTE,
            statusCategory: next.statusCategory,
          }),
        );
        await runUpsert(observedAt, observedAt);
        baselines += 1;
        events.push({
          pacaTaskId: id,
          kind: 'baseline',
          statusName: next.statusName,
          statusCategory: next.statusCategory || null,
        });
        continue;
      }

      const prevStatus = { statusId: prev.status_id, statusName: prev.status_name };
      if (statusesEqual(prevStatus, next)) {
        await runUpsert(prev.first_seen_at, observedAt);
        unchanged += 1;
        continue;
      }

      await insertHistory.run(
        `psh_${crypto.randomUUID()}`,
        employeeId,
        id,
        next.cardKey,
        next.title,
        next.projectId,
        next.projectName,
        next.statusId,
        next.statusName,
        prev.status_id,
        prev.status_name,
        observedAt,
        'transition',
        pollId || null,
        source,
        JSON.stringify({
          note: 'Status changed between polls. Exact change time is unknown.',
          schema: STATUS_HISTORY_SCHEMA_NOTE,
          previousLastSeenAt: prev.last_seen_at || null,
          previousStatusCategory: prev.status_category || null,
          statusCategory: next.statusCategory,
        }),
      );
      await runUpsert(prev.first_seen_at, observedAt);
      transitions += 1;
      events.push({
        pacaTaskId: id,
        kind: 'transition',
        from: prev.status_name,
        to: next.statusName,
        fromCategory: prev.status_category || null,
        toCategory: next.statusCategory,
        previousLastSeenAt: prev.last_seen_at || null,
        observedAt,
      });
    }

    // Only mark missing when the caller affirms a complete assigned-task snapshot.
    // Partial project fetch failures must not invent deletions.
    if (applyMissing) {
      const allLatest = await db.prepare(
        'SELECT paca_task_id FROM paca_task_latest_status WHERE employee_id = ?',
      ).all(employeeId);
      for (const row of allLatest) {
        if (seenIds.has(row.paca_task_id)) continue;
        const changed = await markMissing.run(
          observedAt, pollId || null, observedAt, employeeId, row.paca_task_id,
        );
        if (changed.changes > 0) {
          const prevRow = await getLatest.get(employeeId, row.paca_task_id);
          await insertHistory.run(
            `psh_${crypto.randomUUID()}`,
            employeeId,
            row.paca_task_id,
            prevRow?.card_key || null,
            prevRow?.title || null,
            prevRow?.project_id || null,
            prevRow?.project_name || null,
            prevRow?.status_id || null,
            prevRow?.status_name || null,
            prevRow?.status_id || null,
            prevRow?.status_name || null,
            observedAt,
            'missing',
            pollId || null,
            source,
            JSON.stringify({
              note: 'Task absent from assigned list. Not assumed completed.',
              schema: STATUS_HISTORY_SCHEMA_NOTE,
              previousLastSeenAt: prevRow?.last_seen_at || null,
            }),
          );
          missing += 1;
          events.push({
            pacaTaskId: row.paca_task_id,
            kind: 'missing',
            previousLastSeenAt: prevRow?.last_seen_at || null,
          });
        }
      }
    }
  });
  await run();

  return { baselines, transitions, unchanged, missing, events, observedAt, applyMissing: !!applyMissing };
}

export async function listStatusHistory(db, {
  pacaTaskId = null,
  fromIso = null,
  toIso = null,
  limit = 200,
} = {}) {
  const clauses = [];
  const params = [];
  if (pacaTaskId) {
    clauses.push('paca_task_id = ?');
    params.push(String(pacaTaskId));
  }
  if (fromIso) {
    clauses.push('observed_at >= ?');
    params.push(fromIso);
  }
  if (toIso) {
    clauses.push('observed_at <= ?');
    params.push(toIso);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 2000);
  return (await db.prepare(`
    SELECT * FROM paca_status_history
    ${where}
    ORDER BY observed_at ASC, id ASC
    LIMIT ${lim}
  `).all(...params)).map((r) => ({
    id: r.id,
    pacaTaskId: r.paca_task_id,
    cardKey: r.card_key,
    title: r.title,
    projectId: r.project_id,
    projectName: r.project_name,
    statusId: r.status_id,
    statusName: r.status_name,
    previousStatusId: r.previous_status_id,
    previousStatusName: r.previous_status_name,
    observedAt: r.observed_at,
    kind: r.kind,
    pollId: r.poll_id,
    source: r.source,
    meta: (() => {
      try { return JSON.parse(r.meta_json || '{}'); } catch { return {}; }
    })(),
  }));
}

/**
 * Derive coverage from observations for a time window.
 * - unknown before first observation
 * - inferred In Progress only between consecutive IP observations (documented)
 * - uncertain change interval when status leaves/enters IP between polls
 */
export async function deriveStatusCoverage(db, fromMs, toMs, nowMs = Date.now()) {
  // Include history slightly before window for prior state
  const lookbackIso = new Date(Math.max(0, fromMs - 30 * 24 * 3600 * 1000)).toISOString();
  const toIso = new Date(Math.min(toMs, nowMs)).toISOString();

  let rows = [];
  let latestRows = [];
  try {
    rows = await listStatusHistory(db, { fromIso: lookbackIso, toIso, limit: 2000 });
    latestRows = await db.prepare('SELECT * FROM paca_task_latest_status').all();
  } catch {
    rows = [];
    latestRows = [];
  }

  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.pacaTaskId)) byTask.set(row.pacaTaskId, []);
    byTask.get(row.pacaTaskId).push(row);
  }
  const latestById = new Map(latestRows.map((r) => [r.paca_task_id, r]));

  const inferredInProgress = []; // { pacaTaskId, startMs, endMs, kind }
  const uncertainChange = []; // { pacaTaskId, startMs, endMs, kind, from, to }
  const firstObservationMsByTask = {};
  let earliestObservationMs = null;

  const taskIds = new Set([...byTask.keys(), ...latestById.keys()]);

  for (const taskId of taskIds) {
    const hist = byTask.get(taskId) || [];
    const sorted = [...hist].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));

    // Unchanged polls only advance last_seen_at — synthesize a confirmation point
    const latest = latestById.get(taskId);
    if (latest?.last_seen_at && latest.missing_since == null && sorted.length) {
      const last = sorted[sorted.length - 1];
      const lastMs = Date.parse(last.observedAt);
      const seenMs = Date.parse(latest.last_seen_at);
      const sameStatus = statusKey(last.statusId, last.statusName)
        === statusKey(latest.status_id, latest.status_name);
      if (
        Number.isFinite(seenMs)
        && Number.isFinite(lastMs)
        && seenMs > lastMs
        && sameStatus
        && last.kind !== 'missing'
      ) {
        sorted.push({
          ...last,
          observedAt: latest.last_seen_at,
          kind: 'confirm',
          meta: { note: 'Confirmed unchanged by later poll (last_seen_at).' },
        });
      }
    }

    if (!sorted.length) continue;
    const firstMs = Date.parse(sorted[0].observedAt);
    firstObservationMsByTask[taskId] = firstMs;
    if (earliestObservationMs == null || firstMs < earliestObservationMs) {
      earliestObservationMs = firstMs;
    }

    for (let i = 0; i < sorted.length; i += 1) {
      const cur = sorted[i];
      const curMs = Date.parse(cur.observedAt);
      if (!Number.isFinite(curMs)) continue;
      const next = sorted[i + 1];
      const nextMs = next ? Date.parse(next.observedAt) : null;
      if (next && !(nextMs > curMs)) continue;

      const curIp = cur.kind !== 'missing' && isInProgressStatusName(cur.statusName);
      if (!next) {
        // Open confirmation to last_seen / now only when still IP and not missing
        if (curIp && latest?.missing_since == null) {
          const endMs = Math.min(
            toMs,
            nowMs,
            Date.parse(latest?.last_seen_at || cur.observedAt) || nowMs,
          );
          const c0 = Math.max(curMs, fromMs);
          const c1 = Math.min(endMs, toMs);
          if (c1 > c0) {
            inferredInProgress.push({
              pacaTaskId: taskId,
              cardKey: cur.cardKey || latest?.card_key || null,
              startMs: c0,
              endMs: c1,
              kind: 'inferred_between_polls',
              note: 'Status remained In Progress through later confirming polls; continuity is inferred.',
            });
          }
        }
        continue;
      }

      // Missing from the assigned list is not a status transition (not "Done").
      if (next.kind === 'missing') {
        const prevConfirmedMs = Date.parse(next.meta?.previousLastSeenAt || '') || curMs;
        const confirmedUntil = Math.max(curMs, Math.min(prevConfirmedMs, nextMs));
        if (curIp && confirmedUntil > curMs) {
          const c0 = Math.max(curMs, fromMs);
          const c1 = Math.min(confirmedUntil, toMs);
          if (c1 > c0) {
            inferredInProgress.push({
              pacaTaskId: taskId,
              cardKey: cur.cardKey,
              startMs: c0,
              endMs: c1,
              kind: 'inferred_between_polls',
              note: 'In Progress confirmed until last poll before the card disappeared from the assigned list.',
            });
          }
        }
        continue;
      }

      const nextIp = isInProgressStatusName(next.statusName);
      // Last time the previous status was confirmed (unchanged polls advance last_seen_at)
      const prevConfirmedMs = Date.parse(next.meta?.previousLastSeenAt || '') || curMs;
      const confirmedUntil = Math.max(curMs, Math.min(prevConfirmedMs, nextMs));

      if (curIp && confirmedUntil > curMs) {
        const c0 = Math.max(curMs, fromMs);
        const c1 = Math.min(confirmedUntil, toMs);
        if (c1 > c0) {
          inferredInProgress.push({
            pacaTaskId: taskId,
            cardKey: cur.cardKey,
            startMs: c0,
            endMs: c1,
            kind: 'inferred_between_polls',
            note: 'In Progress confirmed until last unchanged poll before a later status change; continuity is inferred.',
          });
        }
      } else if (curIp && nextIp) {
        const c0 = Math.max(curMs, fromMs);
        const c1 = Math.min(nextMs, toMs);
        if (c1 > c0) {
          inferredInProgress.push({
            pacaTaskId: taskId,
            cardKey: cur.cardKey,
            startMs: c0,
            endMs: c1,
            kind: 'inferred_between_polls',
            note: 'Both bounding observations were In Progress; continuity between polls is inferred, not proven.',
          });
        }
      }

      if (curIp !== nextIp) {
        const c0 = Math.max(confirmedUntil, fromMs);
        const c1 = Math.min(nextMs, toMs);
        if (c1 > c0) {
          uncertainChange.push({
            pacaTaskId: taskId,
            cardKey: cur.cardKey,
            startMs: c0,
            endMs: c1,
            kind: 'status_change_uncertain',
            from: cur.statusName,
            to: next.statusName,
            note: 'Status changed between polls; exact change time unknown.',
          });
        }
      }
    }
  }

  return {
    inferredInProgress,
    uncertainChange,
    firstObservationMsByTask,
    earliestObservationMs,
    observationCount: rows.length,
    taskCount: taskIds.size,
    unknownBeforeFirst: true,
    notes: [
      'History begins at the first local observation per card — not the true Paca status start.',
      'In Progress between confirming polls is inferred (including unchanged last_seen_at heartbeats).',
      'When status changes between polls, the inter-poll gap is marked status_change_uncertain for review.',
    ],
  };
}

export function intervalOverlapSeconds(a0, a1, b0, b1) {
  const s = Math.max(a0, b0);
  const e = Math.min(a1, b1);
  return e > s ? (e - s) / 1000 : 0;
}

export async function getLatestSyncRun(db) {
  try {
    return await db.prepare(`
      SELECT * FROM paca_status_sync_runs
      ORDER BY started_at DESC
      LIMIT 1
    `).get() || null;
  } catch {
    return null;
  }
}

export async function getSyncStatusSummary(db, { pollIntervalMs = null } = {}) {
  const latest = await getLatestSyncRun(db);
  const latestOk = await db.prepare(`
    SELECT * FROM paca_status_sync_runs
    WHERE status = 'ok'
    ORDER BY finished_at DESC
    LIMIT 1
  `).get();
  const running = latest?.status === 'running';
  let stale = false;
  if (latestOk?.finished_at && pollIntervalMs) {
    const age = Date.now() - Date.parse(latestOk.finished_at);
    stale = Number.isFinite(age) && age > pollIntervalMs * 2.5;
  }
  return {
    running,
    lastRun: latest
      ? {
          id: latest.id,
          status: latest.status,
          source: latest.source,
          startedAt: latest.started_at,
          finishedAt: latest.finished_at,
          taskCount: latest.task_count,
          transitionCount: latest.transition_count,
          baselineCount: latest.baseline_count,
          missingCount: latest.missing_count,
          errorCode: latest.error_code,
          errorMessage: latest.error_message,
        }
      : null,
    lastSuccessAt: latestOk?.finished_at || null,
    stale,
    readOnly: true,
    sentToPaca: false,
  };
}
