/**
 * Phase 3 Step 14 — active browsing = tabs ∩ Chrome focus − idle (no background inflation).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  intersectIntervals,
  activeBrowsingSeconds,
  subtractIntervals,
  unionIntervalSeconds,
  buildAnalytics,
  isBrowserForegroundSession,
} from '../src/services/analytics.js';

const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const min = (m) => T0 + m * 60_000;

test('background tabs do not add active browsing when Chrome is not frontmost', () => {
  // Tabs open 10:00–11:00; Chrome focus only 10:00–10:20
  const tabs = [[min(0), min(60)]];
  const chrome = [[min(0), min(20)]];
  const active = activeBrowsingSeconds(tabs, chrome);
  assert.equal(active, 20 * 60);
  assert.equal(unionIntervalSeconds(tabs), 60 * 60);
});

test('foreground Chrome with overlapping tabs counts once (no double tab count)', () => {
  const tabs = [
    [min(0), min(30)], // site A
    [min(10), min(40)], // site B overlaps
  ];
  const chrome = [[min(0), min(40)]];
  const active = activeBrowsingSeconds(tabs, chrome);
  assert.equal(active, 40 * 60);
});

test('idle periods are excluded from browser focus before active browsing', () => {
  const chromeRaw = [[min(0), min(60)]];
  const idle = [[min(20), min(40)]];
  const chromeActive = subtractIntervals(chromeRaw, idle);
  const tabs = [[min(0), min(60)]];
  const active = activeBrowsingSeconds(tabs, chromeActive);
  assert.equal(active, 40 * 60); // 60 − 20 idle
});

test('switching from Chrome to Cursor stops active browsing accumulation', () => {
  const tabs = [[min(0), min(60)]]; // tab session left open
  const chrome = [[min(0), min(15)]]; // then Cursor
  assert.equal(activeBrowsingSeconds(tabs, chrome), 15 * 60);
});

test('intersectIntervals merges pairwise overlaps without inventing time', () => {
  const a = [[min(0), min(30)], [min(40), min(50)]];
  const b = [[min(20), min(45)]];
  const x = intersectIntervals(a, b);
  assert.deepEqual(x, [[min(20), min(30)], [min(40), min(45)]]);
  assert.equal(unionIntervalSeconds(x), 15 * 60);
});

test('isBrowserForegroundSession recognizes Chrome', () => {
  assert.equal(isBrowserForegroundSession({
    app_name: 'Google Chrome',
    bundle_identifier: 'com.google.Chrome',
  }), true);
  assert.equal(isBrowserForegroundSession({
    app_name: 'Cursor',
    bundle_identifier: 'com.todesktop.230313mzl4w4u92',
  }), false);
});

test('buildAnalytics exposes raw tab, active browsing, and Chrome focus separately', () => {
  const fromMs = min(0);
  const toMs = min(120);
  const nowMs = min(120);
  const result = buildAnalytics({
    appSessions: [
      {
        id: 'chrome1',
        app_name: 'Google Chrome',
        bundle_identifier: 'com.google.Chrome',
        started_at: new Date(min(0)).toISOString(),
        ended_at: new Date(min(30)).toISOString(),
      },
      {
        id: 'cursor1',
        app_name: 'Cursor',
        bundle_identifier: 'com.todesktop.230313mzl4w4u92',
        started_at: new Date(min(30)).toISOString(),
        ended_at: new Date(min(90)).toISOString(),
      },
    ],
    tabSessions: [
      {
        id: 'tab1',
        domain: 'chatgpt.com',
        started_at: new Date(min(0)).toISOString(),
        ended_at: new Date(min(90)).toISOString(), // stays open into Cursor
      },
    ],
    idlePeriods: [],
    fromMs,
    toMs,
    nowMs,
  });
  assert.equal(result.summary.totalBrowserTabSeconds, 90 * 60);
  assert.equal(result.summary.totalBrowserSeconds, 90 * 60);
  assert.equal(result.summary.totalBrowserForegroundSeconds, 30 * 60);
  assert.equal(result.summary.totalActiveBrowsingSeconds, 30 * 60);
  // App measured includes Chrome+Cursor; PACA clock unchanged by browser metric
  assert.equal(result.summary.totalTrackedAppSeconds, 90 * 60);
  assert.equal(result.notes.pacaUsesAppFocusOnly, true);
  assert.ok(result.summary.totalActiveBrowsingSeconds < result.summary.totalBrowserTabSeconds);
});

test('buildAnalytics subtracts idle from active browsing via Chrome focus path', () => {
  const fromMs = min(0);
  const toMs = min(60);
  const nowMs = min(60);
  const result = buildAnalytics({
    appSessions: [{
      id: 'chrome1',
      app_name: 'Google Chrome',
      bundle_identifier: 'com.google.Chrome',
      started_at: new Date(min(0)).toISOString(),
      ended_at: new Date(min(60)).toISOString(),
    }],
    tabSessions: [{
      id: 'tab1',
      domain: 'example.com',
      started_at: new Date(min(0)).toISOString(),
      ended_at: new Date(min(60)).toISOString(),
    }],
    idlePeriods: [{
      started_at: new Date(min(10)).toISOString(),
      ended_at: new Date(min(20)).toISOString(),
    }],
    fromMs,
    toMs,
    nowMs,
  });
  assert.equal(result.summary.totalActiveBrowsingSeconds, 50 * 60);
  assert.equal(result.summary.totalBrowserTabSeconds, 60 * 60);
});
