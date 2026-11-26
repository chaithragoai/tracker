/**
 * Read-only Paca HTTP client.
 * Credentials come from process.env or server/.env — never returned to callers as secrets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.join(__dirname, '../../.env');

let envLoadedFrom = null;

/**
 * Load KEY=VALUE pairs from server/.env into process.env if not already set.
 * Safe to call multiple times; re-reads when path changes. Never logs values.
 */
export function loadPacaEnvFile(envPath = process.env.PACA_ENV_FILE || DEFAULT_ENV_PATH) {
  const resolved = path.resolve(envPath);
  if (envLoadedFrom === resolved) return { loaded: true, path: resolved, exists: fs.existsSync(resolved) };
  try {
    if (!fs.existsSync(resolved)) {
      envLoadedFrom = resolved;
      return { loaded: false, path: resolved, exists: false };
    }
    const text = fs.readFileSync(resolved, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#') || !s.includes('=')) continue;
      const i = s.indexOf('=');
      const key = s.slice(0, i).trim();
      let val = s.slice(i + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && (process.env[key] === undefined || process.env[key] === '')) {
        process.env[key] = val;
      }
    }
    envLoadedFrom = resolved;
    return { loaded: true, path: resolved, exists: true };
  } catch {
    // Missing/unreadable .env is fine — caller reports not_configured
    envLoadedFrom = resolved;
    return { loaded: false, path: resolved, exists: false };
  }
}

/** Test helper — allow reloading .env after env mutations in unit tests. */
export function resetPacaEnvLoadState() {
  envLoadedFrom = null;
}

/**
 * Re-read PACA_API_URL / PACA_API_KEY from server/.env and overwrite process.env.
 * Fixes the recurring case where the key was rotated in .env while the server
 * kept a revoked key in memory (loadPacaEnvFile only fills empty env vars once).
 * Never logs values. Empty file values are ignored (do not wipe a test/env key).
 */
export function reloadPacaCredentialsFromEnv(envPath = process.env.PACA_ENV_FILE || DEFAULT_ENV_PATH) {
  const resolved = path.resolve(envPath);
  if (!fs.existsSync(resolved)) {
    return { reloaded: false, exists: false, changed: false, path: resolved };
  }
  let fileUrl = null;
  let fileKey = null;
  try {
    const text = fs.readFileSync(resolved, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#') || !s.includes('=')) continue;
      const i = s.indexOf('=');
      const key = s.slice(0, i).trim();
      let val = s.slice(i + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key === 'PACA_API_URL') fileUrl = val;
      if (key === 'PACA_API_KEY') fileKey = val;
    }
  } catch {
    return { reloaded: false, exists: true, changed: false, path: resolved };
  }

  let changed = false;
  if (fileUrl != null && String(fileUrl).trim()) {
    const next = String(fileUrl).trim().replace(/\/+$/, '');
    if (process.env.PACA_API_URL !== next) {
      process.env.PACA_API_URL = next;
      changed = true;
    }
  }
  if (fileKey != null && String(fileKey).trim()) {
    const next = String(fileKey).trim();
    if (process.env.PACA_API_KEY !== next) {
      process.env.PACA_API_KEY = next;
      changed = true;
    }
  }
  envLoadedFrom = resolved;
  return { reloaded: true, exists: true, changed, path: resolved };
}

export function getPacaConfig() {
  loadPacaEnvFile();
  const baseUrl = String(process.env.PACA_API_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(process.env.PACA_API_KEY || '').trim();
  return {
    configured: Boolean(baseUrl && apiKey),
    baseUrl: baseUrl || null,
    // Never expose the key — only a safe presence flag / prefix for diagnostics
    hasApiKey: Boolean(apiKey),
    keyPrefix: apiKey ? `${apiKey.slice(0, 5)}…` : null,
  };
}

function getApiKey() {
  loadPacaEnvFile();
  return String(process.env.PACA_API_KEY || '').trim();
}

/** Remove credential material from strings before logging or returning errors. */
export function redactSecrets(text, apiKey = getApiKey()) {
  let out = String(text ?? '');
  if (apiKey && apiKey.length >= 8) {
    out = out.split(apiKey).join('[REDACTED]');
  }
  out = out.replace(/paca_[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  return out;
}

export class PacaApiError extends Error {
  constructor(message, { status = 0, errorCode = null, requestId = null } = {}) {
    super(redactSecrets(message));
    this.name = 'PacaApiError';
    this.status = status;
    this.errorCode = errorCode;
    this.requestId = requestId;
  }
}

/**
 * Minimal GET against Paca. Inject fetch for tests.
 * @param {string} path - path under host, e.g. /api/v1/users/me
 */
export async function pacaGet(path, { query = null, fetchImpl = globalThis.fetch, timeoutMs = 45000 } = {}) {
  const cfg = getPacaConfig();
  if (!cfg.configured) {
    throw new PacaApiError('Paca is not configured. Set PACA_API_URL and PACA_API_KEY in server/.env', {
      status: 0,
      errorCode: 'NOT_CONFIGURED',
    });
  }
  const apiKey = getApiKey();
  const url = new URL(path.startsWith('http') ? path : `${cfg.baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-API-Key': apiKey,
        'User-Agent': 'MacActivityTracker/paca-readonly',
      },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw new PacaApiError(redactSecrets(err.message || 'network_error'), {
      status: 0,
      errorCode: 'NETWORK_ERROR',
    });
  }
  clearTimeout(timer);

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!res.ok) {
    const msg = body?.error || body?.message || `Paca HTTP ${res.status}`;
    throw new PacaApiError(redactSecrets(msg), {
      status: res.status,
      errorCode: body?.error_code || `HTTP_${res.status}`,
      requestId: body?.request_id || null,
    });
  }

  if (body && body.success === false) {
    throw new PacaApiError(redactSecrets(body.error || 'Paca request failed'), {
      status: res.status,
      errorCode: body.error_code || 'PACA_ERROR',
      requestId: body.request_id || null,
    });
  }

  return body?.data !== undefined ? body.data : body;
}

/** Public connection status — never includes the API key. */
export async function getPacaConnectionStatus({ fetchImpl = globalThis.fetch } = {}) {
  // Always pick up rotated keys from server/.env before probing.
  const credReload = reloadPacaCredentialsFromEnv();
  const cfg = getPacaConfig();
  if (!cfg.configured) {
    return {
      configured: false,
      connected: false,
      baseUrl: cfg.baseUrl,
      error: 'not_configured',
      message: 'Set PACA_API_URL and PACA_API_KEY in server/.env',
      credentialsReloaded: !!credReload.changed,
    };
  }
  try {
    const me = await pacaGet('/api/v1/users/me', { fetchImpl });
    return {
      configured: true,
      connected: true,
      baseUrl: cfg.baseUrl,
      // Safe non-secret profile hints only
      user: {
        hasId: Boolean(me?.id),
        username: me?.username ? String(me.username) : null,
      },
      credentialsReloaded: !!credReload.changed,
    };
  } catch (err) {
    // One retry after forced credential reload — covers revoked-key → new-key
    // without requiring a full server restart.
    const retryReload = reloadPacaCredentialsFromEnv();
    if (retryReload.changed) {
      try {
        const me = await pacaGet('/api/v1/users/me', { fetchImpl });
        return {
          configured: true,
          connected: true,
          baseUrl: getPacaConfig().baseUrl,
          user: {
            hasId: Boolean(me?.id),
            username: me?.username ? String(me.username) : null,
          },
          credentialsReloaded: true,
        };
      } catch (err2) {
        err = err2;
      }
    }
    const code = err.errorCode || 'auth_failed';
    const hint = code === 'API_KEY_REVOKED' || err.status === 401
      ? ' Update PACA_API_KEY in server/.env (Tracker reloads it on the next status check / sync).'
      : '';
    return {
      configured: true,
      connected: false,
      baseUrl: getPacaConfig().baseUrl,
      error: code,
      message: `${redactSecrets(err.message || 'connection_failed')}.${hint}`.replace(/\.\./g, '.'),
      status: err.status || null,
      credentialsReloaded: !!(credReload.changed || retryReload.changed),
      cacheAvailable: true,
    };
  }
}
