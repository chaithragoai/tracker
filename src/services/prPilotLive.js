/**
 * Live PR Pilot capture (Chrome extension → official SPA API traffic).
 * Evidence only — never adds app-focus / website duration.
 * Sticky Paca attribution follows Cursor / ChatGPT live rules.
 */
import crypto from 'node:crypto';
import {
  AI_CHANNELS,
  canAcceptAiEvidence,
  redactAiText,
  sanitizeAiMetadata,
} from './aiCapture.js';
import { getAttributionState } from './pacaAttribution.js';
import { parsePrPilotContext } from './prPilot.js';
import { getLocalContext } from '../db/pg/database.js';

const MAX_SUMMARY = 2000;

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
  `).get(employeeId, AI_CHANNELS.PR_PILOT, conversationId);
}

async function ensureSession(db, {
  conversationId,
  title,
  pacaTaskId,
  occurredAt,
  context,
}) {
  const existing = await findSession(db, conversationId);
  const meta = sanitizeAiMetadata({
    live: true,
    source: 'extension_api',
    provider: 'pr_pilot',
    ...(context && typeof context === 'object' ? context : {}),
  });
  if (existing) {
    if (pacaTaskId && !existing.paca_task_id) {
      await db.prepare('UPDATE ai_sessions SET paca_task_id = ? WHERE id = ?').run(pacaTaskId, existing.id);
    }
    if (title && title !== existing.title) {
      await db.prepare('UPDATE ai_sessions SET title = ? WHERE id = ?').run(String(title).slice(0, 500), existing.id);
    }
    // Merge context into metadata without wiping prior keys
    try {
      const prev = JSON.parse(existing.metadata_json || '{}');
      await db.prepare('UPDATE ai_sessions SET metadata_json = ? WHERE id = ?').run(
        JSON.stringify(sanitizeAiMetadata({ ...prev, ...meta })),
        existing.id
      );
    } catch {
      // keep prior metadata
    }
    return db.prepare('SELECT * FROM ai_sessions WHERE id = ?').get(existing.id);
  }
  const { employeeId } = getLocalContext();
  const id = newId('ais');
  const now = occurredAt || nowIso();
  await db.prepare(`
    INSERT INTO ai_sessions (
      id, employee_id, provider, source, channel, external_conversation_id, title,
      started_at, ended_at, paca_task_id, metadata_json, created_at
    ) VALUES (?, ?, 'pr_pilot', 'live_api', ?, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    employeeId,
    AI_CHANNELS.PR_PILOT,
    conversationId || null,
    title ? String(title).slice(0, 500) : null,
    now,
    pacaTaskId || null,
    JSON.stringify(meta),
    now
  );
  return db.prepare('SELECT * FROM ai_sessions WHERE id = ?').get(id);
}

async function insertMessage(db, {
  sessionId,
  role,
  content,
  externalMessageId,
  occurredAt,
  metadata,
}) {
  const redacted = redactAiText(content ?? '');
  if (!redacted || !String(redacted).trim()) return { inserted: false, reason: 'empty' };
  const hash = sha256(redacted);
  const ext = externalMessageId
    ? String(externalMessageId).slice(0, 200)
    : `live:${hash.slice(0, 24)}`;

  if (externalMessageId) {
    const exists = await db.prepare(`
      SELECT id FROM ai_messages WHERE session_id = ? AND external_message_id = ? LIMIT 1
    `).get(sessionId, ext);
    if (exists) return { inserted: false, reason: 'duplicate' };
  } else {
    const exists = await db.prepare(`
      SELECT id FROM ai_messages
      WHERE session_id = ? AND role = ? AND content_hash = ?
      LIMIT 1
    `).get(sessionId, String(role || 'unknown').slice(0, 32), hash);
    if (exists) return { inserted: false, reason: 'duplicate' };
  }

  await db.prepare(`
    INSERT INTO ai_messages (
      id, session_id, role, external_message_id, content_redacted,
      content_length, content_hash, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    newId('aim'),
    sessionId,
    String(role || 'unknown').slice(0, 32),
    ext,
    redacted,
    redacted.length,
    hash,
    occurredAt || nowIso(),
    JSON.stringify(sanitizeAiMetadata(metadata || {})),
    nowIso()
  );
  return { inserted: true };
}

async function insertToolEvent(db, {
  sessionId,
  eventType,
  toolName,
  summary,
  exitCode,
  pathBasename,
  occurredAt,
  metadata,
  externalId,
}) {
  const sum = summary != null ? redactAiText(String(summary)).slice(0, MAX_SUMMARY) : null;
  const dedupeKey = externalId
    ? `ext:${String(externalId).slice(0, 160)}`
    : `h:${sha256([eventType, toolName, sum, occurredAt].join('|')).slice(0, 24)}`;

  // Soft dedupe via metadata marker in recent rows (no schema change)
  const recent = await db.prepare(`
    SELECT id, metadata_json FROM ai_tool_events
    WHERE session_id = ? AND event_type = ?
    ORDER BY occurred_at DESC LIMIT 40
  `).all(sessionId, String(eventType || 'tool').slice(0, 64));
  for (const row of recent) {
    try {
      const meta = JSON.parse(row.metadata_json || '{}');
      if (meta.dedupe_key === dedupeKey) return { inserted: false, reason: 'duplicate' };
    } catch {
      // continue
    }
  }

  await db.prepare(`
    INSERT INTO ai_tool_events (
      id, session_id, event_type, tool_name, summary, exit_code,
      path_basename, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    newId('ait'),
    sessionId,
    String(eventType || 'tool').slice(0, 64),
    toolName ? String(toolName).slice(0, 128) : null,
    sum,
    Number.isFinite(exitCode) ? exitCode : null,
    pathBasename ? String(pathBasename).slice(0, 256) : null,
    occurredAt || nowIso(),
    JSON.stringify(sanitizeAiMetadata({
      ...(metadata || {}),
      dedupe_key: dedupeKey,
      source: 'pr_pilot_api',
    })),
    nowIso()
  );
  return { inserted: true };
}

/**
 * Normalize page URL context without inventing activity events.
 */
export function contextFromPrPilotUrl(urlPathOrHref) {
  const ctx = parsePrPilotContext(urlPathOrHref || '');
  if (!ctx.isPrPilot) {
    return {
      requirementId: null,
      projectId: null,
      pageKind: null,
      path: null,
    };
  }
  return {
    requirementId: ctx.requirementId,
    projectId: ctx.projectId,
    pageKind: ctx.pageKind,
    path: ctx.path,
    tab: ctx.tab,
  };
}

/**
 * Ingest PR Pilot live evidence from the extension.
 * @returns {{ accepted: boolean, reason?: string, duplicate?: boolean, storedMessages?: number, storedTools?: number, sessionId?: string }}
 */
export async function ingestPrPilotLive(db, settings, payload = {}, { nowMs = Date.now() } = {}) {
  const gate = canAcceptAiEvidence(settings, AI_CHANNELS.PR_PILOT);
  if (!gate.ok) {
    return { accepted: false, reason: gate.reason, duplicate: false, storedMessages: 0, storedTools: 0 };
  }

  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const toolEvents = Array.isArray(payload.toolEvents) ? payload.toolEvents : [];
  if (!messages.length && !toolEvents.length) {
    return { accepted: false, reason: 'empty_payload', storedMessages: 0, storedTools: 0 };
  }

  const urlContext = contextFromPrPilotUrl(payload.url || payload.urlPath || '');
  const context = sanitizeAiMetadata({
    ...urlContext,
    ...(payload.context && typeof payload.context === 'object' ? payload.context : {}),
  });

  const conversationId = payload.conversationId
    || payload.externalConversationId
    || context.pipelineId
    || context.requirementId
    || null;
  if (!conversationId) {
    return { accepted: false, reason: 'missing_conversation_id', storedMessages: 0, storedTools: 0 };
  }

  const pacaTaskId = await activePacaTaskId(db);
  const occurredAt = nowIso(nowMs);
  let storedMessages = 0;
  let storedTools = 0;
  let duplicates = 0;
  let sessionId = null;

  try {
    const run = db.transaction(async () => {
      const session = await ensureSession(db, {
        conversationId: String(conversationId).slice(0, 200),
        title: payload.title || context.requirementId || context.pipelineId || null,
        pacaTaskId,
        occurredAt,
        context,
      });
      sessionId = session.id;

      for (const msg of messages) {
        const result = await insertMessage(db, {
          sessionId: session.id,
          role: msg.role,
          content: msg.content ?? msg.text ?? '',
          externalMessageId: msg.externalMessageId || msg.messageId || null,
          occurredAt: msg.occurredAt || occurredAt,
          metadata: {
            live: true,
            source: 'pr_pilot_api',
            paca_task_id: pacaTaskId || undefined,
            url_path: payload.urlPath || undefined,
            mode: msg.mode || undefined,
            ...context,
          },
        });
        if (result.inserted) storedMessages += 1;
        else if (result.reason === 'duplicate') duplicates += 1;
      }

      for (const ev of toolEvents) {
        const result = await insertToolEvent(db, {
          sessionId: session.id,
          eventType: ev.eventType || ev.type,
          toolName: ev.toolName || ev.tool_name,
          summary: ev.summary,
          exitCode: ev.exitCode,
          pathBasename: ev.pathBasename || ev.path_basename,
          occurredAt: ev.occurredAt || occurredAt,
          externalId: ev.externalId || ev.id || null,
          metadata: {
            paca_task_id: pacaTaskId || undefined,
            ...(ev.metadata && typeof ev.metadata === 'object' ? ev.metadata : {}),
            ...context,
          },
        });
        if (result.inserted) storedTools += 1;
        else if (result.reason === 'duplicate') duplicates += 1;
      }

      // Close session on explicit agent completion / terminal run failure
      const terminal = toolEvents.some((ev) => {
        const t = String(ev.eventType || ev.type || '');
        return t === 'agent_completed' || t === 'session_end' || t === 'run_failed';
      });
      if (terminal) {
        await db.prepare(`
          UPDATE ai_sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL
        `).run(occurredAt, session.id);
      }
    });
    await run();
  } catch (err) {
    return {
      accepted: false,
      reason: 'ingest_failed',
      detail: String(err?.message || err).slice(0, 200),
      storedMessages: 0,
      storedTools: 0,
    };
  }

  if (storedMessages === 0 && storedTools === 0 && duplicates > 0) {
    return {
      accepted: false,
      reason: 'duplicate',
      duplicate: true,
      storedMessages: 0,
      storedTools: 0,
      sessionId,
    };
  }
  if (storedMessages === 0 && storedTools === 0) {
    return {
      accepted: false,
      reason: 'nothing_to_store',
      storedMessages: 0,
      storedTools: 0,
      sessionId,
    };
  }
  return {
    accepted: true,
    reason: null,
    duplicate: false,
    storedMessages,
    storedTools,
    duplicates,
    sessionId,
    pacaTaskId: pacaTaskId || null,
  };
}
