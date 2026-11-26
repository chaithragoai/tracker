/**
 * Phase A — AI activity capture policy, redaction, and gated evidence storage.
 * Cursor Hooks ingest lives in cursorHooks.js and must call canAcceptAiEvidence first.
 * ChatGPT export import lives in chatgptExport.js. Live ChatGPT capture is not implemented yet.
 */
import crypto from 'node:crypto';
import { sanitizeMetadata } from '../../../extension/lib/privacy.js';
import { sanitizeCardMetadata } from './workCards.js';
import { redactSecrets } from './pacaClient.js';
import { loadSettings } from './settings.js';
import { getLocalContext } from '../db/pg/database.js';

export const AI_CHANNELS = Object.freeze({
  CURSOR: 'cursor',
  CHATGPT_LIVE: 'chatgpt_live',
  CHATGPT_EXPORT: 'chatgpt_export',
  PR_PILOT: 'pr_pilot',
});

const CHANNEL_CONSENT_KEY = {
  [AI_CHANNELS.CURSOR]: 'cursorCaptureConsent',
  [AI_CHANNELS.CHATGPT_LIVE]: 'chatgptLiveCaptureConsent',
  [AI_CHANNELS.CHATGPT_EXPORT]: 'chatgptExportImportConsent',
  [AI_CHANNELS.PR_PILOT]: 'prPilotCaptureConsent',
};

const SECRET_TEXT_RE =
  /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|api[_-]?key\s*[:=]\s*\S+)/gi;

/**
 * Snapshot of consent + pause for dashboard and future collectors.
 */
export function getAiCapturePolicy(settings = loadSettings()) {
  const pauseAiCapture = !!settings.pauseAiCapture;
  const cursorCaptureConsent = !!settings.cursorCaptureConsent;
  const chatgptLiveCaptureConsent = !!settings.chatgptLiveCaptureConsent;
  const chatgptExportImportConsent = !!settings.chatgptExportImportConsent;
  const prPilotCaptureConsent = !!settings.prPilotCaptureConsent;
  return {
    pauseAiCapture,
    cursorCaptureConsent,
    chatgptLiveCaptureConsent,
    chatgptExportImportConsent,
    prPilotCaptureConsent,
    allowCursor: !pauseAiCapture && cursorCaptureConsent,
    allowChatgptLive: !pauseAiCapture && chatgptLiveCaptureConsent,
    allowChatgptExport: !pauseAiCapture && chatgptExportImportConsent,
    allowPrPilot: !pauseAiCapture && prPilotCaptureConsent,
  };
}

/**
 * Gate for collecting/storing AI conversation content for a channel.
 * @returns {{ ok: true } | { ok: false, reason: 'paused' | 'consent_disabled' | 'unknown_channel' }}
 */
export function canAcceptAiEvidence(settings, channel) {
  const policy = getAiCapturePolicy(settings);
  if (policy.pauseAiCapture) return { ok: false, reason: 'paused' };
  const key = CHANNEL_CONSENT_KEY[channel];
  if (!key) return { ok: false, reason: 'unknown_channel' };
  if (!settings[key]) return { ok: false, reason: 'consent_disabled' };
  return { ok: true };
}

/** Redact passwords, API keys, tokens from free-form AI text before storage. */
export function redactAiText(text, extraSecrets = []) {
  if (text == null) return null;
  let out = String(text);
  out = redactSecrets(out);
  for (const s of extraSecrets) {
    if (s) out = redactSecrets(out, String(s));
  }
  out = out.replace(SECRET_TEXT_RE, '[REDACTED]');
  out = out.replace(
    /(?:password|passwd|cookie|authorization)\s*[:=]\s*\S+/gi,
    (m) => m.replace(/\S+$/, '[REDACTED]')
  );
  if (out.length > 50_000) out = `${out.slice(0, 50_000)}…`;
  return out;
}

/**
 * Sanitize metadata using card helper (recursive secret keys) then extension
 * sanitizeMetadata on each object’s scalar fields (blocked keys + truncation).
 */
export function sanitizeAiMetadata(meta) {
  return sanitizeAiMetadataDeep(sanitizeCardMetadata(meta));
}

function sanitizeAiMetadataDeep(obj) {
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const scalars = {};
  const nested = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) nested[k] = v;
    else scalars[k] = v;
  }
  const out = { ...sanitizeMetadata(scalars) };
  for (const [k, v] of Object.entries(nested)) {
    out[k] = sanitizeAiMetadataDeep(v);
  }
  return out;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function contentHash(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * Gated insert of one AI session + optional messages/tool events.
 * When consent is off or capture is paused, returns rejected and writes nothing.
 */
export async function storeAiEvidence(db, settings, payload = {}) {
  const channel = payload.channel || payload.source_channel;
  const gate = canAcceptAiEvidence(settings, channel);
  if (!gate.ok) {
    return { stored: false, reason: gate.reason, sessionId: null };
  }

  const provider =
    channel === AI_CHANNELS.CURSOR
      ? 'cursor'
      : channel === AI_CHANNELS.CHATGPT_LIVE || channel === AI_CHANNELS.CHATGPT_EXPORT
        ? 'chatgpt'
        : channel === AI_CHANNELS.PR_PILOT
          ? 'pr_pilot'
          : String(payload.provider || 'unknown');

  const source =
    payload.source ||
    (channel === AI_CHANNELS.CURSOR
      ? 'hook'
      : channel === AI_CHANNELS.CHATGPT_EXPORT
        ? 'export'
        : channel === AI_CHANNELS.PR_PILOT
          ? 'live_api'
          : 'live_dom');

  const { employeeId } = getLocalContext();
  const sessionId = payload.sessionId || newId('ais');
  const now = new Date().toISOString();
  const title = payload.title != null ? String(payload.title).slice(0, 500) : null;
  const startedAt = payload.startedAt || now;
  const endedAt = payload.endedAt || null;
  const metaJson = JSON.stringify(sanitizeAiMetadata(payload.metadata || {}));

  const insertSession = db.prepare(`
    INSERT INTO ai_sessions (
      id, employee_id, provider, source, channel, external_conversation_id, title,
      started_at, ended_at, paca_task_id, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMessage = db.prepare(`
    INSERT INTO ai_messages (
      id, session_id, role, external_message_id, content_redacted,
      content_length, content_hash, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertTool = db.prepare(`
    INSERT INTO ai_tool_events (
      id, session_id, event_type, tool_name, summary, exit_code,
      path_basename, occurred_at, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const run = db.transaction(async () => {
    await insertSession.run(
      sessionId,
      employeeId,
      provider,
      source,
      channel,
      payload.externalConversationId || null,
      title,
      startedAt,
      endedAt,
      payload.pacaTaskId || null,
      metaJson,
      now
    );

    let messageCount = 0;
    for (const msg of payload.messages || []) {
      const redacted = redactAiText(msg.content ?? msg.text ?? '');
      const role = String(msg.role || 'unknown').slice(0, 32);
      await insertMessage.run(
        msg.id || newId('aim'),
        sessionId,
        role,
        msg.externalMessageId || null,
        redacted,
        redacted ? redacted.length : 0,
        contentHash(redacted),
        msg.occurredAt || now,
        JSON.stringify(sanitizeAiMetadata(msg.metadata || {})),
        now
      );
      messageCount += 1;
    }

    let toolCount = 0;
    for (const ev of payload.toolEvents || []) {
      const summary =
        ev.summary != null ? redactAiText(String(ev.summary)).slice(0, 2000) : null;
      await insertTool.run(
        ev.id || newId('ait'),
        sessionId,
        String(ev.eventType || ev.type || 'tool').slice(0, 64),
        ev.toolName ? String(ev.toolName).slice(0, 128) : null,
        summary,
        Number.isFinite(ev.exitCode) ? ev.exitCode : null,
        ev.pathBasename ? String(ev.pathBasename).slice(0, 256) : null,
        ev.occurredAt || now,
        JSON.stringify(sanitizeAiMetadata(ev.metadata || {})),
        now
      );
      toolCount += 1;
    }

    return { messageCount, toolCount };
  });
  const counts = await run();

  return {
    stored: true,
    reason: null,
    sessionId,
    messageCount: counts.messageCount,
    toolCount: counts.toolCount,
  };
}

export function getAiCaptureStatus(settings = loadSettings()) {
  const policy = getAiCapturePolicy(settings);
  return {
    ...policy,
    collectorsImplemented: {
      cursorHooks: true,
      chatgptLive: true,
      chatgptExport: false,
      prPilotLive: true,
    },
    note: 'Cursor Hooks, live ChatGPT, and live PR Pilot (prpilot.goai.solutions) require consent and pause off. AI evidence never adds focus duration. Historical ZIP import UI is removed.',
  };
}
