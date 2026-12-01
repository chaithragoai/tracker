/**
 * Durable DAM extension outbox (MV3).
 *
 * Persists failed /api/events and /api/ai-capture/chatgpt-live payloads in
 * chrome.storage.local, retries with exponential backoff, and removes items
 * only after confirmed HTTP success (or consent/TTL drop).
 *
 * Event payloads keep a stable `id` so server ON CONFLICT DO NOTHING prevents
 * duplicate rows on retry. ChatGPT payloads rely on server external_message_id dedupe.
 */
/* DAM_STEP8_SUSTAINED_DEV 161618 */

/* DAM_STEP7_DEV_MARKER: real source edit for classification verification */
/* DAM_STEP7_DEV_MARKER_V2: Cursor Write/StrReplace path */


const OUTBOX_KEY = 'damEventOutbox';
const STATUS_KEY = 'damOutboxStatus';
const MAX_ITEMS = 200;
const MAX_PAYLOAD_CHARS = 80_000;
const MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48h
const BASE_DELAY_MS = 5_000;
const MAX_DELAY_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 20;

const BLOCKED_META_KEY = /password|token|cookie|secret|card|cvv|ssn|authorization|auth/i;

function nowMs() {
  return Date.now();
}

function iso(ms = nowMs()) {
  return new Date(ms).toISOString();
}

function backoffMs(attempts) {
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts));
  const jitter = Math.floor(Math.random() * 500);
  return Math.min(MAX_DELAY_MS, exp + jitter);
}

/** Strip obviously sensitive keys before persistence. */
export function sanitizeOutboxPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = { ...payload };
  delete out.password;
  delete out.token;
  delete out.cookie;
  delete out.cookies;
  delete out.authorization;
  delete out.deviceSecret;
  delete out.device_secret;
  if (out.metadata && typeof out.metadata === 'object') {
    const meta = {};
    for (const [k, v] of Object.entries(out.metadata)) {
      if (BLOCKED_META_KEY.test(k)) continue;
      if (typeof v === 'string' && v.length > MAX_PAYLOAD_CHARS) {
        meta[k] = `${v.slice(0, MAX_PAYLOAD_CHARS)}…`;
      } else {
        meta[k] = v;
      }
    }
    out.metadata = meta;
  }
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => ({
      role: m?.role,
      content: typeof m?.content === 'string' ? m.content.slice(0, 50_000) : m?.content,
      externalMessageId: m?.externalMessageId || m?.messageId || null,
      occurredAt: m?.occurredAt || null,
    }));
  }
  return out;
}

function payloadSize(payload) {
  try {
    return JSON.stringify(payload).length;
  } catch {
    return MAX_PAYLOAD_CHARS + 1;
  }
}

/**
 * @param {{
 *   storage: { get: Function, set: Function },
 *   sendEvents: (payload: object) => Promise<{ ok: boolean, status?: number, reason?: string }>,
 *   sendChatgptLive: (payload: object) => Promise<{ ok: boolean, status?: number, reason?: string, duplicate?: boolean }>,
 *   isTrackingEnabled: () => boolean,
 *   canSendChatgptLive: () => Promise<boolean>,
 * }} deps
 */
export function createOutbox(deps) {
  const {
    storage,
    sendEvents,
    sendChatgptLive,
    isTrackingEnabled,
    canSendChatgptLive,
  } = deps;

  let flushing = false;

  async function readQueue() {
    const stored = await storage.get([OUTBOX_KEY]);
    const q = stored?.[OUTBOX_KEY];
    return Array.isArray(q) ? q : [];
  }

  async function writeQueue(queue) {
    await storage.set({ [OUTBOX_KEY]: queue });
  }

  async function setStatus(partial) {
    const prev = (await storage.get([STATUS_KEY]))?.[STATUS_KEY] || {};
    await storage.set({
      [STATUS_KEY]: {
        ...prev,
        ...partial,
        at: iso(),
      },
    });
  }

  async function getStats() {
    const queue = await readQueue();
    const status = (await storage.get([STATUS_KEY]))?.[STATUS_KEY] || null;
    return {
      pending: queue.length,
      oldestAt: queue[0]?.createdAt || null,
      kinds: queue.reduce((acc, item) => {
        acc[item.kind] = (acc[item.kind] || 0) + 1;
        return acc;
      }, {}),
      status,
    };
  }

  /**
   * Enqueue a failed delivery. `payload` must already include a stable id for events.
   * @param {'events'|'chatgpt-live'} kind
   * @param {object} payload
   */
  async function enqueue(kind, payload, reason = 'send_failed') {
    if (kind !== 'events' && kind !== 'chatgpt-live') {
      return { ok: false, reason: 'invalid_kind' };
    }
    const clean = sanitizeOutboxPayload(payload);
    if (payloadSize(clean) > MAX_PAYLOAD_CHARS) {
      await setStatus({ lastDropReason: 'payload_too_large', kind });
      return { ok: false, reason: 'payload_too_large' };
    }

    // Heartbeats are ephemeral — never durable-queue them.
    if (kind === 'events' && clean?.type === 'extensionHeartbeat') {
      return { ok: false, reason: 'heartbeat_not_queued' };
    }

    let queue = await readQueue();
    const stableId = clean?.id || clean?.clientRequestId;
    if (stableId) {
      const exists = queue.some((item) => item.payload?.id === stableId || item.id === stableId);
      if (exists) {
        return { ok: true, reason: 'already_queued', pending: queue.length };
      }
    }

    const item = {
      id: stableId || crypto.randomUUID(),
      kind,
      payload: clean,
      createdAt: iso(),
      attempts: 0,
      nextAttemptAt: iso(),
      lastError: reason,
    };
    queue.push(item);

    // Bound growth: drop oldest first.
    if (queue.length > MAX_ITEMS) {
      const dropped = queue.length - MAX_ITEMS;
      queue = queue.slice(dropped);
      await setStatus({ lastDropReason: 'max_items', dropped });
    }

    await writeQueue(queue);
    await setStatus({
      lastEnqueueAt: iso(),
      lastEnqueueKind: kind,
      pending: queue.length,
      lastError: reason,
    });
    return { ok: true, pending: queue.length, id: item.id };
  }

  async function deliver(item) {
    if (item.kind === 'events') {
      if (!isTrackingEnabled()) {
        return { ok: false, hold: true, reason: 'tracking_paused' };
      }
      return sendEvents(item.payload);
    }
    if (item.kind === 'chatgpt-live') {
      const allowed = await canSendChatgptLive();
      if (!allowed) {
        // Consent off: drop (do not upload private AI content).
        return { ok: false, drop: true, reason: 'consent_disabled' };
      }
      return sendChatgptLive(item.payload);
    }
    return { ok: false, drop: true, reason: 'unknown_kind' };
  }

  async function flush({ force = false } = {}) {
    if (flushing) return { ok: true, busy: true };
    flushing = true;
    let sent = 0;
    let failed = 0;
    let dropped = 0;
    let held = 0;
    try {
      let queue = await readQueue();
      const t = nowMs();
      const keep = [];

      for (const item of queue) {
        const age = t - Date.parse(item.createdAt || 0);
        if (Number.isFinite(age) && age > MAX_AGE_MS) {
          dropped += 1;
          continue;
        }
        const nextAt = Date.parse(item.nextAttemptAt || 0);
        if (!force && Number.isFinite(nextAt) && nextAt > t) {
          keep.push(item);
          held += 1;
          continue;
        }

        let result;
        try {
          result = await deliver(item);
        } catch (err) {
          result = { ok: false, reason: String(err?.message || err).slice(0, 120) };
        }

        if (result?.ok || result?.duplicate) {
          sent += 1;
          continue;
        }
        if (result?.drop) {
          dropped += 1;
          continue;
        }
        if (result?.hold) {
          // Retry later without burning attempts (e.g. tracking paused).
          keep.push({
            ...item,
            nextAttemptAt: iso(t + BASE_DELAY_MS),
            lastError: result.reason || 'held',
          });
          held += 1;
          continue;
        }

        const attempts = (item.attempts || 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          dropped += 1;
          continue;
        }
        failed += 1;
        keep.push({
          ...item,
          attempts,
          nextAttemptAt: iso(t + backoffMs(attempts)),
          lastError: result?.reason || `http_${result?.status || 0}`,
        });
      }

      await writeQueue(keep);
      await setStatus({
        lastFlushAt: iso(),
        pending: keep.length,
        lastFlushSent: sent,
        lastFlushFailed: failed,
        lastFlushDropped: dropped,
        lastFlushHeld: held,
      });
      return { ok: true, sent, failed, dropped, held, pending: keep.length };
    } finally {
      flushing = false;
    }
  }

  return {
    enqueue,
    flush,
    getStats,
    OUTBOX_KEY,
    STATUS_KEY,
    MAX_ITEMS,
    MAX_AGE_MS,
  };
}

export const OutboxConstants = {
  OUTBOX_KEY,
  STATUS_KEY,
  MAX_ITEMS,
  MAX_AGE_MS,
  MAX_ATTEMPTS,
  BASE_DELAY_MS,
  MAX_DELAY_MS,
};
