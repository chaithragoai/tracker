/**
 * Work understanding: group tracked activity into editable work sessions
 * and generate on-demand daily work reports.
 *
 * Rules:
 * - Only use recorded sessions/events + user notes (no invented work).
 * - Durations use exclusive interval union (shared analytics helpers).
 * - Detected idle_periods are subtracted from app-focus intervals (same as Overview /
 *   Paca attribution). was_idle does not discard an entire session.
 * - Browser tab evidence stays separate from Mac app-focus time.
 * - Distinguish observed / user_note / inferred.
 * - Summarize WHAT KIND of work — never invent prompts, code, filenames, or outcomes.
 */

import {
  categorizeApp,
  clippedSessionSeconds,
  formatDuration,
  getAnalytics,
  queryOverlappingSessions,
  queryOverlappingIdlePeriods,
  idleWindowsFromRows,
  subtractIntervals,
  unionIntervalSeconds,
  activityCeilingMs,
} from './analytics.js';
import { localDayBounds, formatLocalDate } from './reportTimezone.js';
import {
  WORK_PHASE_KEYS,
  WORK_PHASE_LABELS,
  categoryToPhase,
  scoreAiEvidence,
  buildClassificationRecord,
  privacySafeAiText,
  textMatchesPhasePattern,
  SOURCE_FILE_RE,
  DOC_FILE_RE,
  DOC_NAME_RE,
  TEST_FILE_RE,
} from './workClassification.js';
import { isPrPilotDomain, parsePrPilotContext, prPilotPhaseHint, websiteDisplayName } from './prPilot.js';
import { getLocalContext } from '../db/pg/database.js';

const GAP_SPLIT_MS = 45 * 60 * 1000; // merge related fragments across short breaks
const CATEGORY_GAP_MS = 12 * 60 * 1000;
/** Source-only (Markdown is documentation — see DOC_FILE_RE / SOURCE_FILE_RE). */
const CODE_FILE_RE = /\.(swift|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|cpp|h|m|mm|css|scss|html|vue|svelte|json|yml|yaml|toml|sql)\b/i;

/** Human labels for stored category keys. */
export const WORK_KIND_LABELS = {
  bug_fixing: 'Bug fixing',
  feature_development: 'Feature development',
  coding: 'Writing or modifying code',
  testing: 'Testing and verification',
  debugging: 'Debugging and investigating errors',
  research: 'Research and learning',
  review: 'Reviewing existing work',
  configuration: 'Configuration and setup',
  documentation: 'Documentation',
  meeting: 'Meetings or communication',
  other: 'Other work',
  uncertain: 'Uncertain activity',
};

const CATEGORY_LABELS = WORK_KIND_LABELS;

const DEV_APP_RE = /cursor|code|xcode|terminal|iterm|warp|intellij|sublime|android studio|visual studio/i;
const COMM_APP_RE = /slack|messages|mail|teams|zoom|discord|facetime|whatsapp|skype/i;
const CONFIG_APP_RE = /system settings|system preferences|finder|openvpn|keychain|terminal/i;
const DOC_APP_RE = /notes|notion|bear|obsidian|pages|word|docs/i;

const RESEARCH_DOMAINS = [
  'stackoverflow.com', 'stackexchange.com', 'developer.mozilla.org', 'mdn.io',
  'learn.microsoft.com', 'docs.github.com', 'wikipedia.org', 'reddit.com',
  'medium.com', 'dev.to', 'npmjs.com', 'pypi.org', 'pkg.go.dev',
];
const AI_ASSIST_DOMAINS = [
  'chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com',
  'perplexity.ai', 'copilot.microsoft.com', 'cursor.com',
  'prpilot.goai.solutions',
];
const REVIEW_DOMAINS = ['github.com', 'gitlab.com', 'bitbucket.org', 'dev.azure.com'];
const DOCS_DOMAINS = [
  'notion.so', 'notion.site', 'docs.google.com', 'sharepoint.com',
  'confluence.', 'gitbook.io', 'readme.io',
];
const MEETING_DOMAINS = [
  'meet.google.com', 'zoom.us', 'teams.microsoft.com', 'teams.cloud.microsoft',
  'calendar.google.com',
];
const HR_ADMIN_DOMAINS = ['people.zoho.', 'zoho.in', 'okta.com', 'passportindia.gov'];

/**
 * Civil-day bounds for work reports (Step 20: Asia/Kolkata, not UTC midnight).
 * Name retained for callers; window is [00:00 IST, next 00:00 IST).
 */
export function dayBoundsUtc(day) {
  const b = localDayBounds(day);
  return {
    from: new Date(b.fromMs).toISOString(),
    to: new Date(b.toMs).toISOString(),
    fromMs: b.fromMs,
    toMs: b.toMs,
    timeZone: b.timeZone,
  };
}

function mapCategory(session) {
  const c = categorizeApp(session);
  if (c === 'Development') return 'coding';
  if (c === 'Communication') return 'meeting';
  if (c === 'Browsing') return 'research';
  return 'other';
}

function domainMatches(domain, list) {
  const d = String(domain || '').toLowerCase();
  if (!d) return false;
  return list.some((x) => d === x || d.endsWith(`.${x}`) || d.includes(x));
}

/** Extract work-type keywords from tab titles without echoing sensitive detail. */
function titleSignals(title) {
  const t = String(title || '').toLowerCase();
  const hits = new Set();
  if (/\b(fix|bug|hotfix|regression|broken)\b/.test(t)) hits.add('bug');
  if (/\b(feature|implement|enhancement|add |new )\b/.test(t)) hits.add('feature');
  if (/\b(test|testing|qa|verify|verification|smoke|e2e|playwright|jest)\b/.test(t)) hits.add('test');
  if (/\b(debug|investigate|troubleshoot|error|failing)\b/.test(t)) hits.add('debug');
  if (/\b(pr|pull request|code review|review)\b/.test(t)) hits.add('review');
  if (/\b(doc|docs|readme|documentation|wiki)\b/.test(t)) hits.add('docs');
  if (/\b(setup|config|configure|install|onboarding)\b/.test(t)) hits.add('config');
  if (/\b(research|learn|tutorial|how to)\b/.test(t)) hits.add('research');
  return hits;
}

/** Meaningful work failures — ignore aborted navigations / download noise. */
function isMeaningfulFailure(event) {
  if (!event) return false;
  if (event.type === 'error') return true;
  if (event.outcome !== 'failure') return false;
  if (event.type === 'download') return false;
  if (event.type === 'navigation') {
    const meta = String(event.metadata_json || '');
    // Local app / auth refused can indicate testing or debugging a running service
    if (/ERR_CONNECTION_REFUSED|ERR_TIMED_OUT/i.test(meta) && /127\.0\.0\.1|localhost/i.test(meta)) {
      return true;
    }
    return false;
  }
  return true;
}

function toolsUsed(appSessions, tabEvidence) {
  const apps = [...new Set(appSessions.map((s) => s.app_name).filter(Boolean))];
  const domains = [...new Set(
    tabEvidence.map((t) => websiteDisplayName(t.domain || t.url)).filter(Boolean),
  )];
  return { apps, domains, label: [...apps, ...domains.slice(0, 4)].slice(0, 6).join(', ') || 'Unknown tools' };
}

/** Parse IDE/browser window titles into privacy-safe work signals (no full paths echoed). */
export function parseIdeContext(windowTitle, projectHint) {
  const title = String(windowTitle || '').trim();
  const hint = String(projectHint || '').trim();
  const out = {
    project: hint || null,
    hasCodeFile: false,
    hasTestFile: false,
    hasConfigFile: false,
    hasDocFile: false,
    signals: new Set(),
  };
  if (!title && !hint) return out;
  const blob = `${title} ${hint}`.toLowerCase();
  if (!out.project && title) {
    const parts = title.split(/\s+[—–-]\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const skip = new Set(['cursor', 'code', 'visual studio code', 'xcode', 'terminal', 'chrome', 'safari']);
      const cand = parts.length >= 3 ? parts[parts.length - 2] : parts[0];
      if (cand && !skip.has(cand.toLowerCase())) out.project = cand.slice(0, 80);
    }
  }
  // Match extensions even when Cursor appends " — app" after the filename.
  if (CODE_FILE_RE.test(blob) || CODE_FILE_RE.test(title)) out.hasCodeFile = true;
  if (TEST_FILE_RE.test(blob) || /\b(test|spec|e2e)\b/i.test(title)) {
    out.hasTestFile = true;
    out.signals.add('test');
  }
  if (/\b(package\.json|dockerfile|makefile|tsconfig|webpack|vite\.config)\b/i.test(blob)) {
    out.hasConfigFile = true;
    out.signals.add('config');
  }
  if (DOC_FILE_RE.test(blob) || DOC_NAME_RE.test(blob)) {
    out.hasDocFile = true;
    out.signals.add('docs');
  }
  // Markdown/report titles are documentation, not source — clear code flag when only docs.
  if (out.hasDocFile && out.hasCodeFile && !SOURCE_FILE_RE.test(blob.replace(DOC_FILE_RE, ''))) {
    out.hasCodeFile = false;
  }
  for (const h of titleSignals(title)) out.signals.add(h);
  if (out.hasCodeFile) out.signals.add('code');
  return out;
}

/** Prefer tabs with meaningful engagement over fleeting opens. */
export function isEngagedTab(tab) {
  const seconds = Number(tab.seconds || tab.duration_seconds || 0);
  const score = Number(tab.engagement_score || 0);
  if (seconds >= 45 || score >= 1) return true;
  if (seconds >= 20 && score >= 0.5) return true;
  // Code-hosting / AI assist visits count sooner
  const d = String(tab.domain || '').toLowerCase();
  if ((domainMatches(d, REVIEW_DOMAINS) || domainMatches(d, AI_ASSIST_DOMAINS) || domainMatches(d, RESEARCH_DOMAINS))
    && seconds >= 15) {
    return true;
  }
  return false;
}

/**
 * Classify work kind from apps, browser context, notes, meaningful events,
 * and optional redacted AI evidence (ChatGPT / Cursor). AI never adds duration.
 * Returns inferred descriptions only when signals support them; otherwise uncertain.
 */
export function classifyWorkKind({
  appSessions = [],
  tabEvidence = [],
  events = [],
  notes = [],
  aiEvidence = null,
} = {}) {
  const scores = Object.fromEntries(Object.keys(WORK_KIND_LABELS).map((k) => [k, 0]));
  const signals = [];
  const tools = toolsUsed(appSessions, tabEvidence);
  const classifiedAt = new Date().toISOString();
  let aiScore = null;
  const appBlob = tools.apps.join(' ').toLowerCase();
  const hasDevApp = DEV_APP_RE.test(appBlob) || tools.apps.some((a) => /cursor/i.test(a));
  const hasCommApp = COMM_APP_RE.test(appBlob);
  const hasConfigApp = CONFIG_APP_RE.test(appBlob) && !hasDevApp;
  const hasDocApp = DOC_APP_RE.test(appBlob);

  const ideContexts = appSessions.map((s) => parseIdeContext(s.window_title, s.project_hint));
  const projects = [...new Set(ideContexts.map((c) => c.project).filter(Boolean))];
  const anyCodeFile = ideContexts.some((c) => c.hasCodeFile);
  const anyTestFile = ideContexts.some((c) => c.hasTestFile);
  const anyConfigFile = ideContexts.some((c) => c.hasConfigFile);
  const anyDocFile = ideContexts.some((c) => c.hasDocFile);
  const engagedTabs = tabEvidence.filter(isEngagedTab);

  if (notes?.length) {
    const body = String(notes[0].body || '').toLowerCase();
    signals.push({ factType: 'user_note', label: 'User work note' });
    if (/\b(fix|bug|hotfix)\b/.test(body)) scores.bug_fixing += 8;
    if (/\b(feature|implement|built|added)\b/.test(body)) scores.feature_development += 8;
    if (/\b(test|verified|smoke|qa)\b/.test(body)) scores.testing += 8;
    if (/\b(debug|investigat|troubleshoot)\b/.test(body)) scores.debugging += 8;
    if (/\b(review|pr)\b/.test(body)) scores.review += 6;
    if (/\b(doc|documentation|wrote notes)\b/.test(body)) scores.documentation += 6;
    if (/\b(meeting|call|sync)\b/.test(body)) scores.meeting += 6;
    if (/\b(setup|config|install)\b/.test(body)) scores.configuration += 6;
    if (/\b(research|learn|read)\b/.test(body)) scores.research += 5;
    // Generic note still raises confidence for coding if in a dev app
    if (hasDevApp) scores.coding += 3;
  }

  // IDE window titles (observed) — stronger than app-open alone
  if (anyCodeFile) {
    scores.coding += 5;
    signals.push({ factType: 'observed', label: 'Code file open in editor window title' });
  }
  if (anyTestFile) {
    scores.testing += 5;
    signals.push({ factType: 'observed', label: 'Test-related file in editor window title' });
  }
  if (anyConfigFile) {
    scores.configuration += 4;
    signals.push({ factType: 'observed', label: 'Config file in editor window title' });
  }
  if (anyDocFile) {
    scores.documentation += 4;
    signals.push({ factType: 'observed', label: 'Doc file in editor window title' });
  }
  for (const c of ideContexts) {
    for (const h of c.signals) {
      if (h === 'bug') scores.bug_fixing += 3;
      if (h === 'feature') scores.feature_development += 3;
      if (h === 'debug') scores.debugging += 3;
      if (h === 'review') scores.review += 2;
    }
  }
  if (projects.length) {
    signals.push({ factType: 'observed', label: `Project context: ${projects.slice(0, 3).join(', ')}` });
    if (hasDevApp && anyCodeFile) scores.coding += 1;
  }

  const seenDomains = new Set();
  for (const t of engagedTabs) {
    const d = (t.domain || '').toLowerCase();
    const dup = d && seenDomains.has(d);
    if (d) seenDomains.add(d);

    const isAi = domainMatches(d, AI_ASSIST_DOMAINS);
    // Never score work-type from AI chat titles (often contain words like "Testing" from prompts).
    const hits = isAi ? new Set() : titleSignals(t.title);

    if (isAi && !dup) {
      scores.research += 3;
      if (hasDevApp) scores.coding += 2;
      if (isPrPilotDomain(d)) {
        const hint = prPilotPhaseHint(t.url);
        const ctx = parsePrPilotContext(t.url, t.title);
        signals.push({
          factType: 'observed',
          label: `PR Pilot (${ctx.pageKind}${ctx.requirementId ? `, req ${ctx.requirementId.slice(0, 8)}…` : ''})`,
        });
        // URL path only — requirements/projects pages strengthen research, never invent a phase.
        if (hint === 'planning') scores.research += 2;
      } else {
        signals.push({ factType: 'observed', label: `AI assist site (${d})` });
      }
    }
    if (domainMatches(d, RESEARCH_DOMAINS) && !dup) {
      scores.research += 4;
      signals.push({ factType: 'observed', label: `Reference site (${d})` });
    }
    if (domainMatches(d, REVIEW_DOMAINS) && !dup) {
      scores.review += 3;
      if (hits.has('bug') || /\/(issues|pull)\b/i.test(String(t.url || ''))) scores.bug_fixing += 3;
      if (hits.has('feature')) scores.feature_development += 2;
      if (hits.has('review') || /\/pull\b/i.test(String(t.url || ''))) scores.review += 3;
      signals.push({ factType: 'observed', label: `Code hosting (${d})` });
    }
    if (domainMatches(d, DOCS_DOMAINS) && !dup) {
      scores.documentation += 3;
      scores.review += 1;
      signals.push({ factType: 'observed', label: `Documents (${d})` });
    }
    if (domainMatches(d, MEETING_DOMAINS) && !dup) {
      scores.meeting += 5;
      signals.push({ factType: 'observed', label: `Meeting site (${d})` });
    }
    if (domainMatches(d, HR_ADMIN_DOMAINS) && !dup) {
      scores.other += 2;
      signals.push({ factType: 'observed', label: `Admin site (${d})` });
    }
    // Localhost/tracker dashboard alone is not proof of testing.
    const urlBlob = `${d} ${t.title || ''} ${t.url || ''}`;
    const isTrackerUi = /127\.0\.0\.1:8787|localhost:8787/i.test(urlBlob)
      || /mac activity tracker/i.test(String(t.title || ''));
    if (!dup && /playwright|jest|cypress|pytest/i.test(urlBlob)) {
      scores.testing += 4;
      signals.push({ factType: 'inferred', label: 'Test-tool keyword in site/title' });
    } else if (!dup && !isTrackerUi && hasDevApp && /localhost:\d+|127\.0\.0\.1:\d+/i.test(urlBlob)) {
      scores.testing += 2;
      signals.push({ factType: 'inferred', label: 'Local app URL while using a development app' });
    }
    // Title keywords only for code-hosting / docs / research sites — not AI chats or random pages.
    const allowTitleKeywords = domainMatches(d, REVIEW_DOMAINS)
      || domainMatches(d, DOCS_DOMAINS)
      || domainMatches(d, RESEARCH_DOMAINS);
    if (allowTitleKeywords) {
      for (const h of hits) {
        if (h === 'bug') scores.bug_fixing += 3;
        if (h === 'feature') scores.feature_development += 3;
        if (h === 'test') scores.testing += 3;
        if (h === 'debug') scores.debugging += 3;
        if (h === 'review') scores.review += 2;
        if (h === 'docs') scores.documentation += 2;
        if (h === 'config') scores.configuration += 2;
        if (h === 'research') scores.research += 2;
      }
      if (hits.size) {
        signals.push({ factType: 'inferred', label: `Title keywords: ${[...hits].join(', ')}` });
      }
    }
  }

  const meaningfulFailures = events.filter(isMeaningfulFailure);
  if (meaningfulFailures.length && hasDevApp) {
    scores.debugging += 5;
    scores.testing += 1;
    signals.push({
      factType: 'observed',
      label: `${meaningfulFailures.length} meaningful failure/error event(s)`,
    });
  }

  // App presence alone is a weak signal — only mention tools; do not force a work kind.
  if (hasDevApp) {
    signals.push({
      factType: 'observed',
      label: `Development app: ${tools.apps.filter((a) => DEV_APP_RE.test(a) || /cursor/i.test(a)).join(', ')}`,
    });
  }
  if (hasCommApp) {
    scores.meeting += 4;
    signals.push({ factType: 'observed', label: 'Communication app in use' });
  }
  if (hasConfigApp) {
    scores.configuration += 4;
    signals.push({ factType: 'observed', label: 'System/config app in use' });
  }
  if (hasDocApp) {
    scores.documentation += 3;
    signals.push({ factType: 'observed', label: 'Notes/docs app in use' });
  }

  // Redacted AI messages / tool events — supporting evidence only (no time added).
  if (aiEvidence && (aiEvidence.messages?.length || aiEvidence.toolEvents?.length || aiEvidence.sessions?.length)) {
    aiScore = scoreAiEvidence(aiEvidence);
    for (const [cat, bump] of Object.entries(aiScore.categoryScores || {})) {
      if (scores[cat] != null && bump) scores[cat] += bump;
    }
    for (const sig of aiScore.signals || []) {
      signals.push(sig);
    }
    // Prefer AI-derived category when it outranks weak app-name-only scores
    if (aiScore.bestCategory && aiScore.bestCategoryScore >= 4) {
      scores[aiScore.bestCategory] = Math.max(
        scores[aiScore.bestCategory] || 0,
        aiScore.bestCategoryScore + 2,
      );
    }
  }

  // Pick best non-uncertain score
  let best = 'uncertain';
  let bestScore = 0;
  for (const [k, v] of Object.entries(scores)) {
    if (k === 'uncertain' || k === 'other') continue;
    if (v > bestScore) {
      bestScore = v;
      best = k;
    }
  }
  // Require real supporting evidence (window title, engaged site, note, failure, or AI) — not app-open alone.
  const hasAiSupport = !!(aiScore && (aiScore.bestPhaseScore >= 3 || aiScore.bestCategoryScore >= 3));
  const hasSupportingEvidence = notes?.length
    || anyCodeFile || anyTestFile || anyConfigFile || anyDocFile || projects.length
    || engagedTabs.length > 0
    || meaningfulFailures.length > 0
    || hasCommApp || hasDocApp
    || (hasConfigApp && !hasDevApp)
    || hasAiSupport;

  if (bestScore < 3 || (hasDevApp && !hasSupportingEvidence && bestScore < 5)) {
    if (!hasSupportingEvidence) {
      best = 'uncertain';
      bestScore = 0;
    } else if (bestScore < 3) {
      best = scores.other >= 2 ? 'other' : 'uncertain';
    }
  }

  let confidence = 'low';
  let factType = 'inferred';
  if (notes?.length) {
    confidence = 'high';
    factType = 'user_note';
  } else if (hasAiSupport && bestScore >= 6) {
    confidence = 'medium';
    factType = 'inferred';
  } else if (bestScore >= 8 && signals.some((s) => s.factType === 'observed')) {
    confidence = 'medium';
    factType = 'inferred';
  } else if (best !== 'uncertain' && bestScore >= 4) {
    confidence = 'medium';
    factType = 'inferred';
  } else {
    confidence = 'low';
    factType = best === 'uncertain' ? 'observed' : 'inferred';
  }

  const kindLabel = WORK_KIND_LABELS[best] || WORK_KIND_LABELS.uncertain;
  const projectBit = projects[0] ? ` · ${projects[0]}` : '';
  const title = notes?.length
    ? (String(notes[0].body).trim().length > 80
      ? `${String(notes[0].body).trim().slice(0, 77)}…`
      : String(notes[0].body).trim())
    : best === 'uncertain'
      ? null // UI groups these; no per-card title spam
      : `${kindLabel}${projectBit}`;

  const description = buildWorkDescription({
    best,
    kindLabel,
    tools,
    hasDevApp,
    tabEvidence: engagedTabs,
    notes,
    meaningfulFailures,
    confidence,
    factType,
    projects,
  });

  let outcome = null;
  let unresolved = null;
  if (notes?.length) {
    outcome = {
      factType: 'user_note',
      label: 'Confirmed in your note',
      detail: String(notes[0].body).trim().slice(0, 200),
    };
  } else if (best !== 'uncertain') {
    outcome = {
      factType: 'inferred',
      label: 'In progress / outcome not auto-detected',
      detail: `Detected as “${kindLabel}” from apps, window context, and sites. Completion is not verified automatically.`,
    };
  }

  if (meaningfulFailures.length && !notes?.length) {
    unresolved = {
      factType: 'observed',
      label: 'Possible unresolved issue',
      detail: 'Meaningful failure/error events occurred in this window; resolution was not recorded.',
    };
  }

  const reliable = confidence === 'medium' || confidence === 'high';
  let phase = categoryToPhase(best, { confidence, reliable });
  const hasStrongDevTools = !!(aiScore && (aiScore.strongDevToolScore >= 7));
  const hasStrongDocTools = !!(aiScore && (aiScore.strongDocToolScore >= 7));
  const hasStrongTestTools = !!(aiScore && (aiScore.strongTestToolScore >= 6));
  const hasFileEditEvidence = !!(aiScore && aiScore.fileEditCount > 0);
  const aiPhase = aiScore?.bestPhase;
  const aiPhaseOk = aiPhase && aiPhase !== 'uncertain' && aiScore.bestPhaseScore >= 5;
  const ps = aiScore?.phaseScores || {};

  // Window-title file type (observed) — stronger than chat keywords alone.
  if (reliable && anyDocFile && !anyCodeFile && !hasStrongDevTools && !hasStrongTestTools) {
    if (phase === 'uncertain' || phase === 'research' || phase === 'planning' || phase === 'development') {
      phase = 'documentation';
    }
  } else if (reliable && anyCodeFile && !anyDocFile && !hasStrongDocTools && !hasStrongTestTools) {
    if (phase === 'uncertain' || phase === 'research' || phase === 'planning') {
      phase = 'development';
    }
  } else if (reliable && anyTestFile && !hasStrongDevTools) {
    if (phase === 'uncertain' || phase === 'research' || phase === 'planning') {
      phase = 'testing';
    }
  }

  // Strong tool evidence. Doc/test edits win over planning chat; source edits → Development
  // unless Testing/Debugging/Documentation clearly dominate by score margin.
  if (reliable && (hasStrongDevTools || hasStrongDocTools || hasStrongTestTools || hasFileEditEvidence)) {
    const testingLeads = (ps.testing || 0) >= Math.max(ps.development || 0, ps.documentation || 0) + 5;
    const debuggingLeads = (ps.debugging || 0) >= Math.max(ps.development || 0, ps.documentation || 0) + 5;
    const docsLead = hasStrongDocTools
      || ((ps.documentation || 0) >= (ps.development || 0) + 3 && (ps.documentation || 0) >= (ps.testing || 0));
    if (testingLeads || hasStrongTestTools && (ps.testing || 0) >= (ps.development || 0)) {
      phase = 'testing';
    } else if (debuggingLeads) {
      phase = 'debugging';
    } else if (docsLead) {
      phase = 'documentation';
    } else if (hasStrongDevTools || (hasFileEditEvidence && anyCodeFile)) {
      if (phase === 'uncertain' || phase === 'research' || phase === 'planning' || phase === 'development') {
        phase = 'development';
      }
    }
  } else if (reliable && aiPhaseOk) {
    // Chat/AI keywords may refine uncertain/research only — never demote
    // Development/Documentation/Testing/Debugging to Planning from prompt wording.
    const hardPhases = new Set(['development', 'documentation', 'testing', 'debugging']);
    if (!hardPhases.has(phase) && (phase === 'uncertain' || phase === 'research')) {
      if (['planning', 'debugging', 'testing', 'documentation', 'research', 'development'].includes(aiPhase)) {
        phase = aiPhase;
      }
    } else if (hardPhases.has(phase) && ['debugging', 'testing', 'documentation', 'development'].includes(aiPhase)) {
      // Allow peer refinement among hard phases when AI score clearly leads
      const currentScore = ps[phase] || 0;
      const aiScoreVal = ps[aiPhase] || 0;
      if (aiPhase !== phase && aiScoreVal >= currentScore + 5) {
        phase = aiPhase;
      }
    }
  }

  const classificationSource = notes?.length
    ? 'user_note'
    : hasAiSupport
      ? (anyCodeFile || engagedTabs.length ? 'mixed' : 'ai_evidence')
      : (anyCodeFile || engagedTabs.length || meaningfulFailures.length ? 'app_tab' : 'app_name');

  const classificationReason = [
    hasAiSupport ? aiScore.reason : null,
    best !== 'uncertain' ? `Primary kind: ${kindLabel}` : 'Insufficient non-app evidence',
    classificationSource === 'app_name' ? 'App name alone is not enough for a confident phase' : null,
  ].filter(Boolean).join(' · ').slice(0, 500);

  const classification = buildClassificationRecord({
    phase,
    category: best,
    confidence,
    reason: classificationReason,
    source: classificationSource,
    signals: signals.slice(0, 12),
    classifiedAt,
  });

  return {
    category: best,
    kindLabel,
    title: title || kindLabel,
    description,
    confidence,
    factType,
    tools,
    projects,
    signals: signals.slice(0, 12),
    outcome,
    unresolved,
    meaningfulFailures,
    score: bestScore,
    phase,
    phaseLabel: WORK_PHASE_LABELS[phase] || WORK_PHASE_LABELS.uncertain,
    classification,
    aiEvidenceUsed: hasAiSupport,
  };
}

function buildWorkDescription({
  best, kindLabel, tools, hasDevApp, tabEvidence, notes, meaningfulFailures, confidence, factType, projects = [],
}) {
  const parts = [];
  if (notes?.length) {
    parts.push(String(notes[0].body).trim().slice(0, 160));
  } else if (best === 'uncertain') {
    parts.push(
      hasDevApp
        ? `Time in ${tools.apps.slice(0, 2).join(', ') || 'a development app'} without enough context to name the task.`
        : 'Activity recorded, but the work type is unclear from available signals.',
    );
  } else {
    const where = projects[0]
      ? ` on ${projects[0]}`
      : tools.domains[0]
        ? ` involving ${tools.domains.slice(0, 2).join(', ')}`
        : tools.apps[0]
          ? ` in ${tools.apps[0]}`
          : '';
    parts.push(`${kindLabel}${where}.`);
  }

  if (tabEvidence?.length && best !== 'uncertain') {
    const domains = [...new Set(tabEvidence.map((t) => t.domain).filter(Boolean))].slice(0, 3);
    if (domains.length) parts.push(`Related sites: ${domains.join(', ')}.`);
  }
  if (meaningfulFailures.length) {
    parts.push(`${meaningfulFailures.length} related failure/error event(s) observed.`);
  }
  if (confidence === 'high') parts.push('Confirmed by your note.');
  else if (best !== 'uncertain') parts.push(`Automatically inferred (${confidence} confidence).`);
  return parts.join(' ');
}

/** Default lookback for sticky-linked AI sessions that overlap a measured segment. */
export const AI_EVIDENCE_LOOKBACK_MS = 2 * 60 * 60 * 1000;
/** Cap on extra lookback messages (most recent first). */
export const AI_EVIDENCE_LOOKBACK_MAX_MESSAGES = 40;

function mapAiMessageRow(m) {
  return {
    ...m,
    content_redacted: privacySafeAiText(m.content_redacted),
  };
}

/**
 * Extra redacted messages from sticky-linked AI sessions that overlap the measured
 * segment, from a bounded lookback before the segment (not inventing time).
 * Only sessions with matching paca_task_id; excludes other tasks.
 *
 * ChatGPT live capture often floods recent rows with typing drafts. Within the
 * lookback window we fetch a larger candidate set, then prefer messages that
 * match existing PHASE_PATTERNS so weaker filler does not crowd out planning /
 * coding / debug keywords — still no blanket “ChatGPT = Planning”.
 */
async function queryStickyLinkedLookbackMessages(db, startMs, endMs, {
  pacaTaskId,
  lookbackMs = AI_EVIDENCE_LOOKBACK_MS,
  maxMessages = AI_EVIDENCE_LOOKBACK_MAX_MESSAGES,
} = {}) {
  if (!pacaTaskId || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }
  const lookback = Math.max(0, Number(lookbackMs) || AI_EVIDENCE_LOOKBACK_MS);
  const limit = Math.max(1, Math.min(200, Number(maxMessages) || AI_EVIDENCE_LOOKBACK_MAX_MESSAGES));
  const candidateLimit = Math.min(200, Math.max(limit * 5, limit));
  const lookbackFromMs = startMs - lookback;
  const fromIso = new Date(lookbackFromMs).toISOString();
  const segStartIso = new Date(startMs).toISOString();
  const segEndIso = new Date(endMs).toISOString();
  try {
    // Sessions linked to this sticky task that overlap the measured segment.
    const linkedSessions = await db.prepare(`
      SELECT id FROM ai_sessions
      WHERE paca_task_id = ?
        AND COALESCE(started_at, created_at) <= ?
        AND (ended_at IS NULL OR ended_at >= ?)
      LIMIT 50
    `).all(String(pacaTaskId), segEndIso, segStartIso);
    if (!linkedSessions.length) return [];
    const ids = linkedSessions.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    // Most recent candidates in [segmentStart - lookback, segmentEnd].
    const rows = await db.prepare(`
      SELECT m.id, m.session_id, m.role, m.content_redacted, m.content_length, m.content_hash,
             m.occurred_at, m.external_message_id, s.channel, s.provider, s.source, s.paca_task_id
      FROM ai_messages m
      JOIN ai_sessions s ON s.id = m.session_id
      WHERE m.session_id IN (${placeholders})
        AND m.occurred_at >= ?
        AND m.occurred_at <= ?
      ORDER BY m.occurred_at DESC
      LIMIT ?
    `).all(...ids, fromIso, segEndIso, candidateLimit);
    const mapped = rows.map(mapAiMessageRow);
    const withKeywords = [];
    const withoutKeywords = [];
    for (const m of mapped) {
      if (textMatchesPhasePattern(m.content_redacted)) withKeywords.push(m);
      else withoutKeywords.push(m);
    }
    // Prefer keyword hits (still most-recent-first within each bucket), then fill.
    const selected = [...withKeywords, ...withoutKeywords].slice(0, limit);
    return selected.sort(
      (a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)),
    );
  } catch {
    return [];
  }
}

/**
 * Load redacted AI messages / tool events / sessions overlapping [startMs, endMs].
 * Content is already redacted at ingest; re-run privacySafeAiText before scoring.
 * Does not contribute working time.
 *
 * Options:
 * - pacaTaskId: when set, also include a bounded lookback of redacted messages from
 *   AI sessions linked to that sticky task that overlap the measured segment
 *   (fixes SM-1-style: conversation evidence before the exact focus slice).
 * - lookbackMs / maxLookbackMessages: tune the lookback window (defaults 2h / 40).
 */
export async function queryAiEvidenceForWindow(db, startMs, endMs, options = {}) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { messages: [], toolEvents: [], sessions: [] };
  }
  const fromIso = new Date(startMs).toISOString();
  const toIso = new Date(endMs).toISOString();
  let sessions = [];
  let messages = [];
  let toolEvents = [];
  try {
    sessions = await db.prepare(`
      SELECT id, provider, source, channel, title, started_at, ended_at, paca_task_id
      FROM ai_sessions
      WHERE COALESCE(started_at, created_at) <= ?
        AND COALESCE(ended_at, started_at, created_at) >= ?
      ORDER BY started_at ASC
      LIMIT 50
    `).all(toIso, fromIso);

    // Await all() before .map — PgDatabase.all returns a Promise (Phase 3).
    messages = (await db.prepare(`
      SELECT m.id, m.session_id, m.role, m.content_redacted, m.content_length, m.content_hash,
             m.occurred_at, m.external_message_id, s.channel, s.provider, s.source
      FROM ai_messages m
      JOIN ai_sessions s ON s.id = m.session_id
      WHERE m.occurred_at >= ? AND m.occurred_at <= ?
      ORDER BY m.occurred_at ASC
      LIMIT 200
    `).all(fromIso, toIso)).map(mapAiMessageRow);

    // Prefer file edits / Write / Shell / failures over agent_thought flood so
    // Development evidence is not crowded out of the window sample.
    const priorityEvents = await db.prepare(`
      SELECT t.id, t.session_id, t.event_type, t.tool_name, t.summary, t.exit_code,
             t.path_basename, t.occurred_at, s.channel, s.provider
      FROM ai_tool_events t
      LEFT JOIN ai_sessions s ON s.id = t.session_id
      WHERE t.occurred_at >= ? AND t.occurred_at <= ?
        AND COALESCE(t.event_type, '') NOT IN ('agent_thought')
      ORDER BY t.occurred_at ASC
      LIMIT 180
    `).all(fromIso, toIso);
    const thoughtEvents = await db.prepare(`
      SELECT t.id, t.session_id, t.event_type, t.tool_name, t.summary, t.exit_code,
             t.path_basename, t.occurred_at, s.channel, s.provider
      FROM ai_tool_events t
      LEFT JOIN ai_sessions s ON s.id = t.session_id
      WHERE t.occurred_at >= ? AND t.occurred_at <= ?
        AND t.event_type = 'agent_thought'
      ORDER BY t.occurred_at ASC
      LIMIT 20
    `).all(fromIso, toIso);
    toolEvents = [...priorityEvents, ...thoughtEvents].sort(
      (a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)),
    );

    const pacaTaskId = options?.pacaTaskId || null;
    if (pacaTaskId) {
      const lookback = await queryStickyLinkedLookbackMessages(db, startMs, endMs, {
        pacaTaskId,
        lookbackMs: options.lookbackMs,
        maxMessages: options.maxLookbackMessages,
      });
      if (lookback.length) {
        const seen = new Set(messages.map((m) => m.id));
        const extras = lookback.filter((m) => m.id && !seen.has(m.id));
        if (extras.length) {
          messages = [...messages, ...extras].sort(
            (a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)),
          );
        }
      }
    }
  } catch {
    // Tables may be missing on very old DBs mid-migration
    return { messages: [], toolEvents: [], sessions: [] };
  }
  return { messages, toolEvents, sessions };
}

/**
 * Build in-memory work groups for a UTC day without persisting.
 */
export async function groupWorkActivity(db, day, { now = Date.now(), fromMs = null, toMs = null } = {}) {
  const bounds = dayBoundsUtc(day);
  const rangeFrom = fromMs != null ? fromMs : bounds.fromMs;
  const rangeTo = toMs != null ? toMs : bounds.toMs;
  const analytics = await getAnalytics(db, {
    from: new Date(rangeFrom).toISOString(),
    to: new Date(rangeTo).toISOString(),
    now,
    heal: true,
  });

  let status = {};
  let checkInLastAtMs = null;
  try {
    {
      const { deviceId } = getLocalContext();
      status = await db.prepare(`SELECT last_mac_event_at, last_chrome_event_at FROM tracker_status WHERE device_id = ?`).get(deviceId) || {};
      const device = await db.prepare(
        'SELECT last_check_in_at FROM devices WHERE id = ?',
      ).get(deviceId);
      const cin = device?.last_check_in_at ? Date.parse(device.last_check_in_at) : NaN;
      if (Number.isFinite(cin)) checkInLastAtMs = cin;
    }
  } catch {
    status = {};
  }
  const macCeil = activityCeilingMs(status.last_mac_event_at, now);
  const chromeCeil = activityCeilingMs(status.last_chrome_event_at, now);

  const fromIso = new Date(rangeFrom).toISOString();
  const toIso = new Date(rangeTo).toISOString();
  const appSessions = await queryOverlappingSessions(db, 'app_sessions', fromIso, toIso);
  const tabSessions = await queryOverlappingSessions(db, 'tab_sessions', fromIso, toIso);
  const macLastEventAtMs = status.last_mac_event_at
    ? Date.parse(status.last_mac_event_at)
    : null;
  const idleWindows = idleWindowsFromRows(
    await queryOverlappingIdlePeriods(db, fromIso, toIso),
    now,
    {
      fromMs: rangeFrom,
      toMs: rangeTo,
      macLastEventAtMs: Number.isFinite(macLastEventAtMs) ? macLastEventAtMs : null,
      checkInLastAtMs,
    },
  );

  const events = await db.prepare(`
    SELECT id, timestamp, type, outcome, app_name, metadata_json, source
    FROM events
    WHERE timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp ASC
  `).all(new Date(rangeFrom).toISOString(), new Date(rangeTo).toISOString());

  const notes = await db.prepare(`
    SELECT * FROM work_notes WHERE day = ? ORDER BY created_at ASC
  `).all(day);

  const memories = await db.prepare(`
    SELECT id, title, body, created_at FROM memories
    WHERE substr(created_at,1,10)=? OR substr(updated_at,1,10)=?
    ORDER BY created_at ASC LIMIT 50
  `).all(day, day);

  // Clip apps, remove idle gaps, then group. One long session with idle in the middle
  // becomes multiple active pieces so before/after idle are kept and idle is not counted.
  const clippedApps = [];
  for (const session of appSessions) {
    const { incomplete, interval } = clippedSessionSeconds(
      session, rangeFrom, rangeTo, now, macCeil,
    );
    if (!interval) continue;
    // Skip system lock screen via analytics exclusion path — loginwindow still in raw query
    const bid = session.bundle_identifier || '';
    if (bid === 'com.apple.loginwindow' || (session.app_name || '').toLowerCase() === 'loginwindow') continue;
    const activePieces = idleWindows.length
      ? subtractIntervals([interval], idleWindows)
      : [interval];
    const ide = parseIdeContext(session.window_title, session.project_hint);
    for (const piece of activePieces) {
      const seconds = (piece[1] - piece[0]) / 1000;
      if (seconds <= 0) continue;
      clippedApps.push({
        session,
        seconds,
        interval: piece,
        incomplete,
        startMs: piece[0],
        endMs: piece[1],
        category: mapCategory(session),
        project: ide.project,
      });
    }
  }
  clippedApps.sort((a, b) => a.startMs - b.startMs);

  const groups = [];
  let current = null;
  for (const item of clippedApps) {
    if (!current) {
      current = { items: [item], category: item.category, project: item.project || null };
      continue;
    }
    const last = current.items[current.items.length - 1];
    const gap = item.startMs - last.endMs;
    const sameProject = current.project && item.project && current.project === item.project;
    const sameDevFamily = current.category === 'coding' && item.category === 'coding';
    const categoryChanged = item.category !== current.category;
    // Keep related development fragments together, especially same project.
    const allowMerge = gap <= GAP_SPLIT_MS
      && (!categoryChanged || sameProject || (sameDevFamily && gap <= GAP_SPLIT_MS));
    const forceSplit = gap > GAP_SPLIT_MS || (categoryChanged && !sameProject && gap > CATEGORY_GAP_MS);
    if (forceSplit || !allowMerge) {
      groups.push(current);
      current = { items: [item], category: item.category, project: item.project || null };
    } else {
      current.items.push(item);
      if (!current.project && item.project) current.project = item.project;
    }
  }
  if (current) groups.push(current);

  const workSessions = [];
  for (let idx = 0; idx < groups.length; idx += 1) {
    const g = groups[idx];
    const startMs = Math.min(...g.items.map((i) => i.startMs));
    const endMs = Math.max(...g.items.map((i) => i.endMs));
    const appIntervals = g.items.map((i) => i.interval);
    const estimatedSeconds = unionIntervalSeconds(appIntervals);
    const apps = g.items.map((i) => i.session);

    const overlappingTabs = tabSessions.filter((t) => {
      const { interval } = clippedSessionSeconds(t, rangeFrom, rangeTo, now, chromeCeil);
      if (!interval) return false;
      return interval[0] < endMs && interval[1] > startMs;
    }).map((t) => {
      const { seconds, interval } = clippedSessionSeconds(t, rangeFrom, rangeTo, now, chromeCeil);
      return { ...t, seconds, interval };
    }).filter((t) => {
      if (!t.seconds || t.seconds <= 0) return false;
      const tabStart = Date.parse(t.started_at);
      const startedInWindow = Number.isFinite(tabStart)
        && tabStart >= startMs - 5 * 60 * 1000
        && tabStart <= endMs + 5 * 60 * 1000;
      if (!(startedInWindow || t.seconds >= 120)) return false;
      return isEngagedTab(t);
    });

    const windowEvents = events.filter((e) => {
      const ts = Date.parse(e.timestamp);
      return ts >= startMs && ts <= endMs;
    });

    const windowNotes = notes.filter((n) => {
      if (n.work_session_id) return false; // assigned later when persisted
      const ts = Date.parse(n.created_at);
      return Number.isFinite(ts) && ts >= startMs && ts <= endMs + 60 * 60 * 1000;
    });

    const aiEvidence = await queryAiEvidenceForWindow(db, startMs, endMs);
    const classified = classifyWorkKind({
      appSessions: apps,
      tabEvidence: overlappingTabs,
      events: windowEvents,
      notes: windowNotes,
      aiEvidence,
    });

    const problems = (classified.meaningfulFailures || []).slice(0, 10).map((e) => ({
      factType: 'observed',
      label: e.type === 'error' ? 'Application error event' : 'Meaningful failure event',
      detail: e.app_name ? `Related app: ${e.app_name}` : 'Recorded without inventing the root cause',
      evidenceId: e.id,
      timestamp: e.timestamp,
    }));
    if (classified.unresolved) {
      problems.push({
        factType: classified.unresolved.factType,
        label: classified.unresolved.label,
        detail: classified.unresolved.detail,
      });
    }

    const tests = classified.category === 'testing'
      ? [{
        factType: 'inferred',
        label: 'Testing/verification activity inferred from tools and sites',
        detail: 'Not proof of pass/fail — add a note to confirm results.',
      }]
      : [];

    const fixes = [];
    if (classified.category === 'bug_fixing' || classified.category === 'debugging') {
      fixes.push({
        factType: 'inferred',
        label: classified.category === 'bug_fixing'
          ? 'Possible bug-fixing work'
          : 'Possible debugging/investigation',
        detail: 'Inferred from activity context. Whether the issue was resolved is unknown unless you add a note.',
      });
    }
    if (classified.outcome) {
      fixes.push({
        factType: classified.outcome.factType,
        label: classified.outcome.label,
        detail: classified.outcome.detail,
      });
    }

    const evidence = [];
    for (const item of g.items) {
      evidence.push({
        evidence_type: 'app_session',
        evidence_id: item.session.id,
        label: item.session.app_name || 'App',
        detail: item.session.bundle_identifier || null,
        fact_type: 'observed',
        started_at: new Date(item.startMs).toISOString(),
        ended_at: new Date(item.endMs).toISOString(),
        seconds: item.seconds,
      });
    }
    for (const t of overlappingTabs.slice(0, 20)) {
      // Privacy: store domain + generic site role, not full titles/URLs with filenames or prompts
      evidence.push({
        evidence_type: 'tab_session',
        evidence_id: t.id,
        label: t.domain || 'Website',
        detail: 'Browser visit (page contents not captured)',
        fact_type: 'observed',
        started_at: t.interval ? new Date(t.interval[0]).toISOString() : t.started_at,
        ended_at: t.interval ? new Date(t.interval[1]).toISOString() : t.ended_at,
        seconds: t.seconds,
      });
    }
    for (const e of (classified.meaningfulFailures || []).slice(0, 10)) {
      evidence.push({
        evidence_type: 'event',
        evidence_id: e.id,
        label: e.type,
        detail: 'Meaningful failure/error (details redacted in summary)',
        fact_type: 'observed',
        started_at: e.timestamp,
        ended_at: null,
        seconds: null,
      });
    }
    for (const sig of classified.signals.slice(0, 8)) {
      evidence.push({
        evidence_type: 'signal',
        evidence_id: null,
        label: sig.label,
        detail: null,
        fact_type: sig.factType,
        started_at: null,
        ended_at: null,
        seconds: null,
      });
    }
    // Supporting AI evidence (metadata only — no prompt/response bodies in evidence labels)
    const seenAiSessions = new Set();
    for (const sess of (aiEvidence.sessions || []).slice(0, 8)) {
      if (seenAiSessions.has(sess.id)) continue;
      seenAiSessions.add(sess.id);
      evidence.push({
        evidence_type: 'ai_session',
        evidence_id: sess.id,
        label: `${sess.channel || sess.provider || 'ai'} session`,
        detail: 'AI conversation evidence (contents classified after redaction; not shown)',
        fact_type: 'observed',
        started_at: sess.started_at,
        ended_at: sess.ended_at,
        seconds: null,
      });
    }
    const seenMsg = new Set();
    for (const msg of (aiEvidence.messages || []).slice(0, 12)) {
      const key = msg.content_hash || msg.id;
      if (key && seenMsg.has(key)) continue;
      if (key) seenMsg.add(key);
      evidence.push({
        evidence_type: 'ai_message',
        evidence_id: msg.id,
        label: `AI ${msg.role || 'message'} (${msg.channel || 'ai'})`,
        detail: `len=${Number(msg.content_length) || 0} · redacted · no working time`,
        fact_type: 'observed',
        started_at: msg.occurred_at,
        ended_at: null,
        seconds: null,
      });
    }
    for (const te of (aiEvidence.toolEvents || []).slice(0, 10)) {
      evidence.push({
        evidence_type: 'ai_tool',
        evidence_id: te.id,
        label: `AI tool: ${String(te.tool_name || te.event_type || 'tool').slice(0, 48)}`,
        detail: 'Tool event (summary redacted at ingest) · no working time',
        fact_type: 'observed',
        started_at: te.occurred_at,
        ended_at: null,
        seconds: null,
      });
    }
    for (const m of memories) {
      const ts = Date.parse(m.created_at);
      if (Number.isFinite(ts) && ts >= startMs && ts <= endMs + 2 * 60 * 60 * 1000) {
        evidence.push({
          evidence_type: 'memory',
          evidence_id: m.id,
          label: m.title,
          detail: m.body,
          fact_type: 'user_note',
          started_at: m.created_at,
          ended_at: null,
          seconds: null,
        });
      }
    }

    const incomplete = g.items.some((i) => i.incomplete);
    let confidence = classified.confidence;
    // Only user notes can raise confidence to high; nearby memories are supporting context only.
    if (windowNotes.length) {
      confidence = 'high';
    } else if (classified.category !== 'uncertain' && memories.some((m) => {
      const ts = Date.parse(m.created_at);
      return Number.isFinite(ts) && ts >= startMs && ts <= endMs;
    })) {
      if (confidence === 'low') confidence = 'medium';
    }

    workSessions.push({
      id: `draft-${day}-${idx}`,
      day,
      title: classified.title,
      category: classified.category,
      started_at: new Date(startMs).toISOString(),
      ended_at: new Date(endMs).toISOString(),
      estimated_seconds: estimatedSeconds,
      summary: classified.description,
      problems,
      fixes,
      tests,
      status: incomplete ? 'open' : (classified.category === 'uncertain' ? 'uncertain' : 'inferred'),
      confidence,
      user_edited: 0,
      evidence,
      tools: classified.tools,
      outcome: classified.outcome,
      unresolved: classified.unresolved,
      kind_label: classified.kindLabel,
      fact_type: classified.factType,
      phase: classified.phase,
      phase_label: classified.phaseLabel,
      classification_reason: classified.classification?.reason || null,
      classification_source: classified.classification?.source || null,
      classified_at: classified.classification?.classifiedAt || null,
      classification: classified.classification,
      ai_message_count: (aiEvidence.messages || []).length,
      ai_tool_count: (aiEvidence.toolEvents || []).length,
      time: {
        appActiveSeconds: estimatedSeconds,
        browserSupportCount: overlappingTabs.length,
        unclassified: classified.category === 'uncertain',
        // AI never contributes seconds here
        aiAddsWorkingTime: false,
      },
    });
  }

  // Idle metadata: exclusive idle wall-clock in range (open idle extends to now). Not a work phase.
  const idleClipped = idleWindows
    .map(([a, b]) => {
      const a0 = Math.max(a, rangeFrom);
      const a1 = Math.min(b, rangeTo);
      return a1 > a0 ? [a0, a1] : null;
    })
    .filter(Boolean);
  const idleSeconds = unionIntervalSeconds(idleClipped);

  const gaps = await db.prepare(`
    SELECT COUNT(*) AS c, COALESCE(SUM(duration_seconds),0) AS s FROM tracking_gaps
    WHERE started_at < ? AND ended_at > ?
  `).get(toIso, fromIso);

  return {
    day,
    range: { from: new Date(rangeFrom).toISOString(), to: new Date(rangeTo).toISOString() },
    sessions: workSessions,
    analytics: {
      totalTrackedAppSeconds: analytics.summary.totalTrackedAppSeconds,
      totalBrowserSeconds: analytics.summary.totalBrowserSeconds,
    },
    idle_seconds: idleSeconds,
    gap_seconds: gaps.s,
    gap_count: gaps.c,
    notes,
    disclaimer:
      'Work kinds are inferred from apps, websites, optional notes, and redacted AI evidence (ChatGPT / Cursor). Phase times are estimates from measured app-focus segments — AI messages and tool events never add working time. Titles describe the type of work, not technical details. This does not invent accomplishments. Idle time is excluded from session durations and is not classified as a work phase. Uncertain and estimated durations are labeled explicitly.',
  };
}

/** Persist regenerated groups for a day (replaces non-user-edited drafts). */
export async function rebuildWorkSessions(db, day, opts = {}) {
  // Always group the full calendar day. Hour-range filters belong to reports/queries only —
  // applying them here would delete out-of-range sessions for the day.
  const built = await groupWorkActivity(db, day, { now: opts.now ?? Date.now() });

  // Keep user-edited sessions; remove prior inferred ones for this day
  const edited = await db.prepare(`
    SELECT id FROM work_sessions WHERE day = ? AND user_edited = 1 AND merged_into_id IS NULL
  `).all(day);
  const editedIds = new Set(edited.map((r) => r.id));

  const old = await db.prepare(`
    SELECT id FROM work_sessions WHERE day = ? AND user_edited = 0
  `).all(day);
  const delEv = db.prepare('DELETE FROM work_session_evidence WHERE work_session_id = ?');
  const delWs = db.prepare('DELETE FROM work_sessions WHERE id = ?');
  for (const row of old) {
    await delEv.run(row.id);
    await delWs.run(row.id);
  }

  const { employeeId } = getLocalContext();
  const insertWs = db.prepare(`
    INSERT INTO work_sessions (
      id, employee_id, day, title, category, started_at, ended_at, estimated_seconds,
      summary, problems_json, fixes_json, tests_json, status, confidence, user_edited,
      phase, classification_reason, classification_source, classified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
  `);
  const insertEv = db.prepare(`
    INSERT INTO work_session_evidence (
      id, work_session_id, evidence_type, evidence_id, label, detail, fact_type,
      started_at, ended_at, seconds
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const saved = [];
  for (const s of built.sessions) {
    // Skip drafts that heavily overlap a user-edited session
    let overlapsEdited = false;
    for (const eid of editedIds) {
      const e = await db.prepare('SELECT started_at, ended_at FROM work_sessions WHERE id = ?').get(eid);
      if (!e) continue;
      const a0 = Date.parse(s.started_at);
      const a1 = Date.parse(s.ended_at);
      const b0 = Date.parse(e.started_at);
      const b1 = Date.parse(e.ended_at || e.started_at);
      if (a0 < b1 && a1 > b0) {
        overlapsEdited = true;
        break;
      }
    }
    if (overlapsEdited) continue;

    const id = crypto.randomUUID();
    await insertWs.run(
      id,
      employeeId,
      day,
      s.title,
      s.category,
      s.started_at,
      s.ended_at,
      s.estimated_seconds,
      s.summary,
      JSON.stringify(s.problems),
      JSON.stringify(s.fixes),
      JSON.stringify(s.tests),
      s.status,
      s.confidence,
      s.phase || 'uncertain',
      s.classification_reason || null,
      s.classification_source || null,
      s.classified_at || null,
    );
    // Durable classification log (no durations — evidence link only)
    try {
      await db.prepare(`
        INSERT INTO work_classifications (
          id, employee_id, day, subject_type, subject_id, phase, category, confidence,
          reason, source, evidence_json, classified_at
        ) VALUES (?, ?, ?, 'work_session', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(),
        employeeId,
        day,
        id,
        s.phase || 'uncertain',
        s.category,
        s.confidence,
        s.classification_reason || null,
        s.classification_source || null,
        JSON.stringify({
          signals: (s.classification?.signals || []).slice(0, 12),
          ai_message_count: s.ai_message_count || 0,
          ai_tool_count: s.ai_tool_count || 0,
          addsWorkingTime: false,
        }),
        s.classified_at || new Date().toISOString(),
      );
    } catch {
      // Table may not exist until migration runs
    }
    for (const ev of s.evidence) {
      await insertEv.run(
        crypto.randomUUID(),
        id,
        ev.evidence_type,
        ev.evidence_id,
        ev.label,
        ev.detail,
        ev.fact_type,
        ev.started_at,
        ev.ended_at,
        ev.seconds,
      );
    }
    saved.push(await getWorkSession(db, id));
  }

  // Include edited sessions in listing
  for (const eid of editedIds) {
    const row = await getWorkSession(db, eid);
    if (row) saved.push(row);
  }
  saved.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));

  return {
    ...built,
    sessions: saved,
    rebuilt_at: new Date().toISOString(),
  };
}

export async function listWorkSessions(db, day) {
  const rows = await db.prepare(`
    SELECT * FROM work_sessions
    WHERE day = ? AND merged_into_id IS NULL
    ORDER BY started_at ASC
  `).all(day);
  const out = [];
  for (const r of rows) out.push(await hydrateWorkSession(db, r));
  return out;
}

export async function getWorkSession(db, id) {
  const row = await db.prepare('SELECT * FROM work_sessions WHERE id = ?').get(id);
  if (!row) return null;
  return await hydrateWorkSession(db, row);
}

async function hydrateWorkSession(db, row) {
  const evidence = await db.prepare(`
    SELECT * FROM work_session_evidence WHERE work_session_id = ? ORDER BY started_at ASC
  `).all(row.id);
  const notes = await db.prepare(`
    SELECT * FROM work_notes WHERE work_session_id = ? ORDER BY created_at ASC
  `).all(row.id);
  const problems = safeJson(row.problems_json, []);
  const fixes = safeJson(row.fixes_json, []);
  const tests = safeJson(row.tests_json, []);
  const tools = {
    apps: [...new Set(evidence.filter((e) => e.evidence_type === 'app_session').map((e) => e.label).filter(Boolean))],
    domains: [...new Set(evidence.filter((e) => e.evidence_type === 'tab_session').map((e) => e.label).filter(Boolean))],
  };
  tools.label = [...tools.apps, ...tools.domains.slice(0, 4)].slice(0, 6).join(', ') || 'Unknown tools';
  const outcome = fixes.find((f) => /outcome/i.test(f.label || '')) || null;
  const unresolved = problems.find((p) => /unresolved/i.test(p.label || '')) || null;
  const phase = row.phase || categoryToPhase(row.category, {
    confidence: row.confidence,
    reliable: row.confidence === 'medium' || row.confidence === 'high',
  });
  return {
    ...row,
    problems,
    fixes,
    tests,
    evidence,
    notes,
    tools,
    outcome,
    unresolved,
    kind_label: WORK_KIND_LABELS[row.category] || row.category,
    phase,
    phase_label: WORK_PHASE_LABELS[phase] || WORK_PHASE_LABELS.uncertain,
    classification_reason: row.classification_reason || null,
    classification_source: row.classification_source || null,
    classified_at: row.classified_at || null,
    estimated_duration: formatDuration(row.estimated_seconds),
    estimated: true,
  };
}

function safeJson(raw, fallback) {
  try {
    return JSON.parse(raw || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

export async function updateWorkSession(db, id, patch) {
  const cur = await getWorkSession(db, id);
  if (!cur) return null;
  const title = patch.title != null ? String(patch.title).trim() || cur.title : cur.title;
  const category = patch.category != null ? String(patch.category) : cur.category;
  const status = patch.status != null ? String(patch.status) : cur.status;
  const summary = patch.summary != null ? String(patch.summary) : cur.summary;
  await db.prepare(`
    UPDATE work_sessions
    SET title=?, category=?, status=?, summary=?, user_edited=1, confidence='high',
        updated_at=?
    WHERE id=?
  `).run(title, category, status, summary, new Date().toISOString(), id);
  return await getWorkSession(db, id);
}

export async function addWorkNote(db, { day, body, workSessionId = null }) {
  const id = crypto.randomUUID();
  const text = String(body || '').trim();
  if (!text) throw new Error('note_required');
  const d = day || formatLocalDate(Date.now());
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO work_notes (id, employee_id, work_session_id, day, body) VALUES (?, ?, ?, ?, ?)
  `).run(id, employeeId, workSessionId, d, text);
  if (workSessionId) {
    await db.prepare(`
      UPDATE work_sessions SET user_edited=1, confidence='high',
        updated_at=?
      WHERE id=?
    `).run(new Date().toISOString(), workSessionId);
  }
  return await db.prepare('SELECT * FROM work_notes WHERE id = ?').get(id);
}

export async function mergeWorkSessions(db, ids) {
  const list = [];
  for (const id of [...new Set(ids || [])]) {
    const row = await getWorkSession(db, id);
    if (row) list.push(row);
  }
  if (list.length < 2) throw new Error('need_two_sessions');
  list.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  const primary = list[0];
  const rest = list.slice(1);
  const started = primary.started_at;
  const ended = list.map((s) => s.ended_at).sort().at(-1);
  const intervals = list.map((s) => [Date.parse(s.started_at), Date.parse(s.ended_at)]);
  const estimated = unionIntervalSeconds(intervals);
  const title = primary.user_edited ? primary.title : `Merged: ${list.map((s) => s.title).slice(0, 3).join(' + ')}`;
  await db.prepare(`
    UPDATE work_sessions
    SET title=?, started_at=?, ended_at=?, estimated_seconds=?, user_edited=1, confidence='high',
        status='merged', updated_at=?
    WHERE id=?
  `).run(title, started, ended, estimated, new Date().toISOString(), primary.id);

  const moveEv = db.prepare(`
    UPDATE work_session_evidence SET work_session_id=? WHERE work_session_id=?
  `);
  const moveNotes = db.prepare(`
    UPDATE work_notes SET work_session_id=? WHERE work_session_id=?
  `);
  for (const s of rest) {
    await moveEv.run(primary.id, s.id);
    await moveNotes.run(primary.id, s.id);
    await db.prepare(`
      UPDATE work_sessions SET merged_into_id=?, updated_at=?
      WHERE id=?
    `).run(primary.id, new Date().toISOString(), s.id);
  }
  return await getWorkSession(db, primary.id);
}

export async function splitWorkSession(db, id, atIso) {
  const cur = await getWorkSession(db, id);
  if (!cur) return null;
  const at = Date.parse(atIso);
  const start = Date.parse(cur.started_at);
  const end = Date.parse(cur.ended_at);
  if (!Number.isFinite(at) || at <= start || at >= end) throw new Error('invalid_split_point');

  const leftEnd = new Date(at).toISOString();
  const rightStart = leftEnd;
  await db.prepare(`
    UPDATE work_sessions
    SET ended_at=?, estimated_seconds=?, user_edited=1, confidence='high',
        updated_at=?
    WHERE id=?
  `).run(leftEnd, Math.max(0, (at - start) / 1000), new Date().toISOString(), id);

  const rightId = crypto.randomUUID();
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO work_sessions (
      id, employee_id, day, title, category, started_at, ended_at, estimated_seconds,
      summary, problems_json, fixes_json, tests_json, status, confidence, user_edited
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 'inferred', 'medium', 1)
  `).run(
    rightId,
    employeeId,
    cur.day,
    `${cur.title} (part 2)`,
    cur.category,
    rightStart,
    cur.ended_at,
    Math.max(0, (end - at) / 1000),
    cur.summary,
  );

  // Move evidence that starts on/after split to the right session
  const evidence = await db.prepare(`SELECT * FROM work_session_evidence WHERE work_session_id=?`).all(id);
  for (const ev of evidence) {
    const evStart = Date.parse(ev.started_at || '');
    if (Number.isFinite(evStart) && evStart >= at) {
      await db.prepare(`UPDATE work_session_evidence SET work_session_id=? WHERE id=?`).run(rightId, ev.id);
    }
  }

  return { left: await getWorkSession(db, id), right: await getWorkSession(db, rightId) };
}

/**
 * Aggregate inferred phase durations from work sessions (app-focus based).
 * Overlapping sessions are unioned per phase; AI evidence does not add seconds.
 */
export function aggregatePhasesFromSessions(sessions = []) {
  const buckets = Object.fromEntries([...WORK_PHASE_KEYS, 'uncertain'].map((k) => [k, []]));
  const allPieces = [];
  for (const s of sessions) {
    const a0 = Date.parse(s.started_at);
    const a1 = Date.parse(s.ended_at || s.started_at);
    if (!Number.isFinite(a0) || !Number.isFinite(a1) || a1 <= a0) continue;
    allPieces.push([a0, a1]);
    const phase = s.phase
      || categoryToPhase(s.category, {
        confidence: s.confidence,
        reliable: s.confidence === 'medium' || s.confidence === 'high',
      });
    const key = WORK_PHASE_KEYS.includes(phase) ? phase : 'uncertain';
    buckets[key].push([a0, a1]);
  }
  const rows = WORK_PHASE_KEYS.map((key) => {
    const seconds = unionIntervalSeconds(buckets[key]);
    return {
      key,
      label: WORK_PHASE_LABELS[key],
      seconds,
      durationLabel: formatDuration(seconds),
      estimate: true,
      factType: 'inferred',
    };
  });
  const uncertainSeconds = unionIntervalSeconds(buckets.uncertain);
  const measuredSeconds = unionIntervalSeconds(allPieces);
  return {
    rows,
    uncertain: {
      key: 'uncertain',
      label: WORK_PHASE_LABELS.uncertain,
      seconds: uncertainSeconds,
      durationLabel: formatDuration(uncertainSeconds),
      estimate: true,
      factType: 'inferred',
    },
    totalSeconds: measuredSeconds,
    totalLabel: formatDuration(measuredSeconds),
    estimate: true,
    note:
      'Phase rows are estimates from classified measured app-focus segments (idle already removed). AI messages/tool events never add working time. Low-confidence blocks are Uncertain. Phase row sums may differ from measured Total when segments overlap across phases.',
  };
}

async function collectDayAiSupport(db, day, rangeFrom, rangeTo) {
  const fromIso = new Date(rangeFrom).toISOString();
  const toIso = new Date(rangeTo).toISOString();
  try {
    const sessions = await db.prepare(`
      SELECT id, channel, provider, source, started_at, ended_at, paca_task_id,
             length(title) AS title_len
      FROM ai_sessions
      WHERE COALESCE(started_at, created_at) <= ? AND COALESCE(ended_at, started_at, created_at) >= ?
      ORDER BY started_at ASC LIMIT 40
    `).all(toIso, fromIso);
    const msgCounts = await db.prepare(`
      SELECT role, COUNT(*) AS n, SUM(content_length) AS bytes
      FROM ai_messages
      WHERE occurred_at >= ? AND occurred_at <= ?
      GROUP BY role
    `).all(fromIso, toIso);
    const toolCount = await db.prepare(`
      SELECT COUNT(*) AS n FROM ai_tool_events WHERE occurred_at >= ? AND occurred_at <= ?
    `).get(fromIso, toIso)?.n || 0;
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        channel: s.channel,
        provider: s.provider,
        started_at: s.started_at,
        ended_at: s.ended_at,
        paca_task_id: s.paca_task_id || null,
        has_title: Number(s.title_len) > 0,
      })),
      messageRoleCounts: Object.fromEntries(msgCounts.map((r) => [r.role, { count: r.n, bytes: r.bytes }])),
      toolEventCount: toolCount,
      note: 'Counts only — message bodies are not shown. AI evidence does not add measured working time.',
    };
  } catch {
    return { sessions: [], messageRoleCounts: {}, toolEventCount: 0, note: 'AI evidence unavailable.' };
  }
}

/**
 * On-demand daily work report.
 */
export async function buildDailyWorkReport(db, day, { now = Date.now(), fromMs = null, toMs = null, rebuild = true } = {}) {
  // Persist full-day groups when requested; filter by hour range only for the report output.
  if (rebuild) {
    await rebuildWorkSessions(db, day, { now });
  }

  const bounds = dayBoundsUtc(day);
  const rangeFrom = fromMs != null ? fromMs : bounds.fromMs;
  const rangeTo = toMs != null ? toMs : bounds.toMs;
  const meta = await groupWorkActivity(db, day, { now, fromMs: rangeFrom, toMs: rangeTo });

  let sessions = (await listWorkSessions(db, day)).filter((s) => !s.merged_into_id);
  if (fromMs != null || toMs != null) {
    const f = fromMs != null ? fromMs : -Infinity;
    const t = toMs != null ? toMs : Infinity;
    sessions = sessions.filter((s) => {
      const a = Date.parse(s.started_at);
      const b = Date.parse(s.ended_at || s.started_at);
      return Number.isFinite(a) && a < t && b > f;
    });
  }

  const grouped = {
    ...meta,
    sessions,
  };

  const timeline = sessions.map((s) => ({
    id: s.id,
    title: s.title,
    category: s.category,
    kind_label: s.kind_label || WORK_KIND_LABELS[s.category] || s.category,
    phase: s.phase,
    phase_label: s.phase_label || WORK_PHASE_LABELS[s.phase] || null,
    classification_reason: s.classification_reason || null,
    classification_source: s.classification_source || null,
    classified_at: s.classified_at || null,
    tools: s.tools?.label || null,
    started_at: s.started_at,
    ended_at: s.ended_at,
    estimated_seconds: s.estimated_seconds,
    estimated_duration: formatDuration(s.estimated_seconds),
    estimated: true,
    confidence: s.confidence,
    status: s.status,
    outcome: s.outcome || null,
    unresolved: s.unresolved || null,
    evidence_count: (s.evidence || []).length,
  }));

  const byCategory = {};
  for (const s of sessions) {
    const key = s.kind_label || WORK_KIND_LABELS[s.category] || s.category;
    byCategory[key] = (byCategory[key] || 0) + Number(s.estimated_seconds || 0);
  }

  const problems = sessions.flatMap((s) =>
    (s.problems || []).map((p) => ({ ...p, task: s.title, taskId: s.id })),
  );
  const tests = sessions.flatMap((s) =>
    (s.tests || []).map((t) => ({ ...t, task: s.title, taskId: s.id })),
  );
  const identified = sessions.filter((s) => s.category !== 'uncertain');
  const unidentified = sessions.filter((s) => s.category === 'uncertain');
  const incomplete = sessions.filter((s) =>
    s.status === 'open' || s.unresolved || (s.category !== 'uncertain' && /not auto-detected|not confirmed/i.test(s.outcome?.label || '')),
  );

  const taskSecondsExclusive = unionIntervalSeconds(
    sessions.map((s) => [Date.parse(s.started_at), Date.parse(s.ended_at)]),
  );

  const overallSummary = buildOverallWorkSummary(sessions);
  const unidentifiedSeconds = unidentified.reduce((a, s) => a + Number(s.estimated_seconds || 0), 0);
  const workPhaseSummary = aggregatePhasesFromSessions(sessions);
  const measuredActiveSeconds = grouped.analytics.totalTrackedAppSeconds;
  const aiSupport = await collectDayAiSupport(db, day, rangeFrom, rangeTo);

  // Outcomes: only user notes or explicitly observed — never fabricated completions
  const outcomes = sessions
    .filter((s) => s.outcome && (s.outcome.factType === 'user_note' || s.notes?.length))
    .map((s) => ({
      taskId: s.id,
      title: s.title,
      factType: s.outcome.factType || 'user_note',
      label: s.outcome.label,
      detail: s.outcome.detail,
      note: 'Confirmed by your note — not auto-invented.',
    }));

  let pacaTasks = [];
  try {
    pacaTasks = await db.prepare(`
      SELECT DISTINCT paca_task_id AS id FROM ai_sessions
      WHERE paca_task_id IS NOT NULL
        AND COALESCE(started_at, created_at) <= ?
        AND COALESCE(ended_at, started_at, created_at) >= ?
      LIMIT 20
    `).all(new Date(rangeTo).toISOString(), new Date(rangeFrom).toISOString());
  } catch {
    pacaTasks = [];
  }

  const report = {
    day,
    generated_at: new Date(now).toISOString(),
    kind: 'work_report',
    disclaimer: grouped.disclaimer,
    overall_summary: overallSummary,
    identified_tasks: identified.map(taskPayload),
    tasks_worked_on: identified.map(taskPayload),
    unidentified_activity: {
      count: unidentified.length,
      estimated_seconds: unidentifiedSeconds,
      estimated_duration: formatDuration(unidentifiedSeconds),
      estimated: true,
      apps: [...new Set(unidentified.flatMap((s) => s.tools?.apps || []))].slice(0, 8),
      note: unidentified.length
        ? 'These blocks had app activity but not enough context (window title, engaged website, AI evidence, or note) to name the task. Listed as Uncertain.'
        : null,
      sessions: unidentified.map(taskPayload),
    },
    main_tasks: identified.map(taskPayload),
    timeline: timeline.filter((t) => t.category !== 'uncertain'),
    timeline_all: timeline,
    workPhaseSummary,
    phaseBreakdown: {
      reliable: workPhaseSummary.rows.some((r) => r.seconds > 0),
      estimate: true,
      note: workPhaseSummary.note,
      phases: [...workPhaseSummary.rows, workPhaseSummary.uncertain]
        .filter((r) => r.seconds > 0)
        .map((r) => ({
          phase: r.label,
          category: r.key,
          seconds: r.seconds,
          durationLabel: r.durationLabel,
          estimate: true,
          confidence: r.key === 'uncertain' ? 'uncertain' : 'inferred',
        })),
      workPhaseSummary,
    },
    supporting_evidence: {
      ai: aiSupport,
      classifications: sessions
        .filter((s) => s.classification_reason)
        .slice(0, 30)
        .map((s) => ({
          sessionId: s.id,
          phase: s.phase_label || s.phase,
          category: s.kind_label || s.category,
          confidence: s.confidence,
          source: s.classification_source,
          reason: s.classification_reason,
          classified_at: s.classified_at,
          estimated_seconds: s.estimated_seconds,
          estimated: true,
        })),
      paca_task_ids_seen: pacaTasks.map((t) => t.id),
    },
    outcomes: {
      confirmed: outcomes,
      note: outcomes.length
        ? 'Only note-confirmed outcomes are listed. Automatic detection does not invent completed tasks or test results.'
        : 'No note-confirmed outcomes for this day. Add a work note to record what was finished.',
    },
    development_and_debugging: sessions.filter((s) =>
      ['coding', 'feature_development', 'bug_fixing', 'debugging', 'testing', 'development'].includes(s.category),
    ).map((s) => ({
      title: s.title,
      category: s.category,
      kind_label: s.kind_label || WORK_KIND_LABELS[s.category],
      phase: s.phase_label || s.phase,
      summary: s.summary,
      problems: s.problems,
      fixes: s.fixes,
      classification_reason: s.classification_reason,
    })),
    tests_performed: tests.map((t) => ({
      ...t,
      note: 'Inferred possible testing — not proof of pass/fail.',
      fabricated: false,
    })),
    problems_and_resolutions: problems,
    incomplete_or_unresolved: incomplete.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      note: s.unresolved?.detail
        || (s.status === 'open'
          ? 'Session still open or clipped when report was built.'
          : 'Work type or outcome still needs your confirmation.'),
    })),
    time: {
      measuredActiveSeconds: measuredActiveSeconds,
      appActiveSeconds: measuredActiveSeconds,
      browserElapsedSeconds: grouped.analytics.totalBrowserSeconds,
      estimatedTaskSecondsExclusive: taskSecondsExclusive,
      estimatedTaskSecondsSum: sessions.reduce((a, s) => a + Number(s.estimated_seconds || 0), 0),
      inferredPhaseSeconds: workPhaseSummary.rows.reduce((a, r) => a + r.seconds, 0)
        + workPhaseSummary.uncertain.seconds,
      idleSeconds: grouped.idle_seconds,
      gapSeconds: grouped.gap_seconds,
      byCategory,
      byPhase: Object.fromEntries(
        [...workPhaseSummary.rows, workPhaseSummary.uncertain].map((r) => [r.label, r.seconds]),
      ),
      note:
        'Measured active time is exclusive app-focus with idle removed (Overview source of truth). Inferred phase time redistributes those measured segments by classification — AI evidence never adds seconds. Sum of phase estimates can differ from measured Total when phases overlap.',
    },
    unknown: [
      'Prompt contents, code diffs, filenames, and exact test results are not captured in the report UI.',
      'Browser domains show visits, not what was accomplished on the page.',
      'AI classification uses redacted text only; uncertain phases are labeled explicitly.',
      'Add a work note to record outcomes the tracker cannot observe.',
    ],
    text: formatWorkReportText({
      day,
      sessions,
      timeline,
      problems,
      tests,
      incomplete,
      overallSummary,
      workPhaseSummary,
      time: {
        app: formatDuration(measuredActiveSeconds),
        browser: formatDuration(grouped.analytics.totalBrowserSeconds),
        tasks: formatDuration(taskSecondsExclusive),
        idle: formatDuration(grouped.idle_seconds),
      },
    }),
  };

  return report;
}

function taskPayload(s) {
  return {
    id: s.id,
    title: s.title,
    category: s.category,
    kind_label: s.kind_label || WORK_KIND_LABELS[s.category] || s.category,
    phase: s.phase,
    phase_label: s.phase_label || WORK_PHASE_LABELS[s.phase] || null,
    classification_reason: s.classification_reason || null,
    classification_source: s.classification_source || null,
    classified_at: s.classified_at || null,
    tools: s.tools?.label || null,
    estimated_seconds: s.estimated_seconds,
    estimated_duration: formatDuration(s.estimated_seconds),
    estimated: true,
    started_at: s.started_at,
    ended_at: s.ended_at,
    confidence: s.confidence,
    summary: s.summary,
    outcome: s.outcome || null,
    unresolved: s.unresolved || null,
    projects: s.tools?.apps ? undefined : undefined,
    factTypes: {
      observed: (s.evidence || []).filter((e) => e.fact_type === 'observed').length,
      user_note: (s.notes || []).length + (s.evidence || []).filter((e) => e.fact_type === 'user_note').length,
      inferred: (s.fixes || []).filter((f) => f.factType === 'inferred').length,
    },
  };
}

function buildOverallWorkSummary(sessions) {
  if (!sessions.length) {
    return 'No grouped work sessions for this day. Tracking may have been idle, or activity could not be classified.';
  }
  const identified = sessions.filter((s) => s.category !== 'uncertain');
  const uncertain = sessions.filter((s) => s.category === 'uncertain');
  if (!identified.length) {
    return `No clearly identified tasks yet (${uncertain.length} unidentified block(s)). Window titles and browser activity strengthen automatic detection.`;
  }
  const counts = {};
  for (const s of identified) {
    const label = s.kind_label || WORK_KIND_LABELS[s.category] || s.category;
    counts[label] = (counts[label] || 0) + 1;
  }
  const parts = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([label, n]) => `${n}× ${label}`);
  let text = `Identified work: ${parts.join('; ')}.`;
  if (uncertain.length) {
    text += ` ${uncertain.length} additional block(s) could not be identified and are listed separately.`;
  }
  return text;
}

function formatWorkReportText({
  day, sessions, timeline, problems, tests, incomplete, overallSummary, time, workPhaseSummary,
}) {
  const identified = sessions.filter((s) => s.category !== 'uncertain');
  const unidentified = sessions.filter((s) => s.category === 'uncertain');
  const lines = [
    `Daily work report for ${day}`,
    '',
    'Overall summary:',
    overallSummary || 'No summary available.',
    '',
    'Time (measured vs estimated):',
    `• Measured app-focus (authoritative): ${time.app}`,
    `• Browser elapsed: ${time.browser}`,
    `• Estimated task span (exclusive): ${time.tasks}`,
    `• Idle (excluded from active work): ${time.idle}`,
    '',
  ];
  if (workPhaseSummary?.rows) {
    lines.push('Time by phase (estimated from measured segments; AI adds no time):');
    for (const r of [...workPhaseSummary.rows, workPhaseSummary.uncertain]) {
      if (r.seconds > 0) {
        lines.push(`• ${r.label}: ~${r.durationLabel}${r.key === 'uncertain' ? ' (uncertain)' : ' (estimate)'}`);
      }
    }
    lines.push('');
  }
  lines.push('Identified work:');
  if (!identified.length) {
    lines.push('• None yet — need window titles, engaged browser activity, and/or AI evidence.');
  } else {
    for (const s of identified) {
      const kind = s.kind_label || WORK_KIND_LABELS[s.category] || s.category;
      const phase = s.phase_label || s.phase || '';
      const tools = s.tools?.label ? `; tools: ${s.tools.label}` : '';
      lines.push(
        `• [${kind}${phase ? ` / ${phase}` : ''}] ${s.title} (~${formatDuration(s.estimated_seconds)} estimate, ${s.confidence}${tools})`,
      );
      if (s.classification_reason) lines.push(`  Reason: ${s.classification_reason}`);
      if (s.summary) lines.push(`  ${s.summary}`);
    }
  }
  if (unidentified.length) {
    const secs = unidentified.reduce((a, s) => a + Number(s.estimated_seconds || 0), 0);
    lines.push('', `Could not identify: ${unidentified.length} block(s), ~${formatDuration(secs)} total (listed separately in the UI).`);
  }
  lines.push('', 'Chronological timeline (identified):');
  const tl = (timeline || []).filter((t) => t.category !== 'uncertain');
  if (!tl.length) lines.push('• None.');
  else for (const t of tl) {
    const kind = t.kind_label || t.category;
    lines.push(`• ${t.started_at} → ${t.ended_at}: [${kind}] ${t.title} (${t.estimated_duration})`);
  }
  if (problems.length) {
    lines.push('', 'Observed issues:');
    for (const p of problems.slice(0, 10)) lines.push(`• ${p.task}: ${p.label}`);
  }
  if (tests.length) {
    lines.push('', 'Possible testing:');
    for (const t of tests.slice(0, 8)) lines.push(`• ${t.task}: ${t.label}`);
  }
  lines.push(
    '',
    'Automatic summary from tracked evidence. Does not invent accomplishments.',
  );
  return lines.join('\n');
}

export {
  CATEGORY_LABELS,
  GAP_SPLIT_MS,
  WORK_PHASE_KEYS,
  WORK_PHASE_LABELS,
};
