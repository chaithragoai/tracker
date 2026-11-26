/**
 * Evidence-based Paca card attribution (Mode B / Mode C).
 *
 * When multiple In Progress cards are eligible, overlapping tabs/titles/URLs/
 * project hints/Cursor workspace basenames score candidates.
 * - Clear evidence winner → attribute to that card (may differ from sticky).
 * - Conflicting strong evidence → ambiguous (never invent a winner).
 * - Weak/unclear evidence with an explicit covering sticky → sticky fallback
 *   (reports must reflect measured time under the selected eligible card).
 * - No covering sticky → unassigned / uncertain (never invent a card).
 *
 * Forward-only: slices before EVIDENCE_ATTRIBUTION_FROM_MS keep sticky-only rules.
 * Does not rewrite closed intervals.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInProgressStatus } from './pacaStatusRules.js';
import { listLocalCachedPacaTasks } from './pacaTasks.js';
import { getAttributionState, selectPacaTask } from './pacaAttribution.js';

/** Forward cutoff — pre-cutoff slices keep legacy sticky attribution. */
export const EVIDENCE_ATTRIBUTION_FROM_ISO = '2026-11-20T05:35:00.000Z';
export const EVIDENCE_ATTRIBUTION_FROM_MS = Date.parse(EVIDENCE_ATTRIBUTION_FROM_ISO);

export const W_STRONG = 3;
export const W_MEDIUM = 2;
export const W_WEAK = 0.5;
export const MIN_THRESHOLD = 2;
export const STRONG_THRESHOLD = 3;
export const MARGIN = 2;
export const MANUAL_GRACE_MS = 5 * 60 * 1000;
export const DWELL_MS = 90 * 1000;
export const COOLDOWN_MS = 120 * 1000;
/** Lookback for live sticky alignment evidence window. */
export const LIVE_LOOKBACK_MS = 120 * 1000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LEXICON_PATH = path.resolve(__dirname, '../../card_evidence_lexicon.json');

/** @type {{ preferredId: string|null, preferSinceMs: number, lastSwitchMs: number, lastResult: object|null }} */
const alignState = {
  preferredId: null,
  preferSinceMs: 0,
  lastSwitchMs: 0,
  lastResult: null,
};

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cardKeyTokenRe(cardKey) {
  return new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(cardKey)}([^A-Za-z0-9]|$)`, 'i');
}

function normalizeBlob(...parts) {
  return parts
    .map((p) => String(p || '').toLowerCase())
    .filter(Boolean)
    .join(' ');
}

/**
 * Built-in defaults if JSON missing; merge file overrides.
 */
export function loadCardEvidenceLexicon(lexiconPath = DEFAULT_LEXICON_PATH) {
  let file = { byCardKey: {} };
  try {
    if (fs.existsSync(lexiconPath)) {
      file = JSON.parse(fs.readFileSync(lexiconPath, 'utf8'));
    }
  } catch {
    file = { byCardKey: {} };
  }
  return file;
}

/**
 * Build per-card term lists from lexicon + card title/project tokens.
 */
export function lexiconForCandidate(candidate, lexicon = loadCardEvidenceLexicon()) {
  const key = String(candidate.cardKey || candidate.card_key || '').trim();
  const entry = (lexicon.byCardKey && lexicon.byCardKey[key]) || {};
  const strong = [...(entry.strong || [])];
  const medium = [...(entry.medium || [])];
  const projectBasenames = [...(entry.projectBasenames || [])];

  if (key) {
    const lower = key.toLowerCase();
    if (!strong.some((t) => t.toLowerCase() === lower)) strong.push(lower);
  }
  // Full title only — do not split into words (that made sibling cards share "management"/"schedule")
  const title = String(candidate.title || '').trim();
  if (title.length >= 12) {
    medium.push(title.toLowerCase());
  }
  return { cardKey: key, strong, medium, projectBasenames };
}

/**
 * Pure scorer — no DB. evidence: { tabs, apps, aiSessions }.
 * Weak (Cursor/dev-app) only counts after strong|medium > 0 for that card.
 */
export function scoreCardsFromEvidence(candidates, evidence = {}, lexicon = loadCardEvidenceLexicon()) {
  const tabs = evidence.tabs || [];
  const apps = evidence.apps || [];
  const aiSessions = evidence.aiSessions || [];

  const tabBlob = tabs.map((t) => normalizeBlob(t.title, t.url, t.domain)).join(' | ');
  const appBlob = apps.map((a) => normalizeBlob(a.window_title, a.windowTitle, a.project_hint, a.projectHint)).join(' | ');
  const aiBlob = aiSessions.map((s) => {
    let meta = {};
    try {
      meta = typeof s.metadata_json === 'string' ? JSON.parse(s.metadata_json || '{}') : (s.metadata_json || {});
    } catch {
      meta = {};
    }
    return normalizeBlob(
      s.title,
      meta.workspace_root_basenames,
      meta.workspaceRootBasenames,
    );
  }).join(' | ');

  const combined = normalizeBlob(tabBlob, appBlob, aiBlob);

  const cursorOnly = (() => {
    const hasCursorApp = apps.some((a) => /cursor/i.test(String(a.app_name || a.appName || '')));
    const distinctive = tabBlob.length > 0 || /tracker|schedule|8787|5173/i.test(appBlob + aiBlob);
    return hasCursorApp && !distinctive && apps.every((a) => {
      const title = a.window_title || a.windowTitle || '';
      const hint = a.project_hint || a.projectHint || '';
      return !String(title).trim() && !String(hint).trim();
    });
  })();

  const scores = [];
  for (const cand of candidates || []) {
    const pacaTaskId = cand.pacaTaskId || cand.paca_task_id || cand.id;
    const cardKey = cand.cardKey || cand.card_key;
    if (!pacaTaskId || !cardKey) continue;
    const lex = lexiconForCandidate(cand, lexicon);
    let strongHits = 0;
    let mediumHits = 0;
    let weakHits = 0;
    const matched = [];

    const keyRe = cardKeyTokenRe(cardKey);
    if (keyRe.test(combined)) {
      strongHits += 1;
      matched.push({ tier: 'strong', term: cardKey, via: 'cardKey_token' });
    }

    const matchedStrongTerms = [];
    for (const term of lex.strong) {
      const t = String(term || '').toLowerCase().trim();
      if (t.length < 2) continue;
      if (combined.includes(t)) {
        // Skip terms that are substrings of a longer already-matched strong term
        if (matchedStrongTerms.some((m) => m.includes(t) || t.includes(m))) {
          if (!matchedStrongTerms.some((m) => m.includes(t)) && t.length > (matchedStrongTerms[0]?.length || 0)) {
            matchedStrongTerms[0] = t;
          }
          continue;
        }
        matchedStrongTerms.push(t);
        matched.push({ tier: 'strong', term: t });
      }
    }
    strongHits = matchedStrongTerms.length;

    const matchedMedium = new Set();
    for (const term of lex.medium) {
      const t = String(term || '').toLowerCase().trim();
      if (t.length < 4) continue; // skip tiny title fragments like "agent"
      if (combined.includes(t) && !matchedMedium.has(t)) {
        matchedMedium.add(t);
        matched.push({ tier: 'medium', term: t });
      }
    }
    mediumHits = matchedMedium.size;

    for (const base of lex.projectBasenames) {
      const b = String(base || '').toLowerCase().trim();
      if (!b) continue;
      if (combined.includes(b) || aiBlob.includes(b) || appBlob.includes(b)) {
        if (!matchedStrongTerms.some((m) => m.includes(b) || b.includes(m))) {
          strongHits += 1;
          matchedStrongTerms.push(b);
          matched.push({ tier: 'strong', term: `project:${b}` });
        }
      }
    }

    // Cap stacked synonym hits so one page cannot dominate via overlapping phrases
    strongHits = Math.min(strongHits, 3);
    mediumHits = Math.min(mediumHits, 3);

    // Weak: Cursor/dev app present only as support after content match
    const hasContent = strongHits + mediumHits > 0;
    if (hasContent) {
      const hasDevApp = apps.some((a) => /cursor|code|terminal|iterm/i.test(String(a.app_name || '')));
      if (hasDevApp) {
        weakHits += 1;
        matched.push({ tier: 'weak', term: 'dev_app_support' });
      }
    }

    // Cursor-only with empty titles: force zero (never assign from Cursor open alone)
    let score = strongHits * W_STRONG + mediumHits * W_MEDIUM + Math.min(weakHits, 2) * W_WEAK;
    if (cursorOnly) {
      score = 0;
      matched.length = 0;
      matched.push({ tier: 'blocked', term: 'cursor_only' });
    }

    scores.push({
      pacaTaskId,
      cardKey,
      title: cand.title || null,
      projectName: cand.projectName || cand.project_name || null,
      status: cand.status || cand.statusLabel || null,
      statusCategory: cand.statusCategory || cand.status_category || null,
      score,
      strongHits,
      mediumHits,
      weakHits,
      matched: matched.slice(0, 12),
    });
  }

  scores.sort((a, b) => b.score - a.score || String(a.cardKey).localeCompare(String(b.cardKey)));
  return { scores, cursorOnly, combinedPreview: combined.slice(0, 200) };
}

/**
 * Resolve attribution decision from scores.
 * @returns {{ decision: 'attribute'|'uncertain'|'ambiguous'|'sticky', card: object|null, reason: string }}
 */
export function resolveCardAttribution({
  scores = [],
  stickyPacaTaskId = null,
  stickySelectedAtMs = null,
  nowMs = Date.now(),
  multiCandidate = false,
} = {}) {
  if (!multiCandidate) {
    const sticky = scores.find((s) => s.pacaTaskId === stickyPacaTaskId) || null;
    return {
      decision: stickyPacaTaskId ? 'sticky' : 'uncertain',
      card: sticky || (stickyPacaTaskId ? { pacaTaskId: stickyPacaTaskId } : null),
      reason: 'single_candidate_sticky',
    };
  }

  const ranked = [...scores].sort((a, b) => b.score - a.score);
  const top = ranked[0] || null;
  const second = ranked[1] || null;
  const topScore = top ? top.score : 0;
  const secondScore = second ? second.score : 0;
  const lead = topScore - secondScore;

  if (!top || topScore < MIN_THRESHOLD) {
    return { decision: 'uncertain', card: null, reason: 'below_min_threshold' };
  }

  const topStrong = topScore >= STRONG_THRESHOLD && (top.strongHits || 0) >= 1;
  const secondStrong = secondScore >= STRONG_THRESHOLD && (second?.strongHits || 0) >= 1;
  // Both cards have strong-tier content evidence in the same slice → do not invent a winner
  if (topStrong && secondStrong) {
    return { decision: 'ambiguous', card: null, reason: 'conflicting_strong_evidence' };
  }
  if (!topStrong || lead < MARGIN) {
    return { decision: 'uncertain', card: null, reason: 'no_clear_winner' };
  }

  // Manual sticky grace: prefer sticky if recent select and no contrary strong lead over sticky
  if (stickyPacaTaskId && Number.isFinite(stickySelectedAtMs)) {
    const age = nowMs - stickySelectedAtMs;
    if (age >= 0 && age < MANUAL_GRACE_MS) {
      const stickyScore = ranked.find((s) => s.pacaTaskId === stickyPacaTaskId);
      const sScore = stickyScore ? stickyScore.score : 0;
      const contraryLead = top.pacaTaskId !== stickyPacaTaskId ? (topScore - sScore) : 0;
      if (top.pacaTaskId === stickyPacaTaskId) {
        return { decision: 'attribute', card: top, reason: 'manual_grace_sticky_wins' };
      }
      if (!(topScore >= STRONG_THRESHOLD && contraryLead >= MARGIN + 1)) {
        return {
          decision: 'attribute',
          card: stickyScore || { pacaTaskId: stickyPacaTaskId },
          reason: 'manual_grace_keep_sticky',
        };
      }
    }
  }

  return { decision: 'attribute', card: top, reason: 'clear_evidence_winner' };
}

export async function loadEvidenceForWindow(db, startMs, endMs) {
  const fromIso = new Date(startMs).toISOString();
  const toIso = new Date(endMs).toISOString();
  // Ignore ancient still-open rows that would otherwise span forever into future windows
  const openHorizonMs = 6 * 3600 * 1000;
  const earliestIso = new Date(startMs - openHorizonMs).toISOString();
  let tabs = [];
  let apps = [];
  let aiSessions = [];
  try {
    tabs = await db.prepare(`
      SELECT domain, title, url, started_at, ended_at, engagement_score, duration_seconds
      FROM tab_sessions
      WHERE started_at < ?
        AND started_at >= ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC LIMIT 300
    `).all(toIso, earliestIso, fromIso);
  } catch {
    tabs = [];
  }
  try {
    apps = await db.prepare(`
      SELECT app_name, window_title, project_hint, started_at, ended_at, duration_seconds
      FROM app_sessions
      WHERE started_at < ?
        AND started_at >= ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC LIMIT 300
    `).all(toIso, earliestIso, fromIso);
  } catch {
    apps = [];
  }
  try {
    aiSessions = await db.prepare(`
      SELECT title, metadata_json, started_at, ended_at, channel, paca_task_id
      FROM ai_sessions
      WHERE started_at < ?
        AND started_at >= ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC LIMIT 100
    `).all(toIso, earliestIso, fromIso);
  } catch {
    aiSessions = [];
  }

  const overlaps = (row) => {
    const t0 = Date.parse(row.started_at);
    if (!Number.isFinite(t0) || t0 >= endMs) return false;
    if (!row.ended_at) {
      // Open row: only if it started inside/near the window (already bounded by SQL)
      return t0 > startMs - openHorizonMs;
    }
    const t1 = Date.parse(row.ended_at);
    return Number.isFinite(t1) && t1 > startMs;
  };

  return {
    tabs: tabs.filter(overlaps),
    apps: apps.filter(overlaps),
    aiSessions: aiSessions.filter(overlaps),
  };
}

export async function scoreCardsForInterval(db, startMs, endMs, candidates, {
  lexicon = loadCardEvidenceLexicon(),
} = {}) {
  const evidence = await loadEvidenceForWindow(db, startMs, endMs);
  return scoreCardsFromEvidence(candidates, evidence, lexicon);
}

/**
 * Eligible In Progress assigned cards (cached latest status + optional override list).
 */
export async function listEvidenceEligibleCandidates(db, { tasks = null } = {}) {
  let rows = Array.isArray(tasks) ? tasks : [];
  if (!rows.length && db) {
    rows = await listLocalCachedPacaTasks(db, { includeMissing: false });
  }
  return (rows || []).filter((t) => {
    const status = {
      statusName: t.status || t.statusName || t.statusLabel || t.status_name || null,
      statusCategory: t.statusCategory || t.status_category || null,
    };
    return isInProgressStatus(status);
  }).map((t) => ({
    pacaTaskId: t.pacaTaskId || t.paca_task_id || t.id,
    cardKey: t.cardKey || t.card_key,
    title: t.title || null,
    projectName: t.projectName || t.project_name || null,
    status: t.status || t.statusName || t.status_name || null,
    statusCategory: t.statusCategory || t.status_category || null,
  })).filter((t) => t.pacaTaskId && t.cardKey);
}

function normalizeStickyCard(sticky) {
  if (!sticky?.pacaTaskId) return null;
  return {
    pacaTaskId: sticky.pacaTaskId,
    cardKey: sticky.cardKey || null,
    title: sticky.title || null,
    projectName: sticky.projectName || null,
    inProgress: true,
    reliableAttribution: true,
  };
}

/**
 * Mode B resolver for one measured slice.
 * Pre-cutoff → sticky covering (legacy).
 * Post-cutoff + multi IP → evidence winner when clear; sticky fallback when
 * evidence is weak and exactly one eligible sticky covers the slice;
 * ambiguous when strong evidence conflicts.
 */
export async function resolveSliceCardAttribution(db, {
  startMs,
  endMs,
  covering = [],
  candidates = null,
  nowMs = Date.now(),
  stickySelectedAtMs = null,
  cutoffMs = EVIDENCE_ATTRIBUTION_FROM_MS,
  lexicon = null,
} = {}) {
  const mid = (startMs + endMs) / 2;
  const sticky = covering.length === 1 ? covering[0] : null;

  // Overlapping sticky windows already ambiguous
  if (covering.length > 1) {
    return {
      decision: 'ambiguous',
      card: null,
      reason: 'overlapping_sticky_windows',
      mode: 'legacy',
    };
  }

  // Before cutoff: legacy sticky-only
  if (!(mid >= cutoffMs)) {
    if (covering.length === 0) {
      return { decision: 'unassigned', card: null, reason: 'pre_cutoff_no_sticky', mode: 'legacy' };
    }
    return {
      decision: 'sticky',
      card: sticky,
      reason: 'pre_cutoff_sticky',
      mode: 'legacy',
    };
  }

  const eligible = candidates || await listEvidenceEligibleCandidates(db);
  const multi = eligible.length >= 2;

  if (!multi) {
    if (covering.length === 0) {
      return { decision: 'unassigned', card: null, reason: 'single_no_sticky', mode: 'mode_a' };
    }
    return {
      decision: 'sticky',
      card: sticky,
      reason: 'single_candidate_mode_a',
      mode: 'mode_a',
    };
  }

  // Mode B: need sticky presence for measured attribution eligibility
  // (unassigned stays unassigned — do not invent card without sticky era)
  if (covering.length === 0) {
    return { decision: 'unassigned', card: null, reason: 'mode_b_no_sticky', mode: 'mode_b' };
  }

  const scored = await scoreCardsForInterval(
    db,
    startMs,
    endMs,
    eligible,
    lexicon ? { lexicon } : {},
  );
  const resolved = resolveCardAttribution({
    scores: scored.scores,
    stickyPacaTaskId: sticky?.pacaTaskId || null,
    stickySelectedAtMs,
    nowMs,
    multiCandidate: true,
  });

  if (resolved.decision === 'attribute' && resolved.card) {
    // Normalize card shape for report ensureCard
    const full = eligible.find((c) => c.pacaTaskId === resolved.card.pacaTaskId) || resolved.card;
    return {
      decision: 'attribute',
      card: {
        pacaTaskId: full.pacaTaskId,
        cardKey: full.cardKey,
        title: full.title,
        projectName: full.projectName || null,
        inProgress: true,
        reliableAttribution: true,
      },
      reason: resolved.reason,
      mode: 'mode_b',
      scores: scored.scores.slice(0, 5),
    };
  }

  // Conflicting strong evidence — never invent a winner (not sticky either).
  if (resolved.decision === 'ambiguous') {
    return {
      decision: 'ambiguous',
      card: null,
      reason: resolved.reason,
      mode: 'mode_b',
      scores: scored.scores.slice(0, 5),
    };
  }

  // Weak / unclear evidence with an explicit covering sticky: reports must
  // reflect measured time under the selected eligible card (sticky fallback).
  const stickyCard = normalizeStickyCard(sticky);
  if (stickyCard) {
    return {
      decision: 'sticky',
      card: stickyCard,
      reason: 'mode_b_sticky_fallback_weak_evidence',
      mode: 'mode_b',
      scores: scored.scores.slice(0, 5),
    };
  }

  return {
    decision: 'uncertain',
    card: null,
    reason: resolved.reason,
    mode: 'mode_b',
    scores: scored.scores.slice(0, 5),
  };
}

export function resetEvidenceAlignStateForTests() {
  alignState.preferredId = null;
  alignState.preferSinceMs = 0;
  alignState.lastSwitchMs = 0;
  alignState.lastResult = null;
}

export function getEvidenceAlignState() {
  return { ...alignState, cutoffIso: EVIDENCE_ATTRIBUTION_FROM_ISO };
}

/**
 * Mode C — live sticky alignment. Calls selectPacaTask only on clear winner + dwell + cooldown.
 */
export async function maybeAlignStickyFromEvidence(db, {
  nowMs = Date.now(),
  tasks = null,
  lookbackMs = LIVE_LOOKBACK_MS,
  dwellMs = DWELL_MS,
  cooldownMs = COOLDOWN_MS,
  force = false,
} = {}) {
  if (nowMs < EVIDENCE_ATTRIBUTION_FROM_MS && !force) {
    const out = { switched: false, reason: 'before_cutoff' };
    alignState.lastResult = out;
    return out;
  }

  const eligible = await listEvidenceEligibleCandidates(db, { tasks });
  if (eligible.length < 2) {
    const out = { switched: false, reason: 'not_multi_candidate', eligible: eligible.length };
    alignState.lastResult = out;
    return out;
  }

  const state = await getAttributionState(db);
  const scored = await scoreCardsForInterval(db, nowMs - lookbackMs, nowMs, eligible);
  const resolved = resolveCardAttribution({
    scores: scored.scores,
    stickyPacaTaskId: state?.pacaTaskId || null,
    stickySelectedAtMs: state?.selectedAt ? Date.parse(state.selectedAt) : null,
    nowMs,
    multiCandidate: true,
  });

  if (resolved.decision !== 'attribute' || !resolved.card?.pacaTaskId) {
    alignState.preferredId = null;
    alignState.preferSinceMs = 0;
    const out = {
      switched: false,
      reason: resolved.reason || 'no_clear_winner',
      decision: resolved.decision,
      scores: scored.scores.slice(0, 4),
      sticky: state?.cardKey || null,
    };
    alignState.lastResult = out;
    return out;
  }

  const winnerId = resolved.card.pacaTaskId;
  const winnerKey = resolved.card.cardKey;

  if (state?.pacaTaskId === winnerId) {
    alignState.preferredId = winnerId;
    if (!alignState.preferSinceMs) alignState.preferSinceMs = nowMs;
    const out = {
      switched: false,
      reason: 'already_sticky',
      cardKey: winnerKey,
      scores: scored.scores.slice(0, 4),
    };
    alignState.lastResult = out;
    return out;
  }

  // Track dwell on preferred winner
  if (alignState.preferredId !== winnerId) {
    alignState.preferredId = winnerId;
    alignState.preferSinceMs = nowMs;
    const out = {
      switched: false,
      reason: 'dwell_started',
      cardKey: winnerKey,
      dwellMs: 0,
      needDwellMs: dwellMs,
      scores: scored.scores.slice(0, 4),
    };
    alignState.lastResult = out;
    return out;
  }

  const dwelt = nowMs - alignState.preferSinceMs;
  if (dwelt < dwellMs) {
    const out = {
      switched: false,
      reason: 'dwell_pending',
      cardKey: winnerKey,
      dwellMs: dwelt,
      needDwellMs: dwellMs,
      scores: scored.scores.slice(0, 4),
    };
    alignState.lastResult = out;
    return out;
  }

  if (alignState.lastSwitchMs && (nowMs - alignState.lastSwitchMs) < cooldownMs) {
    const out = {
      switched: false,
      reason: 'cooldown',
      cardKey: winnerKey,
      cooldownRemainingMs: cooldownMs - (nowMs - alignState.lastSwitchMs),
      scores: scored.scores.slice(0, 4),
    };
    alignState.lastResult = out;
    return out;
  }

  const task = eligible.find((t) => t.pacaTaskId === winnerId);
  if (!task) {
    const out = { switched: false, reason: 'winner_not_in_eligible' };
    alignState.lastResult = out;
    return out;
  }

  const nextState = await selectPacaTask(db, task, {
    nowMs,
    closedReason: 'evidence_switch',
  });
  alignState.lastSwitchMs = nowMs;
  alignState.preferSinceMs = nowMs;
  const out = {
    switched: true,
    reason: 'evidence_switch',
    cardKey: winnerKey,
    pacaTaskId: winnerId,
    fromCardKey: state?.cardKey || null,
    state: nextState,
    note: `Switched sticky to ${winnerKey} based on content evidence (local only).`,
    scores: scored.scores.slice(0, 4),
  };
  alignState.lastResult = out;
  return out;
}
