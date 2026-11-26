/**
 * Paca browser-session client (Chrome extension).
 * Uses credentialed fetch so the browser attaches HttpOnly cookies.
 * Never reads, logs, or transmits cookie/token values.
 */
import { collectAssignedPacaTasks } from './pacaAssignedCollect.js';

export const PACA_ORIGIN = 'https://paca.goai.solutions';
const ACCEPT = { Accept: 'application/json' };

function unwrapBody(body) {
  if (body && body.data !== undefined && (body.success === true || body.success === undefined)) {
    return body.data;
  }
  return body;
}

function safeErrorCode(body, status) {
  return body?.error_code || body?.errorCode || `HTTP_${status}`;
}

function safeErrorMessage(body, status) {
  const msg = body?.error || body?.message || `Paca HTTP ${status}`;
  return String(msg).replace(/paca_[A-Za-z0-9_-]{8,}/g, '[REDACTED]').slice(0, 200);
}

/**
 * One session refresh. Cookies stay in the browser; we never inspect them.
 * @returns {Promise<boolean>}
 */
export async function refreshPacaSession() {
  try {
    const res = await fetch(`${PACA_ORIGIN}/api/v1/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: ACCEPT,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Credentialed GET against Paca. On 401: one refresh + one retry.
 * Throws { errorCode: 'needs_login' } when session cannot be restored.
 */
export async function pacaSessionGetJson(path, query = null) {
  const url = new URL(path.startsWith('http') ? path : `${PACA_ORIGIN}${path.startsWith('/') ? path : `/${path}`}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }

  const doFetch = () => fetch(url.toString(), {
    method: 'GET',
    credentials: 'include',
    headers: ACCEPT,
  });

  let res = await doFetch();
  if (res.status === 401) {
    const ok = await refreshPacaSession();
    if (!ok) {
      const err = new Error('Paca login required in Chrome');
      err.errorCode = 'needs_login';
      err.status = 401;
      throw err;
    }
    res = await doFetch();
    if (res.status === 401) {
      const err = new Error('Paca login required in Chrome');
      err.errorCode = 'needs_login';
      err.status = 401;
      throw err;
    }
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!res.ok || (body && body.success === false)) {
    const err = new Error(safeErrorMessage(body, res.status));
    err.errorCode = safeErrorCode(body, res.status);
    err.status = res.status;
    if (res.status === 401) err.errorCode = 'needs_login';
    throw err;
  }

  return unwrapBody(body);
}

/**
 * Collect assigned cards using the Chrome Paca session.
 */
export async function fetchAssignedViaChromeSession() {
  try {
    const result = await collectAssignedPacaTasks({ getJson: pacaSessionGetJson });
    return {
      ok: true,
      needsLogin: false,
      source: 'paca_session',
      readOnly: true,
      ...result,
    };
  } catch (err) {
    if (err?.errorCode === 'needs_login' || err?.status === 401) {
      return {
        ok: false,
        needsLogin: true,
        source: 'paca_session',
        readOnly: true,
        errorCode: 'needs_login',
        message: 'Log in to Paca in Chrome, then sync again.',
        tasks: [],
        taskCount: 0,
        projectCount: 0,
        errors: [],
        user: null,
      };
    }
    return {
      ok: false,
      needsLogin: false,
      source: 'paca_session',
      readOnly: true,
      errorCode: err?.errorCode || 'session_fetch_failed',
      message: String(err?.message || 'session_fetch_failed').slice(0, 200),
      tasks: [],
      taskCount: 0,
      projectCount: 0,
      errors: [],
      user: null,
    };
  }
}
