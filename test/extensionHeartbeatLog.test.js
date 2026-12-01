import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendExtensionHeartbeatLog,
  parseExtensionHeartbeatLog,
  readExtensionHeartbeatLog,
  HEARTBEAT_LOG_FILENAME,
} from '../src/services/extensionHeartbeatLog.js';
import { classifyChromeExtensionHealth } from '../src/services/captureHealth.js';

test('parseExtensionHeartbeatLog extracts ok/fail', () => {
  const text = [
    '2026-12-01T05:00:00.000Z ok status=200 device=5c893388…',
    '2026-12-01T05:01:00.000Z fail status=401 reason=http_401 device=5c893388…',
  ].join('\n');
  const p = parseExtensionHeartbeatLog(text);
  assert.equal(p.lastSuccess.at, '2026-12-01T05:00:00.000Z');
  assert.equal(p.lastFailure.reason, 'http_401');
});

test('appendExtensionHeartbeatLog writes host-visible file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-hb-'));
  process.env.TRACKER_CHROME_HEARTBEAT_LOG = path.join(dir, HEARTBEAT_LOG_FILENAME);
  try {
    appendExtensionHeartbeatLog({ ok: true, status: 200, at: '2026-12-01T05:10:00.000Z', deviceId: '5c893388-20bc-41b6-a592-313760aae903' });
    appendExtensionHeartbeatLog({ ok: false, status: 403, reason: 'consent', at: '2026-12-01T05:11:00.000Z', deviceId: '5c893388-20bc-41b6-a592-313760aae903' });
    const read = readExtensionHeartbeatLog();
    assert.equal(read.lastSuccess.at, '2026-12-01T05:10:00.000Z');
    assert.equal(read.lastFailure.reason, 'http_403');
    const raw = fs.readFileSync(process.env.TRACKER_CHROME_HEARTBEAT_LOG, 'utf8');
    assert.ok(!raw.toLowerCase().includes('secret'));
  } finally {
    delete process.env.TRACKER_CHROME_HEARTBEAT_LOG;
  }
});

test('chrome health: successful connected', () => {
  const now = Date.parse('2026-12-01T05:30:00.000Z');
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(now - 30_000).toISOString(),
    nowMs: now,
  });
  assert.equal(h.status, 'healthy');
});

test('chrome health: overdue with Chrome recent detail', () => {
  const now = Date.parse('2026-12-01T05:30:00.000Z');
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(now - 5 * 60_000).toISOString(),
    macChromeRecent: true,
    nowMs: now,
  });
  assert.equal(h.status, 'stale');
  assert.match(h.detail, /Chrome open\/recent|heartbeat overdue/i);
});

test('chrome health: heartbeat request failed', () => {
  const now = Date.parse('2026-12-01T05:30:00.000Z');
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(now - 10 * 60_000).toISOString(),
    lastFailureAt: new Date(now - 60_000).toISOString(),
    lastFailureReason: 'http_401',
    nowMs: now,
  });
  assert.match(h.detail, /failed/i);
  assert.ok(h.status === 'stale' || h.status === 'disconnected');
});
