/**
 * Chrome extension heartbeat helpers (MV3).
 * Pure-ish logic for tests; no credentials or page content in logs.
 */

export const HEARTBEAT_ALARM = 'mac-activity-heartbeat';
export const HEARTBEAT_PERIOD_MINUTES = 1;
export const HEARTBEAT_DIAG_STORAGE_KEY = 'heartbeatDiag';
export const HEARTBEAT_DIAG_MAX = 40;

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
  // Strip anything that looks like a bearer/device secret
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

/**
 * Append a diag entry to chrome.storage.local ring buffer (extension-local).
 */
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
  });
  while (list.length > max) list.shift();
  await storage.set({ [key]: list });
  return { ok: true, count: list.length };
}

/**
 * Post one extensionHeartbeat. Does not enqueue to activity outbox.
 * @returns {{ ok: boolean, status: number, reason: string|null, at: string }}
 */
export async function postExtensionHeartbeat({
  fetchWithDeviceAuth,
  deviceAuthorizationHeader,
  serverBase,
  browser = 'Chrome',
  nowIso = () => new Date().toISOString(),
  newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `hb_${Date.now()}`),
  fetchImpl = fetch,
} = {}) {
  const at = nowIso();
  if (typeof fetchWithDeviceAuth !== 'function') {
    return { ok: false, status: 0, reason: 'no_auth_helper', at };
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
        metadata: { semantic: 'extension_heartbeat' },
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
