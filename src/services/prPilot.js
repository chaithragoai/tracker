/**
 * PR Pilot (Chrome web app) recognition helpers.
 *
 * Domain: prpilot.goai.solutions
 * Tracking uses existing Chrome extension tab_sessions — same path as ChatGPT
 * website time. This module does NOT scrape prompts or bypass auth.
 */

export const PR_PILOT_DISPLAY_NAME = 'PR Pilot';

/** Hostnames that count as PR Pilot work (not ordinary Chrome browsing). */
export const PR_PILOT_DOMAINS = Object.freeze([
  'prpilot.goai.solutions',
]);

/** Auth / SSO hosts related to PR Pilot login (not counted as PR Pilot work time). */
export const PR_PILOT_AUTH_DOMAINS = Object.freeze([
  'auth.goai.solutions',
]);

export function normalizeHost(domainOrUrl) {
  const raw = String(domainOrUrl || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('://')) {
    try {
      return new URL(raw).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return raw.replace(/^www\./, '');
}

export function isPrPilotDomain(domainOrUrl) {
  const host = normalizeHost(domainOrUrl);
  if (!host) return false;
  return PR_PILOT_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

export function isPrPilotAuthDomain(domainOrUrl) {
  const host = normalizeHost(domainOrUrl);
  if (!host) return false;
  return PR_PILOT_AUTH_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Friendly label for website charts / reports.
 * Unknown domains return the hostname unchanged.
 */
export function websiteDisplayName(domainOrUrl) {
  if (isPrPilotDomain(domainOrUrl)) return PR_PILOT_DISPLAY_NAME;
  const host = normalizeHost(domainOrUrl);
  if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'ChatGPT';
  return host || String(domainOrUrl || '');
}

/**
 * Parse safe, non-secret context from a PR Pilot URL.
 * Does not invent project titles — only IDs / paths present in the URL.
 */
export function parsePrPilotContext(url, title = null) {
  const empty = {
    isPrPilot: false,
    domain: null,
    path: null,
    requirementId: null,
    projectId: null,
    tab: null,
    pageKind: 'other',
    title: title ? String(title).slice(0, 200) : null,
  };
  if (!url || !isPrPilotDomain(url)) return empty;

  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ...empty, isPrPilot: true, domain: normalizeHost(url) };
  }

  const path = parsed.pathname || '/';
  const requirementId = parsed.searchParams.get('id') || null;
  const projectId = parsed.searchParams.get('project_id') || null;
  const tab = parsed.searchParams.get('tab') || null;

  let pageKind = 'other';
  if (/^\/login/i.test(path) || /^\/auth\//i.test(path) || /access-denied/i.test(path)) {
    pageKind = 'auth';
  } else if (/requirements/i.test(path) || /new-requirement/i.test(path)) {
    pageKind = 'requirements';
  } else if (/projects/i.test(path)) {
    pageKind = 'projects';
  } else if (/activity/i.test(path)) {
    pageKind = 'activity';
  } else if (path === '/' || path === '') {
    pageKind = 'home';
  }

  return {
    isPrPilot: true,
    domain: parsed.hostname.toLowerCase(),
    path: path.slice(0, 200),
    requirementId: requirementId ? String(requirementId).slice(0, 80) : null,
    projectId: projectId ? String(projectId).slice(0, 80) : null,
    tab: tab ? String(tab).slice(0, 40) : null,
    pageKind,
    title: title ? String(title).slice(0, 200) : null,
  };
}

/**
 * Weak classification hint from URL path only.
 * Never forces a confident phase from domain alone (same rule as ChatGPT).
 * @returns {'planning'|'research'|null}
 */
export function prPilotPhaseHint(url) {
  const ctx = parsePrPilotContext(url);
  if (!ctx.isPrPilot) return null;
  if (ctx.pageKind === 'requirements' || ctx.pageKind === 'projects') return 'planning';
  if (ctx.pageKind === 'activity' || ctx.pageKind === 'home') return 'research';
  return null;
}
