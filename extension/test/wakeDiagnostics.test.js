/**
 * Step 29/31 — wake-source diagnostic ring buffer + privacy + serialized writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WAKE_DIAG_STORAGE_KEY,
  WAKE_DIAG_MAX,
  safeMessagingError,
  sanitizeWakeDiagEntry,
  buildContentScriptReadyDiag,
  recordWakeDiag,
  loadWakeDiagnostics,
} from '../lib/wakeDiagnostics.js';
import {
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

/** Storage that yields on every get/set to surface unsynchronized RMW races. */
function slowMemoryStorage(seed = {}, delayMs = 5) {
  const data = { ...seed };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    async get(keys) {
      await sleep(delayMs);
      const out = {};
      for (const k of keys) out[k] = Array.isArray(data[k]) ? data[k].slice() : data[k];
      return out;
    },
    async set(obj) {
      await sleep(delayMs);
      for (const [k, v] of Object.entries(obj)) {
        data[k] = Array.isArray(v) ? v.slice() : v;
      }
    },
    _data: data,
  };
}

test('safeMessagingError maps known chrome errors without leaking raw text', () => {
  assert.equal(
    safeMessagingError('Extension context invalidated.'),
    'extension_context_invalidated',
  );
  assert.equal(
    safeMessagingError('Could not establish connection. Receiving end does not exist.'),
    'receiving_end_missing',
  );
  assert.equal(
    safeMessagingError('The message port closed before a response was received.'),
    'message_port_closed',
  );
  assert.equal(
    safeMessagingError('Could not establish connection to https://evil.example/secret'),
    'connection_failed',
  );
  const generic = safeMessagingError('Unexpected boom with token=abc and url=https://x.test');
  assert.equal(generic, 'messaging_error');
  assert.ok(!generic.includes('https://'));
  assert.ok(!generic.includes('token'));
  assert.equal(safeMessagingError(null), null);
});

test('sanitizeWakeDiagEntry drops URLs, page fields and unknown kinds', () => {
  assert.equal(sanitizeWakeDiagEntry({ kind: 'nope' }), null);

  const clean = sanitizeWakeDiagEntry({
    kind: 'content_ping',
    at: '2026-12-01T13:00:00.000Z',
    visibilityState: 'visible',
    sent: true,
    url: 'https://chatgpt.com/c/secret',
    title: 'Secret chat title',
    text: 'user typed this',
    href: 'https://evil.test/?token=abc',
    messagingError: 'Extension context invalidated.',
    Authorization: 'Bearer secret',
  });
  assert.equal(clean.kind, 'content_ping');
  assert.equal(clean.visibilityState, 'visible');
  assert.equal(clean.sent, true);
  assert.equal(clean.messagingError, 'extension_context_invalidated');
  assert.equal(clean.url, undefined);
  assert.equal(clean.title, undefined);
  assert.equal(clean.text, undefined);
  assert.equal(clean.href, undefined);
  assert.equal(clean.Authorization, undefined);
  assert.ok(!JSON.stringify(clean).includes('chatgpt'));
  assert.ok(!JSON.stringify(clean).includes('secret'));
});

test('sanitizeWakeDiagEntry keeps recover_decision / note_event_wake fields', () => {
  const entry = sanitizeWakeDiagEntry({
    kind: 'recover_decision',
    source: 'content_ping',
    claimed: true,
    shouldAttempt: false,
    skipped: true,
    reason: 'throttled',
    overdue: true,
    overdueMs: 1200,
    throttled: true,
    posted: false,
  });
  assert.equal(entry.source, 'content_ping');
  assert.equal(entry.claimed, true);
  assert.equal(entry.throttled, true);
  assert.equal(entry.overdueMs, 1200);
  assert.equal(entry.posted, false);
});

test('recordWakeDiag keeps a bounded ring buffer', async () => {
  const storage = memoryStorage();
  for (let i = 0; i < 5; i += 1) {
    const r = await recordWakeDiag(
      storage,
      { kind: 'content_ready', visibilityState: 'visible', at: `t${i}` },
      { max: 3 },
    );
    assert.equal(r.ok, true);
  }
  assert.equal(storage._data[WAKE_DIAG_STORAGE_KEY].length, 3);
  assert.equal(storage._data[WAKE_DIAG_STORAGE_KEY][0].at, 't2');
  assert.equal(storage._data[WAKE_DIAG_STORAGE_KEY][2].at, 't4');
});

test('recordWakeDiag rejects unsafe / invalid entries', async () => {
  const storage = memoryStorage();
  const bad = await recordWakeDiag(storage, {
    kind: 'page_html',
    html: '<p>secret</p>',
    url: 'https://example.com',
  });
  assert.equal(bad.ok, false);
  assert.equal(storage._data[WAKE_DIAG_STORAGE_KEY], undefined);
});

test('loadWakeDiagnostics returns sanitized entries for read-only inspection', async () => {
  const storage = memoryStorage({
    [WAKE_DIAG_STORAGE_KEY]: [
      {
        kind: 'fallback_result',
        source: 'sw_start',
        skipped: true,
        reason: 'event_wake_claimed',
        url: 'https://should-strip.test',
      },
      { kind: 'invalid' },
    ],
  });
  const loaded = await loadWakeDiagnostics(storage);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.max, WAKE_DIAG_MAX);
  assert.equal(loaded.count, 1);
  assert.equal(loaded.entries[0].reason, 'event_wake_claimed');
  assert.equal(loaded.entries[0].url, undefined);
});

test('planner onDiag records noteEventWake claims without POST and fallback skip', async () => {
  const events = [];
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: SW_START_FALLBACK_DELAY_MS,
    schedule: (fn, ms) => {
      timers.push({ fn, ms });
      return () => {};
    },
    onDiag: (e) => events.push(e),
  });

  const sched = planner.scheduleFallback(async () => ({ ran: true }));
  assert.equal(sched.delayMs, SW_START_FALLBACK_DELAY_MS);
  assert.equal(timers[0].ms, SW_START_FALLBACK_DELAY_MS);
  assert.equal(events.some((e) => e.kind === 'fallback_schedule' && e.already === false), true);

  assert.equal(planner.noteEventWake('alarm'), true);
  const claim = events.filter((e) => e.kind === 'note_event_wake').pop();
  assert.equal(claim.claimed, true);
  assert.equal(claim.source, 'alarm');

  const fb = await timers[0].fn();
  assert.equal(fb.skipped, true);
  assert.equal(fb.reason, 'event_wake_claimed');
  const result = events.filter((e) => e.kind === 'fallback_result').pop();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'event_wake_claimed');
});

test('planner onDiag records fallback execution when no event claims', async () => {
  const events = [];
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: 500,
    schedule: (fn) => {
      timers.push(fn);
      return () => {};
    },
    onDiag: (e) => events.push(e),
  });
  planner.scheduleFallback(async () => ({ ok: true }));
  await timers[0]();
  const result = events.filter((e) => e.kind === 'fallback_result').pop();
  assert.equal(result.skipped, false);
  assert.equal(result.source, 'sw_start');
});

test('simultaneous recordWakeDiag writes preserve every entry (serialized queue)', async () => {
  const storage = slowMemoryStorage({}, 8);
  const kinds = [
    'fallback_schedule',
    'fallback_result',
    'note_event_wake',
    'recover_decision',
    'content_ready',
  ];
  const results = await Promise.all(
    kinds.map((kind, i) => recordWakeDiag(storage, {
      kind,
      at: `2026-12-01T14:00:0${i}.000Z`,
      source: kind === 'note_event_wake' ? 'tab_activated' : 'sw_start',
      claimed: kind === 'note_event_wake',
      skipped: kind === 'recover_decision',
      reason: kind === 'fallback_result' ? null : undefined,
      delayMs: kind === 'fallback_schedule' ? 500 : undefined,
    })),
  );
  assert.equal(results.every((r) => r.ok), true);
  const list = storage._data[WAKE_DIAG_STORAGE_KEY];
  assert.equal(list.length, kinds.length);
  assert.deepEqual(list.map((e) => e.kind), kinds);
});

test('recordWakeDiag queue recovers after a failed write', async () => {
  const data = {};
  let failNextSet = true;
  const storage = {
    async get(keys) {
      const out = {};
      for (const k of keys) out[k] = data[k];
      return out;
    },
    async set(obj) {
      if (failNextSet) {
        failNextSet = false;
        throw new Error('simulated_storage_failure');
      }
      Object.assign(data, obj);
    },
    _data: data,
  };

  const failed = await recordWakeDiag(storage, {
    kind: 'fallback_result',
    source: 'sw_start',
    skipped: false,
    at: 't-fail',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'storage_error');

  const ok = await recordWakeDiag(storage, {
    kind: 'recover_decision',
    source: 'alarm',
    skipped: false,
    posted: true,
    at: 't-ok',
  });
  assert.equal(ok.ok, true);
  assert.equal(data[WAKE_DIAG_STORAGE_KEY].length, 1);
  assert.equal(data[WAKE_DIAG_STORAGE_KEY][0].kind, 'recover_decision');
  assert.equal(data[WAKE_DIAG_STORAGE_KEY][0].at, 't-ok');
});

test('fallback_result + note_event_wake + recover_decision retained through queued writes', async () => {
  const storage = slowMemoryStorage({}, 5);
  const timers = [];
  const planner = createSwStartFallbackPlanner({
    delayMs: SW_START_FALLBACK_DELAY_MS,
    schedule: (fn, ms) => {
      timers.push({ fn, ms });
      return () => {};
    },
    onDiag: (entry) => recordWakeDiag(storage, entry),
  });

  planner.scheduleFallback(async () => {
    planner.noteEventWake('sw_start');
    await recordWakeDiag(storage, {
      kind: 'recover_decision',
      source: 'sw_start',
      claimed: false,
      shouldAttempt: true,
      skipped: false,
      posted: true,
      reason: 'overdue',
      overdue: true,
      overdueMs: 100,
      throttled: false,
    });
    return { ok: true };
  });

  assert.equal(timers[0].ms, SW_START_FALLBACK_DELAY_MS);
  await timers[0].fn();
  // Allow queued note_event_wake (void emit) to flush
  await recordWakeDiag(storage, { kind: 'content_ping', visibilityState: 'visible', sent: true, at: 'flush' });

  const loaded = await loadWakeDiagnostics(storage);
  const kinds = loaded.entries.map((e) => e.kind);
  assert.ok(kinds.includes('fallback_schedule'));
  assert.ok(kinds.includes('fallback_result'));
  assert.ok(kinds.includes('note_event_wake'));
  assert.ok(kinds.includes('recover_decision'));
  assert.equal(loaded.entries.find((e) => e.kind === 'fallback_result')?.skipped, false);
});

test('buildContentScriptReadyDiag records messaging failure without URLs or secrets', () => {
  const ok = buildContentScriptReadyDiag({ visibilityState: 'visible' });
  assert.equal(ok.kind, 'content_ready');
  assert.equal(ok.sent, true);
  assert.equal(ok.messagingError, undefined);

  const fail = buildContentScriptReadyDiag({
    visibilityState: 'visible',
    messagingError: 'Could not establish connection. Receiving end does not exist. https://secret.test',
  });
  assert.equal(fail.kind, 'content_ready');
  assert.equal(fail.sent, false);
  assert.equal(fail.messagingError, 'receiving_end_missing');
  assert.equal(fail.reason, 'send_failed');
  assert.ok(!JSON.stringify(fail).includes('https://'));
  assert.ok(!JSON.stringify(fail).includes('secret'));
});

test('SW_START_FALLBACK_DELAY_MS remains 500 (heartbeat timing unchanged)', () => {
  assert.equal(SW_START_FALLBACK_DELAY_MS, 500);
});

