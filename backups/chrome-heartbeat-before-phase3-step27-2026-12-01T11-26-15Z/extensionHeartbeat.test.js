/**
 * Step 25 — Chrome extension heartbeat reliability helpers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEARTBEAT_ALARM,
  HEARTBEAT_PERIOD_MINUTES,
  safeHeartbeatReason,
  formatHeartbeatLogLine,
  ensureHeartbeatAlarm,
  recordHeartbeatDiag,
  postExtensionHeartbeat,
} from '../lib/extensionHeartbeat.js';

function memoryStorage() {
  const data = {};
  return {
    async get(keys) {
      const out = {};
      for (const k of keys) out[k] = data[k];
      return out;
    },
    async set(obj) {
      Object.assign(data, obj);
    },
    _data: data,
  };
}

test('safeHeartbeatReason redacts device auth and maps network', () => {
  assert.equal(safeHeartbeatReason('Device abc secret123', 0).includes('redacted'), true);
  assert.equal(safeHeartbeatReason('Failed to fetch', 0), 'network_error');
  assert.equal(safeHeartbeatReason('x', 401), 'http_401');
  assert.equal(safeHeartbeatReason('x', 403), 'http_403');
});

test('formatHeartbeatLogLine has no secrets', () => {
  const line = formatHeartbeatLogLine({
    at: '2026-12-01T05:00:00.000Z',
    ok: false,
    status: 401,
    reason: 'Device id secret',
  });
  assert.match(line, /fail/);
  assert.match(line, /http_401/);
  assert.ok(!line.includes('secret'));
});

test('ensureHeartbeatAlarm always creates (replace) and prevents duplicates by name', async () => {
  const created = [];
  const alarmsApi = {
    async create(name, opts) {
      created.push({ name, opts });
    },
  };
  const r1 = await ensureHeartbeatAlarm(alarmsApi);
  const r2 = await ensureHeartbeatAlarm(alarmsApi);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(created.length, 2);
  assert.equal(created[0].name, HEARTBEAT_ALARM);
  assert.equal(created[0].opts.periodInMinutes, HEARTBEAT_PERIOD_MINUTES);
});

test('recordHeartbeatDiag keeps a ring buffer', async () => {
  const storage = memoryStorage();
  for (let i = 0; i < 5; i += 1) {
    await recordHeartbeatDiag(storage, { at: `t${i}`, ok: i % 2 === 0, status: 200 }, { max: 3 });
  }
  assert.equal(storage._data.heartbeatDiag.length, 3);
});

test('postExtensionHeartbeat success checks response.ok', async () => {
  const r = await postExtensionHeartbeat({
    serverBase: 'http://127.0.0.1:8787',
    deviceAuthorizationHeader: () => 'Device x y',
    fetchWithDeviceAuth: async () => ({
      response: { ok: true, status: 200 },
      status: 200,
      body: {},
    }),
    nowIso: () => '2026-12-01T05:00:00.000Z',
    newId: () => 'hb-1',
  });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
});

test('postExtensionHeartbeat HTTP 401/403', async () => {
  for (const status of [401, 403]) {
    const r = await postExtensionHeartbeat({
      serverBase: 'http://127.0.0.1:8787',
      deviceAuthorizationHeader: () => 'Device x y',
      fetchWithDeviceAuth: async () => ({
        response: { ok: false, status },
        status,
        body: { error: 'unauthorized' },
        reason: 'unauthorized',
      }),
      nowIso: () => '2026-12-01T05:00:00.000Z',
      newId: () => 'hb-x',
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, status);
    assert.equal(r.reason, `http_${status}`);
  }
});

test('postExtensionHeartbeat network failure', async () => {
  const r = await postExtensionHeartbeat({
    serverBase: 'http://127.0.0.1:8787',
    deviceAuthorizationHeader: () => 'Device x y',
    fetchWithDeviceAuth: async () => {
      throw new TypeError('Failed to fetch');
    },
    nowIso: () => '2026-12-01T05:00:00.000Z',
    newId: () => 'hb-n',
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'network_error');
});

test('postExtensionHeartbeat missing response treated as failure', async () => {
  const r = await postExtensionHeartbeat({
    serverBase: 'http://127.0.0.1:8787',
    deviceAuthorizationHeader: () => 'Device x y',
    fetchWithDeviceAuth: async () => ({
      response: null,
      status: 0,
      reason: 'device_not_enrolled',
    }),
    nowIso: () => '2026-12-01T05:00:00.000Z',
    newId: () => 'hb-m',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /device_auth|device_not_enrolled|request_failed/);
});
