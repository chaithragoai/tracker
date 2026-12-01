/**
 * Step 29/31 — wake-source diagnostic ring buffer (instrumentation only).
 * No page content, URLs, credentials, or message text.
 * Step 31: in-process serialized appends so concurrent RMW cannot drop entries.
 */

export const WAKE_DIAG_STORAGE_KEY = 'wakeDiagnostics';
export const WAKE_DIAG_MAX = 80;

const ALLOWED_KINDS = new Set([
  'recover_decision',
  'note_event_wake',
  'fallback_schedule',
  'fallback_result',
  'content_ready',
  'content_ping',
]);

const ALLOWED_VISIBILITY = new Set(['visible', 'hidden', 'prerender', 'unloaded']);

/** Per-storage write chain — preserves append order across concurrent callers. */
const writeChains = new WeakMap();

const MESSAGING_ERROR_TOKENS = new Set([
  'extension_context_invalidated',
  'receiving_end_missing',
  'message_port_closed',
  'connection_failed',
  'messaging_error',
]);

/** Map chrome.runtime.lastError / sendMessage failures to stable tokens (no raw strings). */
export function safeMessagingError(errOrMessage) {
  if (errOrMessage == null || errOrMessage === '') return null;
  const raw = String(errOrMessage);
  const lower = raw.toLowerCase();
  if (MESSAGING_ERROR_TOKENS.has(lower)) return lower;
  if (lower.includes('extension context invalidated')) return 'extension_context_invalidated';
  if (lower.includes('receiving end does not exist')) return 'receiving_end_missing';
  if (lower.includes('message port closed')) return 'message_port_closed';
  if (lower.includes('could not establish connection')) return 'connection_failed';
  return 'messaging_error';
}

function safeToken(value, max = 64) {
  if (value == null || value === '') return null;
  return String(value).slice(0, max);
}

function safeVisibility(value) {
  const v = String(value || '').toLowerCase();
  if (ALLOWED_VISIBILITY.has(v)) return v;
  if (!v) return null;
  return 'other';
}

/**
 * Strip anything that could carry page content / secrets.
 * Only allow a fixed schema of diagnostic fields.
 */
export function sanitizeWakeDiagEntry(entry = {}, { nowIso = () => new Date().toISOString() } = {}) {
  const kind = safeToken(entry.kind, 32);
  if (!kind || !ALLOWED_KINDS.has(kind)) {
    return null;
  }

  const out = {
    at: safeToken(entry.at, 40) || nowIso(),
    kind,
  };

  const source = safeToken(entry.source, 64);
  if (source) out.source = source;

  if (typeof entry.claimed === 'boolean') out.claimed = entry.claimed;
  if (typeof entry.skipped === 'boolean') out.skipped = entry.skipped;
  if (typeof entry.shouldAttempt === 'boolean') out.shouldAttempt = entry.shouldAttempt;
  if (typeof entry.overdue === 'boolean') out.overdue = entry.overdue;
  if (typeof entry.throttled === 'boolean') out.throttled = entry.throttled;
  if (typeof entry.posted === 'boolean') out.posted = entry.posted;
  if (typeof entry.already === 'boolean') out.already = entry.already;
  if (typeof entry.sent === 'boolean') out.sent = entry.sent;

  if (entry.overdueMs != null && Number.isFinite(Number(entry.overdueMs))) {
    out.overdueMs = Math.max(0, Math.round(Number(entry.overdueMs)));
  }
  if (entry.delayMs != null && Number.isFinite(Number(entry.delayMs))) {
    out.delayMs = Math.max(0, Math.round(Number(entry.delayMs)));
  }

  const reason = safeToken(entry.reason, 64);
  if (reason) out.reason = reason;

  const visibilityState = safeVisibility(entry.visibilityState);
  if (visibilityState) out.visibilityState = visibilityState;

  const messagingError = entry.messagingError != null
    ? safeMessagingError(entry.messagingError)
    : null;
  if (messagingError) out.messagingError = messagingError;

  return out;
}

/**
 * Build a privacy-safe content_ready diagnostic (success or messaging failure).
 * Does not assert injection success — callers decide based on evidence.
 */
export function buildContentScriptReadyDiag({
  visibilityState = null,
  messagingError = null,
  at = null,
} = {}) {
  const err = messagingError != null ? safeMessagingError(messagingError) : null;
  return sanitizeWakeDiagEntry({
    kind: 'content_ready',
    at: at || undefined,
    visibilityState,
    sent: !err,
    messagingError: err,
    reason: err ? 'send_failed' : null,
  });
}

function enqueueStorageWrite(storage, task) {
  const prev = writeChains.get(storage) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  // Always keep the chain settled so one failure cannot stall later writes.
  writeChains.set(storage, next.catch(() => {}));
  return next;
}

/**
 * Append one sanitized diagnostic entry. Concurrent callers are serialized
 * per storage object so every valid entry is retained (up to ring max).
 */
export async function recordWakeDiag(storage, entry, {
  max = WAKE_DIAG_MAX,
  key = WAKE_DIAG_STORAGE_KEY,
  nowIso = () => new Date().toISOString(),
} = {}) {
  if (!storage?.get || !storage?.set) return { ok: false, reason: 'storage_unavailable' };
  const sanitized = sanitizeWakeDiagEntry(entry, { nowIso });
  if (!sanitized) return { ok: false, reason: 'invalid_entry' };

  return enqueueStorageWrite(storage, async () => {
    try {
      const cur = await storage.get([key]);
      const list = Array.isArray(cur[key]) ? cur[key].slice() : [];
      list.push(sanitized);
      while (list.length > max) list.shift();
      await storage.set({ [key]: list });
      return { ok: true, count: list.length, entry: sanitized };
    } catch {
      return { ok: false, reason: 'storage_error' };
    }
  });
}

export async function loadWakeDiagnostics(storage, {
  key = WAKE_DIAG_STORAGE_KEY,
  max = WAKE_DIAG_MAX,
} = {}) {
  if (!storage?.get) {
    return { ok: false, reason: 'storage_unavailable', entries: [], count: 0, max };
  }
  try {
    const cur = await storage.get([key]);
    const raw = Array.isArray(cur[key]) ? cur[key] : [];
    const entries = raw
      .map((e) => sanitizeWakeDiagEntry(e))
      .filter(Boolean)
      .slice(-max);
    return { ok: true, entries, count: entries.length, max };
  } catch {
    return { ok: false, reason: 'storage_error', entries: [], count: 0, max };
  }
}
