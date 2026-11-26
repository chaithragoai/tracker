/**
 * Step G — Automatic Paca status polling (read-only).
 * Never writes to Paca. Overlapping runs are skipped.
 */

import crypto from 'node:crypto';
import {
  redactSecrets,
  getPacaConfig,
  PacaApiError,
  reloadPacaCredentialsFromEnv,
} from './pacaClient.js';
import { fetchMyAssignedPacaTasks } from './pacaTasks.js';
import {
  applyStatusSnapshot,
  getSyncStatusSummary,
} from './pacaStatusHistory.js';
import { applyStickyAttributionAfterStatusSync } from './pacaAttribution.js';
import { getLocalContext } from '../db/pg/database.js';

const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const MIN_POLL_INTERVAL_MS = 60 * 1000;

/** @type {Promise|null} */
let inFlight = null;
/** @type {ReturnType<typeof setInterval>|null} */
let timer = null;
/** @type {object|null} */
let activeDb = null;
/** Skip API-key polls after revoked until backoff expires or credentials change. */
let apiKeyRevokedUntilMs = 0;
let apiKeyRevokedFingerprint = null;

function apiKeyFingerprint() {
  try {
    const cfg = getPacaConfig();
    const key = String(process.env.PACA_API_KEY || '').trim();
    return `${cfg.baseUrl || ''}|${key.slice(0, 8)}|${key.length}`;
  } catch {
    return null;
  }
}

export function getApiKeyRevokedBackoffMs() {
  const raw = Number(process.env.PACA_API_KEY_REVOKED_BACKOFF_MS);
  if (Number.isFinite(raw) && raw >= 60_000) return Math.floor(raw);
  return 60 * 60 * 1000; // 1 hour
}

export function getStatusPollIntervalMs() {
  const raw = Number(process.env.PACA_STATUS_POLL_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= MIN_POLL_INTERVAL_MS) {
    return Math.floor(raw);
  }
  return DEFAULT_POLL_INTERVAL_MS;
}

export function isStatusPollingEnabled() {
  const v = String(process.env.PACA_STATUS_POLL_ENABLED ?? 'true').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return true;
}

export function isStatusSyncInFlight() {
  return inFlight != null;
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
 * Run one status sync. Skips if another sync is already running.
 */
export async function syncPacaStatuses(db, {
  fetchImpl = globalThis.fetch,
  fetchTasks = null,
  source = 'manual',
  nowMs = Date.now(),
} = {}) {
  if (inFlight) {
    return {
      ok: false,
      skipped: true,
      reason: 'already_running',
      message: 'A status sync is already in progress',
      readOnly: true,
      sentToPaca: false,
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  }

  // Pick up rotated API keys from server/.env without requiring a process restart.
  reloadPacaCredentialsFromEnv();
  const cfg = getPacaConfig();
  if (!cfg.configured) {
    return {
      ok: false,
      skipped: false,
      reason: 'not_configured',
      message: 'Paca is not configured',
      readOnly: true,
      sentToPaca: false,
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  }

  const fp = apiKeyFingerprint();
  if (fp && apiKeyRevokedFingerprint && fp !== apiKeyRevokedFingerprint) {
    apiKeyRevokedUntilMs = 0;
    apiKeyRevokedFingerprint = null;
  }
  if (source === 'poll' && apiKeyRevokedUntilMs > Date.now()) {
    return {
      ok: false,
      skipped: true,
      reason: 'api_key_revoked_backoff',
      message:
        'Paca API key previously revoked — poll paused. Use Chrome session sync '
        + 'or update PACA_API_KEY. Manual Sync statuses still retries.',
      readOnly: true,
      sentToPaca: false,
      sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
    };
  }

  const run = await beginRun(db, source);
  const work = (async () => {
    try {
      const loader = fetchTasks || ((opts) => fetchMyAssignedPacaTasks(opts));
      const result = await loader({ fetchImpl, db });
      const tasks = result?.tasks || [];
      const fetchErrors = Array.isArray(result?.errors) ? result.errors : [];
      // Incomplete when any project fetch failed — do not invent missing/deleted cards.
      const snapshotComplete = fetchErrors.length === 0;
      const observedAtIso = new Date(nowMs).toISOString();
      const applied = await applyStatusSnapshot(db, tasks, {
        observedAtIso,
        pollId: run.id,
        source: source === 'manual' ? 'paca_manual' : 'paca_poll',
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
          projectCount: result?.projectCount ?? null,
          snapshotComplete,
          fetchErrorCount: fetchErrors.length,
          stickyClosed: sticky.closed,
          stickyCloseReason: sticky.closeReason,
          stickyAutoSelected: sticky.selected,
          stickyAutoSelectReason: sticky.selected
            ? (sticky.autoSelect?.selected
              ? sticky.autoSelect.reason
              : sticky.orphanRecovery?.reason)
            : (sticky.orphanRecovery?.reason === 'ambiguous_orphan_in_progress'
              ? sticky.orphanRecovery.reason
              : (sticky.autoSelect?.reason || sticky.orphanRecovery?.reason || null)),
          stickyOrphanRecoveryReason: sticky.orphanRecovery?.reason || null,
          readOnly: true,
          sentToPaca: false,
        },
      });
      return {
        ok: true,
        skipped: false,
        readOnly: true,
        sentToPaca: false,
        pollId: run.id,
        taskCount: tasks.length,
        baselines: applied.baselines,
        transitions: applied.transitions,
        unchanged: applied.unchanged,
        missing: applied.missing,
        snapshotComplete,
        sticky,
        sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
      };
    } catch (err) {
      const code = err?.errorCode
        || (err instanceof PacaApiError ? `HTTP_${err.status || 0}` : null)
        || 'sync_failed';
      const message = redactSecrets(err?.message || 'sync_failed');
      if (String(code) === 'API_KEY_REVOKED') {
        apiKeyRevokedFingerprint = apiKeyFingerprint();
        apiKeyRevokedUntilMs = Date.now() + getApiKeyRevokedBackoffMs();
      }
      await finishRun(db, run.id, {
        finishedAt: new Date().toISOString(),
        status: 'error',
        errorCode: String(code),
        errorMessage: message,
        meta: {
          readOnly: true,
          sentToPaca: false,
          revokedBackoffUntil: apiKeyRevokedUntilMs
            ? new Date(apiKeyRevokedUntilMs).toISOString()
            : null,
        },
      });
      return {
        ok: false,
        skipped: false,
        reason: String(code),
        message,
        readOnly: true,
        sentToPaca: false,
        sync: await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
      };
    }
  })();

  inFlight = work.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Start periodic polling. Safe to call once at process boot.
 */
export function startPacaStatusPolling(db, {
  fetchImpl = globalThis.fetch,
  intervalMs = getStatusPollIntervalMs(),
} = {}) {
  activeDb = db;
  if (timer) {
    return { started: false, reason: 'already_started', intervalMs };
  }
  if (!isStatusPollingEnabled()) {
    return { started: false, reason: 'disabled', intervalMs };
  }
  if (!getPacaConfig().configured) {
    return { started: false, reason: 'not_configured', intervalMs };
  }

  const tick = () => {
    if (!activeDb) return;
    syncPacaStatuses(activeDb, { fetchImpl, source: 'poll' }).catch(() => {
      /* errors persisted on sync run row */
    });
  };

  // Initial sync shortly after boot (avoid blocking listen)
  const boot = setTimeout(tick, 2500);
  if (typeof boot.unref === 'function') boot.unref();

  timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    started: true,
    intervalMs,
    readOnly: true,
    sentToPaca: false,
  };
}

export function stopPacaStatusPolling() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  activeDb = null;
}

/** Test helper */
export function resetStatusSyncStateForTests() {
  stopPacaStatusPolling();
  inFlight = null;
  apiKeyRevokedUntilMs = 0;
  apiKeyRevokedFingerprint = null;
}

export async function getStatusSyncPublicState(db) {
  return {
    enabled: isStatusPollingEnabled(),
    configured: getPacaConfig().configured,
    pollIntervalMs: getStatusPollIntervalMs(),
    inFlight: isStatusSyncInFlight(),
    ...await getSyncStatusSummary(db, { pollIntervalMs: getStatusPollIntervalMs() }),
  };
}
