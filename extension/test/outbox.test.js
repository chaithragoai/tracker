import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutbox, sanitizeOutboxPayload, OutboxConstants } from '../lib/outbox.js';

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

test('sanitizeOutboxPayload strips secrets and caps messages', () => {
  const clean = sanitizeOutboxPayload({
    id: 'e1',
    type: 'click',
    password: 'nope',
    deviceSecret: 'nope',
    metadata: { token: 'x', ok: 'y' },
    messages: [{ role: 'user', content: 'hi', externalMessageId: 'm1' }],
  });
  assert.equal(clean.password, undefined);
  assert.equal(clean.deviceSecret, undefined);
  assert.equal(clean.metadata.token, undefined);
  assert.equal(clean.metadata.ok, 'y');
  assert.equal(clean.messages[0].content, 'hi');
});

test('enqueue then flush success removes item', async () => {
  const storage = memoryStorage();
  let calls = 0;
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      calls += 1;
      return { ok: true, status: 200 };
    },
    async sendChatgptLive() {
      return { ok: true };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => true,
  });

  await outbox.enqueue('events', { id: 'evt-1', type: 'tabSessionStarted', source: 'chrome-extension' }, 'offline');
  let stats = await outbox.getStats();
  assert.equal(stats.pending, 1);

  const flush1 = await outbox.flush({ force: true });
  assert.equal(flush1.sent, 1);
  assert.equal(flush1.pending, 0);
  assert.equal(calls, 1);
  stats = await outbox.getStats();
  assert.equal(stats.pending, 0);
});

test('failed delivery retries with attempts; stable id not duplicated in queue', async () => {
  const storage = memoryStorage();
  let calls = 0;
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      calls += 1;
      return { ok: false, reason: 'offline', status: 0 };
    },
    async sendChatgptLive() {
      return { ok: false };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => true,
  });

  await outbox.enqueue('events', { id: 'evt-dup', type: 'click' }, 'offline');
  await outbox.enqueue('events', { id: 'evt-dup', type: 'click' }, 'offline');
  assert.equal((await outbox.getStats()).pending, 1);

  const flush1 = await outbox.flush({ force: true });
  assert.equal(flush1.failed, 1);
  assert.equal(flush1.pending, 1);
  assert.equal(calls, 1);
  const q = storage._data[OutboxConstants.OUTBOX_KEY];
  assert.equal(q[0].attempts, 1);
  assert.ok(q[0].nextAttemptAt);
});

test('tracking paused holds events without dropping', async () => {
  const storage = memoryStorage();
  let enabled = false;
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      return { ok: true };
    },
    async sendChatgptLive() {
      return { ok: true };
    },
    isTrackingEnabled: () => enabled,
    canSendChatgptLive: async () => true,
  });
  await outbox.enqueue('events', { id: 'evt-pause', type: 'click' }, 'offline');
  let flush = await outbox.flush({ force: true });
  assert.equal(flush.held, 1);
  assert.equal(flush.pending, 1);

  enabled = true;
  flush = await outbox.flush({ force: true });
  assert.equal(flush.sent, 1);
  assert.equal(flush.pending, 0);
});

test('consent disabled drops chatgpt-live items', async () => {
  const storage = memoryStorage();
  let sends = 0;
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      return { ok: true };
    },
    async sendChatgptLive() {
      sends += 1;
      return { ok: true };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => false,
  });
  await outbox.enqueue('chatgpt-live', {
    id: 'cg-1',
    conversationId: 'c1',
    messages: [{ role: 'user', content: 'hi', externalMessageId: 'm1' }],
  }, 'offline');
  const flush = await outbox.flush({ force: true });
  assert.equal(flush.dropped, 1);
  assert.equal(flush.pending, 0);
  assert.equal(sends, 0);
});

test('duplicate server accept clears queue item', async () => {
  const storage = memoryStorage();
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      return { ok: true };
    },
    async sendChatgptLive() {
      return { ok: true, duplicate: true };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => true,
  });
  await outbox.enqueue('chatgpt-live', {
    id: 'cg-dup',
    conversationId: 'c1',
    messages: [{ role: 'user', content: 'hi', externalMessageId: 'm1' }],
  }, 'offline');
  const flush = await outbox.flush({ force: true });
  assert.equal(flush.sent, 1);
  assert.equal(flush.pending, 0);
});

test('queue caps at MAX_ITEMS', async () => {
  const storage = memoryStorage();
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      return { ok: false, reason: 'offline' };
    },
    async sendChatgptLive() {
      return { ok: false };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => true,
  });
  for (let i = 0; i < OutboxConstants.MAX_ITEMS + 25; i += 1) {
    await outbox.enqueue('events', { id: `evt-${i}`, type: 'click' }, 'offline');
  }
  assert.equal((await outbox.getStats()).pending, OutboxConstants.MAX_ITEMS);
});

test('heartbeats are not queued by sanitize path via enqueue type check', async () => {
  const storage = memoryStorage();
  const outbox = createOutbox({
    storage,
    async sendEvents() {
      return { ok: false };
    },
    async sendChatgptLive() {
      return { ok: false };
    },
    isTrackingEnabled: () => true,
    canSendChatgptLive: async () => true,
  });
  const r = await outbox.enqueue('events', { id: 'hb', type: 'extensionHeartbeat' }, 'offline');
  assert.equal(r.reason, 'heartbeat_not_queued');
  assert.equal((await outbox.getStats()).pending, 0);
});
