/**
 * Host-visible Chrome extension heartbeat diagnostic log (Step 25).
 * Written by the server when the extension reports attempt results.
 * Never stores credentials, tokens, or browsing content.
 */

import fs from 'node:fs';
import path from 'node:path';
import { supportDir } from '../config.js';
import { formatIstTimestamp } from './captureHealth.js';

export const HEARTBEAT_LOG_FILENAME = 'chrome-extension-heartbeat.log';
const MAX_BYTES = 512 * 1024;

export function heartbeatLogPath() {
  return process.env.TRACKER_CHROME_HEARTBEAT_LOG
    || path.join(supportDir(), HEARTBEAT_LOG_FILENAME);
}

function safeReason(reason, status = 0) {
  const s = String(reason || '').slice(0, 120);
  if (status === 401) return 'http_401';
  if (status === 403) return 'http_403';
  return s
    .replace(/Device\s+\S+\s+\S+/gi, 'Device <redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    || (status ? `http_${status}` : 'unknown');
}

export function appendExtensionHeartbeatLog({
  ok,
  status = null,
  reason = null,
  at = null,
  deviceId = null,
} = {}) {
  const ts = at || new Date().toISOString();
  const line = [
    ts,
    ok ? 'ok' : 'fail',
    status != null ? `status=${status}` : null,
    reason ? `reason=${safeReason(reason, Number(status) || 0)}` : null,
    deviceId ? `device=${String(deviceId).slice(0, 8)}…` : null,
  ].filter(Boolean).join(' ') + '\n';

  const file = heartbeatLogPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line, 'utf8');
    const st = fs.statSync(file);
    if (st.size > MAX_BYTES) {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.slice(-Math.floor(MAX_BYTES / 2)), 'utf8');
    }
  } catch {
    // Observability must never break ingest.
  }
}

/**
 * Parse the host log for last success / failure (safe tokens only).
 */
export function parseExtensionHeartbeatLog(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  let lastSuccess = null;
  let lastFailure = null;
  for (const line of lines) {
    const m = line.match(/^(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(ok|fail)\b(.*)$/);
    if (!m) continue;
    const at = m[1];
    const ok = m[2] === 'ok';
    const rest = m[3] || '';
    const statusM = rest.match(/status=(\d+)/);
    const reasonM = rest.match(/reason=([^\s]+)/);
    const entry = {
      at,
      atIst: formatIstTimestamp(at),
      ok,
      status: statusM ? Number(statusM[1]) : null,
      reason: reasonM ? reasonM[1] : null,
    };
    if (ok) lastSuccess = entry;
    else lastFailure = entry;
  }
  return { lastSuccess, lastFailure, lineCount: lines.length };
}

export function readExtensionHeartbeatLog() {
  const file = heartbeatLogPath();
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { ok: true, path: file, ...parseExtensionHeartbeatLog(text) };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, path: file, lastSuccess: null, lastFailure: null, lineCount: 0, missing: true };
    }
    return {
      ok: false,
      path: file,
      lastSuccess: null,
      lastFailure: null,
      lineCount: 0,
      error: err?.code || 'read_error',
    };
  }
}
