/**
 * Local Tracker device credential lifecycle for the Chrome extension.
 * Never logs or returns device secrets to callers beyond in-memory auth use.
 */

export const DEVICE_AUTH_ERROR_CODES = new Set([
  'invalid_device_credentials',
  'unknown_device',
  'device_revoked',
  'missing_device_credentials',
]);

/**
 * @param {number} status
 * @param {object|null|undefined} body
 * @returns {boolean}
 */
export function isDeviceAuthFailure(status, body) {
  const code = body?.error || body?.code || null;
  if (status === 401 || status === 403) {
    if (code && DEVICE_AUTH_ERROR_CODES.has(String(code))) return true;
    // Some proxies only return a message.
    const msg = String(body?.message || '').toLowerCase();
    if (msg.includes('invalid device credentials') || msg.includes('unknown device')) return true;
  }
  return false;
}

/**
 * Validate /api/local/device-config JSON. Returns null if malformed.
 * @param {any} body
 * @returns {{ deviceId: string, deviceSecret: string, serverUrl: string|null, displayName: string|null } | null}
 */
export function parseDeviceConfigResponse(body) {
  if (!body || typeof body !== 'object') return null;
  const deviceId = String(body.device_id || '').trim();
  const deviceSecret = String(body.device_secret || '').trim();
  if (!deviceId || !deviceSecret) return null;
  const serverUrlRaw = body.server_url != null ? String(body.server_url).trim() : '';
  return {
    deviceId,
    deviceSecret,
    serverUrl: serverUrlRaw ? serverUrlRaw.replace(/\/+$/, '') : null,
    displayName: body.display_name != null ? String(body.display_name) : null,
  };
}

/**
 * Build Authorization header value without exposing the secret elsewhere.
 * @param {{ deviceId: string, deviceSecret: string }} auth
 */
export function deviceAuthorizationHeader(auth) {
  return `Device ${auth.deviceId} ${auth.deviceSecret}`;
}

/**
 * In-memory + chrome.storage credential manager with single-flight refresh.
 *
 * @param {{
 *   storage: { get: Function, set: Function, remove?: Function },
 *   fetchImpl?: typeof fetch,
 *   getServerBase: () => string,
 *   setServerUrl?: (url: string) => void,
 * }} deps
 */
export function createDeviceCredentialManager(deps) {
  const storage = deps.storage;
  const fetchImpl = deps.fetchImpl || globalThis.fetch.bind(globalThis);
  const getServerBase = deps.getServerBase;
  const setServerUrl = deps.setServerUrl || (() => {});

  /** @type {{ deviceId: string, deviceSecret: string } | null} */
  let deviceAuth = null;
  /** @type {Promise<{ ok: boolean, source?: string, reason?: string, status?: number, deviceId?: string|null }> | null} */
  let refreshInFlight = null;

  function getAuth() {
    return deviceAuth;
  }

  function applyStoredAuth(stored = {}) {
    if (stored.serverUrl) setServerUrl(String(stored.serverUrl));
    if (stored.deviceId && stored.deviceSecret) {
      deviceAuth = {
        deviceId: String(stored.deviceId),
        deviceSecret: String(stored.deviceSecret),
      };
    }
  }

  async function clearAuth({ clearStorage = true } = {}) {
    deviceAuth = null;
    if (clearStorage && typeof storage.remove === 'function') {
      await storage.remove(['deviceId', 'deviceSecret']);
    } else if (clearStorage) {
      await storage.set({ deviceId: null, deviceSecret: null });
    }
  }

  async function persistAuth(parsed) {
    deviceAuth = { deviceId: parsed.deviceId, deviceSecret: parsed.deviceSecret };
    if (parsed.serverUrl) setServerUrl(parsed.serverUrl);
    await storage.set({
      deviceId: parsed.deviceId,
      deviceSecret: parsed.deviceSecret,
      serverUrl: getServerBase(),
    });
  }

  /**
   * Fetch fresh credentials from the local tracker. Single-flight.
   * Assignment of refreshInFlight is synchronous so concurrent callers share one request.
   */
  function refreshFromServer() {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      // Clear in-memory auth only. Keep storage until a valid config is persisted
      // so a failed refresh (server down) does not erase the last known secret.
      deviceAuth = null;

      let res;
      try {
        res = await fetchImpl(`${getServerBase()}/api/local/device-config`, { method: 'GET' });
      } catch {
        return {
          ok: false,
          source: 'network',
          reason: 'server_unavailable',
          deviceId: null,
        };
      }

      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }

      if (!res.ok) {
        return {
          ok: false,
          source: 'server',
          reason: body?.error || `http_${res.status}`,
          status: res.status,
          deviceId: null,
        };
      }

      const parsed = parseDeviceConfigResponse(body);
      if (!parsed) {
        return {
          ok: false,
          source: 'server',
          reason: 'malformed_device_config',
          status: res.status,
          deviceId: null,
        };
      }

      await persistAuth(parsed);
      return {
        ok: true,
        source: 'server',
        deviceId: parsed.deviceId,
      };
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  }

  /**
   * @param {{ forceRefresh?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, source?: string, reason?: string, status?: number, deviceId?: string|null }>}
   */
  async function ensureDeviceCredentials(opts = {}) {
    const forceRefresh = !!opts.forceRefresh;

    if (forceRefresh) {
      // Do not clear storage here — refreshFromServer is single-flight and replaces secrets.
      deviceAuth = null;
      return refreshFromServer();
    }

    if (deviceAuth?.deviceId && deviceAuth?.deviceSecret) {
      return { ok: true, source: 'memory', deviceId: deviceAuth.deviceId };
    }

    const stored = await storage.get(['deviceId', 'deviceSecret', 'serverUrl']);
    applyStoredAuth(stored || {});
    if (deviceAuth?.deviceId && deviceAuth?.deviceSecret) {
      return { ok: true, source: 'storage', deviceId: deviceAuth.deviceId };
    }

    return refreshFromServer();
  }

  /**
   * Perform an authenticated request. On device-auth failure, refresh once and retry once.
   * @param {() => Promise<Response>} doFetch receives current auth via closure; call getAuth() inside.
   * @param {{ parseJson?: boolean }} [opts]
   */
  async function fetchWithDeviceAuth(buildRequest, opts = {}) {
    const parseJson = opts.parseJson !== false;
    const ensured = await ensureDeviceCredentials();
    if (!ensured.ok || !deviceAuth) {
      return {
        ok: false,
        refreshed: false,
        reason: ensured.reason || 'device_not_enrolled',
        status: ensured.status || 0,
        body: null,
        response: null,
      };
    }

    let response = await buildRequest(deviceAuth);
    let body = null;
    if (parseJson) {
      body = await response.json().catch(() => ({}));
    }

    if (!isDeviceAuthFailure(response.status, body)) {
      return {
        ok: response.ok,
        refreshed: false,
        status: response.status,
        body,
        response,
        reason: null,
      };
    }

    const refreshed = await ensureDeviceCredentials({ forceRefresh: true });
    if (!refreshed.ok || !deviceAuth) {
      return {
        ok: false,
        refreshed: true,
        reason: refreshed.reason || 'credential_refresh_failed',
        status: refreshed.status || response.status,
        body,
        response,
      };
    }

    // Exactly one retry after a successful refresh.
    response = await buildRequest(deviceAuth);
    body = parseJson ? await response.json().catch(() => ({})) : null;
    return {
      ok: response.ok,
      refreshed: true,
      status: response.status,
      body,
      response,
      reason: isDeviceAuthFailure(response.status, body)
        ? (body?.error || 'invalid_device_credentials')
        : null,
    };
  }

  return {
    getAuth,
    applyStoredAuth,
    clearAuth,
    ensureDeviceCredentials,
    refreshFromServer,
    fetchWithDeviceAuth,
    /** @internal test helper */
    _isRefreshInFlight: () => refreshInFlight != null,
  };
}
