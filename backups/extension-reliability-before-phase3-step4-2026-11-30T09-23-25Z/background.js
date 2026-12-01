/**
 * Chrome MV3 service worker — tab sessions + Paca Chrome-session sync.
 */
import { domainOf, isProtectedUrl, isExcluded as hostExcluded, sanitizeMetadata } from './lib/privacy.js';
import { fetchAssignedViaChromeSession } from './lib/pacaSessionClient.js';
import {
  createDeviceCredentialManager,
  deviceAuthorizationHeader,
} from './lib/deviceCredentials.js';

const DEFAULT_SERVER = 'http://127.0.0.1:8787';
const BROWSER = 'Chrome';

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
  await ensureDeviceCredentials();
  await syncActiveTabs();
  await postHeartbeat();
  setTimeout(() => { syncPacaSessionToTracker().catch(() => {}); }, 4000);
});

chrome.runtime.onStartup.addListener(async () => {
  const stored = await chrome.storage.local.get(['deviceId', 'deviceSecret', 'serverUrl', 'trackingEnabled', 'excludedDomains']);
  trackingEnabled = stored.trackingEnabled !== false;
  excludedDomains = new Set(stored.excludedDomains || []);
  applyStoredAuth(stored);
  await ensureHeartbeatAlarm();
  await ensurePacaSessionAlarm();
  await ensureDeviceCredentials();
  await postHeartbeat();
  if (trackingEnabled) await syncActiveTabs();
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
  if (alarm.name === 'mac-activity-heartbeat') {
    await postHeartbeat();
    return;
  }
  if (alarm.name === 'paca-session-sync') {
    await syncPacaSessionToTracker();
  }
});

async function ensureHeartbeatAlarm() {
  const existing = await chrome.alarms.get('mac-activity-heartbeat');
  if (existing) return;
  chrome.alarms.create('mac-activity-heartbeat', { periodInMinutes: 1 });
}

async function ensurePacaSessionAlarm() {
  const existing = await chrome.alarms.get('paca-session-sync');
  if (existing) return;
  chrome.alarms.create('paca-session-sync', { periodInMinutes: 5 });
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

async function postHeartbeat() {
  try {
    await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: deviceAuthorizationHeader(auth),
      },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'chrome-extension',
        type: 'extensionHeartbeat',
        outcome: 'success',
        browser: BROWSER,
        metadata: { semantic: 'extension_heartbeat' },
      }),
    }));
  } catch {
    /* offline */
  }
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (!trackingEnabled) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    await startOrUpdateTabSession(tab, 'activated');
  } catch { /* gone */ }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!trackingEnabled) return;
  if (changeInfo.status === 'complete' || changeInfo.url || changeInfo.title) {
    await startOrUpdateTabSession(tab, changeInfo.url ? 'navigated' : 'updated');
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await endTabSession(tabId, 'closed');
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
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
      sendResponse({
        trackingEnabled,
        server: serverBase(),
        serverOk,
        health,
        deviceId: auth?.deviceId || null,
        enrolled: Boolean(auth?.deviceId),
        pacaSession: stored.pacaSessionStatus || null,
      });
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
 * Uses device auth refresh-on-401; logs failures to chrome.storage (no secrets).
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
    conversationId: payload.conversationId || null,
    title: payload.title ? String(payload.title).slice(0, 500) : null,
    urlPath: payload.urlPath ? String(payload.urlPath).slice(0, 300) : null,
    messages,
  };

  try {
    const result = await credentials.fetchWithDeviceAuth((auth) => fetch(`${serverBase()}/api/ai-capture/chatgpt-live`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: deviceAuthorizationHeader(auth),
      },
      body: JSON.stringify(body),
    }));

    if (!result.response) {
      await recordChatgptLiveStatus({
        ok: false,
        reason: result.reason || 'request_failed',
        at: new Date().toISOString(),
      });
      return { ok: false, reason: result.reason || 'request_failed' };
    }

    const http = result.response;
    let json = null;
    try {
      json = await http.json();
    } catch {
      json = null;
    }

    const ok = http.ok && !!(json?.ok || json?.accepted || json?.duplicate);
    await recordChatgptLiveStatus({
      ok,
      status: http.status,
      reason: json?.reason || null,
      stored: json?.stored ?? null,
      duplicate: !!json?.duplicate,
      sessionId: json?.sessionId || null,
      at: new Date().toISOString(),
    });
    return {
      ok,
      status: http.status,
      reason: json?.reason || null,
      stored: json?.stored,
      duplicate: !!json?.duplicate,
      sessionId: json?.sessionId || null,
    };
  } catch (err) {
    await recordChatgptLiveStatus({
      ok: false,
      reason: 'network_error',
      detail: String(err?.message || err).slice(0, 120),
      at: new Date().toISOString(),
    });
    return { ok: false, reason: 'network_error' };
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
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    source: 'chrome-extension',
    ...event,
  };
  try {
    const headers = { 'Content-Type': 'application/json' };
    const auth = credentials.getAuth();
    if (auth?.deviceId && auth?.deviceSecret) {
      headers.Authorization = deviceAuthorizationHeader(auth);
    }
    await fetch(`${serverBase()}/api/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  } catch {
    /* offline */
  }
}
