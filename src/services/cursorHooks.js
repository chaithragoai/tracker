/**
 * Phase B — Cursor Hooks ingest (documented hook fields only).
 * Evidence is stored in ai_* tables; never written as app-focus duration.
 * Docs: https://cursor.com/docs/hooks
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {
  AI_CHANNELS,
  canAcceptAiEvidence,
  redactAiText,
  sanitizeAiMetadata,
} from './aiCapture.js';
import { getAttributionState } from './pacaAttribution.js';
import { getLocalContext } from '../db/pg/database.js';

/** Hooks we capture. Observational / post-hoc only — we never deny or block. */
export const CAPTURED_HOOK_EVENTS = new Set([
  'sessionStart',
  'sessionEnd',
  'beforeSubmitPrompt',
  'afterAgentResponse',
  'afterAgentThought',
  'postToolUse',
  'postToolUseFailure',
  'afterShellExecution',
  'afterFileEdit',
  'afterTabFileEdit',
  'afterMCPExecution',
  'preCompact',
  'stop',
  'subagentStart',
  'subagentStop',
]);

const MAX_SUMMARY = 2000;
const MAX_OUTPUT = 4000;

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/** Basename only — never store full home paths. */
export function pathBasename(filePath) {
  if (filePath == null || filePath === '') return null;
  try {
    return path.basename(String(filePath)).slice(0, 256);
  } catch {
    return null;
  }
}

/**
 * Stable dedupe key from documented identity fields only.
 * Missing fields are allowed; key still includes hook name + available ids.
 */
export function buildDedupeKey(payload = {}) {
  const hook = payload.hook_event_name || payload.hookEventName || 'unknown';
  const parts = [
    hook,
    payload.conversation_id || payload.session_id || '',
    payload.generation_id || '',
    payload.tool_use_id || payload.tool_call_id || '',
    payload.subagent_id || '',
  ];
  if (hook === 'beforeSubmitPrompt') {
    parts.push(sha256(payload.prompt || '').slice(0, 16));
  } else if (hook === 'afterAgentResponse' || hook === 'afterAgentThought') {
    parts.push(sha256(payload.text || '').slice(0, 16));
  } else if (hook === 'afterShellExecution') {
    parts.push(sha256(payload.command || '').slice(0, 16));
    parts.push(String(payload.duration ?? ''));
  } else if (hook === 'afterFileEdit' || hook === 'afterTabFileEdit') {
    parts.push(pathBasename(payload.file_path) || '');
    parts.push(String(Array.isArray(payload.edits) ? payload.edits.length : 0));
  } else if (hook === 'afterMCPExecution') {
    parts.push(String(payload.tool_name || payload.mcp_tool_name || ''));
    parts.push(String(payload.duration ?? ''));
    parts.push(sha256(payload.result || payload.error_message || '').slice(0, 12));
  } else if (hook === 'preCompact') {
    parts.push(String(payload.trigger || ''));
    parts.push(String(payload.context_usage_percent ?? payload.tokens_before ?? ''));
  } else if (hook === 'stop' || hook === 'sessionEnd') {
    parts.push(String(payload.status || payload.reason || ''));
    parts.push(String(payload.loop_count ?? payload.duration_ms ?? ''));
  } else if (hook === 'postToolUse' || hook === 'postToolUseFailure') {
    parts.push(String(payload.tool_name || ''));
    parts.push(String(payload.duration ?? ''));
    parts.push(sha256(payload.error_message || payload.tool_output || '').slice(0, 12));
  }
  return sha256(parts.join('|'));
}

/** Safe stdout JSON for Cursor — never block the agent loop. */
export function safeHookStdout(hookEventName) {
  if (hookEventName === 'beforeSubmitPrompt') return { continue: true };
  if (hookEventName === 'preToolUse' || hookEventName === 'beforeShellExecution'
    || hookEventName === 'beforeMCPExecution' || hookEventName === 'beforeReadFile'
    || hookEventName === 'subagentStart') {
    return { permission: 'allow' };
  }
  return {};
}

function isUniqueViolation(err) {
  const code = err?.code;
  if (code === '23505') return true;
  const msg = String(err?.message || err);
  return /UNIQUE|unique|duplicate key/i.test(msg);
}

async function activePacaTaskId(db) {
  try {
    const state = await getAttributionState(db);
    return state.active && state.pacaTaskId ? state.pacaTaskId : null;
  } catch {
    return null;
  }
}

async function tryClaimDedupe(db, dedupeKey, hookEventName, conversationId, sessionId) {
  const { employeeId } = getLocalContext();
  try {
    await db.prepare(`
      INSERT INTO ai_hook_dedupe (employee_id, dedupe_key, hook_event_name, conversation_id, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(employeeId, dedupeKey, hookEventName, conversationId || null, sessionId || null, nowIso());
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}

async function findSessionByConversation(db, conversationId) {
  if (!conversationId) return null;
  const { employeeId } = getLocalContext();
  return db.prepare(`
    SELECT * FROM ai_sessions
    WHERE employee_id = ? AND channel = ? AND external_conversation_id = ?
    ORDER BY created_at DESC
    LIMIT 1
  `).get(employeeId, AI_CHANNELS.CURSOR, conversationId);
}

async function ensureCursorSession(db, {
  conversationId,
  pacaTaskId,
  metadata,
  startedAt,
  title,
}) {
  const existing = await findSessionByConversation(db, conversationId);
  if (existing) {
    if (pacaTaskId && !existing.paca_task_id) {
      await db.prepare('UPDATE ai_sessions SET paca_task_id = ? WHERE id = ?').run(pacaTaskId, existing.id);
      return { ...existing, paca_task_id: pacaTaskId };
    }
    return existing;
  }
  const { employeeId } = getLocalContext();
  const id = newId('ais');
  const now = startedAt || nowIso();
  await db.prepare(`
    INSERT INTO ai_sessions (
      id, employee_id, provider, source, channel, external_conversation_id, title,
      started_at, ended_at, paca_task_id, metadata_json, created_at
    ) VALUES (?, ?, 'cursor', 'hook', ?, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    employeeId,
    AI_CHANNELS.CURSOR,
    conversationId || null,
    title || null,
    now,
    pacaTaskId || null,
    JSON.stringify(sanitizeAiMetadata(metadata || {})),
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
  const id = newId('aim');
  await db.prepare(`
    INSERT INTO ai_messages (
      id, session_id, role, external_message_id, content_redacted,
      content_length, content_hash, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sessionId,
    String(role || 'unknown').slice(0, 32),
    externalMessageId || null,
    redacted,
    redacted ? redacted.length : 0,
    sha256(redacted),
    occurredAt || nowIso(),
    JSON.stringify(sanitizeAiMetadata(metadata || {})),
    nowIso()
  );
  return id;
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
}) {
  const id = newId('ait');
  const sum = summary != null ? redactAiText(String(summary)).slice(0, MAX_SUMMARY) : null;
  await db.prepare(`
    INSERT INTO ai_tool_events (
      id, session_id, event_type, tool_name, summary, exit_code,
      path_basename, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sessionId,
    String(eventType || 'tool').slice(0, 64),
    toolName ? String(toolName).slice(0, 128) : null,
    sum,
    Number.isFinite(exitCode) ? exitCode : null,
    pathBasename || null,
    occurredAt || nowIso(),
    JSON.stringify(sanitizeAiMetadata(metadata || {})),
    nowIso()
  );
  return id;
}

/**
 * Common documented fields we may record (never email / full paths / raw secrets).
 */
function commonMeta(payload) {
  const roots = Array.isArray(payload.workspace_roots)
    ? payload.workspace_roots.map((r) => pathBasename(r)).filter(Boolean).join(',')
    : undefined;
  return sanitizeAiMetadata({
    hook_event_name: payload.hook_event_name || undefined,
    generation_id: payload.generation_id || undefined,
    model: payload.model || undefined,
    model_id: payload.model_id || undefined,
    cursor_version: payload.cursor_version || undefined,
    workspace_root_basenames: roots,
    // intentionally omit user_email and transcript_path
  });
}

/**
 * Ingest one Cursor hook payload. Does not touch app_sessions / focus duration.
 * @returns {{ accepted: boolean, reason?: string, duplicate?: boolean, sessionId?: string, hookEventName?: string }}
 */
export async function ingestCursorHook(db, settings, payload = {}, { nowMs = Date.now() } = {}) {
  const gate = canAcceptAiEvidence(settings, AI_CHANNELS.CURSOR);
  if (!gate.ok) {
    return { accepted: false, reason: gate.reason, duplicate: false };
  }

  if (!payload || typeof payload !== 'object') {
    return { accepted: false, reason: 'invalid_payload', duplicate: false };
  }

  const hookEventName = payload.hook_event_name || payload.hookEventName || null;
  if (!hookEventName) {
    return { accepted: false, reason: 'missing_hook_event_name', duplicate: false };
  }
  if (!CAPTURED_HOOK_EVENTS.has(hookEventName)) {
    return { accepted: false, reason: 'unsupported_hook', hookEventName, duplicate: false };
  }

  const conversationId = payload.conversation_id || payload.session_id || null;
  const dedupeKey = buildDedupeKey(payload);
  const pacaTaskId = await activePacaTaskId(db);
  const occurredAt = nowIso(nowMs);

  const run = db.transaction(async () => {
    const session = await ensureCursorSession(db, {
      conversationId,
      pacaTaskId,
      startedAt: occurredAt,
      metadata: commonMeta(payload),
      title: null,
    });

    if (!(await tryClaimDedupe(db, dedupeKey, hookEventName, conversationId, session.id))) {
      return { accepted: false, reason: 'duplicate', duplicate: true, sessionId: session.id, hookEventName };
    }

    const baseMeta = {
      ...commonMeta(payload),
      paca_task_id: pacaTaskId || undefined,
    };

    switch (hookEventName) {
      case 'sessionStart': {
        const meta = sanitizeAiMetadata({
          ...baseMeta,
          is_background_agent: payload.is_background_agent,
          composer_mode: payload.composer_mode,
        });
        await db.prepare('UPDATE ai_sessions SET metadata_json = ? WHERE id = ?').run(
          JSON.stringify(meta),
          session.id
        );
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'session_start',
          toolName: null,
          summary: payload.composer_mode ? `composer_mode=${payload.composer_mode}` : 'session_start',
          occurredAt,
          metadata: meta,
        });
        break;
      }
      case 'sessionEnd': {
        await db.prepare('UPDATE ai_sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(
          occurredAt,
          session.id
        );
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'session_end',
          summary: redactAiText(
            [payload.reason, payload.final_status, payload.error_message]
              .filter(Boolean)
              .join(' | ')
          ),
          occurredAt,
          metadata: {
            ...baseMeta,
            reason: payload.reason,
            // duration_ms is session wall clock from Cursor — evidence only, not focus time
            hook_duration_ms: Number.isFinite(payload.duration_ms) ? payload.duration_ms : undefined,
            is_background_agent: payload.is_background_agent,
            final_status: payload.final_status,
          },
        });
        break;
      }
      case 'beforeSubmitPrompt': {
        // Store basename strings only (metadata sanitizers drop nested arrays/objects)
        const attachmentBasenames = Array.isArray(payload.attachments)
          ? payload.attachments.map((a) => pathBasename(a?.file_path)).filter(Boolean).join(',')
          : undefined;
        const attachmentTypes = Array.isArray(payload.attachments)
          ? payload.attachments.map((a) => a?.type).filter(Boolean).join(',')
          : undefined;
        await insertMessage(db, {
          sessionId: session.id,
          role: 'user',
          content: payload.prompt ?? '',
          externalMessageId: payload.generation_id
            ? `prompt:${payload.generation_id}`
            : null,
          occurredAt,
          metadata: {
            ...baseMeta,
            attachment_basenames: attachmentBasenames,
            attachment_types: attachmentTypes,
          },
        });
        break;
      }
      case 'afterAgentResponse': {
        await insertMessage(db, {
          sessionId: session.id,
          role: 'assistant',
          content: payload.text ?? '',
          externalMessageId: payload.generation_id
            ? `response:${payload.generation_id}:${sha256(payload.text || '').slice(0, 12)}`
            : null,
          occurredAt,
          metadata: baseMeta,
        });
        break;
      }
      case 'afterAgentThought': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'agent_thought',
          summary: payload.text != null ? String(payload.text).slice(0, MAX_SUMMARY) : null,
          occurredAt,
          metadata: {
            ...baseMeta,
            hook_duration_ms: Number.isFinite(payload.duration_ms) ? payload.duration_ms : undefined,
          },
        });
        break;
      }
      case 'postToolUse': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'tool_use',
          toolName: payload.tool_name || null,
          summary: redactAiText(
            typeof payload.tool_input === 'string'
              ? payload.tool_input
              : JSON.stringify(payload.tool_input || {})
          ).slice(0, MAX_SUMMARY),
          occurredAt,
          metadata: {
            ...baseMeta,
            tool_use_id: payload.tool_use_id,
            cwd_basename: pathBasename(payload.cwd),
            hook_duration_ms: Number.isFinite(payload.duration) ? payload.duration : undefined,
            // tool_output can be large / sensitive — store truncated redacted only
            tool_output_redacted: payload.tool_output != null
              ? redactAiText(String(payload.tool_output)).slice(0, MAX_OUTPUT)
              : undefined,
          },
        });
        break;
      }
      case 'postToolUseFailure': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'tool_failure',
          toolName: payload.tool_name || null,
          summary: redactAiText(payload.error_message || ''),
          occurredAt,
          metadata: {
            ...baseMeta,
            tool_use_id: payload.tool_use_id,
            failure_type: payload.failure_type,
            is_interrupt: payload.is_interrupt,
            hook_duration_ms: Number.isFinite(payload.duration) ? payload.duration : undefined,
            cwd_basename: pathBasename(payload.cwd),
          },
        });
        break;
      }
      case 'afterShellExecution': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'shell',
          toolName: 'Shell',
          summary: redactAiText(payload.command || ''),
          occurredAt,
          metadata: {
            ...baseMeta,
            sandbox: payload.sandbox,
            hook_duration_ms: Number.isFinite(payload.duration) ? payload.duration : undefined,
            output_redacted: payload.output != null
              ? redactAiText(String(payload.output)).slice(0, MAX_OUTPUT)
              : undefined,
          },
        });
        break;
      }
      case 'afterFileEdit': {
        // Never store edit old_string/new_string (may contain secrets / full file chunks)
        const editCount = Array.isArray(payload.edits) ? payload.edits.length : 0;
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'file_edit',
          toolName: 'Write',
          summary: `edits=${editCount}`,
          pathBasename: pathBasename(payload.file_path),
          occurredAt,
          metadata: {
            ...baseMeta,
            edit_count: editCount,
          },
        });
        break;
      }
      case 'afterTabFileEdit': {
        // Tab inline edits — basename + edit count only (no diff contents)
        const tabEditCount = Array.isArray(payload.edits) ? payload.edits.length : 0;
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'tab_file_edit',
          toolName: 'TabWrite',
          summary: `edits=${tabEditCount}`,
          pathBasename: pathBasename(payload.file_path),
          occurredAt,
          metadata: {
            ...baseMeta,
            edit_count: tabEditCount,
          },
        });
        break;
      }
      case 'afterMCPExecution': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: payload.error_message ? 'mcp_failure' : 'mcp_use',
          toolName: payload.tool_name || payload.mcp_tool_name || 'MCP',
          summary: redactAiText(
            payload.error_message
              || (typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result || {}))
          ).slice(0, MAX_SUMMARY),
          occurredAt,
          metadata: {
            ...baseMeta,
            tool_use_id: payload.tool_use_id,
            hook_duration_ms: Number.isFinite(payload.duration) ? payload.duration : undefined,
          },
        });
        break;
      }
      case 'preCompact': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'pre_compact',
          toolName: null,
          summary: payload.trigger ? `trigger=${payload.trigger}` : 'pre_compact',
          occurredAt,
          metadata: {
            ...baseMeta,
            trigger: payload.trigger,
            context_usage_percent: payload.context_usage_percent,
          },
        });
        break;
      }
      case 'stop': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'stop',
          summary: payload.status ? String(payload.status) : 'stop',
          occurredAt,
          metadata: {
            ...baseMeta,
            status: payload.status,
            loop_count: payload.loop_count,
          },
        });
        break;
      }
      case 'subagentStart': {
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'subagent_start',
          toolName: payload.subagent_type || 'Task',
          summary: redactAiText(payload.task || ''),
          occurredAt,
          metadata: {
            ...baseMeta,
            subagent_id: payload.subagent_id,
            subagent_type: payload.subagent_type,
            parent_conversation_id: payload.parent_conversation_id,
            git_branch: payload.git_branch,
          },
        });
        break;
      }
      case 'subagentStop': {
        const files = Array.isArray(payload.modified_files)
          ? payload.modified_files.map((f) => pathBasename(f)).filter(Boolean).join(',')
          : undefined;
        await insertToolEvent(db, {
          sessionId: session.id,
          eventType: 'subagent_stop',
          toolName: payload.subagent_type || 'Task',
          summary: redactAiText(payload.summary || payload.description || payload.task || ''),
          occurredAt,
          metadata: {
            ...baseMeta,
            status: payload.status,
            hook_duration_ms: Number.isFinite(payload.duration_ms) ? payload.duration_ms : undefined,
            message_count: payload.message_count,
            tool_call_count: payload.tool_call_count,
            modified_file_basenames: files,
          },
        });
        break;
      }
      default:
        return { accepted: false, reason: 'unsupported_hook', hookEventName, duplicate: false };
    }

    return {
      accepted: true,
      reason: null,
      duplicate: false,
      sessionId: session.id,
      hookEventName,
      pacaTaskId: pacaTaskId || null,
    };
  });

  return run();
}
