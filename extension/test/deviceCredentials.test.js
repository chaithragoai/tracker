import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDeviceAuthFailure,
  parseDeviceConfigResponse,
  deviceAuthorizationHeader,
  createDeviceCredentialManager,
} from '../lib/deviceCredentials.js';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      const out = {};
      for (const k of keys) out[k] = data[k];
      return out;
    },
    async set(obj) {
      Object.assign(data, obj);
    },
    async remove(keys) {
      for (const k of keys) delete data[k];
    },
  };
}

test('isDeviceAuthFailure detects invalid_device_credentials', () => {
  assert.equal(
    isDeviceAuthFailure(401, { error: 'invalid_device_credentials', message: 'Invalid device credentials' }),
    true,
  );
  assert.equal(isDeviceAuthFailure(401, { error: 'unknown_device' }), true);
  assert.equal(isDeviceAuthFailure(403, { error: 'device_revoked' }), true);
  assert.equal(isDeviceAuthFailure(400, { error: 'empty_snapshot' }), false);
  assert.equal(isDeviceAuthFailure(200, { ok: true }), false);
});

test('parseDeviceConfigResponse validates shape', () => {
  assert.equal(parseDeviceConfigResponse(null), null);
  assert.equal(parseDeviceConfigResponse({ device_id: 'a' }), null);
  assert.equal(parseDeviceConfigResponse({ device_secret: 's' }), null);
  const parsed = parseDeviceConfigResponse({
    device_id: 'dev-1',
    device_secret: 'sec-1',
    server_url: 'http://127.0.0.1:8787/',
    display_name: 'Mac',
  });
  assert.deepEqual(parsed, {
    deviceId: 'dev-1',
    deviceSecret: 'sec-1',
    serverUrl: 'http://127.0.0.1:8787',
    displayName: 'Mac',
  });
});

test('deviceAuthorizationHeader format', () => {
  assert.equal(
    deviceAuthorizationHeader({ deviceId: 'id', deviceSecret: 'sec' }),
    'Device id sec',
  );
});

test('existing valid credentials: ensure does not hit server', async () => {
  let fetches = 0;
  const storage = memoryStorage({
    deviceId: 'dev-ok',
    deviceSecret: 'sec-ok',
    serverUrl: 'http://127.0.0.1:8787',
  });
  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('should not fetch');
    },
  });
  const result = await mgr.ensureDeviceCredentials();
  assert.equal(result.ok, true);
  assert.equal(result.source, 'storage');
  assert.equal(fetches, 0);
  assert.equal(mgr.getAuth().deviceId, 'dev-ok');
});

test('rotated server credential: refresh once then sync succeeds', async () => {
  const storage = memoryStorage({
    deviceId: 'dev-stale',
    deviceSecret: 'old-secret',
  });
  let sessionPosts = 0;
  let configGets = 0;
  const auths = [];

  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/api/local/device-config')) {
      configGets += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            device_id: 'dev-fresh',
            device_secret: 'new-secret',
            server_url: 'http://127.0.0.1:8787',
          };
        },
      };
    }
    if (String(url).includes('/api/paca/session-sync')) {
      sessionPosts += 1;
      const auth = String(init.headers?.Authorization || '');
      auths.push(auth);
      if (auth === 'Device dev-stale old-secret') {
        return {
          ok: false,
          status: 401,
          async json() {
            return { error: 'invalid_device_credentials', message: 'Invalid device credentials' };
          },
        };
      }
      if (auth === 'Device dev-fresh new-secret') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, taskCount: 10, applied: true };
          },
        };
      }
      return {
        ok: false,
        status: 401,
        async json() {
          return { error: 'invalid_device_credentials' };
        },
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl,
  });

  const result = await mgr.fetchWithDeviceAuth((auth) => fetchImpl('http://127.0.0.1:8787/api/paca/session-sync', {
    method: 'POST',
    headers: { Authorization: deviceAuthorizationHeader(auth) },
    body: '{}',
  }));

  assert.equal(result.ok, true);
  assert.equal(result.refreshed, true);
  assert.equal(result.body.taskCount, 10);
  assert.equal(sessionPosts, 2);
  assert.equal(configGets, 1);
  assert.equal(storage.data.deviceId, 'dev-fresh');
  assert.equal(storage.data.deviceSecret, 'new-secret');
  assert.deepEqual(auths, [
    'Device dev-stale old-secret',
    'Device dev-fresh new-secret',
  ]);
});

test('invalid credentials after refresh: retry once then stop', async () => {
  const storage = memoryStorage({
    deviceId: 'dev-stale',
    deviceSecret: 'old-secret',
  });
  let sessionPosts = 0;
  let configGets = 0;

  const fetchImpl = async (url) => {
    if (String(url).includes('/api/local/device-config')) {
      configGets += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { device_id: 'still-bad', device_secret: 'also-bad' };
        },
      };
    }
    sessionPosts += 1;
    return {
      ok: false,
      status: 401,
      async json() {
        return { error: 'invalid_device_credentials', message: 'Invalid device credentials' };
      },
    };
  };

  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl,
  });

  const result = await mgr.fetchWithDeviceAuth((auth) => fetchImpl('http://127.0.0.1:8787/api/paca/session-sync', {
    headers: { Authorization: deviceAuthorizationHeader(auth) },
  }));

  assert.equal(result.ok, false);
  assert.equal(result.refreshed, true);
  assert.equal(result.reason, 'invalid_device_credentials');
  assert.equal(sessionPosts, 2);
  assert.equal(configGets, 1);
});

test('server unavailable during refresh: clear error, no infinite loop', async () => {
  const storage = memoryStorage({
    deviceId: 'dev-stale',
    deviceSecret: 'old-secret',
  });
  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });

  const ensured = await mgr.ensureDeviceCredentials();
  assert.equal(ensured.ok, true);

  const result = await mgr.fetchWithDeviceAuth(async () => ({
    ok: false,
    status: 401,
    async json() {
      return { error: 'invalid_device_credentials' };
    },
  }));

  assert.equal(result.ok, false);
  assert.equal(result.refreshed, true);
  assert.equal(result.reason, 'server_unavailable');
});

test('concurrent refresh is single-flight', async () => {
  const storage = memoryStorage();
  let configGets = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });

  const fetchImpl = async (url) => {
    if (!String(url).includes('/api/local/device-config')) throw new Error('bad url');
    configGets += 1;
    await gate;
    return {
      ok: true,
      status: 200,
      async json() {
        return { device_id: 'dev-1', device_secret: 'sec-1' };
      },
    };
  };

  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl,
  });

  const p1 = mgr.ensureDeviceCredentials({ forceRefresh: true });
  const p2 = mgr.ensureDeviceCredentials({ forceRefresh: true });
  // Let both enter refreshFromServer and block on the gate.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(mgr._isRefreshInFlight(), true);
  assert.equal(configGets, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(configGets, 1);
  assert.equal(storage.data.deviceId, 'dev-1');
});

test('popup Sync credentials forceRefresh overwrites stored secret', async () => {
  const storage = memoryStorage({
    deviceId: 'old-id',
    deviceSecret: 'old-secret',
  });
  let configGets = 0;
  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl: async () => {
      configGets += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { device_id: 'new-id', device_secret: 'new-secret' };
        },
      };
    },
  });

  await mgr.ensureDeviceCredentials();
  assert.equal(mgr.getAuth().deviceId, 'old-id');

  const refreshed = await mgr.ensureDeviceCredentials({ forceRefresh: true });
  assert.equal(refreshed.ok, true);
  assert.equal(configGets, 1);
  assert.equal(storage.data.deviceId, 'new-id');
  assert.equal(storage.data.deviceSecret, 'new-secret');
  assert.equal(mgr.getAuth().deviceId, 'new-id');
});

test('extension reload: valid stored credentials usable without refresh', async () => {
  const storage = memoryStorage({
    deviceId: 'dev-ok',
    deviceSecret: 'sec-ok',
    serverUrl: 'http://127.0.0.1:8787',
  });
  let configGets = 0;

  // New service-worker instance after reload shares LevelDB/storage.
  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl: async (url) => {
      if (String(url).includes('/api/local/device-config')) {
        configGets += 1;
        throw new Error('should not refresh');
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, taskCount: 2 };
        },
      };
    },
  });

  const result = await mgr.fetchWithDeviceAuth(async (auth) => {
    assert.equal(auth.deviceId, 'dev-ok');
    assert.equal(auth.deviceSecret, 'sec-ok');
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, taskCount: 2 };
      },
    };
  });

  assert.equal(result.ok, true);
  assert.equal(result.refreshed, false);
  assert.equal(configGets, 0);
});

test('malformed device-config response fails safely', async () => {
  const storage = memoryStorage();
  const mgr = createDeviceCredentialManager({
    storage,
    getServerBase: () => 'http://127.0.0.1:8787',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { device_id: '', device_secret: '' };
      },
    }),
  });
  const result = await mgr.ensureDeviceCredentials({ forceRefresh: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'malformed_device_config');
  assert.equal(mgr.getAuth(), null);
});
