/**
 * Phase 3 Step 23 — Capture Health Monitor classification.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ageSeconds,
  formatIstTimestamp,
  classifyMacAgentHealth,
  classifyHooksHealth,
  classifyChromeExtensionHealth,
  classifyServerHealth,
  inspectHooksConfig,
  parseHooksLog,
  EXT_CONNECTED_MS,
  EXT_STALE_MS,
  HOOKS_FRESH_MS,
} from '../src/services/captureHealth.js';

const NOW = Date.parse('2026-12-01T05:00:00.000Z'); // 10:30 IST

test('formatIstTimestamp uses Asia/Kolkata', () => {
  assert.equal(formatIstTimestamp('2026-11-30T06:56:53.639Z'), '2026-11-30 12:26:53 IST');
  assert.equal(formatIstTimestamp(null), null);
});

test('ageSeconds handles missing', () => {
  assert.equal(ageSeconds(null, NOW), null);
  assert.equal(ageSeconds(NOW - 90_000, NOW), 90);
});

test('mac agent online with recent focus → healthy', () => {
  const h = classifyMacAgentHealth({
    checkInAt: new Date(NOW - 30_000).toISOString(),
    lastFocusAt: new Date(NOW - 60_000).toISOString(),
    deviceId: 'dev-1',
    nowMs: NOW,
  });
  assert.equal(h.status, 'healthy');
  assert.equal(h.running, true);
});

test('mac agent online without recent focus → no_activity_observed (not disconnected)', () => {
  const h = classifyMacAgentHealth({
    checkInAt: new Date(NOW - 30_000).toISOString(),
    lastFocusAt: new Date(NOW - 60 * 60_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'no_activity_observed');
  assert.equal(h.running, true);
});

test('mac agent stale check-in → stale', () => {
  const h = classifyMacAgentHealth({
    checkInAt: new Date(NOW - 10 * 60_000).toISOString(),
    lastFocusAt: new Date(NOW - 10 * 60_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'stale');
});

test('mac agent offline check-in → disconnected', () => {
  const h = classifyMacAgentHealth({
    checkInAt: new Date(NOW - 45 * 60_000).toISOString(),
    lastFocusAt: new Date(NOW - 45 * 60_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'disconnected');
  assert.equal(h.running, false);
});

test('mac agent never checked in → unknown', () => {
  const h = classifyMacAgentHealth({ nowMs: NOW });
  assert.equal(h.status, 'unknown');
});

test('hooks missing → not_installed (not healthy)', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: false,
    hooksJsonReadable: true,
    nowMs: NOW,
  });
  assert.equal(h.status, 'not_installed');
  assert.notEqual(h.status, 'healthy');
});

test('hooks installed but no events → no_activity_observed (not healthy)', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: true,
    hooksJsonReadable: true,
    configOk: true,
    forwarderExists: true,
    forwarderPath: '/tmp/dam-forward.py',
    neverProduced: true,
    nowMs: NOW,
  });
  assert.equal(h.status, 'no_activity_observed');
  assert.notEqual(h.status, 'healthy');
});

test('hooks successful recent event → healthy', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: true,
    hooksJsonReadable: true,
    configOk: true,
    forwarderExists: true,
    lastSuccessAt: new Date(NOW - 60_000).toISOString(),
    neverProduced: false,
    nowMs: NOW,
  });
  assert.equal(h.status, 'healthy');
});

test('hooks recent failure without newer success → disconnected', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: true,
    hooksJsonReadable: true,
    configOk: true,
    forwarderExists: true,
    lastSuccessAt: new Date(NOW - 2 * 60_000).toISOString(),
    lastFailureAt: new Date(NOW - 30_000).toISOString(),
    lastFailureResult: 'consent_disabled',
    neverProduced: false,
    nowMs: NOW,
  });
  assert.equal(h.status, 'disconnected');
});

test('hooks unreadable host FS → unknown', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: null,
    hooksJsonReadable: false,
    nowMs: NOW,
  });
  assert.equal(h.status, 'unknown');
});

test('hooks config file alone is never enough for healthy', () => {
  const h = classifyHooksHealth({
    hooksJsonExists: true,
    hooksJsonReadable: true,
    configOk: true,
    forwarderExists: true,
    neverProduced: true,
    nowMs: NOW,
  });
  assert.notEqual(h.status, 'healthy');
});

test('inspectHooksConfig parses commands', () => {
  const raw = JSON.stringify({
    version: 1,
    hooks: {
      postToolUse: [{ command: '/tmp/dam-forward.py', timeout: 10 }],
    },
  });
  const r = inspectHooksConfig(raw);
  assert.equal(r.ok, true);
  assert.equal(r.commands[0].command, '/tmp/dam-forward.py');
});

test('inspectHooksConfig rejects invalid JSON', () => {
  assert.equal(inspectHooksConfig('{nope').ok, false);
});

test('parseHooksLog extracts success and failure without bodies', () => {
  const text = [
    '2026-11-30T08:06:51Z post failed: HTTP 403 {"ok":false,"reason":"consent_disabled"}',
    '2026-11-30T08:07:52Z hook=afterShellExecution ok=True reason=None device=5c893388…',
  ].join('\n');
  const p = parseHooksLog(text, { nowMs: NOW });
  assert.equal(p.lastFailure.result, 'consent_disabled');
  assert.equal(p.lastSuccess.hook, 'afterShellExecution');
  assert.equal(p.lastSuccess.result, 'ok');
  assert.ok(!JSON.stringify(p).includes('prompt'));
});

test('chrome extension connected → healthy', () => {
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(NOW - 30_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'healthy');
});

test('chrome extension pending outbox → stale', () => {
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(NOW - 30_000).toISOString(),
    pendingOutboxCount: 3,
    nowMs: NOW,
  });
  assert.equal(h.status, 'stale');
});

test('chrome extension disconnected when unseen', () => {
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(NOW - (EXT_STALE_MS + 60_000)).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'disconnected');
});

test('chrome extension mid window → stale', () => {
  const h = classifyChromeExtensionHealth({
    lastSeenAt: new Date(NOW - (EXT_CONNECTED_MS + 60_000)).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'stale');
});

test('server postgres unavailable → disconnected', () => {
  const h = classifyServerHealth({
    serverReachable: true,
    postgres: { ok: false, error: 'down' },
    lastIngestAt: new Date(NOW - 10_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'disconnected');
  assert.equal(h.reportingTimezone, 'Asia/Kolkata');
});

test('server healthy with recent ingest', () => {
  const h = classifyServerHealth({
    serverReachable: true,
    postgres: { ok: true },
    lastIngestAt: new Date(NOW - 10_000).toISOString(),
    nowMs: NOW,
  });
  assert.equal(h.status, 'healthy');
});

test('missing health inputs → unknown / disconnected as specified', () => {
  assert.equal(classifyMacAgentHealth({ nowMs: NOW }).status, 'unknown');
  assert.equal(classifyChromeExtensionHealth({ nowMs: NOW }).status, 'disconnected');
  assert.equal(
    classifyServerHealth({ serverReachable: true, postgres: { ok: true }, nowMs: NOW }).status,
    'unknown',
  );
});

test('HOOKS_FRESH_MS is positive', () => {
  assert.ok(HOOKS_FRESH_MS > 0);
});
