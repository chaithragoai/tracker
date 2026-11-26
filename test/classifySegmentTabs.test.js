/**
 * Weekly/card-wise classifySegment must use overlapping tab evidence
 * (same surface as attribution), not app-only → forced uncertain.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWorkKind } from '../src/services/workUnderstanding.js';
import { mapPhaseToCategory } from '../src/services/weeklyTimeReport.js';

test('app-only Chrome without tabs stays uncertain (no invented phase)', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Google Chrome', bundle_identifier: 'com.google.Chrome', window_title: null }],
    tabEvidence: [],
  });
  assert.equal(classified.phase, 'uncertain');
  assert.equal(mapPhaseToCategory(classified.phase), null);
});

test('Chrome + engaged Teams tab maps to planning (meeting → planning)', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Google Chrome', bundle_identifier: 'com.google.Chrome', window_title: null }],
    tabEvidence: [{
      domain: 'teams.cloud.microsoft',
      title: 'Daily Standup - Delivery Team',
      url: 'https://teams.cloud.microsoft/…',
      engagement_score: 2,
      seconds: 300,
    }],
  });
  assert.equal(classified.phase, 'planning');
  assert.equal(mapPhaseToCategory(classified.phase), 'planning');
});

test('loadTabEvidenceForWindow shapes overlap seconds for classifier', async () => {
  const { loadTabEvidenceForWindow } = await import('../src/services/weeklyTimeReport.js');
  const startMs = Date.parse('2026-11-19T05:30:00.000Z');
  const endMs = Date.parse('2026-11-19T05:40:00.000Z');
  const rows = [{
    domain: 'teams.cloud.microsoft',
    title: 'Standup',
    url: 'https://teams.cloud.microsoft/',
    started_at: '2026-11-19T05:28:00.000Z',
    ended_at: '2026-11-19T05:35:00.000Z',
    engagement_score: 2,
    duration_seconds: 420,
  }];
  const db = {
    prepare() {
      return {
        async all() { return rows; },
      };
    },
  };
  const tabs = await loadTabEvidenceForWindow(db, startMs, endMs);
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].domain, 'teams.cloud.microsoft');
  // Overlap is 05:30–05:35 = 300s
  assert.equal(tabs[0].seconds, 300);
  assert.equal(tabs[0].engagement_score, 2);
});
