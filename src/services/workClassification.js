/**
 * Phase 2 — Evidence-based work phase classification.
 * Uses redacted AI message text + tool events as supporting signals only.
 * Never invents time, task completion, or test outcomes. AI evidence does not
 * add working seconds; it only improves classification of measured app-focus.
 */

import { redactAiText } from './aiCapture.js';

/** Display phases for daily breakdown (includes Research + Testing/QA). */
export const WORK_PHASE_KEYS = Object.freeze([
  'planning',
  'development',
  'debugging',
  'testing',
  'documentation',
  'research',
]);

export const WORK_PHASE_LABELS = Object.freeze({
  planning: 'Planning',
  development: 'Development',
  debugging: 'Debugging',
  testing: 'Testing/QA',
  documentation: 'Documentation',
  research: 'Research',
  uncertain: 'Uncertain',
});

/** Map work_sessions.category keys → phase. */
export function categoryToPhase(category, { confidence = 'low', reliable = false } = {}) {
  if (!reliable || confidence === 'low') return 'uncertain';
  switch (category) {
    case 'research':
      return 'research';
    case 'meeting':
      return 'planning';
    case 'coding':
    case 'feature_development':
    case 'bug_fixing':
    case 'configuration':
    case 'review':
      return 'development';
    case 'debugging':
      return 'debugging';
    case 'testing':
      return 'testing';
    case 'documentation':
      return 'documentation';
    default:
      return 'uncertain';
  }
}

/** Shared phase keyword patterns (also used to prefer lookback AI messages). */
export const PHASE_PATTERNS = [
  {
    phase: 'debugging',
    category: 'debugging',
    weight: 6,
    re: /\b(debug|debugging|stack\s*trace|troubleshoot|root\s*cause|reproduce(d|s)?\s*(the\s*)?(bug|error)|failing\s*test|exception|typeerror|referenceerror|segfault)\b/i,
  },
  {
    phase: 'testing',
    category: 'testing',
    weight: 6,
    re: /\b(unit\s*test|integration\s*test|e2e|playwright|jest|pytest|cypress|qa\b|test\s*plan|assert(ion)?|coverage|smoke\s*test|regression\s*test|verify\s*(the\s*)?(fix|behavior))\b/i,
  },
  {
    phase: 'documentation',
    category: 'documentation',
    weight: 5,
    re: /\b(readme|documentation|docs\b|write\s*(up|docs)|changelog|wiki|jsdoc|docstring|api\s*docs)\b/i,
  },
  {
    phase: 'development',
    category: 'coding',
    weight: 5,
    re: /\b(implement|refactor|pull\s*request|\bpr\b|feature|fix(ed|es|ing)?|patch|write\s*(the\s*)?(code|function|component|endpoint)|add\s*(a\s*)?(handler|route|api)|typescript|javascript|python|strreplace|apply_patch)\b/i,
  },
  {
    phase: 'planning',
    category: 'research',
    weight: 5,
    re: /\b(plan(ning)?|architecture|design\s*(doc|approach)|roadmap|spec(ification)?|requirements|break\s*(this|it)\s*down|approach\s*(for|to)|strategy)\b/i,
  },
  {
    phase: 'research',
    category: 'research',
    weight: 4,
    re: /\b(how\s*(do|to|does)|learn(ing)?|compare|versus|\bvs\.?\b|what\s*is|explain|research|best\s*practice|tutorial)\b/i,
  },
];

/** True when redacted text matches any PHASE_PATTERNS keyword (no time invented). */
export function textMatchesPhasePattern(text) {
  const safe = privacySafeAiText(text);
  if (!safe.trim()) return false;
  return PHASE_PATTERNS.some((pat) => pat.re.test(safe));
}

const EDIT_TOOL_RE = /\b(write|strreplace|apply_patch|edit|create_file|search_replace|tabwrite)\b/i;
const READ_TOOL_RE = /\b(read|grep|glob|list|search|websearch|webfetch|fetch|read_file)\b/i;
/** Bare “test” alone is too broad; require runners / npm scripts / test files. */
const TEST_CMD_RE = /\b(jest|pytest|playwright|mocha|vitest|cypress|phpunit|go\s+test|cargo\s+test|npm\s+(run\s+)?test|yarn\s+test|pnpm\s+test|npx\s+.*\b(test|jest|vitest|playwright)\b|node\s+--test|dotnet\s+test|mvn\s+test|gradle\s+test)\b/i;
const DEBUG_CMD_RE = /\b(debug|lldb|gdb|inspector|stack\s*trace)\b/i;

/** Source code extensions (Markdown excluded — docs are separate). */
export const SOURCE_FILE_RE = /\.(swift|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|cpp|h|m|mm|css|scss|html|vue|svelte|json|yml|yaml|toml|sql)\b/i;
/** Documentation / report / PRD paths (basename or path fragment). */
export const DOC_FILE_RE = /\.(md|rst|txt|adoc|markdown)\b/i;
export const DOC_NAME_RE = /\b(readme|changelog|prd|design[_-\s]?doc|spec(?:ification)?|report|verification|runbook|contributing)\b/i;
/** Test file path cues. */
export const TEST_FILE_RE = /(\.(test|spec)\.|_test\.|\/__tests__\/|\/e2e\/|\/tests\/)/i;

/**
 * Infer path basename from tool fields (path_basename, or file_path inside summary JSON).
 */
export function extractToolPathBasename(ev = {}) {
  const direct = String(ev.path_basename || '').trim();
  if (direct) return direct.slice(0, 256);
  const summary = String(ev.summary || '');
  const mJson = summary.match(/"file_path"\s*:\s*"([^"]+)"/i)
    || summary.match(/"path"\s*:\s*"([^"]+)"/i);
  if (mJson?.[1]) {
    const p = mJson[1].replace(/\\/g, '/');
    const base = p.split('/').pop() || p;
    return base.slice(0, 256);
  }
  const mLoose = summary.match(/\/([\w.-]+\.(?:md|js|ts|tsx|jsx|py|go|rs|swift|json|yml|yaml))\b/i);
  if (mLoose?.[1]) return mLoose[1].slice(0, 256);
  return '';
}

export function classifyPathKind(pathOrName = '') {
  const p = String(pathOrName || '');
  if (!p) return null;
  if (TEST_FILE_RE.test(p)) return 'testing';
  if (DOC_FILE_RE.test(p) || DOC_NAME_RE.test(p)) return 'documentation';
  if (SOURCE_FILE_RE.test(p)) return 'development';
  return null;
}

/** Tool / event types that are noise for phase scoring (still stored as evidence). */
const SKIP_TOOL_EVENT_TYPES = new Set([
  'agent_thought',
  'stop',
  'session_start',
  'session_end',
]);

/**
 * Ensure text is redacted before keyword scoring (safe if already redacted).
 */
export function privacySafeAiText(text) {
  if (text == null || text === '') return '';
  return redactAiText(String(text)) || '';
}

function editHitForPath(pathBase, toolName, weightDev = 7, weightDoc = 8, weightTest = 7) {
  const kind = classifyPathKind(pathBase);
  const labelBase = (pathBase || toolName || 'file').slice(0, 40);
  if (kind === 'documentation') {
    return {
      phase: 'documentation',
      category: 'documentation',
      weight: weightDoc,
      label: `Doc edit “${labelBase}” → Documentation`,
      pathKind: kind,
    };
  }
  if (kind === 'testing') {
    return {
      phase: 'testing',
      category: 'testing',
      weight: weightTest,
      label: `Test-file edit “${labelBase}” → Testing/QA`,
      pathKind: kind,
    };
  }
  // Unknown path on an edit tool → Development (implementation), not Planning
  return {
    phase: 'development',
    category: 'coding',
    weight: weightDev,
    label: `File edit “${labelBase}” → Development`,
    pathKind: kind || 'development',
  };
}

/**
 * Score a single tool event into phase/category bumps.
 * Bare Shell is not Testing — only shell commands with test/debug runners are.
 * Write/edit targets are classified by path (source → Development, .md/PRD → Documentation).
 */
export function scoreToolEvent(ev = {}) {
  const eventType = String(ev.event_type || '').toLowerCase();
  const toolName = String(ev.tool_name || '');
  const summary = String(ev.summary || '');
  const pathBase = extractToolPathBasename(ev);
  const blob = privacySafeAiText(`${toolName} ${eventType} ${summary} ${pathBase}`);

  if (SKIP_TOOL_EVENT_TYPES.has(eventType)) {
    return null;
  }

  // Explicit file-edit hooks (afterFileEdit / afterTabFileEdit)
  if (eventType === 'file_edit' || eventType === 'tab_file_edit') {
    return editHitForPath(pathBase, toolName, 8, 8, 7);
  }

  // PR Pilot / agent run lifecycle (only when observed via API evidence)
  if (eventType === 'agent_start' || eventType === 'agent_completed' || eventType === 'run_queued') {
    return {
      phase: 'development',
      category: 'coding',
      weight: eventType === 'agent_completed' ? 4 : 2,
      label: `Agent run “${eventType}” → Development (weak)`,
    };
  }

  if (eventType === 'tool_failure') {
    if (TEST_CMD_RE.test(blob)) {
      return {
        phase: 'testing',
        category: 'testing',
        weight: 5,
        label: `Failed test tool “${toolName.slice(0, 40) || 'tool'}” → Testing/QA`,
      };
    }
    return {
      phase: 'debugging',
      category: 'debugging',
      weight: 4,
      label: `Tool failure “${toolName.slice(0, 40) || 'tool'}” → Debugging`,
    };
  }

  if (eventType === 'shell' || /^shell$/i.test(toolName)) {
    if (TEST_CMD_RE.test(blob)) {
      return {
        phase: 'testing',
        category: 'testing',
        weight: 6,
        label: 'Shell test command → Testing/QA',
      };
    }
    if (DEBUG_CMD_RE.test(blob)) {
      return {
        phase: 'debugging',
        category: 'debugging',
        weight: 5,
        label: 'Shell debug command → Debugging',
      };
    }
    // Generic shell (git, npm start, builds) supports implementation, not QA by itself
    return {
      phase: 'development',
      category: 'coding',
      weight: 2,
      label: 'Shell activity during Cursor work → Development (weak)',
    };
  }

  if (EDIT_TOOL_RE.test(toolName) || EDIT_TOOL_RE.test(blob)) {
    return editHitForPath(pathBase, toolName, 7, 8, 7);
  }

  if (TEST_CMD_RE.test(blob) && !EDIT_TOOL_RE.test(toolName)) {
    return {
      phase: 'testing',
      category: 'testing',
      weight: 5,
      label: `Tool “${toolName.slice(0, 40)}” → Testing/QA`,
    };
  }

  if (DEBUG_CMD_RE.test(blob)) {
    return {
      phase: 'debugging',
      category: 'debugging',
      weight: 5,
      label: `Tool “${toolName.slice(0, 40)}” → Debugging`,
    };
  }

  if (READ_TOOL_RE.test(toolName) || READ_TOOL_RE.test(eventType)) {
    const pathKind = classifyPathKind(pathBase);
    if (pathKind === 'documentation') {
      return {
        phase: 'documentation',
        category: 'documentation',
        weight: 3,
        label: `Read doc “${(pathBase || toolName).slice(0, 40)}” → Documentation (weak)`,
        pathKind,
      };
    }
    if (pathKind === 'testing') {
      return {
        phase: 'testing',
        category: 'testing',
        weight: 3,
        label: `Read test file “${(pathBase || toolName).slice(0, 40)}” → Testing/QA (weak)`,
        pathKind,
      };
    }
    return {
      phase: 'research',
      category: 'research',
      weight: 2,
      label: `Read/search tool “${toolName.slice(0, 40) || 'Read'}” → Research (weak)`,
    };
  }

  if (eventType === 'subagent_stop' && /modified_file|edit|write/i.test(blob)) {
    const pathKind = classifyPathKind(pathBase);
    if (pathKind === 'documentation') {
      return {
        phase: 'documentation',
        category: 'documentation',
        weight: 4,
        label: 'Subagent modified documentation → Documentation',
        pathKind,
      };
    }
    return {
      phase: 'development',
      category: 'coding',
      weight: 4,
      label: 'Subagent modified files → Development',
    };
  }

  return null;
}

/**
 * Score redacted AI messages + tool events into phase/category bumps and reasons.
 * Does not return durations.
 *
 * Messages accumulate all matching pattern weights (no first-match-wins) so
 * "here is a plan to implement" does not erase Development when Fix/implement also match.
 * File-edit / Write tools outweigh weak planning keywords.
 */
export function scoreAiEvidence({ messages = [], toolEvents = [], sessions = [] } = {}) {
  const scores = {
    planning: 0,
    development: 0,
    debugging: 0,
    testing: 0,
    documentation: 0,
    research: 0,
  };
  const categoryScores = {
    coding: 0,
    feature_development: 0,
    bug_fixing: 0,
    testing: 0,
    debugging: 0,
    research: 0,
    documentation: 0,
    configuration: 0,
    review: 0,
  };
  const signals = [];
  const sources = new Set();
  const seenHashes = new Set();
  let fileEditCount = 0;
  let strongDevToolScore = 0;
  let strongDocToolScore = 0;
  let strongTestToolScore = 0;

  for (const msg of messages) {
    const hash = msg.content_hash || msg.id || null;
    if (hash && seenHashes.has(hash)) continue;
    if (hash) seenHashes.add(hash);

    const raw = msg.content_redacted ?? msg.content ?? msg.text ?? '';
    const text = privacySafeAiText(raw);
    if (!text.trim()) continue;

    sources.add(msg.channel || msg.source || 'ai_message');
    let matched = false;
    for (const pat of PHASE_PATTERNS) {
      if (pat.re.test(text)) {
        scores[pat.phase] += pat.weight;
        if (categoryScores[pat.category] != null) categoryScores[pat.category] += pat.weight;
        if (pat.phase === 'planning') {
          categoryScores.research += Math.max(1, Math.floor(pat.weight / 2));
        }
        signals.push({
          factType: 'inferred',
          source: 'ai_message',
          label: `AI ${msg.role || 'message'} suggests ${WORK_PHASE_LABELS[pat.phase]}`,
          phase: pat.phase,
        });
        matched = true;
        // Continue — accumulate all phase hits for this message (no first-match-wins)
      }
    }
    if (!matched && /chatgpt|cursor|claude|pr_?pilot/i.test(String(msg.provider || msg.channel || ''))) {
      scores.research += 1;
      categoryScores.research += 1;
      signals.push({
        factType: 'observed',
        source: 'ai_message',
        label: 'AI conversation activity (topic unclear)',
        phase: 'research',
      });
    }
  }

  for (const ev of toolEvents) {
    const hit = scoreToolEvent(ev);
    if (!hit) continue;
    sources.add('ai_tool');
    scores[hit.phase] += hit.weight;
    if (categoryScores[hit.category] != null) categoryScores[hit.category] += hit.weight;
    if (hit.phase === 'development' && hit.weight >= 7) {
      fileEditCount += 1;
      strongDevToolScore += hit.weight;
    } else if (hit.phase === 'development' && hit.weight >= 4) {
      strongDevToolScore += hit.weight;
    }
    if (hit.phase === 'documentation' && hit.weight >= 4) {
      strongDocToolScore += hit.weight;
      if (hit.weight >= 7) fileEditCount += 1;
    }
    if (hit.phase === 'testing' && hit.weight >= 5) {
      strongTestToolScore += hit.weight;
    }
    signals.push({
      factType: 'observed',
      source: 'ai_tool',
      label: hit.label,
      phase: hit.phase,
    });
  }

  // Concrete edits outweigh planning wording in the same window (no double-count of time)
  if (strongDevToolScore >= 7 && scores.development >= 7) {
    if (scores.planning > scores.development) {
      scores.development = scores.planning + 1;
      categoryScores.coding = Math.max(categoryScores.coding, scores.development);
      signals.push({
        factType: 'observed',
        source: 'ai_tool',
        label: 'Source file-edit / Write evidence outweighs planning wording',
        phase: 'development',
      });
    }
  }
  if (strongDocToolScore >= 7 && scores.documentation >= 7) {
    if (scores.planning > scores.documentation || scores.development > scores.documentation) {
      const lead = Math.max(scores.planning, scores.development, scores.research);
      scores.documentation = lead + 1;
      categoryScores.documentation = Math.max(categoryScores.documentation, scores.documentation);
      signals.push({
        factType: 'observed',
        source: 'ai_tool',
        label: 'Documentation file-edit evidence outweighs planning/coding wording',
        phase: 'documentation',
      });
    }
  }
  if (strongTestToolScore >= 6 && scores.testing >= 6) {
    if (scores.planning > scores.testing) {
      scores.testing = scores.planning + 1;
      categoryScores.testing = Math.max(categoryScores.testing, scores.testing);
      signals.push({
        factType: 'observed',
        source: 'ai_tool',
        label: 'Test-runner / test-file evidence outweighs planning wording',
        phase: 'testing',
      });
    }
  }

  for (const sess of sessions) {
    const ch = String(sess.channel || sess.source || '');
    if (/cursor/i.test(ch)) {
      sources.add('cursor');
      // Cursor session alone is weak Development — tools/messages do the heavy lifting
      scores.development += 1;
      categoryScores.coding += 1;
      signals.push({
        factType: 'observed',
        source: 'ai_session',
        label: 'Cursor AI session overlapping this window',
        phase: 'development',
      });
    } else if (/chatgpt/i.test(ch)) {
      sources.add('chatgpt');
      scores.research += 1;
      categoryScores.research += 1;
      signals.push({
        factType: 'observed',
        source: 'ai_session',
        label: 'ChatGPT session overlapping this window',
        phase: 'research',
      });
    } else if (/pr_?pilot/i.test(ch)) {
      sources.add('pr_pilot');
      // Session alone is weak — messages/tools do the heavy lifting (same rule as Cursor)
      scores.research += 1;
      categoryScores.research += 1;
      signals.push({
        factType: 'observed',
        source: 'ai_session',
        label: 'PR Pilot AI session overlapping this window',
        phase: 'research',
      });
    }
  }

  let bestPhase = 'uncertain';
  let bestPhaseScore = 0;
  for (const key of WORK_PHASE_KEYS) {
    if (scores[key] > bestPhaseScore) {
      bestPhaseScore = scores[key];
      bestPhase = key;
    }
  }

  let bestCategory = null;
  let bestCatScore = 0;
  for (const [k, v] of Object.entries(categoryScores)) {
    if (v > bestCatScore) {
      bestCatScore = v;
      bestCategory = k;
    }
  }

  const reasonParts = signals.slice(0, 6).map((s) => s.label);
  const reason = reasonParts.length
    ? reasonParts.join('; ')
    : (messages.length || toolEvents.length
      ? 'AI evidence present but no clear phase keywords'
      : 'No AI evidence in window');

  return {
    phaseScores: scores,
    categoryScores,
    bestPhase: bestPhaseScore >= 3 ? bestPhase : 'uncertain',
    bestPhaseScore,
    bestCategory: bestCatScore >= 3 ? bestCategory : null,
    bestCategoryScore: bestCatScore,
    signals: signals.slice(0, 16),
    sources: [...sources],
    reason,
    messageCount: messages.length,
    toolEventCount: toolEvents.length,
    sessionCount: sessions.length,
    fileEditCount,
    strongDevToolScore,
    strongDocToolScore,
    strongTestToolScore,
  };
}

/**
 * Build a durable classification record (no durations).
 */
export function buildClassificationRecord({
  phase,
  category,
  confidence,
  reason,
  source,
  signals = [],
  classifiedAt = new Date().toISOString(),
} = {}) {
  return {
    phase: phase || 'uncertain',
    phaseLabel: WORK_PHASE_LABELS[phase] || WORK_PHASE_LABELS.uncertain,
    category: category || 'uncertain',
    confidence: confidence || 'low',
    reason: String(reason || '').slice(0, 500),
    source: String(source || 'unknown').slice(0, 64),
    signals: signals.slice(0, 12),
    classifiedAt,
    estimate: true,
    addsWorkingTime: false,
  };
}
