/**
 * Chrome-session → local Tracker ingest (read-only toward Paca).
 * Accepts normalized cards only — never cookies, passwords, or tokens.
 */
import crypto from 'node:crypto';
import { applyStatusSnapshot, getSyncStatusSummary } from './pacaStatusHistory.js';
import { applyStickyAttributionAfterStatusSync } from './pacaAttribution.js';
import { getStatusPollIntervalMs } from './pacaStatusSync.js';
import { attachStoryPointsToCard } from './pacaStoryPoints.js';
import { listManualStoryPoints } from './pacaCardOverrides.js';
import { getLocalContext } from '../db/pg/database.js';

const FORBIDDEN_PAYLOAD_KEYS = /^(cookie|cookies|password|passwd|token|access_token|refresh_token|authorization|set-cookie|api[_-]?key|secret|session)$/i;

const FORBIDDEN_NESTED = /cookie|password|token|authorization|secret|api[_-]?key/i;

/** Last Chrome-session connection report (in-memory + mirrored on sync runs). */
let lastSessionReport = {
  mode: 'chrome_session',
  needsLogin: false,
  connected: false,
  stale: false,
  lastSuccessAt: null,
  lastAttemptAt: null,
  lastError: null,
  username: null,
  taskCount: null,
};

/** Freshness window for presenting Chrome session as currently connected. */
export function getChromeSessionFreshMs() {
  const raw = Number(process.env.PACA_CHROME_SESSION_FRESH_MS);
  if (Number.isFinite(raw) && raw >= 60_000) return Math.floor(raw);
  // Default: 2× status poll interval (poll default 5m → 10m).
  const poll = Number(process.env.PACA_STATUS_POLL_INTERVAL_MS);
  const pollMs = Number.isFinite(poll) && poll >= 60_000 ? Math.floor(poll) : 5 * 60 * 1000;
  return pollMs * 2;
}

function withFreshness(report, nowMs = Date.now()) {
  const lastSuccessAt = report.lastSuccessAt || null;
  const ageMs = lastSuccessAt ? (nowMs - Date.parse(lastSuccessAt)) : null;
  const freshMs = getChromeSessionFreshMs();
  const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= freshMs;
  // Historical success must not be presented as a live connection.
  const connected = !!(report.connected && !report.needsLogin && fresh);
  const stale = !!(lastSuccessAt && !fresh);
  return {
    ...report,
    connected,
    stale,
    freshMs,
    lastSuccessAgeMs: Number.isFinite(ageMs) ? ageMs : null,
    readOnly: true,
    sentToPaca: false,
  };
}

export async function getPacaSessionConnectionState(db = null, { nowMs = Date.now() } = {}) {
  // Hydrate from last successful extension sync after process restart.
  if (db && !lastSessionReport.lastSuccessAt) {
    try {
      const row = await db.prepare(`
        SELECT finished_at, task_count, meta_json, status
        FROM paca_status_sync_runs
        WHERE source IN ('paca_session', 'extension') AND status = 'ok'
        ORDER BY finished_at DESC LIMIT 1
      `).get();
      if (row?.finished_at) {
        let username = null;
        try {
          username = JSON.parse(row.meta_json || '{}').username || null;
        } catch { /* ignore */ }
        lastSessionReport = {
          ...lastSessionReport,
          // Do not set connected:true here — freshness decides.
          connected: true,
          needsLogin: false,
          lastSuccessAt: row.finished_at,
          taskCount: row.task_count,
          username,
        };
      }
    } catch { /* table may be empty */ }
  }
  return withFreshness(lastSessionReport, nowMs);
}

export function resetPacaSessionConnectionStateForTests() {
  lastSessionReport = {
    mode: 'chrome_session',
    needsLogin: false,
    connected: false,
    stale: false,
    lastSuccessAt: null,
    lastAttemptAt: null,
    lastError: null,
    username: null,
    taskCount: null,
  };
}

function walkForbidden(value, path = '') {
  if (value == null) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = walkForbidden(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_PAYLOAD_KEYS.test(k) || FORBIDDEN_NESTED.test(k)) {
      return path ? `${path}.${k}` : k;
    }
    const hit = walkForbidden(v, path ? `${path}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

/**
 * Validate session-sync body. Throws Error with code.
 */
export function validateSessionSyncPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const err = new Error('Body must be a JSON object');
    err.code = 'invalid_payload';
    throw err;
  }
  const forbidden = walkForbidden(body);
  if (forbidden) {
    const err = new Error(`Forbidden credential field rejected: ${forbidden}`);
    err.code = 'credentials_not_allowed';
    throw err;
  }
  if (body.needsLogin === true) {
    return {
      needsLogin: true,
      tasks: [],
      user: null,
      projectCount: 0,
      errors: [],
      message: String(body.message || 'Paca login required in Chrome').slice(0, 300),
    };
  }
  if (!Array.isArray(body.tasks)) {
    const err = new Error('tasks must be an array');
    err.code = 'invalid_tasks';
    throw err;
  }
  const tasks = [];
  for (const t of body.tasks) {
    if (!t || typeof t !== 'object') continue;
    const pacaTaskId = t.pacaTaskId || t.paca_task_id || t.id;
    if (!pacaTaskId) continue;
    const { __rawTask: _r, cookie: _c, token: _tok, password: _p, ...rest } = t;
    tasks.push({
      pacaTaskId: String(pacaTaskId),
      cardKey: rest.cardKey || rest.card_key || String(pacaTaskId),
      title: String(rest.title || '(untitled)').slice(0, 500),
      status: rest.status || rest.statusName || rest.status_name || 'unknown',
      statusId: rest.statusId || rest.status_id || null,
      statusCategory: rest.statusCategory || rest.status_category || null,
      projectId: rest.projectId || rest.project_id || null,
      projectName: rest.projectName || rest.project_name || null,
      projectPrefix: rest.projectPrefix || null,
      assignee: rest.assignee && typeof rest.assignee === 'object'
        ? {
            memberId: rest.assignee.memberId || null,
            displayName: rest.assignee.displayName || null,
            username: rest.assignee.username || null,
          }
        : null,
      assigneeIds: Array.isArray(rest.assigneeIds) ? rest.assigneeIds.slice(0, 20) : [],
      source: 'paca_session',
      updatedAt: rest.updatedAt || null,
      storyPoints: rest.storyPoints ?? null,
      storyPointsSource: rest.storyPointsSource || null,
    });
  }
  return {
    needsLogin: false,
    tasks,
    user: body.user && typeof body.user === 'object'
      ? { username: body.user.username || null, hasId: Boolean(body.user.id || body.user.hasId) }
      : null,
    projectCount: Number(body.projectCount) || null,
    errors: Array.isArray(body.errors) ? body.errors.slice(0, 50) : [],
    message: null,
  };
}

async function beginRun(db, source) {
  const id = `psr_${crypto.randomUUID()}`;
  const startedAt = new Date().toISOString();
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO paca_status_sync_runs (
      id, employee_id, started_at, finished_at, status, source,
      task_count, transition_count, baseline_count, missing_count
    ) VALUES (?, ?, ?, NULL, 'running', ?, 0, 0, 0, 0)
  `).run(id, employeeId, startedAt, source);
  return { id, startedAt };
}

async function finishRun(db, id, patch) {
  await db.prepare(`
    UPDATE paca_status_sync_runs SET
      finished_at = ?,
      status = ?,
      task_count = ?,
      transition_count = ?,
      baseline_count = ?,
      missing_count = ?,
      error_code = ?,
      error_message = ?,
      meta_json = ?
    WHERE id = ?
  `).run(
    patch.finishedAt,
    patch.status,
    patch.taskCount ?? 0,
    patch.transitionCount ?? 0,
    patch.baselineCount ?? 0,
    patch.missingCount ?? 0,
    patch.errorCode ?? null,
    patch.errorMessage ?? null,
    JSON.stringify(patch.meta || {}),
    id,
  );
}

/**
 * Apply Chrome-session snapshot. Device auth must already be verified by HTTP layer.
 */
export async function applyPacaSessionSync(db, rawBody, { nowMs = Date.now() } = {}) {
  const parsed = validateSessionSyncPayload(rawBody);
  const observedAtIso = new Date(nowMs).toISOString();
  lastSessionReport.lastAttemptAt = observedAtIso;

  if (parsed.needsLogin) {
    lastSessionReport = {
      ...lastSessionReport,
      connected: false,
      needsLogin: true,
      lastError: parsed.message || 'needs_login',
      username: lastSessionReport.username,
    };
    return {
      ok: false,
      needsLogin: true,
      message: parsed.message || 'Log in to Paca in Chrome, then sync again.',
      readOnly: true,
      sentToPaca: false,
      applied: false,
      connection: await getPacaSessionConnectionState(db, { nowMs }),
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  }

  const run = await beginRun(db, 'paca_session');
  try {
    const manualByTaskId = await listManualStoryPoints(db);
    const tasks = parsed.tasks.map((t) => attachStoryPointsToCard(t, {
      rawTask: t,
      manualStoryPoints: manualByTaskId.get(t.pacaTaskId)?.manualStoryPoints ?? null,
    }));

    // Empty task arrays must never mark existing cards missing — that wipe is how
    // a soft/empty Chrome sync blanked the cache on 2026-11-10 (missing_count=9).
    // Also do not treat empty as a successful live connection refresh.
    if (tasks.length === 0) {
      await finishRun(db, run.id, {
        finishedAt: new Date().toISOString(),
        status: 'error',
        taskCount: 0,
        errorCode: 'empty_snapshot',
        errorMessage: 'Chrome session sync returned 0 assigned cards — cache preserved',
        meta: {
          projectCount: parsed.projectCount,
          authMode: 'chrome_session',
          readOnly: true,
          sentToPaca: false,
          cachePreserved: true,
        },
      });
      lastSessionReport = {
        ...lastSessionReport,
        mode: 'chrome_session',
        needsLogin: false,
        connected: false,
        lastAttemptAt: observedAtIso,
        lastError: 'empty_snapshot',
        username: parsed.user?.username || lastSessionReport.username,
        taskCount: 0,
      };
      return {
        ok: false,
        needsLogin: false,
        reason: 'empty_snapshot',
        message: 'Chrome session returned 0 assigned cards. Previous cache preserved.',
        readOnly: true,
        sentToPaca: false,
        applied: false,
        pollId: run.id,
        taskCount: 0,
        connection: await getPacaSessionConnectionState(db, { nowMs }),
        sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
      };
    }

    const snapshotComplete = (parsed.errors || []).length === 0;
    const applied = await applyStatusSnapshot(db, tasks, {
      observedAtIso,
      pollId: run.id,
      source: 'paca_session',
      applyMissing: snapshotComplete,
    });
    const sticky = await applyStickyAttributionAfterStatusSync(db, {
      tasks,
      events: applied.events,
      nowMs,
      observedAtIso,
      snapshotComplete,
    });

    await finishRun(db, run.id, {
      finishedAt: new Date().toISOString(),
      status: 'ok',
      taskCount: tasks.length,
      transitionCount: applied.transitions,
      baselineCount: applied.baselines,
      missingCount: applied.missing,
      meta: {
        unchanged: applied.unchanged,
        projectCount: parsed.projectCount,
        stickyClosed: sticky.closed,
        stickyAutoSelected: sticky.selected,
        stickyAutoSelectReason: sticky.autoSelect?.reason || sticky.orphanRecovery?.reason || null,
        authMode: 'chrome_session',
        readOnly: true,
        sentToPaca: false,
      },
    });

    lastSessionReport = {
      mode: 'chrome_session',
      needsLogin: false,
      connected: true,
      stale: false,
      lastSuccessAt: observedAtIso,
      lastAttemptAt: observedAtIso,
      lastError: null,
      username: parsed.user?.username || null,
      taskCount: tasks.length,
    };

    return {
      ok: true,
      needsLogin: false,
      readOnly: true,
      sentToPaca: false,
      applied: true,
      pollId: run.id,
      taskCount: tasks.length,
      baselines: applied.baselines,
      transitions: applied.transitions,
      unchanged: applied.unchanged,
      missing: applied.missing,
      sticky,
      connection: await getPacaSessionConnectionState(db, { nowMs }),
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  } catch (err) {
    await finishRun(db, run.id, {
      finishedAt: new Date().toISOString(),
      status: 'error',
      errorCode: err.code || 'session_sync_failed',
      errorMessage: String(err.message || err).slice(0, 300),
      meta: { readOnly: true, sentToPaca: false, authMode: 'chrome_session' },
    });
    lastSessionReport = {
      ...lastSessionReport,
      connected: false,
      needsLogin: false,
      lastError: String(err.message || err).slice(0, 200),
    };
    return {
      ok: false,
      needsLogin: false,
      message: String(err.message || err).slice(0, 300),
      readOnly: true,
      sentToPaca: false,
      applied: false,
      connection: await getPacaSessionConnectionState(db, { nowMs }),
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  }
}
