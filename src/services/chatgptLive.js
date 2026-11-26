/**
 * Phase — Live ChatGPT capture (browser extension DOM, consent-gated).
 * Historical evidence only for content; never adds app-focus duration.
 * Uses sticky Paca attribution when already selected (same rule as Cursor Hooks).
 */
import crypto from 'node:crypto';
import {
  AI_CHANNELS,
  canAcceptAiEvidence,
  redactAiText,
  sanitizeAiMetadata,
} from './aiCapture.js';
import { getAttributionState } from './pacaAttribution.js';
import { getLocalContext } from '../db/pg/database.js';

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

async function activePacaTaskId(db) {
  try {
    const state = await getAttributionState(db);
    return state.active && state.pacaTaskId ? state.pacaTaskId : null;
  } catch {
    return null;
  }
}

async function findSession(db, conversationId) {
  if (!conversationId) return null;
  const { employeeId } = getLocalContext();
  return db.prepare(`
    SELECT * FROM ai_sessions
    WHERE employee_id = ? AND channel = ? AND external_conversation_id = ?
    ORDER BY created_at ASC
    LIMIT 1
  `).get(employeeId, AI_CHANNELS.CHATGPT_LIVE, conversationId);
}

async function ensureSession(db, { conversationId, title, pacaTaskId, occurredAt }) {
  const existing = await findSession(db, conversationId);
  if (existing) {
    if (pacaTaskId && !existing.paca_task_id) {
      await db.prepare('UPDATE ai_sessions SET paca_task_id = ? WHERE id = ?').run(pacaTaskId, existing.id);
      return { ...existing, paca_task_id: pacaTaskId };
    }
    if (title && title !== existing.title) {
      await db.prepare('UPDATE ai_sessions SET title = ? WHERE id = ?').run(String(title).slice(0, 500), existing.id);
    }
    return existing;
  }
  const { employeeId } = getLocalContext();
  const id = newId('ais');
  const now = occurredAt || nowIso();
  await db.prepare(`
    INSERT INTO ai_sessions (
      id, employee_id, provider, source, channel, external_conversation_id, title,
      started_at, ended_at, paca_task_id, metadata_json, created_at
    ) VALUES (?, ?, 'chatgpt', 'live_dom', ?, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    employeeId,
    AI_CHANNELS.CHATGPT_LIVE,
    conversationId || null,
    title ? String(title).slice(0, 500) : null,
    now,
    pacaTaskId || null,
    JSON.stringify(sanitizeAiMetadata({ historical: false, live: true })),
    now
  );
  return db.prepare('SELECT * FROM ai_sessions WHERE id = ?').get(id);
}

/**
 * Ingest one or more live ChatGPT messages from the extension.
 * @returns {{ accepted: boolean, reason?: string, duplicate?: boolean, stored?: number, sessionId?: string }}
 */
export async function ingestChatgptLive(db, settings, payload = {}, { nowMs = Date.now() } = {}) {
  const gate = canAcceptAiEvidence(settings, AI_CHANNELS.CHATGPT_LIVE);
  if (!gate.ok) {
    return { accepted: false, reason: gate.reason, duplicate: false, stored: 0 };
  }

  const conversationId = payload.conversationId || payload.externalConversationId || null;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!messages.length && (payload.role || payload.content || payload.text)) {
    messages.push({
      role: payload.role,
      content: payload.content ?? payload.text,
      externalMessageId: payload.externalMessageId || payload.messageId,
      occurredAt: payload.occurredAt,
    });
  }
  if (!messages.length) {
    return { accepted: false, reason: 'empty_payload', duplicate: false, stored: 0 };
  }

  const pacaTaskId = await activePacaTaskId(db);
  const occurredAt = nowIso(nowMs);
  let stored = 0;
  let duplicates = 0;
  let sessionId = null;

  const run = db.transaction(async () => {
    const session = await ensureSession(db, {
      conversationId,
      title: payload.title || null,
      pacaTaskId,
      occurredAt,
    });
    sessionId = session.id;

    for (const msg of messages) {
      const role = String(msg.role || 'unknown').slice(0, 32);
      const redacted = redactAiText(msg.content ?? msg.text ?? '');
      if (!redacted || !String(redacted).trim()) continue;
      const hash = sha256(redacted);
      const externalMessageId = msg.externalMessageId || msg.messageId || null;

      if (externalMessageId) {
        const exists = await db.prepare(`
          SELECT id FROM ai_messages WHERE session_id = ? AND external_message_id = ? LIMIT 1
        `).get(session.id, String(externalMessageId));
        if (exists) {
          duplicates += 1;
          continue;
        }
      } else {
        const exists = await db.prepare(`
          SELECT id FROM ai_messages
          WHERE session_id = ? AND role = ? AND content_hash = ?
          LIMIT 1
        `).get(session.id, role, hash);
        if (exists) {
          duplicates += 1;
          continue;
        }
      }

      await db.prepare(`
        INSERT INTO ai_messages (
          id, session_id, role, external_message_id, content_redacted,
          content_length, content_hash, occurred_at, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('aim'),
        session.id,
        role,
        externalMessageId ? String(externalMessageId) : `live:${hash.slice(0, 24)}`,
        redacted,
        redacted.length,
        hash,
        msg.occurredAt || occurredAt,
        JSON.stringify(sanitizeAiMetadata({
          live: true,
          source: 'extension_dom',
          paca_task_id: pacaTaskId || undefined,
          url_path: payload.urlPath || undefined,
        })),
        nowIso(nowMs)
      );
      stored += 1;
    }
  });

  try {
    await run();
  } catch (err) {
    return {
      accepted: false,
      reason: 'ingest_failed',
      detail: String(err?.message || err).slice(0, 200),
      stored: 0,
    };
  }

  if (stored === 0 && duplicates > 0) {
    return {
      accepted: false,
      reason: 'duplicate',
      duplicate: true,
      stored: 0,
      sessionId,
    };
  }
  if (stored === 0) {
    return { accepted: false, reason: 'nothing_to_store', stored: 0, sessionId };
  }
  return {
    accepted: true,
    reason: null,
    duplicate: false,
    stored,
    duplicates,
    sessionId,
    pacaTaskId: pacaTaskId || null,
  };
}
