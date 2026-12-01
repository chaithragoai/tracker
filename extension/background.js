/**
 * Chrome MV3 service worker — tab sessions + Paca Chrome-session sync.
 */
import { domainOf, isProtectedUrl, isExcluded as hostExcluded, sanitizeMetadata } from './lib/privacy.js';
import { fetchAssignedViaChromeSession } from './lib/pacaSessionClient.js';
import {
  createDeviceCredentialManager,
  deviceAuthorizationHeader,
} from './lib/deviceCredentials.js';
import { createOutbox } from './lib/outbox.js';
import {
  HEARTBEAT_ALARM,
  HEARTBEAT_CATCHUP_ALARM,
  ensureHeartbeatAlarm as ensureHeartbeatAlarmCore,
  ensureHeartbeatCatchupAlarm,
  postExtensionHeartbeat,
  recordHeartbeatDiag,
  formatHeartbeatLogLine,
  createHeartbeatGate,
  isHeartbeatEligibleWakeSource,
  loadHeartbeatState,
  saveHeartbeatState,
  evaluateHeartbeatRecovery,
  applyHeartbeatResultToState,
  HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_OVERDUE_MS,
  createSwStartFallbackPlanner,
} from './lib/extensionHeartbeat.js';
import {
  recordWakeDiag,
  loadWakeDiagnostics,
  safeMessagingError,
} from './lib/wakeDiagnostics.js';

const DEFAULT_SERVER = 'http://127.0.0.1:8787';
const BROWSER = 'Chrome';
const OUTBOX_ALARM = 'dam-outbox-flush';

/** Hydrated after SW start from chrome.storage — throttle survives suspension. */
let heartbeatGate = createHeartbeatGate();
let heartbeatState = null;
let heartbeatInitPromise = null;

/** Best-effort wake diag; never throws into heartbeat paths. Returns the write promise for queue ordering. */
function logWakeDiag(entry) {
  return recordWakeDiag(chrome.storage.local, entry).catch(() => null);
}

/** Defers sw_start so alarm/tab/content_ping can claim wakeSource first. */
const swStartFallbackPlanner = createSwStartFallbackPlanner({
  onDiag: (entry) => logWakeDiag(entry),
});

function loadedExtensionVersion() {
  try {
    return chrome?.runtime?.getManifest?.()?.version || null;
  } catch {
    return null;
  }
}

async function persistHeartbeatAttemptStart(atMs) {
  const prev = heartbeatState || await loadHeartbeatState(chrome.storage.local);
  heartbeatState = {
    ...prev,
    lastAttemptAtMs: atMs,
  };
  await saveHeartbeatState(chrome.storage.local, heartbeatState);
}

async function initHeartbeatController() {
  if (heartbeatInitPromise) return heartbeatInitPromise;
  heartbeatInitPromise = (async () => {
    heartbeatState = await loadHeartbeatState(chrome.storage.local);
    heartbeatGate = createHeartbeatGate({
      minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
      initialLastAttemptMs: heartbeatState.lastAttemptAtMs || 0,
      onAttemptStart: persistHeartbeatAttemptStart,
    });
    await ensureHeartbeatAlarm().catch(() => {});
    return heartbeatState;
  })();
  try {
    return await heartbeatInitPromise;
  } finally {
    /* keep promise for coalescing concurrent inits */
  }
}

const OUTBOX_ALARM_SOON = 'dam-outbox-flush-soon';

/** @type {Map<number, { sessionId: string, url: string, title: string, domain: string, startedAt: string }>} */
const tabSessions = new Map();
let trackingEnabled = true;
let excludedDomains = new Set();
let serverUrl = DEFAULT_SERVER;

function serverBase() {
  return String(serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
}

const credentials = createDeviceCredentialManager({
  storage: chrome.storage.local,
  getServerBase: serverBase,
  setServerUrl: (url) => {
    serverUrl = url || DEFAULT_SERVER;
  },
});

async function deliverEventsPayload(payload) {
  const result = await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: deviceAuthorizationHeader(auth),
    },
    body: JSON.stringify(payload),
  }));
  if (!result.response) {
    return { ok: false, reason: result.reason || 'request_failed', status: result.status || 0 };
  }
  if (!result.response.ok) {
    return {
      ok: false,
      reason: result.body?.error || result.reason || `http_${result.response.status}`,
      status: result.response.status,
    };
  }
  return { ok: true, status: result.response.status };
}

async function deliverChatgptLivePayload(payload) {
  const result = await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/ai-capture/chatgpt-live`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: deviceAuthorizationHeader(auth),
    },
    body: JSON.stringify(payload),
  }));
  if (!result.response) {
    return { ok: false, reason: result.reason || 'request_failed', status: result.status || 0 };
  }
  let json = result.body;
  if (!json) {
    try {
      json = await result.response.json();
    } catch {
      json = null;
    }
  }
  if (result.response.status === 403 || json?.reason === 'consent_disabled') {
    return { ok: false, drop: true, reason: 'consent_disabled', status: result.response.status };
  }
  if (!result.response.ok) {
    return {
      ok: false,
      reason: json?.reason || result.reason || `http_${result.response.status}`,
      status: result.response.status,
    };
  }
  // accepted or duplicate both count as durable success (no re-queue)
  if (json?.accepted || json?.duplicate || json?.ok) {
    return {
      ok: true,
      duplicate: !!json?.duplicate,
      status: result.response.status,
      reason: json?.reason || null,
    };
  }
  return {
    ok: false,
    reason: json?.reason || 'not_accepted',
    status: result.response.status,
  };
}

let _outbox = null;
function outbox() {
  if (!_outbox) {
    _outbox = createOutbox({
      storage: chrome.storage.local,
      sendEvents: deliverEventsPayload,
      sendChatgptLive: deliverChatgptLivePayload,
      isTrackingEnabled: () => trackingEnabled,
      canSendChatgptLive: async () => trackingEnabled && (await chatgptLiveConsentAllowed()),
    });
  }
  return _outbox;
}

function applyStoredAuth(stored = {}) {
  credentials.applyStoredAuth(stored);
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get([
    'trackingEnabled', 'excludedDomains', 'deviceId', 'deviceSecret', 'serverUrl',
  ]);
  trackingEnabled = stored.trackingEnabled !== false;
  excludedDomains = new Set(stored.excludedDomains || []);
  applyStoredAuth(stored);
  await ensureHeartbeatAlarm();
  await ensurePacaSessionAlarm();
  await ensureOutboxAlarm();
  await ensureDeviceCredentials();
  await syncActiveTabs();
  await postHeartbeat({ force: true, source: 'install' });
  setTimeout(() => { outbox().flush({ force: true }).catch(() => {}); }, 2000);
  setTimeout(() => { syncPacaSessionToTracker().catch(() => {}); }, 4000);
});

chrome.runtime.onStartup.addListener(async () => {
  const stored = await chrome.storage.local.get(['deviceId', 'deviceSecret', 'serverUrl', 'trackingEnabled', 'excludedDomains']);
  trackingEnabled = stored.trackingEnabled !== false;
  excludedDomains = new Set(stored.excludedDomains || []);
  applyStoredAuth(stored);
  await ensureHeartbeatAlarm();
  await ensurePacaSessionAlarm();
  await ensureOutboxAlarm();
  await ensureDeviceCredentials();
  await postHeartbeat({ force: true, source: 'startup' });
  if (trackingEnabled) await syncActiveTabs();
  setTimeout(() => { outbox().flush({ force: true }).catch(() => {}); }, 2000);
  setTimeout(() => { syncPacaSessionToTracker().catch(() => {}); }, 4000);
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.trackingEnabled) trackingEnabled = changes.trackingEnabled.newValue !== false;
  if (changes.excludedDomains) excludedDomains = new Set(changes.excludedDomains.newValue || []);
  if (changes.deviceId || changes.deviceSecret || changes.serverUrl) {
    chrome.storage.local.get(['deviceId', 'deviceSecret', 'serverUrl']).then(applyStoredAuth);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    if (
      alarm.name === HEARTBEAT_ALARM
      || alarm.name === 'mac-activity-heartbeat'
      || alarm.name === HEARTBEAT_CATCHUP_ALARM
      || alarm.name === 'mac-activity-heartbeat-catchup'
    ) {
      const src = (
        alarm.name === HEARTBEAT_CATCHUP_ALARM || alarm.name === 'mac-activity-heartbeat-catchup'
      ) ? 'alarm_catchup' : 'alarm';
      await maybeRecoverHeartbeat(src);
      await outbox().flush().catch(() => {});
      return;
    }
    if (alarm.name === 'paca-session-sync') {
      await syncPacaSessionToTracker();
      return;
    }
    if (alarm.name === OUTBOX_ALARM || alarm.name === OUTBOX_ALARM_SOON) {
      await outbox().flush().catch(() => {});
    }
  } catch (err) {
    // Alarm callbacks must not throw into the SW; record a safe diag line only.
    await recordHeartbeatDiag(chrome.storage.local, {
      at: new Date().toISOString(),
      ok: false,
      status: 0,
      reason: err?.message || 'alarm_callback_error',
    }).catch(() => {});
  }
});

function scheduleOutboxFlushSoon() {
  chrome.alarms.create(OUTBOX_ALARM_SOON, { delayInMinutes: 0.05 });
}

/** Always re-create the periodic alarm (same name replaces; recovers missing alarms). */
async function ensureHeartbeatAlarm() {
  await ensureHeartbeatAlarmCore(chrome.alarms);
}

async function ensurePacaSessionAlarm() {
  const existing = await chrome.alarms.get('paca-session-sync');
  if (existing) return;
  chrome.alarms.create('paca-session-sync', { periodInMinutes: 5 });
}

async function ensureOutboxAlarm() {
  const existing = await chrome.alarms.get(OUTBOX_ALARM);
  if (existing) return;
  chrome.alarms.create(OUTBOX_ALARM, { periodInMinutes: 1 });
}

async function ensureDeviceCredentials(opts = {}) {
  const result = await credentials.ensureDeviceCredentials(opts);
  return !!result.ok;
}

function sanitizeTasksForIngest(tasks) {
  return (tasks || []).map((t) => {
    const {
      __rawTask: _raw,
      cookie: _c,
      cookies: _cs,
      password: _p,
      token: _tok,
      access_token: _a,
      refresh_token: _r,
      authorization: _auth,
      ...rest
    } = t || {};
    return rest;
  });
}

function authFailureMessage(reason) {
  switch (reason) {
    case 'server_unavailable':
      return 'Tracker server unavailable';
    case 'malformed_device_config':
      return 'Local device config was invalid';
    case 'credential_refresh_failed':
    case 'invalid_device_credentials':
    case 'unknown_device':
    case 'device_revoked':
      return 'Device credentials rejected — re-sync local credentials';
    case 'no_local_credentials':
    case 'local_config_disabled':
    case 'device_inactive':
      return 'Local device credentials unavailable';
    default:
      return reason ? `Device enrollment failed (${reason})` : 'Device not enrolled — cannot sync to Tracker';
  }
}

/**
 * Fetch assigned Paca cards via Chrome session cookies, then ingest locally.
 * Never reads or forwards HttpOnly cookie values.
 * On 401 invalid_device_credentials: refresh from /api/local/device-config once and retry once.
 */
async function syncPacaSessionToTracker() {
  const collected = await fetchAssignedViaChromeSession();

  // Never POST empty snapshots as success — server also rejects them.
  const tasks = sanitizeTasksForIngest(collected.needsLogin ? [] : (collected.tasks || []));
  const payload = {
    ok: collected.ok !== false && !collected.needsLogin,
    needsLogin: !!collected.needsLogin,
    message: collected.message || null,
    user: collected.user
      ? { username: collected.user.username || null, id: collected.user.id || null }
      : null,
    projectCount: collected.projectCount || 0,
    errors: (collected.errors || []).slice(0, 20),
    tasks,
    source: 'paca_session',
    readOnly: true,
  };

  try {
    const result = await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/paca/session-sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: deviceAuthorizationHeader(auth),
      },
      body: JSON.stringify(payload),
    }));

    if (!result.response && result.reason) {
      await chrome.storage.local.set({
        pacaSessionStatus: {
          ok: false,
          needsLogin: !!collected.needsLogin,
          message: authFailureMessage(result.reason),
          taskCount: payload.tasks.length,
          username: payload.user?.username || null,
          credentialsRefreshed: !!result.refreshed,
          at: new Date().toISOString(),
        },
      });
      return { ok: false, reason: result.reason, collected, refreshed: !!result.refreshed };
    }

    const body = result.body || {};
    const httpOk = !!result.response?.ok;
    const syncOk = !!(httpOk && body.ok !== false && !body.needsLogin && !result.reason);
    await chrome.storage.local.set({
      pacaSessionStatus: {
        ok: syncOk,
        needsLogin: !!(collected.needsLogin || body.needsLogin),
        taskCount: body.taskCount ?? payload.tasks.length,
        message: result.reason
          ? authFailureMessage(result.reason)
          : (body.message || collected.message || null),
        username: payload.user?.username || null,
        credentialsRefreshed: !!result.refreshed,
        at: new Date().toISOString(),
      },
    });
    return {
      ok: syncOk,
      body,
      collected,
      refreshed: !!result.refreshed,
      status: result.status,
      reason: result.reason || null,
    };
  } catch {
    await chrome.storage.local.set({
      pacaSessionStatus: {
        ok: false,
        needsLogin: !!collected.needsLogin,
        message: 'Tracker server unavailable',
        at: new Date().toISOString(),
      },
    });
    return { ok: false, reason: 'server_unavailable', collected };
  }
}

async function reportHeartbeatDiagToServer(entry) {
  // Best-effort host log via server. Never include secrets or page content.
  if (entry?.ok) return;
  try {
    await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/extension/heartbeat-diag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: deviceAuthorizationHeader(auth),
      },
      body: JSON.stringify({
        ok: false,
        at: entry.at,
        status: entry.status || 0,
        reason: entry.reason || 'fail',
      }),
    }), { parseJson: true });
  } catch {
    /* offline — local diag still retained */
  }
}

/**
 * Periodic / activity-wake liveness ping. Checks response.ok; records success/failure
 * locally and reports failures to the server diag log. Never queues as activity outbox.
 * Throttled to ≤1 attempt/min; overlapping calls share a single in-flight POST.
 * @param {{ force?: boolean, source?: string, recovered?: boolean, overdueMs?: number|null }} [opts]
 */
async function postHeartbeat({
  force = false,
  source = 'alarm',
  recovered = false,
  overdueMs = null,
} = {}) {
  await initHeartbeatController().catch(() => {});
  // Re-assert alarm even when throttled so a lost registration self-heals on any wake.
  await ensureHeartbeatAlarm().catch(() => {});

  if (!isHeartbeatEligibleWakeSource(source)) {
    return { skipped: true, reason: 'ineligible_source', result: null };
  }

  return heartbeatGate.run(async () => {
    const version = loadedExtensionVersion();
    const result = await postExtensionHeartbeat({
      fetchWithDeviceAuth: (fn) => credentials.fetchWithDeviceAuth(fn),
      deviceAuthorizationHeader,
      serverBase: serverBase(),
      browser: BROWSER,
      extensionVersion: version,
      wakeSource: source,
      recovered,
      overdueMs,
    });
    const prev = heartbeatState || await loadHeartbeatState(chrome.storage.local);
    heartbeatState = applyHeartbeatResultToState(prev, {
      ok: result.ok,
      reason: result.reason,
      wakeSource: source,
      extensionVersion: version,
      recovered,
      atMs: Date.now(),
    });
    await saveHeartbeatState(chrome.storage.local, heartbeatState).catch(() => {});
    await recordHeartbeatDiag(chrome.storage.local, {
      ...result,
      recovered,
      wakeSource: source,
    }).catch(() => {});
    try {
      console.debug('[DAM heartbeat]', formatHeartbeatLogLine({
        at: result.at,
        ok: result.ok,
        status: result.status,
        reason: result.reason,
        alarm: HEARTBEAT_ALARM,
      }), source, version, recovered ? 'recovered' : '');
    } catch { /* ignore */ }
    if (!result.ok) {
      await reportHeartbeatDiagToServer(result);
      await ensureHeartbeatCatchupAlarm(chrome.alarms).catch(() => {});
    }
    return result;
  }, { force });
}

/**
 * Event-driven recovery: if last success is overdue, attempt a heartbeat.
 * Safe on every SW wake; respects throttle + in-flight dedupe.
 */
async function maybeRecoverHeartbeat(source = 'recovery') {
  // Real wake handlers (alarm/tab/content_ping/…) claim before deferred sw_start fallback.
  const claimed = swStartFallbackPlanner.noteEventWake(source);
  await initHeartbeatController().catch(() => {});
  await ensureHeartbeatAlarm().catch(() => {});
  if (!isHeartbeatEligibleWakeSource(source)) {
    logWakeDiag({
      kind: 'recover_decision',
      source,
      claimed,
      shouldAttempt: false,
      skipped: true,
      reason: 'ineligible_source',
      throttled: false,
      posted: false,
    });
    return { skipped: true, reason: 'ineligible_source', result: null };
  }
  const state = heartbeatState || await loadHeartbeatState(chrome.storage.local);
  const decision = evaluateHeartbeatRecovery({
    nowMs: Date.now(),
    lastSuccessAtMs: state.lastSuccessAtMs || 0,
    lastAttemptAtMs: Math.max(state.lastAttemptAtMs || 0, heartbeatGate.getLastAttemptMs() || 0),
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    overdueAfterMs: HEARTBEAT_OVERDUE_MS,
  });
  if (!decision.shouldAttempt) {
    logWakeDiag({
      kind: 'recover_decision',
      source,
      claimed,
      shouldAttempt: false,
      skipped: true,
      reason: decision.reason,
      overdue: !!decision.overdue,
      overdueMs: decision.overdueByMs,
      throttled: decision.reason === 'throttled',
      posted: false,
    });
    if (decision.overdue) {
      await ensureHeartbeatCatchupAlarm(chrome.alarms).catch(() => {});
    }
    return { skipped: true, reason: decision.reason, result: null, overdue: decision.overdue };
  }
  const posted = await postHeartbeat({
    force: decision.force,
    source,
    recovered: decision.recovered,
    overdueMs: decision.overdueByMs,
  });
  const gateSkipped = !!posted?.skipped;
  const postOk = !gateSkipped && !!posted?.result?.ok;
  logWakeDiag({
    kind: 'recover_decision',
    source,
    claimed,
    shouldAttempt: true,
    skipped: gateSkipped,
    reason: gateSkipped
      ? (posted?.reason || 'gate_skipped')
      : (posted?.result?.ok ? (decision.reason || null) : (posted?.result?.reason || decision.reason || null)),
    overdue: !!decision.overdue,
    overdueMs: decision.overdueByMs,
    throttled: posted?.reason === 'throttled' || decision.reason === 'throttled',
    posted: postOk,
  });
  if (posted?.skipped && decision.overdue) {
    await ensureHeartbeatCatchupAlarm(chrome.alarms).catch(() => {});
  }
  return posted;
}

/** Activity wake → recovery-aware throttled heartbeat (never from outbox-only paths). */
function heartbeatFromActivityWake(source) {
  return maybeRecoverHeartbeat(source).catch(() => null);
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (!trackingEnabled) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    await startOrUpdateTabSession(tab, 'activated');
  } catch { /* gone */ }
  // MV3: tab activation wakes SW even when chrome.alarms is delayed.
  heartbeatFromActivityWake('tab_activated');
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!trackingEnabled) return;
  if (changeInfo.status === 'complete' || changeInfo.url || changeInfo.title) {
    await startOrUpdateTabSession(tab, changeInfo.url ? 'navigated' : 'updated');
    heartbeatFromActivityWake('tab_updated');
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await endTabSession(tabId, 'closed');
  heartbeatFromActivityWake('tab_removed');
});

// webNavigation is already permitted — another supported SW wake while browsing.
if (chrome.webNavigation?.onCommitted) {
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0) return;
    if (!trackingEnabled) return;
    heartbeatFromActivityWake('web_navigation');
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    // Content-script visibility ping — wakes SW and recovers overdue heartbeats.
    // No page content is accepted or logged.
    if (message?.type === 'damHeartbeatCheck') {
      const result = await maybeRecoverHeartbeat('content_ping');
      sendResponse({
        ok: true,
        skipped: !!result?.skipped,
        reason: result?.reason || null,
        version: loadedExtensionVersion(),
      });
      return;
    }
    // Step 29 — content injection / ping diagnostics (no URLs or page content).
    if (message?.type === 'contentScriptReady') {
      logWakeDiag({
        kind: 'content_ready',
        visibilityState: message?.visibilityState,
        reason: null,
      });
      sendResponse({ ok: true, version: loadedExtensionVersion() });
      return;
    }
    if (message?.type === 'damWakeDiag') {
      const kind = (message?.kind === 'content_ping' || message?.kind === 'content_ready')
        ? message.kind
        : null;
      if (kind) {
        logWakeDiag({
          kind,
          visibilityState: message?.visibilityState,
          sent: message?.sent == null ? undefined : !!message.sent,
          messagingError: message?.messagingError
            ? safeMessagingError(message.messagingError)
            : null,
          reason: message?.reason ? String(message.reason).slice(0, 64) : null,
        });
      }
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === 'getWakeDiagnostics') {
      sendResponse(await loadWakeDiagnostics(chrome.storage.local));
      return;
    }
    if (message?.type === 'getStatus') {
      await ensureDeviceCredentials();
      let serverOk = false;
      let health = null;
      try {
        const res = await fetch(`${serverBase()}/api/tracking/health`, { method: 'GET' });
        serverOk = res.ok;
        health = await res.json().catch(() => null);
      } catch {
        serverOk = false;
      }
      const stored = await chrome.storage.local.get(['pacaSessionStatus']);
      const auth = credentials.getAuth();
      const outboxStats = await outbox().getStats().catch(() => null);
      const wakeDiagnostics = await loadWakeDiagnostics(chrome.storage.local).catch(() => null);
      sendResponse({
        trackingEnabled,
        server: serverBase(),
        serverOk,
        health,
        deviceId: auth?.deviceId || null,
        enrolled: Boolean(auth?.deviceId),
        pacaSession: stored.pacaSessionStatus || null,
        outbox: outboxStats,
        wakeDiagnostics,
        extensionVersion: loadedExtensionVersion(),
      });
      return;
    }
    if (message?.type === 'outboxFlush') {
      const result = await outbox().flush({ force: !!message.force });
      sendResponse(result);
      return;
    }
    if (message?.type === 'outboxStats') {
      sendResponse(await outbox().getStats());
      return;
    }
    if (message?.type === 'outboxEnqueueTest') {
      // Test-only: enqueue a synthetic events or chatgpt-live payload.
      const payload = message.payload;
      const kind = message.kind || 'events';
      if (!payload || typeof payload !== 'object') {
        sendResponse({ ok: false, reason: 'invalid_payload' });
        return;
      }
      if (kind === 'events' && (!payload.id || !payload.type)) {
        sendResponse({ ok: false, reason: 'invalid_payload' });
        return;
      }
      if (kind === 'chatgpt-live' && (!Array.isArray(payload.messages) || !payload.messages.length)) {
        sendResponse({ ok: false, reason: 'invalid_payload' });
        return;
      }
      if (!payload.id) payload.id = crypto.randomUUID();
      const queued = await outbox().enqueue(kind, payload, message.reason || 'test_enqueue');
      sendResponse(queued);
      return;
    }
    if (message?.type === 'setTracking') {
      trackingEnabled = !!message.enabled;
      await chrome.storage.local.set({ trackingEnabled });
      sendResponse({ trackingEnabled });
      return;
    }
    if (message?.type === 'syncPacaSession') {
      const result = await syncPacaSessionToTracker();
      sendResponse(result);
      return;
    }
    if (message?.type === 'syncCreds') {
      // Force refresh from /api/local/device-config — do not trust stored secrets.
      const result = await credentials.ensureDeviceCredentials({ forceRefresh: true });
      sendResponse({
        ok: !!result.ok,
        deviceId: result.deviceId || credentials.getAuth()?.deviceId || null,
        reason: result.ok ? null : (result.reason || 'credential_refresh_failed'),
      });
      return;
    }
    if (message?.type === 'pageOperation') {
      if (!trackingEnabled) {
        sendResponse({ ok: false });
        return;
      }
      const tab = sender.tab;
      const session = tab?.id != null ? tabSessions.get(tab.id) : null;
      if (tab && isExcluded(tab.url)) {
        sendResponse({ ok: false, reason: 'excluded' });
        return;
      }
      await postEvent({
        type: message.operationType || 'operation',
        outcome: message.outcome || 'unknown',
        browser: BROWSER,
        tabSessionId: session?.sessionId,
        tab: tab ? tabPayload(tab) : undefined,
        metadata: sanitizeMetadata(message.metadata || {}),
      });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === 'chatgptLiveConsentCheck') {
      const allowed = trackingEnabled && (await chatgptLiveConsentAllowed());
      sendResponse({ allowed });
      return;
    }
    if (message?.type === 'chatgptLiveCapture') {
      if (!trackingEnabled) {
        sendResponse({ ok: false, reason: 'tracking_paused' });
        return;
      }
      const tab = sender.tab;
      if (tab?.url && isExcluded(tab.url)) {
        sendResponse({ ok: false, reason: 'excluded' });
        return;
      }
      const result = await postChatgptLive({
        conversationId: message.conversationId || null,
        title: message.title || (tab?.title || null),
        urlPath: message.urlPath || null,
        messages: Array.isArray(message.messages) ? message.messages : [],
      });
      sendResponse(result);
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

/** Cache /api/settings chatgpt live consent briefly (server remains authoritative). */
let chatgptConsentCache = { allowed: true, at: 0 };

async function chatgptLiveConsentAllowed() {
  const now = Date.now();
  if (now - chatgptConsentCache.at < 60_000) return chatgptConsentCache.allowed;
  try {
    const res = await fetch(`${serverBase()}/api/settings`, { method: 'GET' });
    if (!res.ok) {
      chatgptConsentCache = { allowed: true, at: now };
      return true;
    }
    const s = await res.json();
    const allowed = !s.pauseAiCapture && !!s.chatgptLiveCaptureConsent;
    chatgptConsentCache = { allowed, at: now };
    return allowed;
  } catch {
    chatgptConsentCache = { allowed: true, at: now };
    return true;
  }
}

/**
 * POST consent-gated ChatGPT messages to /api/ai-capture/chatgpt-live.
 * On failure, durable-queues for retry (stable content ids → server dedupe).
 */
async function postChatgptLive(payload) {
  const messages = (payload.messages || [])
    .filter((m) => m && (m.content || m.text))
    .map((m) => ({
      role: String(m.role || 'unknown').slice(0, 32),
      content: String(m.content ?? m.text ?? '').slice(0, 50_000),
      externalMessageId: m.externalMessageId || m.messageId || null,
      occurredAt: m.occurredAt || null,
    }));
  if (!messages.length) {
    return { ok: false, reason: 'empty_payload' };
  }

  const body = {
    id: crypto.randomUUID(), // client request id for outbox dedupe of the envelope
    conversationId: payload.conversationId || null,
    title: payload.title ? String(payload.title).slice(0, 500) : null,
    urlPath: payload.urlPath ? String(payload.urlPath).slice(0, 300) : null,
    messages,
  };

  try {
    const delivered = await deliverChatgptLivePayload(body);
    if (delivered.ok || delivered.duplicate) {
      await recordChatgptLiveStatus({
        ok: true,
        status: delivered.status || 200,
        reason: delivered.reason || null,
        duplicate: !!delivered.duplicate,
        at: new Date().toISOString(),
        queued: false,
      });
      return { ok: true, ...delivered, queued: false };
    }
    if (delivered.drop) {
      await recordChatgptLiveStatus({
        ok: false,
        reason: delivered.reason || 'dropped',
        at: new Date().toISOString(),
        queued: false,
      });
      return { ok: false, reason: delivered.reason || 'dropped', queued: false };
    }
    const queued = await outbox().enqueue('chatgpt-live', body, delivered.reason || 'send_failed');
    await recordChatgptLiveStatus({
      ok: false,
      reason: delivered.reason || 'queued',
      at: new Date().toISOString(),
      queued: !!queued.ok,
      pending: queued.pending,
    });
    scheduleOutboxFlushSoon();
    return { ok: false, reason: delivered.reason || 'queued', queued: !!queued.ok };
  } catch (err) {
    const queued = await outbox().enqueue('chatgpt-live', body, 'network_error');
    await recordChatgptLiveStatus({
      ok: false,
      reason: 'network_error',
      detail: String(err?.message || err).slice(0, 120),
      at: new Date().toISOString(),
      queued: !!queued.ok,
    });
    scheduleOutboxFlushSoon();
    return { ok: false, reason: 'network_error', queued: !!queued.ok };
  }
}

async function recordChatgptLiveStatus(status) {
  try {
    await chrome.storage.local.set({ chatgptLiveStatus: status });
  } catch {
    /* ignore */
  }
}

async function syncActiveTabs() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  for (const tab of tabs) {
    await startOrUpdateTabSession(tab, 'sync');
  }
}

async function startOrUpdateTabSession(tab, reason) {
  if (!tab?.id || !tab.url) return;
  if (isProtectedUrl(tab.url) || isExcluded(tab.url)) return;

  const domain = domainOf(tab.url);
  const existing = tabSessions.get(tab.id);

  if (existing && existing.url === tab.url) {
    existing.title = tab.title || existing.title;
    tabSessions.set(tab.id, existing);
    return;
  }

  if (existing) {
    await endTabSession(tab.id, reason === 'navigated' ? 'navigated' : 'replaced');
  }

  const sessionId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  tabSessions.set(tab.id, {
    sessionId,
    url: tab.url,
    title: tab.title || '',
    domain,
    startedAt,
  });

  await postEvent({
    type: 'tabSessionStarted',
    outcome: 'success',
    browser: BROWSER,
    tabSessionId: sessionId,
    tab: tabPayload(tab),
    domain,
    url: tab.url,
    title: tab.title,
    metadata: { reason },
  });
}

async function endTabSession(tabId, reason) {
  const existing = tabSessions.get(tabId);
  if (!existing) return;
  tabSessions.delete(tabId);
  const endedAt = new Date().toISOString();
  const durationSeconds = Math.max(0, (Date.parse(endedAt) - Date.parse(existing.startedAt)) / 1000);
  await postEvent({
    type: 'tabSessionEnded',
    outcome: 'success',
    browser: BROWSER,
    tabSessionId: existing.sessionId,
    durationSeconds,
    url: existing.url,
    title: existing.title,
    domain: existing.domain,
    tab: {
      tabId,
      title: existing.title,
      url: existing.url,
      domain: existing.domain,
      browser: BROWSER,
    },
    metadata: { reason },
  });
}

function tabPayload(tab) {
  return {
    tabId: tab.id,
    title: tab.title || '',
    url: tab.url || '',
    domain: domainOf(tab.url || ''),
    browser: BROWSER,
  };
}

function isExcluded(url) {
  return hostExcluded(url, [...excludedDomains]);
}

async function postEvent(event) {
  const payload = {
    id: event.id || crypto.randomUUID(),
    timestamp: event.timestamp || new Date().toISOString(),
    source: 'chrome-extension',
    ...event,
  };
  // Heartbeats: never durable-queue; use checked postHeartbeat path.
  if (payload.type === 'extensionHeartbeat') {
    await postHeartbeat({ source: 'post_event' });
    return;
  }
  try {
    const delivered = await deliverEventsPayload(payload);
    if (delivered.ok) return;
    await outbox().enqueue('events', payload, delivered.reason || 'send_failed');
    scheduleOutboxFlushSoon();
  } catch {
    await outbox().enqueue('events', payload, 'network_error');
    scheduleOutboxFlushSoon();
  }
}

// MV3 cold start: onInstalled/onStartup do not always run when the SW wakes.
// Hydrate state + alarms immediately, but defer sw_start recovery so the waking
// event (alarm / tab / content message) can claim wakeSource first.
ensureOutboxAlarm().catch(() => {});
ensurePacaSessionAlarm().catch(() => {});
initHeartbeatController()
  .then(() => {
    swStartFallbackPlanner.scheduleFallback(() => maybeRecoverHeartbeat('sw_start'));
  })
  .catch(() => {
    ensureHeartbeatAlarm().catch(() => {});
  });
