/**
 * Step 25/27/28 — Chrome extension heartbeat reliability + MV3 recovery.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEARTBEAT_ALARM,
  HEARTBEAT_CATCHUP_ALARM,
  HEARTBEAT_PERIOD_MINUTES,
  HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_OVERDUE_MS,
  HEARTBEAT_STATE_KEY,
  safeHeartbeatReason,
  formatHeartbeatLogLine,
  ensureHeartbeatAlarm,
  ensureHeartbeatCatchupAlarm,
  recordHeartbeatDiag,
  postExtensionHeartbeat,
  createHeartbeatGate,
  isHeartbeatEligibleWakeSource,
  loadHeartbeatState,
  saveHeartbeatState,
  evaluateHeartbeatRecovery,
  applyHeartbeatResultToState,
  emptyHeartbeatState,
  shouldRunDeferredSwStartFallback,
  createSwStartFallbackPlanner,
  SW_START_FALLBACK_DELAY_MS,
} from '../lib/extensionHeartbeat.js';

function memoryStorage(seed = {}) {
  const data = { ...seed };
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

test('ensureHeartbeatCatchupAlarm schedules one-shot recovery alarm', async () => {
  const created = [];
  const alarmsApi = {
    async create(name, opts) {
      created.push({ name, opts });
    },
  };
  const r = await ensureHeartbeatCatchupAlarm(alarmsApi, { delayInMinutes: 1 });
  assert.equal(r.ok, true);
  assert.equal(created[0].name, HEARTBEAT_CATCHUP_ALARM);
  assert.equal(created[0].opts.delayInMinutes, 1);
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

test('postExtensionHeartbeat includes version and recovery diagnostics', async () => {
  let body = null;
  await postExtensionHeartbeat({
    serverBase: 'http://127.0.0.1:8787',
    deviceAuthorizationHeader: () => 'Device x y',
    extensionVersion: '0.3.9',
    wakeSource: 'content_ping',
    recovered: true,
    overdueMs: 125000,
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
  assert.equal(body.metadata.extensionVersion, '0.3.9');
  assert.equal(body.metadata.wakeSource, 'content_ping');
  assert.equal(body.metadata.recovered, true);
  assert.equal(body.metadata.overdueMs, 125000);
});

test('activity / recovery sources eligible; outbox-only is not', () => {
  for (const s of [
    'tab_activated', 'tab_updated', 'tab_removed', 'alarm', 'alarm_catchup',
    'content_ping', 'sw_start', 'web_navigation', 'recovery',
  ]) {
    assert.equal(isHeartbeatEligibleWakeSource(s), true, s);
  }
  assert.equal(isHeartbeatEligibleWakeSource('outbox'), false);
  assert.equal(isHeartbeatEligibleWakeSource('outbox_flush'), false);
  assert.equal(isHeartbeatEligibleWakeSource('outbox_alarm'), false);
});

test('one-minute throttling after activity wake', async () => {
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
  assert.equal((await gate.run(run)).skipped, false);
  now += 10_000;
  const second = await gate.run(run);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'throttled');
  now += HEARTBEAT_MIN_INTERVAL_MS;
  assert.equal((await gate.run(run)).skipped, false);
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
  await Promise.resolve();
  const p2 = gate.run(run);
  await Promise.resolve();
  assert.equal(started, 1);
  resolveRun();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.skipped, false);
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'in_flight');
});

test('outbox-only eligibility helper blocks heartbeat trigger decision', async () => {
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
  assert.equal((await maybeHeartbeat('outbox_flush')).reason, 'ineligible_source');
  assert.equal(posts, 0);
  assert.equal((await maybeHeartbeat('tab_activated')).skipped, false);
  assert.equal(posts, 1);
});

test('persisted state survives simulated service-worker restart', async () => {
  const storage = memoryStorage();
  const t0 = 1_700_000_000_000;
  await saveHeartbeatState(storage, {
    ...emptyHeartbeatState(),
    lastAttemptAtMs: t0,
    lastSuccessAtMs: t0,
    lastWakeSource: 'alarm',
    lastExtensionVersion: '0.3.9',
  });

  // Simulate SW death: new gate hydrated from storage
  const loaded = await loadHeartbeatState(storage);
  assert.equal(loaded.lastSuccessAtMs, t0);
  assert.equal(storage._data[HEARTBEAT_STATE_KEY].lastExtensionVersion, '0.3.9');

  let now = t0 + 20_000;
  const gate = createHeartbeatGate({
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    nowMs: () => now,
    initialLastAttemptMs: loaded.lastAttemptAtMs,
  });
  const skipped = await gate.run(async () => ({ ok: true }));
  assert.equal(skipped.reason, 'throttled');

  now = t0 + HEARTBEAT_OVERDUE_MS + 5_000;
  const decision = evaluateHeartbeatRecovery({
    nowMs: now,
    lastSuccessAtMs: loaded.lastSuccessAtMs,
    lastAttemptAtMs: loaded.lastAttemptAtMs,
  });
  assert.equal(decision.shouldAttempt, true);
  assert.equal(decision.recovered, true);
  assert.equal(decision.reason, 'overdue');
});

test('quiet Chrome with delayed alarms: overdue recovery when SW finally wakes', () => {
  const lastSuccess = 1_000_000;
  // Alarm delayed 10 minutes
  const now = lastSuccess + 10 * 60_000;
  const decision = evaluateHeartbeatRecovery({
    nowMs: now,
    lastSuccessAtMs: lastSuccess,
    lastAttemptAtMs: lastSuccess, // last attempt also old
  });
  assert.equal(decision.shouldAttempt, true);
  assert.equal(decision.overdue, true);
  assert.equal(decision.recovered, true);
  assert.ok(decision.overdueByMs >= 10 * 60_000 - HEARTBEAT_OVERDUE_MS);
});

test('quiet Chrome still throttles if attempt was recent (no retry storm)', () => {
  const now = 2_000_000;
  const decision = evaluateHeartbeatRecovery({
    nowMs: now,
    lastSuccessAtMs: now - 10 * 60_000,
    lastAttemptAtMs: now - 5_000,
  });
  assert.equal(decision.shouldAttempt, false);
  assert.equal(decision.reason, 'throttled');
  assert.equal(decision.overdue, true);
});

test('tab activity wake after overdue schedules recovery attempt', () => {
  const now = 5_000_000;
  const decision = evaluateHeartbeatRecovery({
    nowMs: now,
    lastSuccessAtMs: now - 5 * 60_000,
    lastAttemptAtMs: now - 2 * 60_000,
  });
  assert.equal(decision.shouldAttempt, true);
  assert.equal(decision.recovered, true);
});

test('fresh success within overdue window is cadence not recovery', () => {
  const now = 9_000_000;
  const decision = evaluateHeartbeatRecovery({
    nowMs: now,
    lastSuccessAtMs: now - 30_000,
    lastAttemptAtMs: now - 70_000,
  });
  assert.equal(decision.shouldAttempt, true);
  assert.equal(decision.recovered, false);
  assert.equal(decision.reason, 'cadence');
});

test('applyHeartbeatResultToState increments recoveryCount on recovered success', () => {
  const prev = emptyHeartbeatState();
  const next = applyHeartbeatResultToState(prev, {
    ok: true,
    wakeSource: 'content_ping',
    extensionVersion: '0.3.9',
    recovered: true,
    atMs: 12345,
  });
  assert.equal(next.lastSuccessAtMs, 12345);
  assert.equal(next.recoveryCount, 1);
  assert.equal(next.lastExtensionVersion, '0.3.9');
  const failed = applyHeartbeatResultToState(next, {
    ok: false,
    reason: 'network_error',
    wakeSource: 'alarm',
    atMs: 20000,
  });
  assert.equal(failed.lastFailReason, 'network_error');
  assert.equal(failed.recoveryCount, 1);
});

test('duplicate prevention: gate + persisted attempt start callback', async () => {
  const storage = memoryStorage();
  let now = 100_000;
  const gate = createHeartbeatGate({
    nowMs: () => now,
    onAttemptStart: async (atMs) => {
      const prev = await loadHeartbeatState(storage);
      await saveHeartbeatState(storage, { ...prev, lastAttemptAtMs: atMs });
    },
  });
  await gate.run(async () => ({ ok: true }));
  assert.equal((await loadHeartbeatState(storage)).lastAttemptAtMs, 100_000);
  now += 1_000;
  const again = await gate.run(async () => ({ ok: true }));
  assert.equal(again.reason, 'throttled');
});


test('deferred sw_start fallback skipped when event wake already claimed', () => {
  assert.equal(shouldRunDeferredSwStartFallback({ eventWakeClaimed: true }), false);
  assert.equal(shouldRunDeferredSwStartFallback({ fallbackAlreadyRan: true }), false);
  assert.equal(shouldRunDeferredSwStartFallback({}), true);
});

test('alarm/tab/content wakes claim before deferred sw_start and record correct source', async () => {
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: 500,
    schedule: (fn, ms) => {
      timers.push({ fn, ms });
      return () => {};
    },
  });

  let postedSource = null;
  async function recover(source) {
    planner.noteEventWake(source);
    // Simulate successful recovery post with this wakeSource
    postedSource = source;
    return { skipped: false, result: { ok: true, wakeSource: source } };
  }

  planner.scheduleFallback(() => recover('sw_start'));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 500);

  // Alarm wake arrives first (as Chrome delivers onAlarm after SW start)
  await recover('alarm');
  assert.equal(planner.wasEventWakeClaimed(), true);
  assert.equal(postedSource, 'alarm');

  // Deferred sw_start must not overwrite attribution
  const fallbackResult = await timers[0].fn();
  assert.equal(fallbackResult.skipped, true);
  assert.equal(fallbackResult.reason, 'event_wake_claimed');
  assert.equal(postedSource, 'alarm');
});

test('content_ping claims wakeSource over deferred sw_start', async () => {
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: SW_START_FALLBACK_DELAY_MS,
    schedule: (fn, ms) => {
      timers.push({ fn, ms });
      return () => {};
    },
  });
  let posted = null;
  async function recover(source) {
    planner.noteEventWake(source);
    posted = source;
    return { skipped: false };
  }
  planner.scheduleFallback(() => recover('sw_start'));
  await recover('content_ping');
  const fb = await timers[0].fn();
  assert.equal(fb.reason, 'event_wake_claimed');
  assert.equal(posted, 'content_ping');
});

test('deferred sw_start fallback still runs when no event wake claims', async () => {
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: 500,
    schedule: (fn) => {
      timers.push(fn);
      return () => {};
    },
  });
  let posted = null;
  planner.scheduleFallback(async () => {
    posted = 'sw_start';
    return { skipped: false, result: { ok: true } };
  });
  assert.equal(planner.wasEventWakeClaimed(), false);
  const result = await timers[0]();
  assert.equal(posted, 'sw_start');
  assert.equal(result.skipped, false);
  assert.equal(planner.didFallbackRun(), true);

  // Second fire should no-op
  const again = await timers[0]();
  // already ran → shouldRun false inside schedule callback path: we call fn again manually
  // planner marks fallbackAlreadyRan so second explicit shouldRun is false
  assert.equal(
    shouldRunDeferredSwStartFallback({
      eventWakeClaimed: planner.wasEventWakeClaimed(),
      fallbackAlreadyRan: planner.didFallbackRun(),
    }),
    false,
  );
  assert.equal(again.skipped, true);
});

test('tab_activated notes event wake for planner', () => {
  const planner = createSwStartFallbackPlanner({ schedule: () => () => {} });
  assert.equal(planner.noteEventWake('tab_activated'), true);
  assert.equal(planner.noteEventWake('sw_start'), false);
  assert.equal(planner.noteEventWake('outbox_flush'), false);
  assert.equal(planner.wasEventWakeClaimed(), true);
});
