/**
 * Chrome extension heartbeat helpers (MV3).
 * Pure-ish logic for tests; no credentials or page content in logs.
 *
 * Honest constraint: Chrome does not guarantee exact 1-minute background timers.
 * Design = alarms + event-driven wakes + persisted overdue recovery + optional
 * content-script pings while http(s) pages are open.
 */

export const HEARTBEAT_ALARM = 'mac-activity-heartbeat';
export const HEARTBEAT_CATCHUP_ALARM = 'mac-activity-heartbeat-catchup';
export const HEARTBEAT_PERIOD_MINUTES = 1;
export const HEARTBEAT_MIN_INTERVAL_MS = 60_000;
/** Consider liveness stale if no successful heartbeat for this long. */
export const HEARTBEAT_OVERDUE_MS = 90_000;
export const HEARTBEAT_DIAG_STORAGE_KEY = 'heartbeatDiag';
export const HEARTBEAT_STATE_KEY = 'heartbeatState';
export const HEARTBEAT_DIAG_MAX = 40;
/** Content-script visibility ping interval (ms). */
export const HEARTBEAT_CONTENT_PING_MS = 60_000;
/**
 * Delay before module-load sw_start fallback.
 * Gives alarm / tab / onMessage handlers time to claim recovery first.
 */
export const SW_START_FALLBACK_DELAY_MS = 500;

/** Safe error token — never include Authorization, URLs with secrets, or bodies. */
export function safeHeartbeatReason(errOrReason, status = 0) {
  if (status === 401) return 'http_401';
  if (status === 403) return 'http_403';
  if (status >= 400 && status < 600) return `http_${status}`;
  const raw = errOrReason == null ? '' : String(errOrReason);
  if (!raw) return status ? `http_${status}` : 'unknown';
  const lower = raw.toLowerCase();
  if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('network')) {
    return 'network_error';
  }
  if (lower.includes('device_not_enrolled') || lower.includes('credential')) {
    return 'device_auth';
  }
  return raw
    .replace(/Device\s+\S+\s+\S+/gi, 'Device <redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .slice(0, 120);
}

export function formatHeartbeatLogLine({ at, ok, reason = null, status = null, alarm = null }) {
  const ts = at || new Date().toISOString();
  const parts = [ts, ok ? 'ok' : 'fail'];
  if (status != null && status !== '') parts.push(`status=${status}`);
  if (reason) parts.push(`reason=${safeHeartbeatReason(reason, Number(status) || 0)}`);
  if (alarm) parts.push(`alarm=${alarm}`);
  return parts.join(' ');
}

/**
 * Re-register the periodic heartbeat alarm.
 * chrome.alarms.create with the same name replaces any existing alarm (no duplicates).
 */
export async function ensureHeartbeatAlarm(alarmsApi, {
  name = HEARTBEAT_ALARM,
  periodInMinutes = HEARTBEAT_PERIOD_MINUTES,
} = {}) {
  if (!alarmsApi || typeof alarmsApi.create !== 'function') {
    return { ok: false, reason: 'alarms_unavailable' };
  }
  await alarmsApi.create(name, { periodInMinutes });
  return { ok: true, name, periodInMinutes, replaced: true };
}

/** One-shot catch-up when overdue; Chrome may still delay, but improves recovery odds. */
export async function ensureHeartbeatCatchupAlarm(alarmsApi, {
  name = HEARTBEAT_CATCHUP_ALARM,
  delayInMinutes = 1,
} = {}) {
  if (!alarmsApi || typeof alarmsApi.create !== 'function') {
    return { ok: false, reason: 'alarms_unavailable' };
  }
  await alarmsApi.create(name, { delayInMinutes });
  return { ok: true, name, delayInMinutes };
}

export async function recordHeartbeatDiag(storage, entry, { max = HEARTBEAT_DIAG_MAX } = {}) {
  if (!storage?.get || !storage?.set) return { ok: false, reason: 'storage_unavailable' };
  const key = HEARTBEAT_DIAG_STORAGE_KEY;
  const cur = await storage.get([key]);
  const list = Array.isArray(cur[key]) ? cur[key].slice() : [];
  list.push({
    at: entry.at || new Date().toISOString(),
    ok: !!entry.ok,
    status: entry.status == null ? null : Number(entry.status) || 0,
    reason: entry.reason ? safeHeartbeatReason(entry.reason, entry.status) : null,
    recovered: entry.recovered ? true : undefined,
    wakeSource: entry.wakeSource ? String(entry.wakeSource).slice(0, 64) : undefined,
  });
  while (list.length > max) list.shift();
  await storage.set({ [key]: list });
  return { ok: true, count: list.length };
}

export function emptyHeartbeatState() {
  return {
    lastAttemptAtMs: 0,
    lastSuccessAtMs: 0,
    lastFailAtMs: 0,
    lastFailReason: null,
    lastWakeSource: null,
    lastExtensionVersion: null,
    recoveryCount: 0,
  };
}

export async function loadHeartbeatState(storage, key = HEARTBEAT_STATE_KEY) {
  if (!storage?.get) return emptyHeartbeatState();
  try {
    const cur = await storage.get([key]);
    const raw = cur?.[key];
    if (!raw || typeof raw !== 'object') return emptyHeartbeatState();
    return {
      ...emptyHeartbeatState(),
      lastAttemptAtMs: Number(raw.lastAttemptAtMs) || 0,
      lastSuccessAtMs: Number(raw.lastSuccessAtMs) || 0,
      lastFailAtMs: Number(raw.lastFailAtMs) || 0,
      lastFailReason: raw.lastFailReason ? safeHeartbeatReason(raw.lastFailReason, 0) : null,
      lastWakeSource: raw.lastWakeSource ? String(raw.lastWakeSource).slice(0, 64) : null,
      lastExtensionVersion: raw.lastExtensionVersion
        ? String(raw.lastExtensionVersion).slice(0, 32)
        : null,
      recoveryCount: Number(raw.recoveryCount) || 0,
    };
  } catch {
    return emptyHeartbeatState();
  }
}

export async function saveHeartbeatState(storage, state, key = HEARTBEAT_STATE_KEY) {
  if (!storage?.set) return { ok: false, reason: 'storage_unavailable' };
  const next = {
    ...emptyHeartbeatState(),
    ...(state || {}),
  };
  await storage.set({ [key]: next });
  return { ok: true };
}

/**
 * Decide whether a wake should attempt a heartbeat.
 * Does not invent exact timers — only overdue + throttle rules.
 */
export function evaluateHeartbeatRecovery({
  nowMs,
  lastSuccessAtMs = 0,
  lastAttemptAtMs = 0,
  minIntervalMs = HEARTBEAT_MIN_INTERVAL_MS,
  overdueAfterMs = HEARTBEAT_OVERDUE_MS,
} = {}) {
  const sinceSuccess = lastSuccessAtMs > 0 ? nowMs - lastSuccessAtMs : Number.POSITIVE_INFINITY;
  const sinceAttempt = lastAttemptAtMs > 0 ? nowMs - lastAttemptAtMs : Number.POSITIVE_INFINITY;
  const overdue = !(lastSuccessAtMs > 0) || sinceSuccess >= overdueAfterMs;
  const overdueByMs = lastSuccessAtMs > 0
    ? Math.max(0, sinceSuccess - overdueAfterMs)
    : null;

  if (sinceAttempt < minIntervalMs) {
    return {
      shouldAttempt: false,
      reason: 'throttled',
      overdue,
      overdueByMs,
      recovered: overdue && lastSuccessAtMs > 0,
      force: false,
    };
  }

  if (!lastSuccessAtMs) {
    return {
      shouldAttempt: true,
      reason: 'never_succeeded',
      overdue: true,
      overdueByMs: null,
      recovered: false,
      force: false,
    };
  }

  if (overdue) {
    return {
      shouldAttempt: true,
      reason: 'overdue',
      overdue: true,
      overdueByMs,
      recovered: true,
      force: false,
    };
  }

  return {
    shouldAttempt: true,
    reason: 'cadence',
    overdue: false,
    overdueByMs: 0,
    recovered: false,
    force: false,
  };
}

/**
 * Gate: at most one heartbeat attempt per minIntervalMs, never overlapping POSTs.
 * Optional hydrateLastAttemptMs restores throttle across SW restarts.
 */
export function createHeartbeatGate({
  minIntervalMs = HEARTBEAT_MIN_INTERVAL_MS,
  nowMs = () => Date.now(),
  initialLastAttemptMs = 0,
  onAttemptStart = null,
} = {}) {
  let lastAttemptMs = Number(initialLastAttemptMs) || 0;
  /** @type {Promise<any>|null} */
  let inFlight = null;

  return {
    getLastAttemptMs() {
      return lastAttemptMs;
    },
    setLastAttemptMs(ms) {
      lastAttemptMs = Number(ms) || 0;
    },
    isInFlight() {
      return inFlight != null;
    },
    /**
     * @param {() => Promise<any>} run
     * @param {{ force?: boolean }} [opts]
     */
    async run(run, { force = false } = {}) {
      if (typeof run !== 'function') {
        return { skipped: true, reason: 'no_runner', result: null };
      }
      if (inFlight) {
        const result = await inFlight;
        return { skipped: true, reason: 'in_flight', result };
      }
      const now = nowMs();
      if (!force && lastAttemptMs > 0 && (now - lastAttemptMs) < minIntervalMs) {
        return { skipped: true, reason: 'throttled', result: null };
      }
      lastAttemptMs = now;
      if (typeof onAttemptStart === 'function') {
        try {
          await onAttemptStart(now);
        } catch { /* persistence best-effort */ }
      }
      inFlight = Promise.resolve()
        .then(() => run())
        .finally(() => {
          inFlight = null;
        });
      const result = await inFlight;
      return { skipped: false, reason: null, result };
    },
  };
}

/**
 * Whether an activity/wake source may request a heartbeat.
 * Outbox-only processing must not.
 */
export function isHeartbeatEligibleWakeSource(source) {
  const s = String(source || '');
  if (!s) return false;
  if (s === 'outbox' || s === 'outbox_flush' || s === 'outbox_alarm' || s.startsWith('outbox')) {
    return false;
  }
  const allowed = new Set([
    'alarm',
    'alarm_catchup',
    'install',
    'startup',
    'sw_start',
    'tab_activated',
    'tab_updated',
    'tab_removed',
    'web_navigation',
    'content_ping',
    'recovery',
    'manual',
    'post_event',
  ]);
  return allowed.has(s);
}

/**
 * Post one extensionHeartbeat. Does not enqueue to activity outbox.
 */
export async function postExtensionHeartbeat({
  fetchWithDeviceAuth,
  deviceAuthorizationHeader,
  serverBase,
  browser = 'Chrome',
  extensionVersion = null,
  wakeSource = null,
  recovered = false,
  overdueMs = null,
  nowIso = () => new Date().toISOString(),
  newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `hb_${Date.now()}`),
  fetchImpl = fetch,
} = {}) {
  const at = nowIso();
  if (typeof fetchWithDeviceAuth !== 'function') {
    return { ok: false, status: 0, reason: 'no_auth_helper', at };
  }
  const metadata = { semantic: 'extension_heartbeat' };
  if (extensionVersion != null && extensionVersion !== '') {
    metadata.extensionVersion = String(extensionVersion).slice(0, 32);
  }
  if (wakeSource) {
    metadata.wakeSource = String(wakeSource).slice(0, 64);
  }
  if (recovered) {
    metadata.recovered = true;
  }
  if (overdueMs != null && Number.isFinite(Number(overdueMs))) {
    metadata.overdueMs = Math.max(0, Math.round(Number(overdueMs)));
  }
  try {
    const result = await fetchWithDeviceAuth((auth) => fetchImpl(`${serverBase}/api/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: deviceAuthorizationHeader(auth),
      },
      body: JSON.stringify({
        id: newId(),
        timestamp: at,
        source: 'chrome-extension',
        type: 'extensionHeartbeat',
        outcome: 'success',
        browser,
        metadata,
      }),
    }));

    if (!result?.response) {
      return {
        ok: false,
        status: Number(result?.status) || 0,
        reason: safeHeartbeatReason(result?.reason || 'request_failed', result?.status),
        at,
      };
    }
    const status = Number(result.response.status) || Number(result.status) || 0;
    if (!result.response.ok) {
      return {
        ok: false,
        status,
        reason: safeHeartbeatReason(result.reason || result.body?.error || `http_${status}`, status),
        at,
      };
    }
    return { ok: true, status, reason: null, at };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reason: safeHeartbeatReason(err?.message || err || 'network_error', 0),
      at,
    };
  }
}

/**
 * Apply a post result onto persisted heartbeat state (pure).
 */
export function applyHeartbeatResultToState(prev, {
  ok,
  reason = null,
  wakeSource = null,
  extensionVersion = null,
  recovered = false,
  atMs,
} = {}) {
  const base = { ...emptyHeartbeatState(), ...(prev || {}) };
  const ts = Number(atMs) || Date.now();
  base.lastAttemptAtMs = ts;
  base.lastWakeSource = wakeSource ? String(wakeSource).slice(0, 64) : base.lastWakeSource;
  if (extensionVersion) {
    base.lastExtensionVersion = String(extensionVersion).slice(0, 32);
  }
  if (ok) {
    base.lastSuccessAtMs = ts;
    base.lastFailReason = null;
    if (recovered) base.recoveryCount = (Number(base.recoveryCount) || 0) + 1;
  } else {
    base.lastFailAtMs = ts;
    base.lastFailReason = reason ? safeHeartbeatReason(reason, 0) : 'unknown';
  }
  return base;
}

/**
 * Whether deferred module-load sw_start recovery should run.
 * Event wakes (alarm/tab/content_ping/…) must win when they arrive first.
 */
export function shouldRunDeferredSwStartFallback({
  eventWakeClaimed = false,
  fallbackAlreadyRan = false,
} = {}) {
  if (fallbackAlreadyRan) return false;
  if (eventWakeClaimed) return false;
  return true;
}

/**
 * Plans deferred sw_start fallback without stealing alarm/tab/message attribution.
 * Pure scheduling helper for tests + background wiring.
 * Optional onDiag is fire-and-forget instrumentation (Step 29); does not alter timing.
 */
export function createSwStartFallbackPlanner({
  delayMs = SW_START_FALLBACK_DELAY_MS,
  schedule = (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  onDiag = null,
} = {}) {
  let eventWakeClaimed = false;
  let fallbackAlreadyRan = false;
  let scheduled = false;
  let cancelScheduled = null;

  async function emitDiag(entry) {
    if (typeof onDiag !== 'function') return;
    try {
      await onDiag(entry);
    } catch {
      /* diagnostics must never break wake planning */
    }
  }

  return {
    noteEventWake(source) {
      const s = String(source || '');
      if (!s || s === 'sw_start') {
        // Enqueue only — do not block wake claiming on storage I/O.
        void emitDiag({ kind: 'note_event_wake', source: s || null, claimed: false, reason: 'not_claimable' });
        return false;
      }
      if (!isHeartbeatEligibleWakeSource(s)) {
        void emitDiag({ kind: 'note_event_wake', source: s, claimed: false, reason: 'ineligible_source' });
        return false;
      }
      eventWakeClaimed = true;
      void emitDiag({ kind: 'note_event_wake', source: s, claimed: true });
      return true;
    },
    wasEventWakeClaimed() {
      return eventWakeClaimed;
    },
    didFallbackRun() {
      return fallbackAlreadyRan;
    },
    /**
     * @param {() => any | Promise<any>} runFallback
     */
    scheduleFallback(runFallback) {
      if (scheduled) {
        void emitDiag({ kind: 'fallback_schedule', delayMs, already: true });
        return { ok: true, already: true };
      }
      scheduled = true;
      void emitDiag({ kind: 'fallback_schedule', delayMs, already: false });
      cancelScheduled = schedule(async () => {
        if (!shouldRunDeferredSwStartFallback({ eventWakeClaimed, fallbackAlreadyRan })) {
          const reason = eventWakeClaimed ? 'event_wake_claimed' : 'fallback_already_ran';
          // Await enqueue/persist of fallback_result before skip return (no extra delayMs).
          await emitDiag({
            kind: 'fallback_result',
            source: 'sw_start',
            skipped: true,
            reason,
          });
          return { skipped: true, reason };
        }
        fallbackAlreadyRan = true;
        // Persist fallback_result before recovery so it cannot lose the RMW race.
        await emitDiag({
          kind: 'fallback_result',
          source: 'sw_start',
          skipped: false,
          reason: null,
        });
        return runFallback();
      }, delayMs);
      return { ok: true, already: false, delayMs };
    },
    cancel() {
      if (typeof cancelScheduled === 'function') cancelScheduled();
      cancelScheduled = null;
    },
  };
}

