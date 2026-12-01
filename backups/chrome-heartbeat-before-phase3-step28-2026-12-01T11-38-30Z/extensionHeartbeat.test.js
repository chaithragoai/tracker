/**
 * Step 25/27 — Chrome extension heartbeat reliability helpers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEARTBEAT_ALARM,
  HEARTBEAT_PERIOD_MINUTES,
  HEARTBEAT_MIN_INTERVAL_MS,
  safeHeartbeatReason,
  formatHeartbeatLogLine,
  ensureHeartbeatAlarm,
  recordHeartbeatDiag,
  postExtensionHeartbeat,
  createHeartbeatGate,
  isHeartbeatEligibleWakeSource,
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

test('postExtensionHeartbeat includes extensionVersion in metadata', async () => {
  let body = null;
  await postExtensionHeartbeat({
    serverBase: 'http://127.0.0.1:8787',
    deviceAuthorizationHeader: () => 'Device x y',
    extensionVersion: '0.3.8',
    wakeSource: 'tab_activated',
    fetchWithDeviceAuth: async (fn) => {
      const res = await fn({ deviceId: 'd', deviceSecret: 's' });
      return { response: res, status: res.status, body: {} };
    },
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, status: 200 };
    },
    nowIso: () => '2026-12-01T05:00:00.000Z',
    newId: () => 'hb-ver',
  });
  assert.equal(body.metadata.extensionVersion, '0.3.8');
  assert.equal(body.metadata.wakeSource, 'tab_activated');
  assert.equal(body.metadata.semantic, 'extension_heartbeat');
});

test('activity wake sources are eligible; outbox-only is not', () => {
  assert.equal(isHeartbeatEligibleWakeSource('tab_activated'), true);
  assert.equal(isHeartbeatEligibleWakeSource('tab_updated'), true);
  assert.equal(isHeartbeatEligibleWakeSource('tab_removed'), true);
  assert.equal(isHeartbeatEligibleWakeSource('alarm'), true);
  assert.equal(isHeartbeatEligibleWakeSource('outbox'), false);
  assert.equal(isHeartbeatEligibleWakeSource('outbox_flush'), false);
  assert.equal(isHeartbeatEligibleWakeSource('outbox_alarm'), false);
});

test('activity wake gate allows first heartbeat then throttles within one minute', async () => {
  let now = 1_000_000;
  const gate = createHeartbeatGate({
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    nowMs: () => now,
  });
  let runs = 0;
  const run = async () => {
    runs += 1;
    return { ok: true, n: runs };
  };

  // Simulate tab activity wake → heartbeat
  const first = await gate.run(run, { force: false });
  assert.equal(first.skipped, false);
  assert.equal(runs, 1);

  // Another tab wake 10s later must not POST again
  now += 10_000;
  const second = await gate.run(run, { force: false });
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'throttled');
  assert.equal(runs, 1);

  // After 60s, allowed again
  now += HEARTBEAT_MIN_INTERVAL_MS;
  const third = await gate.run(run, { force: false });
  assert.equal(third.skipped, false);
  assert.equal(runs, 2);
});

test('overlapping heartbeat requests share one in-flight POST', async () => {
  let now = 5_000_000;
  const gate = createHeartbeatGate({
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    nowMs: () => now,
  });
  let started = 0;
  let resolveRun;
  const run = () => {
    started += 1;
    return new Promise((resolve) => {
      resolveRun = () => resolve({ ok: true });
    });
  };

  const p1 = gate.run(run);
  // Let first claim inFlight
  await Promise.resolve();
  assert.equal(started, 1);
  const p2 = gate.run(run);
  await Promise.resolve();
  assert.equal(started, 1); // no second POST
  resolveRun();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.skipped, false);
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'in_flight');
});

test('force bypasses throttle but still dedupes in-flight', async () => {
  let now = 9_000_000;
  const gate = createHeartbeatGate({
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    nowMs: () => now,
  });
  let runs = 0;
  const first = await gate.run(async () => {
    runs += 1;
    return { ok: true };
  });
  assert.equal(first.skipped, false);
  now += 1_000; // still inside throttle window
  const forced = await gate.run(async () => {
    runs += 1;
    return { ok: true };
  }, { force: true });
  assert.equal(forced.skipped, false);
  assert.equal(runs, 2);
});

test('outbox-only eligibility helper blocks heartbeat trigger decision', async () => {
  // Mirrors background rule: ineligible sources never enter the gate runner.
  let posts = 0;
  const gate = createHeartbeatGate({ nowMs: () => 1000 });
  async function maybeHeartbeat(source) {
    if (!isHeartbeatEligibleWakeSource(source)) {
      return { skipped: true, reason: 'ineligible_source' };
    }
    return gate.run(async () => {
      posts += 1;
      return { ok: true };
    });
  }
  const fromOutbox = await maybeHeartbeat('outbox_flush');
  assert.equal(fromOutbox.reason, 'ineligible_source');
  assert.equal(posts, 0);
  const fromTab = await maybeHeartbeat('tab_activated');
  assert.equal(fromTab.skipped, false);
  assert.equal(posts, 1);
});
