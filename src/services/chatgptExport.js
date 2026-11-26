/**
 * Phase C — Official ChatGPT data-export importer (local-only).
 * Parses conversations.json / sharded conversations-*.json from a ZIP.
 * Reconstructs the active branch via current_node→parent (not timestamp sort).
 * Stores historical evidence in ai_* tables; never touches app-focus duration.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  AI_CHANNELS,
  canAcceptAiEvidence,
  redactAiText,
  sanitizeAiMetadata,
} from './aiCapture.js';
import { getLocalContext } from '../db/pg/database.js';

export const MAX_ZIP_BYTES = 512 * 1024 * 1024; // 512 MiB
export const MAX_MESSAGE_CHARS = 50_000;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/** Unix seconds (float or int) → ISO, or null. */
export function unixToIso(ts) {
  if (ts == null || ts === '') return null;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Heuristic: ms vs seconds
  const ms = n > 1e12 ? n : n * 1000;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

/**
 * Extract plain text from ChatGPT message content object.
 * Supports text / multimodal_text parts; ignores binary asset pointers.
 */
export function extractMessageText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (typeof content !== 'object') return String(content);
  const parts = [];
  if (typeof content.text === 'string') parts.push(content.text);
  if (typeof content.result === 'string') parts.push(content.result);
  if (Array.isArray(content.parts)) {
    for (const p of content.parts) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object') {
        if (typeof p.text === 'string') parts.push(p.text);
        else if (typeof p === 'string') parts.push(p);
      }
    }
  }
  return parts.join('\n').trim();
}

/**
 * Walk current_node → parent to get the active branch leaf→root, then reverse.
 * Does not use timestamps.
 */
export function walkCurrentBranchIds(mapping, currentNodeId) {
  const ids = [];
  const seen = new Set();
  let nodeId = currentNodeId || null;
  while (nodeId && mapping && mapping[nodeId] && !seen.has(nodeId)) {
    seen.add(nodeId);
    ids.push(nodeId);
    nodeId = mapping[nodeId].parent ?? null;
  }
  return ids.reverse();
}

function shouldKeepMessage(message) {
  if (!message || typeof message !== 'object') return false;
  const role = message.author?.role || message.role || '';
  if (!role) return false;
  const meta = message.metadata || {};
  if (role === 'system' && !meta.is_user_system_message) {
    const text = extractMessageText(message.content);
    if (!text || text.length < 8) return false;
  }
  // Skip invisible tool routing noise when recipient is not all (optional)
  if (message.recipient && message.recipient !== 'all' && role === 'assistant') {
    const text = extractMessageText(message.content);
    if (!text) return false;
  }
  return true;
}

/**
 * Normalize one conversation object into session + messages.
 * Stores every keepable node in the mapping; marks those on the current branch.
 */
export function parseConversationObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'not_an_object' };
  }
  const mapping = raw.mapping;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    return { ok: false, reason: 'missing_mapping' };
  }

  const conversationId = String(raw.id || raw.conversation_id || '').trim();
  if (!conversationId) {
    return { ok: false, reason: 'missing_conversation_id' };
  }

  const currentNode = raw.current_node || null;
  const branchIds = walkCurrentBranchIds(mapping, currentNode);
  const onBranch = new Set(branchIds);

  const title = raw.title != null ? String(raw.title).slice(0, 500) : null;
  const startedAt = unixToIso(raw.create_time) || nowIso();
  const endedAt = unixToIso(raw.update_time);

  const messages = [];
  // Prefer current-branch order first, then remaining nodes (stable by node id)
  const orderedNodeIds = [
    ...branchIds,
    ...Object.keys(mapping).filter((id) => !onBranch.has(id)).sort(),
  ];

  for (const nodeId of orderedNodeIds) {
    const node = mapping[nodeId];
    if (!node) continue;
    const message = node.message;
    if (!shouldKeepMessage(message)) continue;
    const text = extractMessageText(message.content);
    const role = String(message.author?.role || 'unknown').slice(0, 32);
    const externalMessageId = String(message.id || nodeId);
    messages.push({
      externalMessageId,
      nodeId: String(nodeId),
      parentNodeId: node.parent != null ? String(node.parent) : null,
      role,
      content: text,
      occurredAt: unixToIso(message.create_time) || startedAt,
      onCurrentBranch: onBranch.has(nodeId),
      childrenCount: Array.isArray(node.children) ? node.children.length : 0,
      status: message.status || null,
      weight: message.weight,
    });
  }

  return {
    ok: true,
    conversationId,
    title,
    startedAt,
    endedAt,
    currentNode: currentNode ? String(currentNode) : null,
    messages,
    branchLength: branchIds.length,
    mappingNodeCount: Object.keys(mapping).length,
  };
}

/** Load conversations array from a parsed JSON value. */
export function conversationsFromJsonValue(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    if (Array.isArray(value.conversations)) return value.conversations;
    // Single conversation object with mapping
    if (value.mapping) return [value];
  }
  return null;
}

export function isConversationJsonFilename(name) {
  const base = path.basename(name);
  return (
    /^conversations(-\d+)?\.json$/i.test(base)
    || /^chat\.json$/i.test(base)
  );
}

/** Recursively find conversation JSON files under a directory. */
export function findConversationJsonFiles(rootDir) {
  const out = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && isConversationJsonFilename(ent.name)) out.push(full);
    }
  }
  walk(rootDir);
  return out.sort();
}

/**
 * Extract a ZIP buffer to a temp directory using macOS/Linux `unzip`.
 * Caller must cleanup with cleanupTempDir.
 */
export function extractZipBuffer(zipBuffer, { unzipBin = 'unzip' } = {}) {
  if (!Buffer.isBuffer(zipBuffer) && !(zipBuffer instanceof Uint8Array)) {
    const err = new Error('zip_buffer_required');
    err.code = 'zip_buffer_required';
    throw err;
  }
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    const err = new Error('invalid_zip');
    err.code = 'invalid_zip';
    throw err;
  }
  if (buf.length > MAX_ZIP_BYTES) {
    const err = new Error('payload_too_large');
    err.code = 'payload_too_large';
    throw err;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-chatgpt-'));
  const zipPath = path.join(dir, 'export.zip');
  fs.writeFileSync(zipPath, buf);
  try {
    execFileSync(unzipBin, ['-q', '-o', zipPath, '-d', dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  } catch (cause) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    const err = new Error('invalid_zip');
    err.code = 'invalid_zip';
    err.cause = cause;
    throw err;
  }
  return dir;
}

export function cleanupTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function findSession(db, conversationId) {
  const { employeeId } = getLocalContext();
  return db.prepare(`
    SELECT * FROM ai_sessions
    WHERE employee_id = ? AND channel = ? AND external_conversation_id = ?
    ORDER BY created_at ASC
    LIMIT 1
  `).get(employeeId, AI_CHANNELS.CHATGPT_EXPORT, conversationId);
}

async function ensureSession(db, parsed, pacaTaskId) {
  const existing = await findSession(db, parsed.conversationId);
  const meta = sanitizeAiMetadata({
    import_source: 'chatgpt_export',
    current_node: parsed.currentNode,
    branch_length: parsed.branchLength,
    mapping_node_count: parsed.mappingNodeCount,
    historical: true,
  });
  if (existing) {
    // Update title / ended_at lightly; only set paca when explicitly provided and previously null
    const title = parsed.title || existing.title;
    const endedAt = parsed.endedAt || existing.ended_at;
    let paca = existing.paca_task_id;
    if (pacaTaskId && !paca) paca = pacaTaskId;
    await db.prepare(`
      UPDATE ai_sessions
      SET title = ?, ended_at = ?, paca_task_id = ?, metadata_json = ?
      WHERE id = ?
    `).run(title, endedAt, paca, JSON.stringify(meta), existing.id);
    return { sessionId: existing.id, created: false };
  }
  const { employeeId } = getLocalContext();
  const id = newId('ais');
  const createdAt = nowIso();
  await db.prepare(`
    INSERT INTO ai_sessions (
      id, employee_id, provider, source, channel, external_conversation_id, title,
      started_at, ended_at, paca_task_id, metadata_json, created_at
    ) VALUES (?, ?, 'chatgpt', 'export', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    employeeId,
    AI_CHANNELS.CHATGPT_EXPORT,
    parsed.conversationId,
    parsed.title,
    parsed.startedAt,
    parsed.endedAt,
    pacaTaskId || null,
    JSON.stringify(meta),
    createdAt
  );
  return { sessionId: id, created: true };
}

async function messageExists(db, sessionId, externalMessageId) {
  return !!(await db.prepare(`
    SELECT 1 AS ok FROM ai_messages
    WHERE session_id = ? AND external_message_id = ?
    LIMIT 1
  `).get(sessionId, externalMessageId));
}

async function insertMessage(db, sessionId, msg) {
  const redacted = redactAiText(msg.content || '');
  const id = newId('aim');
  const meta = sanitizeAiMetadata({
    node_id: msg.nodeId,
    parent_node_id: msg.parentNodeId,
    on_current_branch: msg.onCurrentBranch ? 1 : 0,
    children_count: msg.childrenCount,
    status: msg.status,
    historical: true,
  });
  await db.prepare(`
    INSERT INTO ai_messages (
      id, session_id, role, external_message_id, content_redacted,
      content_length, content_hash, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sessionId,
    msg.role,
    msg.externalMessageId,
    redacted,
    redacted ? Math.min(redacted.length, MAX_MESSAGE_CHARS) : 0,
    sha256(redacted),
    msg.occurredAt || nowIso(),
    JSON.stringify(meta),
    nowIso()
  );
  return id;
}

/**
 * Import an array of raw conversation objects (already parsed JSON).
 * Idempotent on conversation id + message id. Single DB transaction.
 */
export async function importChatgptConversations(db, settings, conversations, {
  pacaTaskId = null,
  filename = null,
} = {}) {
  const gate = canAcceptAiEvidence(settings, AI_CHANNELS.CHATGPT_EXPORT);
  if (!gate.ok) {
    return {
      ok: false,
      imported: false,
      reason: gate.reason,
      explanation:
        gate.reason === 'paused'
          ? 'AI capture is paused. Resume AI capture before importing a ChatGPT export.'
          : 'ChatGPT historical export import consent is disabled. Enable it in Privacy controls, then try again.',
    };
  }

  if (!Array.isArray(conversations)) {
    return { ok: false, imported: false, reason: 'invalid_conversations', explanation: 'Expected an array of conversations.' };
  }

  const explicitPaca = pacaTaskId && String(pacaTaskId).trim() ? String(pacaTaskId).trim() : null;
  const runId = newId('imp');
  const { employeeId } = getLocalContext();

  const summary = {
    conversationsSeen: 0,
    conversationsCreated: 0,
    conversationsExisting: 0,
    conversationsSkipped: 0,
    messagesInserted: 0,
    messagesSkipped: 0,
    conversationErrors: [],
  };

  try {
    const run = db.transaction(async () => {
      await db.prepare(`
        INSERT INTO ai_import_runs (
          id, employee_id, source, filename, status, conversations_seen, messages_inserted,
          messages_skipped, error_summary, paca_task_id, created_at
        ) VALUES (?, ?, 'chatgpt_export', ?, 'running', 0, 0, 0, NULL, ?, ?)
      `).run(runId, employeeId, filename || null, explicitPaca, nowIso());

      for (const raw of conversations) {
        summary.conversationsSeen += 1;
        let parsed;
        try {
          parsed = parseConversationObject(raw);
        } catch (err) {
          summary.conversationsSkipped += 1;
          summary.conversationErrors.push({
            reason: 'parse_throw',
            detail: String(err?.message || err).slice(0, 200),
          });
          continue;
        }
        if (!parsed.ok) {
          summary.conversationsSkipped += 1;
          summary.conversationErrors.push({
            reason: parsed.reason,
            id: raw?.id || raw?.conversation_id || null,
          });
          continue;
        }

        const { sessionId, created } = await ensureSession(db, parsed, explicitPaca);
        if (created) summary.conversationsCreated += 1;
        else summary.conversationsExisting += 1;

        for (const msg of parsed.messages) {
          if (await messageExists(db, sessionId, msg.externalMessageId)) {
            summary.messagesSkipped += 1;
            continue;
          }
          await insertMessage(db, sessionId, msg);
          summary.messagesInserted += 1;
        }
      }

      const errSummary = summary.conversationErrors.length
        ? JSON.stringify(summary.conversationErrors.slice(0, 50))
        : null;
      await db.prepare(`
        UPDATE ai_import_runs
        SET status = ?, conversations_seen = ?, messages_inserted = ?,
            messages_skipped = ?, error_summary = ?
        WHERE id = ?
      `).run(
        'completed',
        summary.conversationsSeen,
        summary.messagesInserted,
        summary.messagesSkipped,
        errSummary,
        runId
      );
    });
    await run();
  } catch (err) {
    return {
      ok: false,
      imported: false,
      reason: 'import_failed',
      explanation: 'Import rolled back due to a database error.',
      detail: String(err?.message || err).slice(0, 300),
      runId,
    };
  }

  return {
    ok: true,
    imported: true,
    reason: null,
    runId,
    filename: filename || null,
    pacaTaskId: explicitPaca,
    ...summary,
    conversationErrors: summary.conversationErrors.slice(0, 20),
  };
}

/**
 * Import from an official export ZIP buffer.
 */
export async function importChatgptExportZip(db, settings, zipBuffer, opts = {}) {
  const gate = canAcceptAiEvidence(settings, AI_CHANNELS.CHATGPT_EXPORT);
  if (!gate.ok) {
    return {
      ok: false,
      imported: false,
      reason: gate.reason,
      explanation:
        gate.reason === 'paused'
          ? 'AI capture is paused. Resume AI capture before importing a ChatGPT export.'
          : 'ChatGPT historical export import consent is disabled. Enable it in Privacy controls, then try again.',
    };
  }

  let tempDir;
  try {
    tempDir = extractZipBuffer(zipBuffer);
  } catch (err) {
    return {
      ok: false,
      imported: false,
      reason: err.code || 'invalid_zip',
      explanation:
        err.code === 'payload_too_large'
          ? 'ZIP is larger than the allowed import limit.'
          : 'Could not read the ZIP file. Use the official ChatGPT data export ZIP.',
    };
  }

  try {
    const files = findConversationJsonFiles(tempDir);
    if (!files.length) {
      return {
        ok: false,
        imported: false,
        reason: 'no_conversations_json',
        explanation: 'ZIP did not contain conversations.json or conversations-*.json.',
      };
    }

    const all = [];
    const fileErrors = [];
    for (const file of files) {
      let rawText;
      try {
        rawText = fs.readFileSync(file, 'utf8');
      } catch (err) {
        fileErrors.push({ file: path.basename(file), reason: 'read_failed' });
        continue;
      }
      let value;
      try {
        value = JSON.parse(rawText);
      } catch {
        fileErrors.push({ file: path.basename(file), reason: 'malformed_json' });
        continue;
      }
      const list = conversationsFromJsonValue(value);
      if (!list) {
        fileErrors.push({ file: path.basename(file), reason: 'unexpected_json_shape' });
        continue;
      }
      all.push(...list);
    }

    if (!all.length) {
      return {
        ok: false,
        imported: false,
        reason: 'no_conversations',
        explanation: 'No conversation objects could be parsed from the export JSON.',
        fileErrors,
      };
    }

    const result = await importChatgptConversations(db, settings, all, {
      pacaTaskId: opts.pacaTaskId,
      filename: opts.filename || null,
    });
    return { ...result, filesRead: files.map((f) => path.basename(f)), fileErrors };
  } finally {
    cleanupTempDir(tempDir);
  }
}
