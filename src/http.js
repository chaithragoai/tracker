import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insertEvent, queryEvents, getStatus, exportEventsCsv, refreshDailySummary, getTrackingHealth } from './services/events.js';
import { getPostgresHealth } from './db/pg/index.js';
import { getLocalContext } from './db/pg/database.js';
import { dumpPostgresBackup } from './services/pgBackup.js';
import { generateDailyHtmlReport, generateWeeklySummary } from './services/reports.js';
import { maybeSummarize } from './services/aiSummary.js';
import { getAnalytics } from './services/analytics.js';
import { getCaptureHealth } from './services/captureHealth.js';
import { appendExtensionHeartbeatLog } from './services/extensionHeartbeatLog.js';
import { searchActivity } from './services/search.js';
import { buildDailyBriefing, getDailyBriefing } from './services/briefing.js';
import { askAssistant } from './services/assistant.js';
import { listTasks, createTask, updateTask, deleteTask, suggestTasksFromActivity } from './services/tasks.js';
import {
  listCardsWithSummary,
  createCard,
  updateCard,
  deleteCard,
  getCardDetails,
  getUnassignedDetails,
  getTimerState,
  selectCard,
  startTimer,
  pauseTimer,
  resumeTimer,
  switchCard,
} from './services/workCards.js';
import {
  getPacaConnectionStatus,
  getPacaConfig,
  PacaApiError,
  reloadPacaCredentialsFromEnv,
} from './services/pacaClient.js';
import { fetchMyAssignedPacaTasks, listLocalCachedPacaTasks } from './services/pacaTasks.js';
import {
  applyPacaSessionSync,
  getPacaSessionConnectionState,
  validateSessionSyncPayload,
} from './services/pacaSessionSync.js';
import {
  getAttributionState,
  selectPacaTask,
  clearPacaTask,
  getPacaTaskAttributionReport,
  getUnassignedAttributionReport,
  suggestPacaTasksFromEvidence,
} from './services/pacaAttribution.js';
import {
  getManualStoryPoints,
  setManualStoryPoints,
  listManualStoryPoints,
} from './services/pacaCardOverrides.js';
import { validateStoryPoints } from './services/pacaStoryPoints.js';
import { buildWeeklyTimeReport, mondayOfLocalWeek, formatLocalDate, isValidLocalDate } from './services/weeklyTimeReport.js';
import { buildCardWiseTimeReport } from './services/cardWiseTimeReport.js';
import { secondsToDecimalHours } from './services/pacaTimeAllocator.js';
import {
  attachWeeklyPersistence,
  applyWeekTotalsFromEffectiveDailies,
  mergeInProgressAssignedIntoWeeklyReport,
  submitWeeklyReport,
  saveDailyHourEdit,
} from './services/weeklyReportStore.js';
import {
  listManualTasks,
  createManualTask,
  activateManualTask,
  archiveManualTask,
  deleteManualTask,
  mergeManualTasksIntoWeeklyReport,
  getManualTask,
} from './services/manualTasks.js';
import { listStatusHistory } from './services/pacaStatusHistory.js';
import {
  syncPacaStatuses,
  getStatusSyncPublicState,
} from './services/pacaStatusSync.js';
import { listMemories, createMemory, updateMemory, deleteMemory, listProjects, createProject, deleteProject } from './services/memories.js';
import {
  rebuildWorkSessions,
  listWorkSessions,
  getWorkSession,
  updateWorkSession,
  addWorkNote,
  mergeWorkSessions,
  splitWorkSession,
  buildDailyWorkReport,
} from './services/workUnderstanding.js';
import {
  authenticateDevice,
  createEnrollmentToken,
  enrollDevice,
  revokeDevice,
  listDevices,
  getDevicePublic,
  readLocalCredentialsFile,
  touchDeviceCheckIn,
} from './services/devices.js';
import { adminAuthorized, allowLocalCredentialRead } from './config.js';
import { getManagerSummary, listManagerDevices, getManagerDeviceDetail, getStatusThresholds } from './services/manager.js';
import { loadSettings, saveSettings } from './services/settings.js';
import {
  getAiCaptureStatus,
  storeAiEvidence,
  canAcceptAiEvidence,
} from './services/aiCapture.js';
import { ingestCursorHook, safeHookStdout } from './services/cursorHooks.js';
import {
  importChatgptExportZip,
  importChatgptConversations,
  MAX_ZIP_BYTES,
} from './services/chatgptExport.js';
import { ingestChatgptLive } from './services/chatgptLive.js';
import { ingestPrPilotLive } from './services/prPilotLive.js';
import {
  maybeAlignStickyFromEvidence,
  getEvidenceAlignState,
  EVIDENCE_ATTRIBUTION_FROM_ISO,
} from './services/cardEvidenceAttribution.js';
import os from 'node:os';

function scheduleEvidenceStickyAlign(db) {
  setImmediate(() => {
    maybeAlignStickyFromEvidence(db).catch((err) => {
      console.warn('[tracker] evidence sticky align failed:', err?.message || err);
    });
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.join(__dirname, '../public');

/**
 * @param {object} [opts]
 * @param {number} [opts.port]
 * @param {string} [opts.host] Bind address. Default 127.0.0.1 (native Mac).
 *   Docker sets HOST=0.0.0.0 so published ports work; compose should still map
 *   host ports to 127.0.0.1 only.
 */
export function createServer(db, { port = 8787, host = '127.0.0.1' } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      await route(db, req, res);
    } catch (err) {
      console.error(err);
      sendJson(res, 500, { error: 'internal_error', message: String(err.message || err) });
    }
  });
  return {
    server,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          console.log(`Mac Activity Tracker server listening on http://${host}:${port}`);
          resolve(server);
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function route(db, req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const { pathname } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (req.method === 'POST' && pathname === '/api/events') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be JSON' });
      return;
    }
    const events = Array.isArray(body) ? body : [body];
    if (!events.length) {
      sendJson(res, 400, { error: 'empty_payload', message: 'No events provided' });
      return;
    }
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || !ev.type) {
        sendJson(res, 400, { error: 'invalid_event', message: 'Each event requires a type' });
        return;
      }
    }
    const results = [];
    const tx = db.transaction(async (list) => {
      for (const ev of list) {
        // Strip any client-claimed device identity before insert.
        const { device_id: _d1, deviceId: _d2, ...safe } = ev;
        results.push(await insertEvent(db, safe, safe.source || guessSource(safe), { deviceId: auth.deviceId }));
      }
    });
    try {
      await tx(events);
    } catch (err) {
      sendJson(res, 400, { error: 'ingest_failed', message: String(err.message || err) });
      return;
    }
    // Mode C: evidence-based sticky align (dwell/cooldown; never Cursor-only)
    const maybeTabOrApp = events.some((e) => {
      const t = String(e?.type || '');
      return /tabSession|sessionStarted|sessionEnded|frontmost|app/i.test(t);
    });
    if (maybeTabOrApp) scheduleEvidenceStickyAlign(db);
    sendJson(res, 200, { ok: true, device_id: auth.deviceId, results });
    return;
  }

  // --- Device enrollment (Phase 2) ---

  if (req.method === 'POST' && pathname === '/api/admin/enrollment-tokens') {
    if (!adminAuthorized(req)) {
      sendJson(res, 403, { error: 'admin_forbidden', message: 'Admin token required (or TRACKER_MODE=local)' });
      return;
    }
    const body = await readJson(req).catch(() => ({}));
    const token = await createEnrollmentToken(db, {
      displayNameHint: body.display_name_hint || body.displayName || null,
      ttlSeconds: Number(body.ttl_seconds || body.ttlSeconds || 3600),
      maxUses: Number(body.max_uses || body.maxUses || 1),
      actor: 'admin_api',
    });
    sendJson(res, 201, {
      ok: true,
      ...token,
      note: 'Store enrollment_token securely. It is shown once and only a hash is retained.',
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/devices/enroll') {
    const body = await readJson(req).catch(() => ({}));
    try {
      const enrolled = await enrollDevice(db, {
        enrollmentToken: body.enrollment_token || body.enrollmentToken,
        displayName: body.display_name || body.displayName,
        osName: body.os || body.osName || null,
        osVersion: body.os_version || body.osVersion || null,
        agentVersion: body.agent_version || body.agentVersion || null,
      });
      sendJson(res, 201, {
        ok: true,
        ...enrolled,
        note: 'Store device_secret securely. It is shown once; only a hash is retained server-side.',
      });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.code || 'enroll_failed', message: err.message });
    }
    return;
  }

  {
    const revokeMatch = pathname.match(/^\/api\/admin\/devices\/([^/]+)\/revoke$/);
    if (req.method === 'POST' && revokeMatch) {
      if (!adminAuthorized(req)) {
        sendJson(res, 403, { error: 'admin_forbidden', message: 'Admin token required (or TRACKER_MODE=local)' });
        return;
      }
      try {
        const result = await revokeDevice(db, revokeMatch[1], { actor: 'admin_api' });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.code || 'revoke_failed', message: err.message });
      }
      return;
    }
  }

  if (req.method === 'GET' && pathname === '/api/admin/devices') {
    if (!adminAuthorized(req)) {
      sendJson(res, 403, { error: 'admin_forbidden', message: 'Admin token required (or TRACKER_MODE=local)' });
      return;
    }
    sendJson(res, 200, { devices: await listDevices(db) });
    return;
  }

  {
    const getMatch = pathname.match(/^\/api\/admin\/devices\/([^/]+)$/);
    if (req.method === 'GET' && getMatch) {
      if (!adminAuthorized(req)) {
        sendJson(res, 403, { error: 'admin_forbidden', message: 'Admin token required (or TRACKER_MODE=local)' });
        return;
      }
      const device = await getDevicePublic(db, getMatch[1]);
      if (!device) {
        sendJson(res, 404, { error: 'device_not_found' });
        return;
      }
      sendJson(res, 200, { device });
      return;
    }
  }

  if (req.method === 'POST' && pathname === '/api/devices/check-in') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    // Heartbeat only — does not invent app/site activity timestamps.
    const body = await readJson(req).catch(() => ({}));
    await touchDeviceCheckIn(db, auth.deviceId, { source: null });
    sendJson(res, 200, {
      ok: true,
      device_id: auth.deviceId,
      checked_in_at: new Date().toISOString(),
      client: body.client || null,
    });
    return;
  }

  // --- Manager dashboard (Phase 3): same gate as admin for now; full RBAC in Phase 4 ---

  if (req.method === 'GET' && pathname === '/api/manager/thresholds') {
    if (!adminAuthorized(req)) {
      sendJson(res, 403, { error: 'manager_forbidden', message: 'Manager authorization required' });
      return;
    }
    sendJson(res, 200, { thresholds: getStatusThresholds() });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/manager/summary') {
    if (!adminAuthorized(req)) {
      sendJson(res, 403, { error: 'manager_forbidden', message: 'Manager authorization required' });
      return;
    }
    sendJson(res, 200, await getManagerSummary(db, {
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/manager/devices') {
    if (!adminAuthorized(req)) {
      sendJson(res, 403, { error: 'manager_forbidden', message: 'Manager authorization required' });
      return;
    }
    sendJson(res, 200, await listManagerDevices(db, {
      q: url.searchParams.get('q') || '',
      status: url.searchParams.get('status') || '',
      sort: url.searchParams.get('sort') || 'last_check_in_at',
      order: url.searchParams.get('order') || 'desc',
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    }));
    return;
  }

  {
    const detailMatch = pathname.match(/^\/api\/manager\/devices\/([^/]+)$/);
    if (req.method === 'GET' && detailMatch) {
      if (!adminAuthorized(req)) {
        sendJson(res, 403, { error: 'manager_forbidden', message: 'Manager authorization required' });
        return;
      }
      try {
        const detail = await getManagerDeviceDetail(db, detailMatch[1], {
          from: url.searchParams.get('from') || undefined,
          to: url.searchParams.get('to') || undefined,
          eventLimit: Number(url.searchParams.get('limit') || 50),
        });
        sendJson(res, 200, detail);
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.code || 'detail_failed', message: err.message });
      }
      return;
    }
  }

  /** Local-only: agent/extension may load credentials written by enroll/auto-provision. Never includes hashes. */
  if (req.method === 'GET' && pathname === '/api/local/device-config') {
    if (!allowLocalCredentialRead()) {
      sendJson(res, 403, { error: 'local_config_disabled', message: 'Local credential read disabled' });
      return;
    }
    const creds = readLocalCredentialsFile();
    if (!creds) {
      sendJson(res, 404, {
        error: 'no_local_credentials',
        message: 'Run scripts/enroll-local-device.sh or start server once in TRACKER_MODE=local',
      });
      return;
    }
    const device = await getDevicePublic(db, creds.device_id);
    if (!device || device.enrollment_status !== 'active') {
      sendJson(res, 403, { error: 'device_inactive', message: 'Local credentials refer to a revoked or missing device' });
      return;
    }
    sendJson(res, 200, {
      device_id: creds.device_id,
      device_secret: creds.device_secret,
      display_name: creds.display_name || device.display_name,
      server_url: creds.server_url || 'http://127.0.0.1:8787',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    sendJson(res, 200, await getStatus(db));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/tracking/health') {
    sendJson(res, 200, await getTrackingHealth(db));
    return;
  }

  // Capture Health Monitor (Step 23) — observability only
  if (req.method === 'GET' && pathname === '/api/capture/health') {
    try {
      sendJson(res, 200, await getCaptureHealth(db));
    } catch (err) {
      sendJson(res, 500, {
        error: 'capture_health_failed',
        message: String(err.message || err),
      });
    }
    return;
  }

  // Extension heartbeat failure/success diag (Step 25) — no activity rows; host log only
  if (req.method === 'POST' && pathname === '/api/extension/heartbeat-diag') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }
    const ok = body?.ok === true;
    const status = Number.isFinite(Number(body?.status)) ? Number(body.status) : null;
    const reason = body?.reason != null ? String(body.reason).slice(0, 120) : null;
    const at = typeof body?.at === 'string' && body.at ? body.at : new Date().toISOString();
    // Success heartbeats are already logged on /api/events ingest; diag is mainly for failures.
    if (!ok) {
      appendExtensionHeartbeatLog({
        ok: false,
        status,
        reason,
        at,
        deviceId: auth.deviceId,
      });
    }
    sendJson(res, 200, { ok: true, logged: !ok });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    const rows = await queryEvents(db, {
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
      type: url.searchParams.get('type') || undefined,
      bundle: url.searchParams.get('bundle') || undefined,
      q: url.searchParams.get('q') || undefined,
      limit: url.searchParams.get('limit') || 200,
    });
    sendJson(res, 200, { events: rows });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/sessions/apps') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const clauses = [];
    const params = {};
    if (from) { clauses.push('started_at >= @from'); params.from = from; }
    if (to) { clauses.push('started_at <= @to'); params.to = to; }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await db.prepare(`SELECT * FROM app_sessions ${where} ORDER BY started_at DESC LIMIT 500`).all(params);
    sendJson(res, 200, { sessions: rows });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/sessions/tabs') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const clauses = [];
    const params = {};
    if (from) { clauses.push('started_at >= @from'); params.from = from; }
    if (to) { clauses.push('started_at <= @to'); params.to = to; }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await db.prepare(`SELECT * FROM tab_sessions ${where} ORDER BY started_at DESC LIMIT 500`).all(params);
    sendJson(res, 200, { sessions: rows });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/idle') {
    const rows = await db.prepare('SELECT * FROM idle_periods ORDER BY started_at DESC LIMIT 200').all();
    sendJson(res, 200, { idle: rows });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/gaps') {
    const rows = await db.prepare('SELECT * FROM tracking_gaps ORDER BY started_at DESC LIMIT 200').all();
    sendJson(res, 200, { gaps: rows });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/summary/daily') {
    let day;
    try { day = resolveDayParam(url.searchParams.get('day')); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    await refreshDailySummary(db, day);
    const row = await db.prepare('SELECT * FROM daily_summaries WHERE device_id = ? AND day = ?').get(getLocalContext().deviceId, day);
    sendJson(res, 200, row || { day, active_seconds: 0 });
    return;
  }

  // Range analytics for dashboard charts (backward-compatible addition)
  if (req.method === 'GET' && pathname === '/api/analytics') {
    const from = url.searchParams.get('from') || undefined;
    const to = url.searchParams.get('to') || undefined;
    try {
      const settings = loadSettings();
      sendJson(res, 200, await getAnalytics(db, {
        from,
        to,
        excludedBundles: settings.excludedBundleIdentifiers || [],
      }));
    } catch (err) {
      if (String(err.message) === 'invalid_range') {
        sendJson(res, 400, { error: 'invalid_range' });
        return;
      }
      throw err;
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export/csv') {
    const csv = await exportEventsCsv(db, {
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    });
    res.writeHead(200, {
      ...corsHeaders(),
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="activity-export.csv"',
    });
    res.end(csv);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    // Additive postgres field (Phase 2). Keep ok:true for existing clients when SQLite is up.
    sendJson(res, 200, { ok: true, postgres: getPostgresHealth() });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reports/daily') {
    const body = await readJson(req);
    let day;
    try { day = resolveDayParam(body.day); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    const outDir = process.env.TRACKER_REPORTS_DIR
      || path.join(os.homedir(), 'Library/Application Support/MacActivityTracker/reports');
    const report = await generateDailyHtmlReport(db, day, outDir);
    // Prefer browser download over returning a local filesystem path alone.
    const download = body.download !== false;
    if (download) {
      sendDownload(res, {
        filename: report.filename,
        contentType: 'text/html; charset=utf-8',
        body: report.html,
      });
      return;
    }
    sendJson(res, 200, { ok: true, file: report.file, day: report.day, filename: report.filename });
    return;
  }

  // Card-wise Time Report (Reports page) — read-only measured attribution by Paca card
  if (req.method === 'GET' && pathname === '/api/reports/card-wise') {
    try {
      const fromLocal = url.searchParams.get('from') || url.searchParams.get('fromLocal');
      const toLocal = url.searchParams.get('to') || url.searchParams.get('toLocal');
      const day = url.searchParams.get('day');
      const presetRaw = url.searchParams.get('preset') || url.searchParams.get('range');
      // Precedence: from+to → day → preset (default today). Invalid dates error (no silent today).
      const report = await buildCardWiseTimeReport(db, {
        fromLocal: fromLocal || undefined,
        toLocal: toLocal || undefined,
        day: day || undefined,
        preset: (!fromLocal && !toLocal && !day) ? (presetRaw || 'today') : (presetRaw || undefined),
        nowMs: Date.now(),
      });
      sendJson(res, 200, report);
    } catch (err) {
      const code = err.message || 'card_wise_report_failed';
      const messages = {
        end_before_start: 'End date must be on or after the start date.',
        invalid_range_dates: 'Provide valid From, To, or day dates (YYYY-MM-DD).',
        invalid_local_date: 'Provide a valid date (YYYY-MM-DD).',
        range_too_long: 'Date range is too long (maximum 400 days).',
      };
      sendJson(res, 400, {
        error: 'card_wise_report_failed',
        message: messages[code] || code,
        code,
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/summary/weekly') {
    let day;
    try { day = resolveDayParam(url.searchParams.get('day')); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    sendJson(res, 200, await generateWeeklySummary(db, day));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/settings') {
    sendJson(res, 200, loadSettings());
    return;
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = await readJson(req);
    const next = saveSettings(body);
    sendJson(res, 200, next);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ai-capture/status') {
    const settings = loadSettings();
    const status = getAiCaptureStatus(settings);
    // Lightweight collector hints for the dashboard (no secrets)
    let cursorSessions = 0;
    let chatgptLiveSessions = 0;
    let prPilotSessions = 0;
    try {
      cursorSessions = db.prepare(`SELECT COUNT(*) AS n FROM ai_sessions WHERE channel = 'cursor'`).get().n;
      chatgptLiveSessions = db.prepare(`SELECT COUNT(*) AS n FROM ai_sessions WHERE channel = 'chatgpt_live'`).get().n;
      prPilotSessions = db.prepare(`SELECT COUNT(*) AS n FROM ai_sessions WHERE channel = 'pr_pilot'`).get().n;
    } catch {
      // tables may be mid-migration
    }
    sendJson(res, 200, {
      ...status,
      evidenceCounts: {
        cursorSessions,
        chatgptLiveSessions,
        prPilotSessions,
      },
      ui: {
        chatgptExportImportVisible: false,
        note: 'Historical ChatGPT ZIP import UI is removed. Prefer live ChatGPT, Cursor Hooks, and PR Pilot capture with consent.',
      },
    });
    return;
  }

  // Gated storage path for later phases; rejects when consent off or paused.
  if (req.method === 'POST' && pathname === '/api/ai-capture/evidence') {
    const body = await readJson(req);
    const settings = loadSettings();
    const channel = body.channel || body.source_channel;
    const gate = canAcceptAiEvidence(settings, channel);
    if (!gate.ok) {
      sendJson(res, 403, { ok: false, stored: false, reason: gate.reason });
      return;
    }
    const result = await storeAiEvidence(db, settings, body);
    sendJson(res, result.stored ? 200 : 403, { ok: result.stored, ...result });
    return;
  }

  // Cursor Hooks forwarder → AI evidence (device auth; never counts as focus time)
  if (req.method === 'POST' && pathname === '/api/ai-capture/cursor-hook') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be JSON' });
      return;
    }
    const settings = loadSettings();
    const hookEventName = body?.hook_event_name || body?.hookEventName || null;
    const result = await ingestCursorHook(db, settings, body);
    await touchDeviceCheckIn(db, auth.deviceId, { source: 'cursor-hooks' });
    const status = result.accepted ? 200 : result.reason === 'duplicate' ? 200 : result.reason === 'paused' || result.reason === 'consent_disabled' ? 403 : 400;
    sendJson(res, status, {
      ok: result.accepted || result.duplicate === true,
      ...result,
      device_id: auth.deviceId,
      // Hint for the forwarder: always fail-open toward Cursor
      hook_stdout: safeHookStdout(hookEventName),
    });
    return;
  }

  // Live PR Pilot evidence from Chrome extension (device auth; consent-gated)
  if (req.method === 'POST' && pathname === '/api/ai-capture/prpilot-live') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be JSON' });
      return;
    }
    const result = await ingestPrPilotLive(db, loadSettings(), body);
    await touchDeviceCheckIn(db, auth.deviceId, { source: 'chrome-extension-prpilot' });
    const status = result.accepted ? 200 : result.reason === 'duplicate' ? 200 : result.reason === 'paused' || result.reason === 'consent_disabled' ? 403 : 400;
    sendJson(res, status, { ok: result.accepted || result.duplicate === true, ...result, device_id: auth.deviceId });
    return;
  }

  // Live ChatGPT messages from Chrome extension (device auth; consent-gated)
  if (req.method === 'POST' && pathname === '/api/ai-capture/chatgpt-live') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, { error: err.code || 'unauthorized', message: err.message });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be JSON' });
      return;
    }
    const result = await ingestChatgptLive(db, loadSettings(), body);
    await touchDeviceCheckIn(db, auth.deviceId, { source: 'chrome-extension-chatgpt' });
    const status = result.accepted ? 200 : result.reason === 'duplicate' ? 200 : result.reason === 'paused' || result.reason === 'consent_disabled' ? 403 : 400;
    sendJson(res, status, { ok: result.accepted || result.duplicate === true, ...result, device_id: auth.deviceId });
    return;
  }

  // Legacy ChatGPT export ZIP/JSON import (API retained; UI removed). Localhost only.
  if (req.method === 'POST' && pathname === '/api/ai-capture/chatgpt-export') {
    const settings = loadSettings();
    const filename = req.headers['x-tracker-filename'] || null;
    const pacaTaskId = req.headers['x-paca-task-id'] || null;
    const ctype = String(req.headers['content-type'] || '').toLowerCase();

    if (ctype.includes('application/json')) {
      let body;
      try {
        body = await readJson(req);
      } catch {
        sendJson(res, 400, { ok: false, reason: 'invalid_json', explanation: 'Request body must be JSON.' });
        return;
      }
      const conversations = Array.isArray(body?.conversations) ? body.conversations : body;
      const result = await importChatgptConversations(db, settings, conversations, {
        pacaTaskId: body?.pacaTaskId || pacaTaskId,
        filename: body?.filename || filename,
      });
      const status = result.ok ? 200 : result.reason === 'paused' || result.reason === 'consent_disabled' ? 403 : 400;
      sendJson(res, status, result);
      return;
    }

    let zipBuffer;
    try {
      zipBuffer = await readBodyBuffer(req, MAX_ZIP_BYTES);
    } catch (err) {
      const code = err.code || (err.status === 413 ? 'payload_too_large' : 'read_failed');
      sendJson(res, err.status || 400, {
        ok: false,
        reason: code,
        explanation: code === 'payload_too_large'
          ? 'ZIP is larger than the allowed import limit.'
          : 'Could not read upload body.',
      });
      return;
    }
    const result = await importChatgptExportZip(db, settings, zipBuffer, {
      pacaTaskId,
      filename: typeof filename === 'string' ? filename : null,
    });
    const status = result.ok ? 200 : result.reason === 'paused' || result.reason === 'consent_disabled' ? 403 : 400;
    sendJson(res, status, result);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/backup') {
    const body = await readJson(req).catch(() => ({}));
    try {
      const dump = await dumpPostgresBackup({
        destDir: process.env.TRACKER_BACKUPS_DIR
          || path.join(os.homedir(), 'Library/Application Support/MacActivityTracker/backups'),
      });
      const download = body?.download !== false;
      if (download) {
        const buf = fs.readFileSync(dump.file);
        sendDownload(res, {
          filename: dump.filename,
          contentType: dump.contentType || 'application/sql',
          body: buf,
        });
        return;
      }
      sendJson(res, 200, { ok: true, file: dump.file, filename: dump.filename });
    } catch (err) {
      sendJson(res, 500, { error: err.code || 'backup_failed', message: String(err.message || err) });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/summary/ai') {
    let day;
    try { day = resolveDayParam(url.searchParams.get('day')); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    await refreshDailySummary(db, day);
    const summary = await db.prepare('SELECT * FROM daily_summaries WHERE device_id = ? AND day = ?').get(getLocalContext().deviceId, day) || { day };
    const weekly = await generateWeeklySummary(db, day);
    sendJson(res, 200, maybeSummarize({ settings: loadSettings(), summary, weekly }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/search') {
    sendJson(res, 200, await searchActivity(db, {
      q: url.searchParams.get('q') || '',
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
      type: url.searchParams.get('type') || undefined,
      source: url.searchParams.get('source') || undefined,
      limit: url.searchParams.get('limit') || 50,
    }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/briefing/daily') {
    let day;
    try { day = resolveDayParam(url.searchParams.get('day')); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    const existing = url.searchParams.get('cached') === '1' ? await getDailyBriefing(db, day) : null;
    sendJson(res, 200, existing || await buildDailyBriefing(db, day));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/briefing/daily') {
    const body = await readJson(req);
    let day;
    try { day = resolveDayParam(body.day); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    sendJson(res, 200, await buildDailyBriefing(db, day));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/assistant/ask') {
    const body = await readJson(req);
    sendJson(res, 200, await askAssistant(db, { question: body.question || body.q }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/work/sessions') {
    let day;
    try { day = resolveDayParam(url.searchParams.get('day')); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    const rebuild = url.searchParams.get('rebuild') === '1';
    if (rebuild) {
      sendJson(res, 200, await rebuildWorkSessions(db, day));
      return;
    }
    sendJson(res, 200, { day, sessions: await listWorkSessions(db, day) });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/work/rebuild') {
    const body = await readJson(req);
    let day;
    try { day = resolveDayParam(body.day); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    sendJson(res, 200, await rebuildWorkSessions(db, day));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/work/report') {
    const body = await readJson(req);
    let day;
    try { day = resolveDayParam(body.day); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    sendJson(res, 200, await buildDailyWorkReport(db, day, {
      rebuild: body.rebuild !== false,
      fromMs: body.from ? Date.parse(body.from) : null,
      toMs: body.to ? Date.parse(body.to) : null,
    }));
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/work/sessions/')) {
    const id = pathname.slice('/api/work/sessions/'.length);
    const row = await getWorkSession(db, id);
    sendJson(res, row ? 200 : 404, row || { error: 'not_found' });
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/work/sessions/')) {
    const id = pathname.slice('/api/work/sessions/'.length);
    const body = await readJson(req);
    const row = await updateWorkSession(db, id, body);
    sendJson(res, row ? 200 : 404, row || { error: 'not_found' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/work/notes') {
    const body = await readJson(req);
    try {
      sendJson(res, 200, await addWorkNote(db, {
        day: body.day,
        body: body.body || body.note,
        workSessionId: body.work_session_id || body.workSessionId || null,
      }));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'invalid_note' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/work/merge') {
    const body = await readJson(req);
    try {
      sendJson(res, 200, await mergeWorkSessions(db, body.ids || []));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'merge_failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/work/split') {
    const body = await readJson(req);
    try {
      const result = await splitWorkSession(db, body.id, body.at);
      sendJson(res, result ? 200 : 404, result || { error: 'not_found' });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'split_failed' });
    }
    return;
  }

  // —— Paca read-only preview (credentials stay on server; never returned) ——
  if (req.method === 'GET' && pathname === '/api/paca/status') {
    const connection = await getPacaConnectionStatus();
    const session = await getPacaSessionConnectionState(db);
    sendJson(res, 200, {
      ...connection,
      // Chrome-session path can be connected even when API key is revoked,
      // but only while lastSuccessAt is within the freshness window.
      chromeSession: session,
      connectedViaChromeSession: !!(session.connected && !session.needsLogin && !session.stale),
      statusSync: await getStatusSyncPublicState(db),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/session-sync') {
    let auth;
    try {
      auth = await authenticateDevice(db, req);
    } catch (err) {
      sendJson(res, err.status || 401, {
        error: err.code || 'unauthorized',
        message: err.message || 'Device authentication required',
        readOnly: true,
        sentToPaca: false,
      });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be JSON' });
      return;
    }
    try {
      // Reject credential-shaped payloads before applying.
      validateSessionSyncPayload(body);
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || 'invalid_payload',
        message: err.message || 'invalid_payload',
        readOnly: true,
        sentToPaca: false,
      });
      return;
    }
    const result = await applyPacaSessionSync(db, body, { nowMs: Date.now() });
    const code = result.needsLogin ? 200 : (result.ok ? 200 : 400);
    sendJson(res, code, {
      ...result,
      deviceId: auth.deviceId,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/status-sync') {
    sendJson(res, 200, {
      ...await getStatusSyncPublicState(db),
      readOnly: true,
      sentToPaca: false,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/status-sync') {
    try {
      const result = await syncPacaStatuses(db, { source: 'manual', nowMs: Date.now() });
      const code = result.skipped && result.reason === 'already_running'
        ? 409
        : (result.ok ? 200 : 400);
      sendJson(res, code, result);
    } catch (err) {
      sendJson(res, 400, {
        error: err.errorCode || 'status_sync_failed',
        message: err.message || 'status_sync_failed',
        readOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/status-history') {
    try {
      const items = await listStatusHistory(db, {
        pacaTaskId: url.searchParams.get('pacaTaskId'),
        fromIso: url.searchParams.get('from'),
        toIso: url.searchParams.get('to'),
        limit: Number(url.searchParams.get('limit') || 200),
      });
      sendJson(res, 200, {
        source: 'local',
        readOnly: true,
        sentToPaca: false,
        unknownBeforeFirst: true,
        note: 'Observations begin at first local poll per card; earlier Paca history is unknown.',
        items,
        sync: await getStatusSyncPublicState(db),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: 'status_history_failed',
        message: err.message || 'status_history_failed',
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/my-tasks') {
    try {
      reloadPacaCredentialsFromEnv();
      const tasks = await fetchMyAssignedPacaTasks({ db });
      sendJson(res, 200, {
        ...tasks,
        live: true,
        stale: false,
        attribution: await getAttributionState(db),
        statusSync: await getStatusSyncPublicState(db),
        chromeSession: await getPacaSessionConnectionState(db),
      });
    } catch (err) {
      // Never blank Work Cards on auth/network failure — show last synced snapshot.
      const cached = await listLocalCachedPacaTasks(db);
      const sync = await getStatusSyncPublicState(db);
      const chromeSession = await getPacaSessionConnectionState(db);
      if (cached.length) {
        sendJson(res, 200, {
          source: 'paca_cache',
          live: false,
          stale: true,
          readOnly: true,
          persisted: true,
          sentToPaca: false,
          error: err.errorCode || 'paca_error',
          message: err.message || 'paca_request_failed',
          note:
            'Live API-key fetch failed. Showing last successfully synced assigned cards '
            + '(Chrome session sync or prior poll). Log in to Paca in Chrome if needed. '
            + 'Previous activity and sticky intervals are preserved.',
          taskCount: cached.length,
          tasks: cached,
          errors: [],
          attribution: await getAttributionState(db),
          statusSync: sync,
          chromeSession,
        });
        return;
      }
      const status = err instanceof PacaApiError && err.status ? err.status : 400;
      sendJson(res, status >= 400 && status < 600 ? status : 400, {
        error: err.errorCode || 'paca_error',
        message: err.message || 'paca_request_failed',
        live: false,
        stale: true,
        tasks: [],
        attribution: await getAttributionState(db),
        statusSync: sync,
        chromeSession,
      });
    }
    return;
  }

  // Step D/E — Weekly Time Report (live aggregate + local submission state)
  if (req.method === 'GET' && pathname === '/api/paca/weekly-report') {
    try {
      const fromLocal = url.searchParams.get('from') || url.searchParams.get('fromLocal');
      const toLocal = url.searchParams.get('to') || url.searchParams.get('toLocal');
      const weekStart = url.searchParams.get('weekStart')
        || (url.searchParams.get('day')
          ? mondayOfLocalWeek(url.searchParams.get('day'))
          : undefined);
      const live = (fromLocal && toLocal)
        ? await buildWeeklyTimeReport(db, {
          fromLocal,
          toLocal,
          nowMs: Date.now(),
        })
        : await buildWeeklyTimeReport(db, {
          weekStartLocal: weekStart,
          nowMs: Date.now(),
        });
      let assignedTasks = [];
      const skipLiveAssigned = process.env.TRACKER_SKIP_PACA_LIVE === '1'
        || process.env.TRACKER_SKIP_BACKUP === '1';
      const pacaCfg = getPacaConfig();
      if (pacaCfg.configured && !skipLiveAssigned) {
        try {
          const assigned = await Promise.race([
            fetchMyAssignedPacaTasks({ db }),
            new Promise((_, reject) => {
              setTimeout(() => reject(new Error('assigned_tasks_timeout')), 12_000);
            }),
          ]);
          assignedTasks = assigned?.tasks || [];
        } catch {
          // Fail open: weekly still loads from local attribution + latest status.
          assignedTasks = [];
        }
      }
      let localLatestRows = [];
      try {
        localLatestRows = await db.prepare('SELECT * FROM paca_task_latest_status').all();
      } catch {
        localLatestRows = [];
      }
      const report = applyWeekTotalsFromEffectiveDailies(
        await mergeManualTasksIntoWeeklyReport(
          await mergeInProgressAssignedIntoWeeklyReport(
            await attachWeeklyPersistence(db, live),
            { assignedTasks, localLatestRows, db },
          ),
          { db },
        ),
      );
      const fmtHours = (seconds) => secondsToDecimalHours(seconds || 0, 2).toFixed(2);
      sendJson(res, 200, {
        ...report,
        display: {
          hoursDigits: 2,
          measuredActiveHours: fmtHours(report.originalMeasured?.measuredActiveSeconds),
          allocatedHours: fmtHours(report.allocation?.allocatedTotalSeconds),
          reviewHours: fmtHours(report.review?.totalSeconds),
        },
        readOnlyTowardPaca: true,
        sentToPaca: false,
      });
    } catch (err) {
      const code = err.message || 'weekly_report_failed';
      const messages = {
        end_before_start: 'End date must be on or after the start date.',
        invalid_custom_range_dates: 'Provide valid From and To dates (YYYY-MM-DD).',
        custom_range_too_long: 'Custom range is too long (maximum 62 days).',
      };
      sendJson(res, 400, {
        error: 'weekly_report_failed',
        message: messages[code] || code,
        code,
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/weekly-report/daily-edit') {
    try {
      const body = await readJson(req);
      if (body?.mode === 'custom' || body?.fromLocal || body?.toLocal) {
        sendJson(res, 400, {
          error: 'custom_range_not_editable',
          message: 'Daily hour edits are only for Monday–Sunday weekly reports. Return to Weekly mode first.',
          localOnly: true,
          sentToPaca: false,
        });
        return;
      }
      const result = await saveDailyHourEdit(db, body, { nowMs: Date.now() });
      sendJson(res, 200, {
        ...result,
        message: result.note
          || 'Daily hours saved as local draft. Nothing was sent to Paca.',
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || 'daily_edit_failed',
        message: err.message || 'daily_edit_failed',
        reason: err.reason || null,
        errors: err.errors || null,
        localOnly: true,
        sentToPaca: false,
        submitted: false,
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/weekly-report/submit') {
    try {
      const body = await readJson(req);
      if (body?.mode === 'custom' || body?.fromLocal || body?.toLocal) {
        sendJson(res, 400, {
          error: 'custom_range_not_submittable',
          message: 'Local submit is only for Monday–Sunday weekly reports. Return to Weekly mode first.',
        });
        return;
      }
      const replace = body.replace === true || body.force === true;
      const result = await submitWeeklyReport(db, body, { replace, nowMs: Date.now() });
      sendJson(res, 200, {
        ...result,
        message: result.replaced
          ? 'Local weekly report replaced successfully. Nothing was sent to Paca.'
          : 'Local weekly report submitted successfully. Nothing was sent to Paca.',
      });
    } catch (err) {
      const status = err.code === 'already_submitted' ? 409 : 400;
      sendJson(res, status, {
        error: err.code || 'submit_failed',
        message: err.message || 'submit_failed',
        errors: err.errors || null,
        existing: err.existing || null,
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  // Step A — local manual story points (never written to Paca)
  if (req.method === 'GET' && pathname === '/api/paca/story-points') {
    const items = [...listManualStoryPoints(db).values()];
    sendJson(res, 200, { source: 'local', items });
    return;
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/paca/tasks/') && pathname.endsWith('/story-points')) {
    const id = pathname.slice('/api/paca/tasks/'.length, -('/story-points'.length));
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    try {
      const body = await readJson(req);
      const result = setManualStoryPoints(db, {
        pacaTaskId: id,
        storyPoints: body.storyPoints ?? body.manualStoryPoints ?? body.value,
        cardKey: body.cardKey || null,
        title: body.title || null,
      });
      sendJson(res, 200, {
        ...result,
        validation: validateStoryPoints(result.manualStoryPoints),
        stored: getManualStoryPoints(db, id),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || 'invalid_story_points',
        message: err.message || 'invalid_story_points',
        reason: err.reason || null,
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/attribution') {
    sendJson(res, 200, {
      state: await getAttributionState(db),
      unassigned: await getUnassignedAttributionReport(db),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/attribution/evidence-align') {
    sendJson(res, 200, {
      cutoffIso: EVIDENCE_ATTRIBUTION_FROM_ISO,
      state: getEvidenceAlignState(),
      localOnly: true,
      sentToPaca: false,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/attribution/evidence-align') {
    const body = await readJson(req).catch(() => ({}));
    const result = await maybeAlignStickyFromEvidence(db, {
      force: body?.force === true,
      dwellMs: Number.isFinite(Number(body?.dwellMs)) ? Number(body.dwellMs) : undefined,
      cooldownMs: Number.isFinite(Number(body?.cooldownMs)) ? Number(body.cooldownMs) : undefined,
      lookbackMs: Number.isFinite(Number(body?.lookbackMs)) ? Number(body.lookbackMs) : undefined,
    });
    sendJson(res, 200, {
      ...result,
      cutoffIso: EVIDENCE_ATTRIBUTION_FROM_ISO,
      localOnly: true,
      sentToPaca: false,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/attribution/select') {
    try {
      const body = await readJson(req);
      const task = body.task || body;
      // Manual sticky activation uses dedicated path (no Paca In Progress requirement).
      if (task?.isManual || task?.source === 'manual'
        || /^MANUAL-\d+$/i.test(String(task?.pacaTaskId || task?.id || ''))) {
        const result = await activateManualTask(db, task.pacaTaskId || task.id);
        sendJson(res, 200, {
          ...result,
          state: result.state,
          localOnly: true,
          sentToPaca: false,
        });
        return;
      }
      const state = await selectPacaTask(db, task);
      sendJson(res, 200, { state, localOnly: true, sentToPaca: false });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || err.message || 'select_failed',
        message: err.message || 'select_failed',
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  // Local manual tasks (never sent to Paca)
  if (req.method === 'GET' && pathname === '/api/manual-tasks') {
    const includeArchived = url.searchParams.get('includeArchived') === '1'
      || url.searchParams.get('all') === '1';
    sendJson(res, 200, {
      items: await listManualTasks(db, { includeArchived }),
      localOnly: true,
      sentToPaca: false,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/manual-tasks') {
    try {
      const body = await readJson(req);
      const task = await createManualTask(db, body);
      sendJson(res, 200, {
        ok: true,
        task,
        localOnly: true,
        sentToPaca: false,
        message: `Created ${task.id}. Nothing was sent to Paca.`,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || err.message || 'create_failed',
        message: err.message || 'create_failed',
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/manual-tasks/') && pathname.endsWith('/activate')) {
    const id = pathname.slice('/api/manual-tasks/'.length, -('/activate'.length));
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    try {
      const result = await activateManualTask(db, id);
      sendJson(res, 200, {
        ...result,
        message: result.note || `Activated ${id}. Nothing was sent to Paca.`,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || err.message || 'activate_failed',
        message: err.message || 'activate_failed',
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/manual-tasks/') && pathname.endsWith('/archive')) {
    const id = pathname.slice('/api/manual-tasks/'.length, -('/archive'.length));
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    try {
      if (!await getManualTask(db, id)) {
        sendJson(res, 404, { error: 'not_found', message: 'manual_task_not_found' });
        return;
      }
      const result = await archiveManualTask(db, id);
      sendJson(res, 200, {
        ...result,
        message: result.note || `Archived ${id}. Historical time preserved.`,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || err.message || 'archive_failed',
        message: err.message || 'archive_failed',
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  // Soft-delete manual task (preserves intervals / measured / submitted reports)
  if (
    (req.method === 'POST' && pathname.startsWith('/api/manual-tasks/') && pathname.endsWith('/delete'))
    || (req.method === 'DELETE' && pathname.startsWith('/api/manual-tasks/') && pathname !== '/api/manual-tasks/')
  ) {
    const id = req.method === 'DELETE'
      ? pathname.slice('/api/manual-tasks/'.length)
      : pathname.slice('/api/manual-tasks/'.length, -('/delete'.length));
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    try {
      const existing = await getManualTask(db, id);
      if (!existing) {
        sendJson(res, 404, { error: 'not_found', message: 'manual_task_not_found' });
        return;
      }
      const result = await deleteManualTask(db, id);
      sendJson(res, 200, {
        ...result,
        message: result.note
          || `Deleted ${id}. Historical time preserved. Nothing was sent to Paca.`,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err.code || err.message || 'delete_failed',
        message: err.message || 'delete_failed',
        localOnly: true,
        sentToPaca: false,
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/attribution/clear') {
    sendJson(res, 200, { state: await clearPacaTask(db) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/paca/attribution/unassigned') {
    sendJson(res, 200, await getUnassignedAttributionReport(db));
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/paca/attribution/') && pathname !== '/api/paca/attribution/unassigned') {
    const id = pathname.slice('/api/paca/attribution/'.length);
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    sendJson(res, 200, await getPacaTaskAttributionReport(db, id));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/paca/attribution/suggest') {
    try {
      const body = await readJson(req);
      let known = body.tasks || body.knownTasks || [];
      if (!known.length) {
        try {
          const live = await fetchMyAssignedPacaTasks({ db });
          known = live.tasks || [];
        } catch {
          known = [];
        }
      }
      sendJson(res, 200, await suggestPacaTasksFromEvidence(db, known));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'suggest_failed' });
    }
    return;
  }

  // —— Phase 1 work cards (local timers; Paca is source of truth for work items) ——
  if (req.method === 'GET' && pathname === '/api/cards') {
    sendJson(res, 200, await listCardsWithSummary(db));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/cards/state') {
    sendJson(res, 200, await getTimerState(db));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/cards/unassigned') {
    sendJson(res, 200, await getUnassignedDetails(db, {
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    }));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/cards') {
    try {
      const body = await readJson(req);
      sendJson(res, 200, await createCard(db, body));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'create_failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/cards/select') {
    try {
      const body = await readJson(req);
      sendJson(res, 200, await selectCard(db, body.cardId ?? body.card_id ?? null));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'select_failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/cards/pause') {
    sendJson(res, 200, await pauseTimer(db));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/cards/resume') {
    try {
      sendJson(res, 200, await resumeTimer(db));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'resume_failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/cards/switch') {
    try {
      const body = await readJson(req);
      const cardId = body.cardId ?? body.card_id;
      if (!cardId) {
        sendJson(res, 400, { error: 'card_id_required' });
        return;
      }
      sendJson(res, 200, await switchCard(db, cardId));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'switch_failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/cards/') && pathname.endsWith('/start')) {
    const id = pathname.slice('/api/cards/'.length, -'/start'.length);
    try {
      sendJson(res, 200, await startTimer(db, id));
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'start_failed' });
    }
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/cards/') && pathname !== '/api/cards/state' && pathname !== '/api/cards/unassigned') {
    const id = pathname.slice('/api/cards/'.length);
    if (!id || id.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const details = await getCardDetails(db, id, {
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    });
    sendJson(res, details ? 200 : 404, details || { error: 'not_found' });
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/cards/')) {
    const id = pathname.slice('/api/cards/'.length);
    try {
      const body = await readJson(req);
      const row = await updateCard(db, id, body);
      sendJson(res, row ? 200 : 404, row || { error: 'not_found' });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'update_failed' });
    }
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/cards/')) {
    const id = pathname.slice('/api/cards/'.length);
    sendJson(res, 200, { ok: await deleteCard(db, id) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/tasks') {
    sendJson(res, 200, {
      tasks: await listTasks(db, {
        status: url.searchParams.get('status') || undefined,
        confirmed: url.searchParams.has('confirmed')
          ? url.searchParams.get('confirmed') === '1'
          : undefined,
      }),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tasks') {
    const body = await readJson(req);
    sendJson(res, 200, await createTask(db, body));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tasks/suggest') {
    const body = await readJson(req);
    let day;
    try { day = resolveDayParam(body.day); }
    catch (e) { sendJson(res, 400, { error: 'invalid_local_date', message: 'Provide a valid day (YYYY-MM-DD).' }); return; }
    sendJson(res, 200, { suggestions: await suggestTasksFromActivity(db, day) });
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/tasks/')) {
    const id = pathname.slice('/api/tasks/'.length);
    const body = await readJson(req);
    const row = await updateTask(db, id, body);
    sendJson(res, row ? 200 : 404, row || { error: 'not_found' });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/tasks/')) {
    const id = pathname.slice('/api/tasks/'.length);
    sendJson(res, 200, { ok: await deleteTask(db, id) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/memories') {
    sendJson(res, 200, { memories: await listMemories(db) });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/memories') {
    const body = await readJson(req);
    sendJson(res, 200, await createMemory(db, body));
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/memories/')) {
    const id = pathname.slice('/api/memories/'.length);
    const body = await readJson(req);
    const row = await updateMemory(db, id, body);
    sendJson(res, row ? 200 : 404, row || { error: 'not_found' });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/memories/')) {
    const id = pathname.slice('/api/memories/'.length);
    sendJson(res, 200, { ok: await deleteMemory(db, id) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/projects') {
    sendJson(res, 200, { projects: await listProjects(db) });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/projects') {
    const body = await readJson(req);
    sendJson(res, 200, await createProject(db, body));
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/projects/')) {
    const id = pathname.slice('/api/projects/'.length);
    sendJson(res, 200, { ok: deleteProject(db, id) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export/json') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const events = await queryEvents(db, { from, to, limit: 5000 });
    const payload = {
      exported_at: new Date().toISOString(),
      from,
      to,
      events,
      note: 'Local export of recorded events metadata only.',
    };
    const data = JSON.stringify(payload, null, 2);
    res.writeHead(200, {
      ...corsHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="activity-export.json"',
    });
    res.end(data);
    return;
  }

  // Static dashboard
  if (req.method === 'GET') {
    const filePath = staticPath(pathname);
    if (filePath && fs.existsSync(filePath)) {
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': contentType(ext), ...corsHeaders() });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
  }

  sendJson(res, 404, { error: 'not_found' });
}

function staticPath(pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(DASHBOARD_DIR, rel);
  if (!full.startsWith(DASHBOARD_DIR)) return null;
  return full;
}

function contentType(ext) {
  return ({
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
  })[ext] || 'application/octet-stream';
}

function guessSource(ev) {
  if (ev.source) return ev.source;
  if (String(ev.type || '').startsWith('tab') || ev.tab || ev.browser) return 'chrome-extension';
  if (String(ev.type || '').startsWith('app') || ev.app) return 'mac-agent';
  return 'unknown';
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tracker-Admin-Token',
  };
}

function sanitizeDay(value) {
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Resolve ?day= / body.day to IST civil YYYY-MM-DD. Invalid → throw invalid_local_date (no silent today). */
function resolveDayParam(raw) {
  if (raw == null || raw === '') return formatLocalDate(Date.now());
  const day = sanitizeDay(raw);
  if (!day || !isValidLocalDate(day)) {
    const err = new Error('invalid_local_date');
    err.status = 400;
    throw err;
  }
  return day;
}

function sendDownload(res, { filename, contentType, body }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const safeName = String(filename || 'download').replace(/[^\w.\-]+/g, '_');
  res.writeHead(200, {
    ...corsHeaders(),
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        const err = new Error('payload_too_large');
        err.code = 'payload_too_large';
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

