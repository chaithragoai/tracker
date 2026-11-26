/**
 * Step I — Paca status classification for sticky attribution.
 *
 * Uses Paca task-status `category` from the live API when available:
 *   - category "done" → terminal (Done, Cancelled, Released, Ready for Release, UAT, …)
 *   - category "inprogress" → In Progress family (In Progress, Dev Completed, QA - In Progress, …)
 *
 * Status IDs are project-scoped UUIDs and are never hard-coded.
 * Name fallbacks apply only when category is missing (tests / older snapshots).
 */

/** Names observed in live Paca with category === "done" (fallback only). */
const TERMINAL_NAME_RE = /^(done|cancelled|canceled|released|ready for release|uat)$/i;

export function normalizeStatusCategory(category) {
  if (category == null || category === '') return null;
  return String(category).trim().toLowerCase();
}

export function isInProgressStatus({ statusName = null, statusCategory = null } = {}) {
  const cat = normalizeStatusCategory(statusCategory);
  if (cat === 'inprogress') return true;
  if (cat) return false;
  return /in\s*progress/i.test(String(statusName || ''));
}

export function isTerminalStatus({ statusName = null, statusCategory = null } = {}) {
  const cat = normalizeStatusCategory(statusCategory);
  if (cat === 'done') return true;
  if (cat) return false;
  return TERMINAL_NAME_RE.test(String(statusName || '').trim());
}

/**
 * Whether sticky auto-attribution should end for this observed status.
 * Terminal, or any confirmed non-In-Progress status (e.g. Todo/Backlog).
 * Missing-from-list is not a status and must not be passed here as terminal.
 */
export function shouldEndStickyAttribution(status = {}) {
  if (isTerminalStatus(status)) {
    return {
      end: true,
      reason: 'status_terminal',
      eligible: false,
      message: 'Card reached a terminal Paca status (category done).',
    };
  }
  if (!isInProgressStatus(status)) {
    return {
      end: true,
      reason: 'left_in_progress',
      eligible: false,
      message: 'Card left In Progress (Paca category is not inprogress).',
    };
  }
  return {
    end: false,
    reason: null,
    eligible: true,
    message: null,
  };
}

export function describeStickyEligibility(status = {}) {
  const decision = shouldEndStickyAttribution(status);
  return {
    stickyEligible: !decision.end,
    inProgress: isInProgressStatus(status),
    terminal: isTerminalStatus(status),
    reason: decision.reason,
    message: decision.message,
    statusName: status.statusName || status.status || null,
    statusCategory: normalizeStatusCategory(status.statusCategory) || null,
  };
}
