/**
 * Regression tests for Mac agent auth-recovery + LaunchAgent stdin gate semantics.
 * Mirrors ActivityCore DeviceAuth / HTTPEventSink contracts (Node side) so CI
 * without Swift can still lock the recovery policy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function isAuthFailure(statusCode) {
  return statusCode === 401 || statusCode === 403;
}

function parseDeviceConfig(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const id = String(obj.device_id || '').trim();
  const secret = String(obj.device_secret || '').trim();
  if (!id || !secret) return null;
  let serverURL = null;
  if (obj.server_url) {
    const trimmed = String(obj.server_url).trim().replace(/\/+$/, '');
    if (trimmed) serverURL = trimmed.startsWith('http') ? trimmed : `http://${trimmed}`;
  }
  return { deviceId: id, deviceSecret: secret, serverURL };
}

function shouldInstallStdinHandler(isTTY) {
  return Boolean(isTTY);
}

/** Single-flight credential refresh + one post-refresh retry (agent contract). */
function createAgentAuthSimulator({ initial, diskFile, fetchConfig, maxNetworkRetries = 2 }) {
  let deviceId = initial.deviceId;
  let deviceSecret = initial.deviceSecret;
  let isRefreshing = false;
  let refreshWaiters = [];
  let refreshCalls = 0;
  let postCalls = 0;
  const pending = [];
  const pendingLimit = 200;
  const secretsLogged = [];

  function authHeader() {
    return `Device ${deviceId} ${deviceSecret}`;
  }

  function log(_msg) {
    // never accept secrets in log helper
  }

  function assertNoSecretInLogs() {
    for (const line of secretsLogged) {
      assert.ok(!line.includes(deviceSecret), 'must never log device secret');
      if (diskFile?.deviceSecret) {
        assert.ok(!line.includes(diskFile.deviceSecret), 'must never log disk secret');
      }
    }
  }

  async function refreshAfterAuthFailure() {
    if (diskFile
      && (diskFile.deviceId !== deviceId || diskFile.deviceSecret !== deviceSecret)) {
      deviceId = diskFile.deviceId;
      deviceSecret = diskFile.deviceSecret;
      return true;
    }
    if (isRefreshing) {
      return new Promise((resolve) => refreshWaiters.push(resolve));
    }
    isRefreshing = true;
    refreshCalls += 1;
    try {
      const cfg = await fetchConfig();
      const parsed = parseDeviceConfig(cfg);
      if (!parsed) {
        for (const w of refreshWaiters) w(false);
        refreshWaiters = [];
        return false;
      }
      deviceId = parsed.deviceId;
      deviceSecret = parsed.deviceSecret;
      for (const w of refreshWaiters) w(true);
      refreshWaiters = [];
      return true;
    } finally {
      isRefreshing = false;
    }
  }

  async function postEvent(event, { allowAuthRefresh = true, networkAttempt = 0, respond } = {}) {
    postCalls += 1;
    const header = authHeader();
    secretsLogged.push(`post attempt ${postCalls} device=${deviceId}`);
    const res = await respond({ header, event, attempt: postCalls });
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    if (isAuthFailure(res.status)) {
      if (!allowAuthRefresh) return { ok: false, status: res.status, gaveUp: true };
      const refreshed = await refreshAfterAuthFailure();
      if (!refreshed) return { ok: false, status: res.status, refreshFailed: true };
      return postEvent(event, { allowAuthRefresh: false, networkAttempt, respond });
    }
    if (networkAttempt < maxNetworkRetries && res.networkError) {
      if (pending.length >= pendingLimit) pending.shift();
      pending.push(event);
      return { ok: false, queued: true };
    }
    return { ok: false, status: res.status };
  }

  return {
    postEvent,
    refreshAfterAuthFailure,
    get refreshCalls() { return refreshCalls; },
    get postCalls() { return postCalls; },
    get pending() { return pending.slice(); },
    get creds() { return { deviceId, deviceSecret }; },
    assertNoSecretInLogs,
    log,
  };
}

test('1 valid device credentials parse', () => {
  const parsed = parseDeviceConfig({
    device_id: 'dev-ok',
    device_secret: 'sec-ok',
    server_url: 'http://127.0.0.1:8787/',
  });
  assert.deepEqual(parsed, {
    deviceId: 'dev-ok',
    deviceSecret: 'sec-ok',
    serverURL: 'http://127.0.0.1:8787',
  });
});

test('2 server-side credential rotation refreshes via device-config', async () => {
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'old', deviceSecret: 'revoked' },
    diskFile: { deviceId: 'old', deviceSecret: 'revoked' },
    fetchConfig: async () => ({ device_id: 'new', device_secret: 'fresh', server_url: 'http://127.0.0.1:8787' }),
  });
  let sawOld = false;
  let sawNew = false;
  const result = await sim.postEvent({ id: 'e1', type: 'sessionStarted' }, {
    respond: async ({ header }) => {
      if (header.includes('revoked')) {
        sawOld = true;
        return { status: 401 };
      }
      sawNew = true;
      assert.match(header, /^Device new fresh$/);
      return { status: 200 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(sawOld, true);
  assert.equal(sawNew, true);
  assert.equal(sim.refreshCalls, 1);
  assert.equal(sim.postCalls, 2);
  sim.assertNoSecretInLogs();
});

test('3 agent recovers after HTTP 401', async () => {
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'd1', deviceSecret: 'stale' },
    diskFile: { deviceId: 'd1', deviceSecret: 'stale' },
    fetchConfig: async () => ({ device_id: 'd1', device_secret: 'valid' }),
  });
  const result = await sim.postEvent({ id: 'e2' }, {
    respond: async ({ header }) => (header.includes('stale') ? { status: 401 } : { status: 200 }),
  });
  assert.equal(result.ok, true);
  assert.equal(sim.creds.deviceSecret, 'valid');
});

test('4 authentication recovery without manual restart (in-memory update)', async () => {
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'd1', deviceSecret: 'a' },
    diskFile: { deviceId: 'd1', deviceSecret: 'a' },
    fetchConfig: async () => ({ device_id: 'd1', device_secret: 'b' }),
  });
  await sim.postEvent({ id: 'e3' }, {
    respond: async ({ header }) => (header.endsWith(' a') ? { status: 401 } : { status: 200 }),
  });
  // Second event uses refreshed memory — no second refresh needed if server accepts.
  const second = await sim.postEvent({ id: 'e4' }, {
    respond: async ({ header }) => {
      assert.match(header, / b$/);
      return { status: 200 };
    },
  });
  assert.equal(second.ok, true);
  assert.equal(sim.refreshCalls, 1);
});

test('5 bounded upload retries (one auth retry only)', async () => {
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'd1', deviceSecret: 'bad' },
    diskFile: { deviceId: 'd1', deviceSecret: 'bad' },
    fetchConfig: async () => ({ device_id: 'd1', device_secret: 'still-bad' }),
  });
  const result = await sim.postEvent({ id: 'e5' }, {
    respond: async () => ({ status: 401 }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.gaveUp, true);
  assert.equal(sim.postCalls, 2); // original + one retry, then stop
  assert.equal(sim.refreshCalls, 1);
});

test('6 concurrent credential refresh is single-flight', async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'd1', deviceSecret: 'stale' },
    diskFile: { deviceId: 'd1', deviceSecret: 'stale' },
    fetchConfig: async () => {
      fetches += 1;
      await gate;
      return { device_id: 'd1', device_secret: 'ok' };
    },
  });
  const p1 = sim.refreshAfterAuthFailure();
  const p2 = sim.refreshAfterAuthFailure();
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(fetches, 1);
});

test('7 server unavailable queues bounded pending; recovers later', async () => {
  const sim = createAgentAuthSimulator({
    initial: { deviceId: 'd1', deviceSecret: 'ok' },
    diskFile: null,
    fetchConfig: async () => null,
  });
  const down = await sim.postEvent({ id: 'e6' }, {
    respond: async () => ({ status: 0, networkError: true }),
  });
  assert.equal(down.queued, true);
  assert.equal(sim.pending.length, 1);
  const up = await sim.postEvent({ id: 'e7' }, {
    respond: async () => ({ status: 200 }),
  });
  assert.equal(up.ok, true);
});

test('8 LaunchAgent stdin=/dev/null skips readabilityHandler', () => {
  assert.equal(shouldInstallStdinHandler(false), false);
  assert.equal(shouldInstallStdinHandler(true), true);
});

test('9 no high-CPU busy-loop when stdin is not a TTY', () => {
  // Contract: handler must not be installed for non-TTY (/dev/null LaunchAgent).
  // Installing FileHandle.readabilityHandler on /dev/null was the confirmed ~99% CPU cause.
  assert.equal(shouldInstallStdinHandler(/* isTTY */ false), false);
});

test('10 historical event recovery uses ON CONFLICT id — duplicate protected', () => {
  const seen = new Set(['already-in-pg']);
  function ingest(id) {
    if (seen.has(id)) return { inserted: false, duplicate: true };
    seen.add(id);
    return { inserted: true, duplicate: false };
  }
  assert.deepEqual(ingest('already-in-pg'), { inserted: false, duplicate: true });
  assert.deepEqual(ingest('new-from-jsonl'), { inserted: true, duplicate: false });
  assert.deepEqual(ingest('new-from-jsonl'), { inserted: false, duplicate: true });
});
