/**
 * DAM Capture Health Monitor (Phase 3 Step 23).
 * Observability only — does not change capture, idle, classification, or PACA.
 *
 * Status vocabulary: healthy | stale | disconnected | not_installed |
 * no_activity_observed | unknown
 *
 * Never mark healthy solely because a config file exists.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLocalContext } from '../db/pg/database.js';
import { getPostgresHealth } from '../db/pg/index.js';
import { REPORT_TIMEZONE, formatLocalDate } from './reportTimezone.js';
import { getStatusThresholds } from './manager.js';
import { readExtensionHeartbeatLog } from './extensionHeartbeatLog.js';

export const CAPTURE_HEALTH_STATUSES = Object.freeze([
  'healthy',
  'stale',
  'disconnected',
  'not_installed',
  'no_activity_observed',
  'unknown',
]);

/** Fresh successful Cursor hook ingest (hours). Quiet after this → no_activity_observed. */
export const HOOKS_FRESH_MS = Number(process.env.TRACKER_HOOKS_FRESH_MS) || 6 * 60 * 60 * 1000;
/** Extension last-seen: connected. */
export const EXT_CONNECTED_MS = 3 * 60 * 1000;
/** Extension last-seen: stale before disconnected. */
export const EXT_STALE_MS = 15 * 60 * 1000;
/** Recent hook delivery failure window. */
export const HOOKS_FAIL_RECENT_MS = 15 * 60 * 1000;
/** Server ingestion considered recent. */
export const INGEST_FRESH_MS = 15 * 60 * 1000;

export function ageSeconds(isoOrMs, nowMs = Date.now()) {
  if (isoOrMs == null || isoOrMs === '') return null;
  const t = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (nowMs - t) / 1000);
}

/** Format instant for UI as Asia/Kolkata civil + time. */
export function formatIstTimestamp(isoOrMs) {
  if (isoOrMs == null || isoOrMs === '') return null;
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const date = formatLocalDate(ms);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: REPORT_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
  return `${date} ${time} IST`;
}

function homeCursorPaths() {
  const home = process.env.TRACKER_HOST_HOME || os.homedir();
  return {
    hooksJson: process.env.TRACKER_CURSOR_HOOKS_JSON
      || path.join(home, '.cursor', 'hooks.json'),
    hooksDir: process.env.TRACKER_CURSOR_HOOKS_DIR
      || path.join(home, '.cursor', 'hooks'),
    hooksLog: process.env.TRACKER_CURSOR_HOOKS_LOG
      || path.join(home, 'Library/Application Support/MacActivityTracker/cursor-hooks.log'),
  };
}

/**
 * Classify Mac agent connectivity vs focus activity (do not conflate).
 */
export function classifyMacAgentHealth({
  checkInAt = null,
  lastFocusAt = null,
  deviceId = null,
  nowMs = Date.now(),
  thresholds = getStatusThresholds(),
} = {}) {
  const checkInAge = ageSeconds(checkInAt, nowMs);
  const focusAge = ageSeconds(lastFocusAt, nowMs);
  const base = {
    deviceId: deviceId || null,
    lastCheckInAt: checkInAt || null,
    lastCheckInAtIst: formatIstTimestamp(checkInAt),
    lastCheckInAgeSeconds: checkInAge,
    lastAppFocusAt: lastFocusAt || null,
    lastAppFocusAtIst: formatIstTimestamp(lastFocusAt),
    lastAppFocusAgeSeconds: focusAge,
  };

  if (checkInAge == null) {
    return {
      ...base,
      status: 'unknown',
      running: null,
      detail: 'No authenticated agent check-in recorded yet.',
    };
  }

  if (checkInAge > thresholds.offline_checkin_seconds) {
    return {
      ...base,
      status: 'disconnected',
      running: false,
      detail: 'Agent check-in older than offline threshold.',
    };
  }

  if (checkInAge > thresholds.online_checkin_seconds) {
    return {
      ...base,
      status: 'stale',
      running: null,
      detail: 'Agent check-in is stale (reachable recently, not freshly online).',
    };
  }

  // Fresh check-in ⇒ agent process is considered running/online.
  if (focusAge == null) {
    return {
      ...base,
      status: 'no_activity_observed',
      running: true,
      detail: 'Agent online; no app-focus event recorded yet.',
    };
  }
  if (focusAge > thresholds.activity_stale_seconds) {
    return {
      ...base,
      status: 'no_activity_observed',
      running: true,
      detail: 'Agent online; no recent app-focus (idle/quiet is not a failure).',
    };
  }
  return {
    ...base,
    status: 'healthy',
    running: true,
    detail: 'Agent online with recent app-focus evidence.',
  };
}

/**
 * Inspect hooks.json without exposing command secrets (paths only).
 */
export function inspectHooksConfig(rawText) {
  if (rawText == null) {
    return { ok: false, reason: 'missing', hookCount: 0, commands: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(rawText));
  } catch {
    return { ok: false, reason: 'invalid_json', hookCount: 0, commands: [] };
  }
  const hooks = parsed?.hooks;
  const commands = [];
  if (Array.isArray(hooks)) {
    // Unexpected shape — not the Cursor command map.
    return { ok: false, reason: 'unexpected_shape', hookCount: 0, commands: [] };
  }
  if (!hooks || typeof hooks !== 'object') {
    return { ok: false, reason: 'missing_hooks_key', hookCount: 0, commands: [] };
  }
  for (const [name, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const cmd = entry?.command;
      if (typeof cmd === 'string' && cmd.trim()) {
        commands.push({ hook: name, command: cmd.trim() });
      }
    }
  }
  if (!commands.length) {
    return { ok: false, reason: 'no_commands', hookCount: 0, commands: [] };
  }
  return {
    ok: true,
    reason: null,
    hookCount: Object.keys(hooks).length,
    commands,
  };
}

/**
 * Parse cursor-hooks.log lines for last success / failure (no payload bodies).
 */
export function parseHooksLog(text, { nowMs = Date.now() } = {}) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  let lastSuccess = null;
  let lastFailure = null;
  for (const line of lines) {
    const m = line.match(/^(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(.*)$/);
    if (!m) continue;
    const at = m[1];
    const rest = m[2];
    // Never return prompt/tool bodies — only coarse result tokens.
    if (/\bok=True\b/.test(rest) || /\bok=true\b/.test(rest)) {
      const hook = (rest.match(/hook=([A-Za-z0-9_]+)/) || [])[1] || null;
      lastSuccess = { at, hook, result: 'ok' };
    } else if (/post failed|forward_failed|consent_disabled|device-config error/i.test(rest)) {
      let result = 'failed';
      if (/consent_disabled/i.test(rest)) result = 'consent_disabled';
      else if (/HTTP\s+(\d+)/i.test(rest)) result = `http_${RegExp.$1}`;
      else if (/forward_failed/i.test(rest)) result = 'forward_failed';
      const hook = (rest.match(/hook=([A-Za-z0-9_]+)/) || [])[1] || null;
      lastFailure = { at, hook, result };
    }
  }
  return {
    lastSuccess,
    lastFailure,
    lineCount: lines.length,
    scannedAtMs: nowMs,
  };
}

export function classifyHooksHealth({
  hooksJsonExists = null,
  hooksJsonReadable = null,
  configOk = null,
  configReason = null,
  forwarderExists = null,
  forwarderPath = null,
  lastSuccessAt = null,
  lastFailureAt = null,
  lastFailureResult = null,
  neverProduced = null,
  nowMs = Date.now(),
} = {}) {
  const successAge = ageSeconds(lastSuccessAt, nowMs);
  const failAge = ageSeconds(lastFailureAt, nowMs);
  const base = {
    hooksJsonExists,
    configOk,
    configReason,
    forwarderExists,
    forwarderPath: forwarderPath || null,
    lastSuccessAt: lastSuccessAt || null,
    lastSuccessAtIst: formatIstTimestamp(lastSuccessAt),
    lastSuccessAgeSeconds: successAge,
    lastFailureAt: lastFailureAt || null,
    lastFailureAtIst: formatIstTimestamp(lastFailureAt),
    lastFailureResult: lastFailureResult || null,
    neverProduced: !!neverProduced,
  };

  if (hooksJsonReadable === false && hooksJsonExists == null) {
    return {
      ...base,
      status: 'unknown',
      detail: 'Host Cursor hooks paths are not readable from this process.',
    };
  }

  if (hooksJsonExists === false) {
    return {
      ...base,
      status: 'not_installed',
      detail: '~/.cursor/hooks.json is missing.',
      neverProduced: true,
    };
  }

  if (configOk === false) {
    return {
      ...base,
      status: 'disconnected',
      detail: `Hooks config not usable (${configReason || 'invalid'}).`,
    };
  }

  if (forwarderExists === false) {
    return {
      ...base,
      status: 'not_installed',
      detail: 'hooks.json present but configured forwarder script is missing.',
    };
  }

  // Recent hard failures without a newer success → delivery problem.
  if (
    failAge != null
    && failAge * 1000 <= HOOKS_FAIL_RECENT_MS
    && (successAge == null || Date.parse(lastFailureAt) > Date.parse(lastSuccessAt || 0))
  ) {
    return {
      ...base,
      status: 'disconnected',
      detail: `Recent hook delivery failure (${lastFailureResult || 'failed'}).`,
    };
  }

  if (neverProduced || successAge == null) {
    return {
      ...base,
      status: 'no_activity_observed',
      detail: 'Hooks installed; no successful hook event observed yet.',
      neverProduced: true,
    };
  }

  if (successAge * 1000 <= HOOKS_FRESH_MS) {
    return {
      ...base,
      status: 'healthy',
      detail: 'Hooks installed with a recent successful delivery.',
    };
  }

  // Installed and previously worked; quiet Cursor use is not a break.
  return {
    ...base,
    status: 'no_activity_observed',
    detail: 'Hooks installed; no recent successful hook event (quiet is not a failure).',
  };
}

export function classifyChromeExtensionHealth({
  lastSeenAt = null,
  lastChromeEventAt = null,
  pendingOutboxCount = null,
  lastUploadError = null,
  lastFailureAt = null,
  lastFailureReason = null,
  macChromeRecent = false,
  nowMs = Date.now(),
} = {}) {
  const seenAge = ageSeconds(lastSeenAt, nowMs);
  const failAge = ageSeconds(lastFailureAt, nowMs);
  const base = {
    lastSeenAt: lastSeenAt || null,
    lastSeenAtIst: formatIstTimestamp(lastSeenAt),
    lastSeenAgeSeconds: seenAge,
    lastChromeEventAt: lastChromeEventAt || null,
    lastChromeEventAtIst: formatIstTimestamp(lastChromeEventAt),
    pendingOutboxCount: pendingOutboxCount == null ? null : Number(pendingOutboxCount),
    lastUploadError: lastUploadError || lastFailureReason || null,
    lastFailureAt: lastFailureAt || null,
    lastFailureAtIst: formatIstTimestamp(lastFailureAt),
    lastFailureReason: lastFailureReason || null,
    macChromeRecent: !!macChromeRecent,
  };

  const recentFailure = failAge != null
    && failAge * 1000 <= EXT_STALE_MS
    && (seenAge == null || (lastFailureAt && lastSeenAt && Date.parse(lastFailureAt) > Date.parse(lastSeenAt)));

  if (seenAge == null) {
    if (recentFailure) {
      return {
        ...base,
        status: 'disconnected',
        detail: `Heartbeat request failed (${lastFailureReason || 'error'}); no successful heartbeat yet.`,
      };
    }
    return {
      ...base,
      status: 'disconnected',
      detail: macChromeRecent
        ? 'Chrome focus recent but no extension heartbeat seen (extension may be silent).'
        : 'No extension heartbeat seen for this device (Chrome may be closed or extension inactive).',
    };
  }
  if (seenAge * 1000 <= EXT_CONNECTED_MS) {
    const pending = base.pendingOutboxCount;
    if (pending != null && pending > 0) {
      return {
        ...base,
        status: 'stale',
        detail: `Extension connected; ${pending} outbox item(s) pending.`,
      };
    }
    return {
      ...base,
      status: 'healthy',
      detail: 'Extension heartbeat recent.',
    };
  }
  if (recentFailure) {
    return {
      ...base,
      status: seenAge * 1000 <= EXT_STALE_MS ? 'stale' : 'disconnected',
      detail: `Heartbeat request failed (${lastFailureReason || 'error'}); last success overdue.`,
    };
  }
  if (seenAge * 1000 <= EXT_STALE_MS) {
    return {
      ...base,
      status: 'stale',
      detail: macChromeRecent
        ? 'Chrome open/recent but extension heartbeat overdue.'
        : 'Extension last seen beyond connected window (Chrome may be closed or SW silent).',
    };
  }
  return {
    ...base,
    status: 'disconnected',
    detail: macChromeRecent
      ? 'Chrome open/recent but extension heartbeat overdue — reload Tracker extension if capture is expected.'
      : 'Extension heartbeat stale — Chrome may be closed or extension inactive.',
  };
}

export function classifyServerHealth({
  serverReachable = true,
  postgres = null,
  lastIngestAt = null,
  nowMs = Date.now(),
} = {}) {
  const ingestAge = ageSeconds(lastIngestAt, nowMs);
  const pgOk = !!(postgres && postgres.ok);
  const base = {
    serverReachable: !!serverReachable,
    postgresConnected: pgOk,
    postgres: postgres || null,
    lastIngestAt: lastIngestAt || null,
    lastIngestAtIst: formatIstTimestamp(lastIngestAt),
    lastIngestAgeSeconds: ingestAge,
    reportingTimezone: REPORT_TIMEZONE,
  };

  if (!serverReachable) {
    return { ...base, status: 'disconnected', detail: 'Server unreachable.' };
  }
  if (!pgOk) {
    return {
      ...base,
      status: 'disconnected',
      detail: `PostgreSQL not connected (${postgres?.error || 'unknown'}).`,
    };
  }
  if (ingestAge == null) {
    return {
      ...base,
      status: 'unknown',
      detail: 'Server and PostgreSQL up; no ingestion timestamp yet.',
    };
  }
  if (ingestAge * 1000 <= INGEST_FRESH_MS) {
    return {
      ...base,
      status: 'healthy',
      detail: 'Server reachable; PostgreSQL connected; recent event ingestion.',
    };
  }
  return {
    ...base,
    status: 'no_activity_observed',
    detail: 'Server and PostgreSQL healthy; no recent event ingestion (quiet device).',
  };
}

function safeReadText(filePath) {
  try {
    return { ok: true, text: fs.readFileSync(filePath, 'utf8'), exists: true };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, text: null, exists: false, code: err.code };
    }
    return { ok: false, text: null, exists: null, code: err?.code || 'read_error' };
  }
}

function pathExists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build full capture health snapshot for the local device.
 */
export async function getCaptureHealth(db, { nowMs = Date.now() } = {}) {
  const thresholds = getStatusThresholds();
  let deviceId = null;
  try {
    deviceId = getLocalContext().deviceId;
  } catch {
    deviceId = null;
  }

  let device = {};
  let status = {};
  let lastIngestAt = null;
  let lastHookSuccessPg = null;

  if (db && deviceId) {
    try {
      device = (await db.prepare(`
        SELECT id, last_check_in_at, last_mac_event_at, last_chrome_event_at
        FROM devices WHERE id = ?
      `).get(deviceId)) || {};
    } catch {
      device = {};
    }
    try {
      status = (await db.prepare(`
        SELECT last_mac_event_at, last_chrome_event_at, extension_last_seen_at, last_event_at
        FROM tracker_status WHERE device_id = ?
      `).get(deviceId)) || {};
    } catch {
      status = {};
    }
    try {
      const row = await db.prepare(`
        SELECT MAX(timestamp) AS t FROM events WHERE device_id = ?
      `).get(deviceId);
      lastIngestAt = row?.t || status.last_event_at || null;
    } catch {
      lastIngestAt = status.last_event_at || null;
    }
    try {
      const row = await db.prepare(`
        SELECT MAX(ate.occurred_at) AS t
        FROM ai_tool_events ate
        INNER JOIN ai_sessions s ON s.id = ate.session_id
        WHERE s.channel = 'cursor'
      `).get();
      lastHookSuccessPg = row?.t || null;
    } catch {
      lastHookSuccessPg = null;
    }
  }

  const checkInAt = device.last_check_in_at || null;
  const lastFocusAt = device.last_mac_event_at || status.last_mac_event_at || null;

  const mac = classifyMacAgentHealth({
    checkInAt,
    lastFocusAt,
    deviceId,
    nowMs,
    thresholds,
  });

  const paths = homeCursorPaths();
  const hooksFile = safeReadText(paths.hooksJson);
  let hooksJsonReadable = true;
  if (hooksFile.exists === null && hooksFile.code && hooksFile.code !== 'ENOENT') {
    hooksJsonReadable = false;
  }
  // Inside Docker without an explicit host mount, ~/.cursor is the container home —
  // ENOENT must not be reported as "not installed" on the Mac host.
  const hooksPathExplicit = !!process.env.TRACKER_CURSOR_HOOKS_JSON;
  const likelyContainer = process.env.TRACKER_SUPPORT_DIR === '/data'
    || String(process.env.TRACKER_HOOKS_HOST_REQUIRED || '').trim() === '1';
  if (!hooksPathExplicit && likelyContainer && hooksFile.exists === false) {
    hooksJsonReadable = false;
  }

  const inspected = hooksFile.text != null
    ? inspectHooksConfig(hooksFile.text)
    : { ok: false, reason: hooksFile.exists === false ? 'missing' : 'unreadable', hookCount: 0, commands: [] };

  const forwarderPath = inspected.commands[0]?.command || null;
  // Config may point at a host absolute path; also accept the mirrored copy under hooksDir
  // (Docker mounts ~/.cursor/hooks but not the whole Desktop tree).
  const forwarderCandidates = [
    forwarderPath,
    forwarderPath ? path.join(paths.hooksDir, path.basename(forwarderPath)) : null,
    path.join(paths.hooksDir, 'dam-forward.py'),
  ].filter(Boolean);
  const forwarderHit = forwarderCandidates.find((p) => pathExists(p)) || null;
  const forwarderExists = forwarderPath || forwarderHit
    ? !!forwarderHit
    : null;

  const logFile = safeReadText(paths.hooksLog);
  const parsedLog = logFile.text != null ? parseHooksLog(logFile.text, { nowMs }) : { lastSuccess: null, lastFailure: null, lineCount: 0 };

  const lastSuccessAt = parsedLog.lastSuccess?.at || lastHookSuccessPg || null;
  const neverProduced = !lastSuccessAt;

  const hooks = classifyHooksHealth({
    hooksJsonExists: hooksJsonReadable === false ? null : hooksFile.exists,
    hooksJsonReadable,
    configOk: inspected.ok,
    configReason: inspected.reason,
    forwarderExists: forwarderPath ? forwarderExists : (inspected.ok ? false : null),
    forwarderPath,
    lastSuccessAt,
    lastFailureAt: parsedLog.lastFailure?.at || null,
    lastFailureResult: parsedLog.lastFailure?.result || null,
    neverProduced,
    nowMs,
  });

  // Attach sources (no secrets).
  hooks.sources = {
    hooksJsonPath: paths.hooksJson,
    hooksLogPath: paths.hooksLog,
    lastSuccessFromLog: !!parsedLog.lastSuccess,
    lastSuccessFromPostgres: !!lastHookSuccessPg,
    configHookCount: inspected.hookCount,
  };

  const hbLog = readExtensionHeartbeatLog();
  // Prefer Mac frontmost app name/bundle — do not use last_chrome_event_at (includes heartbeats).
  const macChromeBundle = String(status.current_bundle_identifier || '').toLowerCase();
  const macChromeName = String(status.current_app_name || '').toLowerCase();
  const currentIsChrome = macChromeBundle.includes('chrome') || macChromeName.includes('chrome');
  // Host heartbeat log is authoritative for successful check-ins (survives outbox watermark races).
  const lastSeenCandidates = [status.extension_last_seen_at, hbLog.lastSuccess?.at].filter(Boolean);
  const lastSeenAt = lastSeenCandidates.length
    ? lastSeenCandidates.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b))
    : null;
  const chrome = classifyChromeExtensionHealth({
    lastSeenAt,
    lastChromeEventAt: device.last_chrome_event_at || status.last_chrome_event_at || null,
    pendingOutboxCount: null,
    lastFailureAt: hbLog.lastFailure?.at || null,
    lastFailureReason: hbLog.lastFailure?.reason || null,
    macChromeRecent: currentIsChrome,
    nowMs,
  });
  chrome.sources = {
    note: 'pendingOutboxCount unavailable until extension heartbeat reports it; not invented.',
    heartbeatLogPath: hbLog.path,
    heartbeatLogLines: hbLog.lineCount,
    lastSuccessFromLog: !!hbLog.lastSuccess,
    lastFailureFromLog: !!hbLog.lastFailure,
    extensionLastSeenFromStatus: status.extension_last_seen_at || null,
  };

  const postgres = getPostgresHealth();
  const server = classifyServerHealth({
    serverReachable: true,
    postgres,
    lastIngestAt,
    nowMs,
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    generatedAtIst: formatIstTimestamp(nowMs),
    reportingTimezone: REPORT_TIMEZONE,
    thresholds: {
      onlineCheckInSeconds: thresholds.online_checkin_seconds,
      offlineCheckInSeconds: thresholds.offline_checkin_seconds,
      activityStaleSeconds: thresholds.activity_stale_seconds,
      hooksFreshMs: HOOKS_FRESH_MS,
      extensionConnectedMs: EXT_CONNECTED_MS,
      extensionStaleMs: EXT_STALE_MS,
    },
    macAgent: mac,
    cursorHooks: hooks,
    chromeExtension: chrome,
    server,
  };
}
