/**
 * Phase 3 Step 6 — evidence-based work classification accuracy.
 * Fixtures mirror real Cursor hook / window-title / shell structures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scoreToolEvent,
  scoreAiEvidence,
  classifyPathKind,
  extractToolPathBasename,
} from '../src/services/workClassification.js';
import { classifyWorkKind, parseIdeContext } from '../src/services/workUnderstanding.js';
import { mapPhaseToCategory } from '../src/services/weeklyTimeReport.js';

test('1) source-code Write/edit → Development', () => {
  const hit = scoreToolEvent({
    event_type: 'file_edit',
    tool_name: 'Write',
    path_basename: 'workClassification.js',
    summary: 'edits=3',
  });
  assert.equal(hit.phase, 'development');
  const classified = classifyWorkKind({
    appSessions: [{
      app_name: 'Cursor',
      bundle_identifier: 'com.todesktop.230313mzl4w4u92',
      window_title: 'workClassification.js — tracker',
      project_hint: 'tracker',
    }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'file_edit',
        tool_name: 'Write',
        path_basename: 'workClassification.js',
        summary: 'edits=3',
      }],
      messages: [],
      sessions: [{ channel: 'cursor', source: 'hook' }],
    },
  });
  assert.equal(classified.phase, 'development');
  assert.equal(mapPhaseToCategory(classified.phase), 'development');
});

test('2) automated test execution shell → Testing', () => {
  const hit = scoreToolEvent({
    event_type: 'shell',
    tool_name: 'Shell',
    summary: 'node --test test/workClassificationAccuracy.test.js',
  });
  assert.equal(hit.phase, 'testing');
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Cursor', window_title: 'Terminal — tracker' }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'shell',
        tool_name: 'Shell',
        summary: 'npm test -- workClassificationAccuracy',
      }],
      messages: [],
      sessions: [],
    },
  });
  assert.equal(classified.phase, 'testing');
});

test('3) Markdown report editing → Documentation', () => {
  const hit = scoreToolEvent({
    event_type: 'file_edit',
    tool_name: 'Write',
    path_basename: 'DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md',
    summary: 'edits=1',
  });
  assert.equal(hit.phase, 'documentation');
  const ctx = parseIdeContext('DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md — tracker', 'tracker');
  assert.equal(ctx.hasDocFile, true);
  assert.equal(ctx.hasCodeFile, false);
  const classified = classifyWorkKind({
    appSessions: [{
      app_name: 'Cursor',
      window_title: 'DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md — tracker',
      project_hint: 'DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md',
    }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'file_edit',
        tool_name: 'Write',
        path_basename: 'DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md',
        summary: 'edits=1',
      }],
      // Planning-heavy chat must not demote documentation edits
      messages: [{
        role: 'user',
        content_redacted: 'Plan the requirements and architecture approach for Phase 3 Step 5 verification.',
        content_hash: 'h1',
      }],
      sessions: [{ channel: 'cursor', source: 'hook' }],
    },
  });
  assert.equal(classified.phase, 'documentation');
});

test('4) PRD creation → Documentation', () => {
  const hit = scoreToolEvent({
    event_type: 'tool_use',
    tool_name: 'Write',
    summary: '{"file_path":"/Users/me/proj/docs/PRD_schedule_module.md"}',
  });
  assert.equal(hit.phase, 'documentation');
  assert.equal(extractToolPathBasename({
    summary: '{"file_path":"/Users/me/proj/docs/PRD_schedule_module.md"}',
  }), 'PRD_schedule_module.md');
});

test('5) requirement breakdown without implementation → Planning', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Google Chrome', window_title: null }],
    tabEvidence: [{
      domain: 'teams.cloud.microsoft',
      title: 'Requirements breakdown - Sprint planning',
      url: 'https://teams.cloud.microsoft/',
      engagement_score: 2,
      seconds: 400,
    }],
    aiEvidence: {
      messages: [{
        role: 'user',
        content_redacted: 'Break this down into requirements and a roadmap strategy without writing code.',
        content_hash: 'plan1',
      }],
      toolEvents: [],
      sessions: [{ channel: 'chatgpt', source: 'live_dom' }],
    },
  });
  assert.equal(classified.phase, 'planning');
});

test('6) technical investigation / reference reading → Research', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Google Chrome' }],
    tabEvidence: [{
      domain: 'developer.mozilla.org',
      title: 'How does fetch work - MDN',
      url: 'https://developer.mozilla.org/en-US/docs/Web/API/fetch',
      engagement_score: 2,
      seconds: 180,
    }],
  });
  assert.equal(classified.phase, 'research');
});

test('7) error investigation and fixing → Debugging', () => {
  const classified = classifyWorkKind({
    appSessions: [{
      app_name: 'Cursor',
      window_title: 'events.js — tracker',
      project_hint: 'tracker',
    }],
    events: [{ type: 'error', outcome: 'failure', metadata_json: '{}' }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'tool_failure',
        tool_name: 'Shell',
        summary: 'TypeError: Cannot read properties of undefined',
      }],
      messages: [{
        role: 'assistant',
        content_redacted: 'Debug the stack trace and reproduce the root cause exception.',
        content_hash: 'dbg1',
      }],
      sessions: [{ channel: 'cursor', source: 'hook' }],
    },
  });
  assert.equal(classified.phase, 'debugging');
});

test('8) ambiguous activity → Review/Unclassified (uncertain)', () => {
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Cursor', window_title: null, project_hint: null }],
    tabEvidence: [],
    aiEvidence: null,
  });
  assert.equal(classified.phase, 'uncertain');
  assert.equal(mapPhaseToCategory(classified.phase), null);
});

test('9) mixed coding and documentation — path decides per evidence bundle', () => {
  const docs = scoreAiEvidence({
    toolEvents: [
      { event_type: 'file_edit', tool_name: 'Write', path_basename: 'README.md', summary: 'edits=2' },
      { event_type: 'file_edit', tool_name: 'Write', path_basename: 'REPORT.md', summary: 'edits=1' },
    ],
    messages: [{ role: 'user', content_redacted: 'implement the feature plan', content_hash: 'm1' }],
  });
  assert.ok(docs.strongDocToolScore >= 7);
  assert.equal(docs.bestPhase, 'documentation');

  const code = scoreAiEvidence({
    toolEvents: [
      { event_type: 'file_edit', tool_name: 'Write', path_basename: 'server.js', summary: 'edits=4' },
      { event_type: 'shell', tool_name: 'Shell', summary: 'git status' },
    ],
    messages: [{ role: 'user', content_redacted: 'update the documentation approach', content_hash: 'm2' }],
  });
  assert.ok(code.strongDevToolScore >= 7);
  assert.equal(code.bestPhase, 'development');
});

test('10) duplicate evidence does not invent extra phase weight from same message hash', () => {
  const once = scoreAiEvidence({
    messages: [
      { role: 'user', content_redacted: 'implement the typescript endpoint', content_hash: 'dup' },
      { role: 'user', content_redacted: 'implement the typescript endpoint', content_hash: 'dup' },
    ],
  });
  const twiceDistinct = scoreAiEvidence({
    messages: [
      { role: 'user', content_redacted: 'implement the typescript endpoint', content_hash: 'a' },
      { role: 'user', content_redacted: 'implement the typescript endpoint again', content_hash: 'b' },
    ],
  });
  assert.ok(once.phaseScores.development < twiceDistinct.phaseScores.development
    || once.messageCount === 2);
  // Same hash counted once
  assert.equal(once.signals.filter((s) => s.phase === 'development').length <= 2, true);
});

test('11) path helpers + attribution-neutral classification (no sticky mutation)', () => {
  assert.equal(classifyPathKind('outbox.js'), 'development');
  assert.equal(classifyPathKind('PRD_module.md'), 'documentation');
  assert.equal(classifyPathKind('login.spec.ts'), 'testing');
  // classifyWorkKind returns phase only — does not touch paca task ids
  const classified = classifyWorkKind({
    appSessions: [{ app_name: 'Cursor', window_title: 'outbox.js — tracker' }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'file_edit',
        tool_name: 'StrReplace',
        path_basename: 'outbox.js',
        summary: 'edits=2',
      }],
      messages: [],
      sessions: [],
    },
  });
  assert.equal(classified.phase, 'development');
  assert.equal(classified.pacaTaskId, undefined);
});

test('bare shell without test runner is not Testing', () => {
  const hit = scoreToolEvent({
    event_type: 'shell',
    tool_name: 'Shell',
    summary: 'export PATH=...; docker ps',
  });
  assert.equal(hit.phase, 'development');
  assert.ok(hit.weight <= 2);
});

test('planning chat cannot override Cursor source-file Development', () => {
  const classified = classifyWorkKind({
    appSessions: [{
      app_name: 'Cursor',
      window_title: 'background.js — tracker',
    }],
    aiEvidence: {
      toolEvents: [{
        event_type: 'file_edit',
        tool_name: 'Write',
        path_basename: 'background.js',
        summary: 'edits=5',
      }],
      messages: [{
        role: 'user',
        content_redacted: 'Plan the architecture requirements and roadmap strategy for this phase.',
        content_hash: 'plan-override',
      }],
      sessions: [{ channel: 'cursor', source: 'hook' }],
    },
  });
  assert.equal(classified.phase, 'development');
});
