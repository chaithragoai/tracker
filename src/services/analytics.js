/**
 * Range analytics for the dashboard.
 * App time and website time are kept separate (different session tables).
 *
 * Duration rules (shared by Overview, charts, briefing, reports, manager):
 * 1. Clip sessions to the selected [from, to] range.
 * 2. Open sessions end at min(now, collector activity ceiling).
 *    If Mac/Chrome has been silent longer than COLLECTOR_STALE_MS, the ceiling
 *    freezes at last_*_event_at so orphan open rows cannot grow for hours/days.
 * 3. Detected idle_periods are subtracted from app-focus intervals (active time
 *    before/after idle is kept). was_idle on a session is only a marker — it does
 *    not discard the whole session.
 * 4. Overlapping intervals for the same metric are merged (exclusive union).
 * 5. App and browser totals are never added together in Overview metrics.
 * 6. System lock-screen apps (loginwindow, screensaver) are excluded from app time.
 */

import { getLocalContext } from '../db/pg/database.js';
import { isPrPilotDomain, websiteDisplayName } from './prPilot.js';
import { formatLocalDate, istMidnightUtcMs, localDayBounds } from './reportTimezone.js';

const DEV_BUNDLES = [
  'com.todesktop', // Cursor
  'com.microsoft.VSCode',
  'com.apple.dt.Xcode',
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'com.jetbrains',
  'com.github.Atom',
  'com.sublimetext',
  'dev.warp.Warp-Stable',
  'com.apple.dt.Instruments',
];

const COMM_BUNDLES = [
  'com.tinyspeck.slackmacgap',
  'com.apple.MobileSMS',
  'com.apple.mail',
  'com.microsoft.teams',
  'us.zoom.xos',
  'com.hnc.Discord',
  'com.apple.FaceTime',
  'net.whatsapp.WhatsApp',
  'com.apple.iChat',
];

const BROWSER_BUNDLES = [
  'com.google.Chrome',
  'com.apple.Safari',
  'org.mozilla.firefox',
  'com.microsoft.edgemac',
  'company.thebrowser.Browser', // Arc
  'com.brave.Browser',
  'com.operasoftware.Opera',
];

const COMM_DOMAINS = [
  'mail.google.com',
  'outlook.live.com',
  'outlook.office.com',
  'teams.microsoft.com',
  'teams.cloud.microsoft',
  'slack.com',
  'web.whatsapp.com',
  'discord.com',
  'zoom.us',
];

const DEV_DOMAINS = [
  'github.com',
  'gitlab.com',
  'stackoverflow.com',
  'localhost',
  '127.0.0.1',
  'developer.apple.com',
  'npmjs.com',
  'prpilot.goai.solutions',
];

/** If a collector is silent longer than this, open sessions freeze at last activity. */
export const COLLECTOR_STALE_MS = 15 * 60 * 1000;

/** Lock screen / saver — not countable "tracked app" time. */
export const SYSTEM_EXCLUDED_APP_BUNDLES = [
  'com.apple.loginwindow',
  'com.apple.ScreenSaver.engine',
  'com.apple.screensaver',
];

export const SYSTEM_EXCLUDED_APP_NAMES = [
  'loginwindow',
  'screensaverengine',
  'screen saver',
];

/**
 * Parse analytics from/to.
 * - Full ISO / epoch-parseable instants stay as UTC instants.
 * - Bare YYYY-MM-DD means Asia/Kolkata civil day start (from) or next-midnight exclusive end (to).
 *   Date-only "to" is inclusive of that IST day (window ends at next 00:00 IST).
 */
export function parseRange({ from, to, now = Date.now() } = {}) {
  const YMD = /^\d{4}-\d{2}-\d{2}$/;
  let start;
  let end;
  try {
    if (from && YMD.test(String(from))) {
      start = localDayBounds(from).fromMs;
    } else if (from) {
      start = Date.parse(from);
    } else {
      start = NaN;
    }
    if (to && YMD.test(String(to))) {
      // Inclusive civil end date → exclusive next IST midnight.
      end = localDayBounds(to).toMs;
    } else if (to) {
      end = Date.parse(to);
    } else {
      end = now;
    }
    if (!from) start = end - 24 * 60 * 60 * 1000;
  } catch (err) {
    if (String(err.message) === 'invalid_local_date') throw new Error('invalid_range');
    throw err;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
    throw new Error('invalid_range');
  }
  return {
    fromMs: start,
    toMs: end,
    fromIso: new Date(start).toISOString(),
    toIso: new Date(end).toISOString(),
    nowMs: now,
  };
}

/**
 * Open-session growth ceiling from last collector activity.
 * Fresh collector → now; stale collector → freeze at last event time.
 */
export function activityCeilingMs(lastActivityIso, nowMs, staleMs = COLLECTOR_STALE_MS) {
  if (lastActivityIso == null || lastActivityIso === '') return nowMs;
  const last = Date.parse(lastActivityIso);
  if (Number.isNaN(last)) return nowMs;
  if (nowMs - last > staleMs) return last;
  return nowMs;
}

export function isSystemExcludedApp(session) {
  const bid = session.bundle_identifier || '';
  const name = (session.app_name || '').toLowerCase();
  if (SYSTEM_EXCLUDED_APP_BUNDLES.some((b) => bid === b || bid.startsWith(`${b}.`))) return true;
  if (SYSTEM_EXCLUDED_APP_NAMES.includes(name)) return true;
  return false;
}

/**
 * Whether an app session may contribute to Overview app time.
 * Idle is handled by subtracting idle_periods — do not drop was_idle sessions here
 * (that discarded valid active time before/after idle).
 */
export function shouldCountAppSession(session, { excludedBundles = [], excludedNames = [] } = {}) {
  if (!session) return false;
  if (isSystemExcludedApp(session)) return false;
  const bid = session.bundle_identifier || '';
  const name = (session.app_name || '').toLowerCase();
  if (excludedBundles.some((b) => b && (bid === b || bid.startsWith(b)))) return false;
  if (excludedNames.some((n) => n && name === String(n).toLowerCase())) return false;
  return true;
}

/**
 * Safety cap for *historical orphan* idle contribution only (Step 12/16/18).
 * Not applied to genuine in-range or genuine overnight idle.
 */
export const OPEN_IDLE_EXTEND_MAX_MS = 30 * 60 * 1000;
export const IDLE_CONTRIBUTION_MAX_MS = OPEN_IDLE_EXTEND_MAX_MS;

/**
 * Minimum closed/open wall span before a pre-range idle is treated as a historical
 * orphan (Step 18). Overnight (1–8h) stays genuine; multi-day mega rows stay orphans.
 * Uncertain shorter pre-range spans are NOT classified as orphans.
 */
export const HISTORICAL_ORPHAN_MIN_WALL_MS = 24 * 60 * 60 * 1000;

/**
 * Clamp an idle end so the span from started_at never exceeds maxMs.
 * Used for historical-orphan measurement and orphan-supersede writes only.
 */
export function clampIdleEndMs(startMs, endMs, maxMs = IDLE_CONTRIBUTION_MAX_MS) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return endMs;
  const cap = startMs + maxMs;
  return endMs > cap ? cap : endMs;
}

/**
 * Historical orphan idle — evidence-based (Step 16/18).
 * In-range starts are never orphans.
 * Pre-range closed: orphan only when wall span exceeds HISTORICAL_ORPHAN_MIN_WALL_MS
 * (not merely >30m — overnight must remain genuine).
 * Pre-range open: orphan when age before the range (or to now) exceeds that wall.
 */
export function isHistoricalOrphanIdle(row, {
  fromMs = null,
  nowMs = null,
  orphanMinWallMs = HISTORICAL_ORPHAN_MIN_WALL_MS,
} = {}) {
  const a0 = Date.parse(row?.started_at);
  if (!Number.isFinite(a0) || !Number.isFinite(fromMs)) return false;
  if (a0 >= fromMs) return false;
  if (!row.ended_at) {
    const ageToRange = fromMs - a0;
    if (ageToRange > orphanMinWallMs) return true;
    if (Number.isFinite(nowMs) && (nowMs - a0) > orphanMinWallMs) return true;
    return false;
  }
  const a1 = Date.parse(row.ended_at);
  if (!Number.isFinite(a1) || a1 <= a0) return false;
  return (a1 - a0) > orphanMinWallMs;
}

/**
 * Build merged idle windows from idle_periods rows (Step 16/18).
 * - Genuine closed (incl. overnight spanning fromMs): full started_at→ended_at, then clip.
 * - Historical orphan (multi-day wall): contribution capped from started_at.
 * - Latest open idle: extends to now while agent check-in is fresh; freezes at last
 *   check-in (fallback: last Mac event) when stale; ancient open orphans are skipped.
 * Optional fromMs/toMs clip to the reporting range.
 */
export function idleWindowsFromRows(rows, nowMs, {
  contributionMaxMs = IDLE_CONTRIBUTION_MAX_MS,
  orphanMinWallMs = HISTORICAL_ORPHAN_MIN_WALL_MS,
  fromMs = null,
  toMs = null,
  /** Prefer devices.last_check_in_at for open-idle liveness (Step 18). */
  checkInLastAtMs = null,
  /** Fallback freshness / freeze anchor when check-in is unavailable. */
  macLastEventAtMs = null,
  agentStaleMs = COLLECTOR_STALE_MS,
  /** @deprecated Ignored for live open idles; kept for call-site compatibility. */
  openExtendMaxMs = OPEN_IDLE_EXTEND_MAX_MS,
} = {}) {
  void openExtendMaxMs;
  const list = rows || [];
  let latestOpenStart = null;
  for (const row of list) {
    if (row.ended_at) continue;
    const t = Date.parse(row.started_at);
    if (!Number.isFinite(t)) continue;
    if (latestOpenStart == null || t > latestOpenStart) latestOpenStart = t;
  }

  // Check-in proves agent reachability during HID idle; Mac activity alone goes stale.
  const freshnessMs = Number.isFinite(checkInLastAtMs)
    ? checkInLastAtMs
    : (Number.isFinite(macLastEventAtMs) ? macLastEventAtMs : null);
  const agentFresh = freshnessMs == null
    || (nowMs - freshnessMs) <= agentStaleMs;

  const windows = [];
  for (const row of list) {
    const a0 = Date.parse(row.started_at);
    if (!Number.isFinite(a0)) continue;
    let a1;
    if (row.ended_at) {
      const endMs = Date.parse(row.ended_at);
      if (!Number.isFinite(endMs)) continue;
      if (isHistoricalOrphanIdle(row, { fromMs, nowMs, orphanMinWallMs })) {
        a1 = clampIdleEndMs(a0, endMs, contributionMaxMs);
      } else {
        a1 = endMs;
      }
    } else {
      if (latestOpenStart == null || a0 !== latestOpenStart) continue;
      // Ancient open orphans must not extend across the reporting day.
      if (isHistoricalOrphanIdle(row, { fromMs, nowMs, orphanMinWallMs })) continue;
      if (agentFresh) {
        a1 = nowMs;
      } else if (Number.isFinite(freshnessMs) && freshnessMs > a0) {
        a1 = freshnessMs;
      } else {
        continue;
      }
    }
    if (!Number.isFinite(a1) || !(a1 > a0)) continue;
    let w0 = a0;
    let w1 = a1;
    if (Number.isFinite(fromMs)) w0 = Math.max(w0, fromMs);
    if (Number.isFinite(toMs)) w1 = Math.min(w1, toMs);
    if (w1 > w0) windows.push([w0, w1]);
  }
  return mergeIntervals(windows);
}

export async function queryOverlappingIdlePeriods(db, fromIso, toIso) {
  return await db.prepare(`
    SELECT started_at, ended_at FROM idle_periods
    WHERE started_at < ?
      AND (ended_at IS NULL OR ended_at > ?)
    ORDER BY started_at ASC
  `).all(toIso, fromIso);
}

/** Overlap duration in seconds between [a0,a1) and [b0,b1). */
export function overlapSeconds(a0, a1, b0, b1) {
  const start = Math.max(a0, b0);
  const end = Math.min(a1, b1);
  return Math.max(0, (end - start) / 1000);
}

export function sessionEffectiveEnd(session, nowMs, ceilingMs = null) {
  if (session.ended_at) return Date.parse(session.ended_at);
  if (ceilingMs != null && Number.isFinite(ceilingMs)) return Math.min(nowMs, ceilingMs);
  return nowMs;
}

export function clippedSessionSeconds(session, fromMs, toMs, nowMs, ceilingMs = null) {
  const start = Date.parse(session.started_at);
  if (Number.isNaN(start)) return { seconds: 0, incomplete: !session.ended_at, interval: null };
  const end = sessionEffectiveEnd(session, nowMs, ceilingMs);
  if (Number.isNaN(end) || end <= start) {
    return { seconds: 0, incomplete: !session.ended_at, interval: null };
  }
  const a0 = Math.max(start, fromMs);
  const a1 = Math.min(end, toMs);
  const seconds = Math.max(0, (a1 - a0) / 1000);
  return {
    seconds,
    incomplete: !session.ended_at,
    interval: seconds > 0 ? [a0, a1] : null,
  };
}

/** Merge overlapping/adjacent [startMs, endMs] intervals into exclusive spans. */
export function mergeIntervals(intervals) {
  const cleaned = (intervals || [])
    .filter((x) => Array.isArray(x) && x.length === 2 && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > x[0])
    .map(([a, b]) => [a, b])
    .sort((a, b) => a[0] - b[0]);
  if (!cleaned.length) return [];
  const merged = [[cleaned[0][0], cleaned[0][1]]];
  for (let i = 1; i < cleaned.length; i += 1) {
    const [a, b] = cleaned[i];
    const last = merged[merged.length - 1];
    if (a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** Exclusive wall-clock seconds from possibly overlapping [startMs, endMs) intervals. */
export function unionIntervalSeconds(intervals) {
  const merged = mergeIntervals(intervals);
  let total = 0;
  for (const [a, b] of merged) total += (b - a) / 1000;
  return total;
}

/**
 * Return pieces of `source` that are not covered by `covered`.
 * Used to remove idle (and similar) gaps from app-focus intervals.
 */
export function subtractIntervals(source, covered) {
  const blocks = mergeIntervals(covered);
  if (!blocks.length) return mergeIntervals(source);
  const out = [];
  for (const [s0, s1] of mergeIntervals(source)) {
    let cursor = s0;
    for (const [c0, c1] of blocks) {
      if (c1 <= cursor) continue;
      if (c0 >= s1) break;
      if (c0 > cursor) out.push([cursor, Math.min(c0, s1)]);
      cursor = Math.max(cursor, c1);
      if (cursor >= s1) break;
    }
    if (cursor < s1) out.push([cursor, s1]);
  }
  return out.filter(([a, b]) => b > a);
}

/**
 * Exclusive intersection of two interval sets (pairwise overlap, then merge).
 * Used for active browsing = tab time ∩ Chrome foreground.
 */
export function intersectIntervals(a, b) {
  const left = mergeIntervals(a);
  const right = mergeIntervals(b);
  if (!left.length || !right.length) return [];
  const out = [];
  for (const [a0, a1] of left) {
    for (const [b0, b1] of right) {
      const s = Math.max(a0, b0);
      const e = Math.min(a1, b1);
      if (e > s) out.push([s, e]);
    }
  }
  return mergeIntervals(out);
}

/** True when the app session is a browser (Chrome/Safari/…); used for active browsing. */
export function isBrowserForegroundSession(session) {
  const bid = String(session?.bundle_identifier || '');
  const name = String(session?.app_name || '').toLowerCase();
  if (BROWSER_BUNDLES.some((p) => bid === p || bid.startsWith(`${p}.`) || bid.startsWith(p))) return true;
  return /chrome|safari|firefox|edge|brave|arc/.test(name);
}

/**
 * Active browsing seconds: exclusive(tab intervals ∩ browser-foreground intervals).
 * Caller should pass idle-excluded browser focus intervals so idle is not counted.
 * Does not invent time; empty inputs → 0.
 */
export function activeBrowsingSeconds(tabIntervals, browserFocusIntervals) {
  return unionIntervalSeconds(intersectIntervals(tabIntervals || [], browserFocusIntervals || []));
}

export function categorizeApp(session) {
  const bid = session.bundle_identifier || '';
  const name = (session.app_name || '').toLowerCase();
  if (BROWSER_BUNDLES.some((p) => bid.startsWith(p)) || /chrome|safari|firefox|edge|brave|arc/.test(name)) {
    return 'Browsing';
  }
  if (DEV_BUNDLES.some((p) => bid.startsWith(p)) || /cursor|code|xcode|terminal|iterm|warp|intellij|sublime/.test(name)) {
    return 'Development';
  }
  if (COMM_BUNDLES.some((p) => bid.startsWith(p)) || /slack|messages|mail|teams|zoom|discord|facetime|whatsapp/.test(name)) {
    return 'Communication';
  }
  return 'Other';
}

export function categorizeDomain(domain) {
  const d = (domain || '').toLowerCase();
  if (!d) return 'Other';
  // PR Pilot before the generic "chat" heuristic (hostname does not contain "chat",
  // but keep explicit check so auth/SSO hosts stay out of Development work time).
  if (isPrPilotDomain(d)) return 'Development';
  if (COMM_DOMAINS.some((x) => d === x || d.endsWith(`.${x}`))) return 'Communication';
  if (DEV_DOMAINS.some((x) => d === x || d.endsWith(`.${x}`))) return 'Development';
  if (d.includes('mail') || d.includes('chat') || d.includes('meet')) return 'Communication';
  return 'Browsing';
}

/**
 * Aggregate apps or domains into ranked items with percentages.
 * @param {Map<string, {name:string, seconds:number, incomplete?:boolean}>} map
 */
export function toRanked(map) {
  const items = [...map.values()]
    .filter((x) => x.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds);
  const total = items.reduce((s, x) => s + x.seconds, 0);
  return {
    totalSeconds: total,
    items: items.map((x) => ({
      ...x,
      percent: total > 0 ? (x.seconds / total) * 100 : 0,
    })),
  };
}

export function addCategorySeconds(categories, label, seconds) {
  if (seconds <= 0) return;
  categories[label] = (categories[label] || 0) + seconds;
}

/**
 * Split an already-clipped [startMs, endMs] interval into hour or day buckets.
 * Day keys are Asia/Kolkata civil dates; hour keys remain UTC hour labels.
 */
export function bucketInterval(interval, mode) {
  if (!Array.isArray(interval) || interval.length < 2) return [];
  const [a0, a1] = interval;
  if (!(a1 > a0)) return [];

  const out = [];
  if (mode === 'day') {
    let cursor = a0;
    while (cursor < a1) {
      const key = formatLocalDate(cursor);
      const dayStart = istMidnightUtcMs(key);
      const dayEnd = dayStart + 24 * 60 * 60 * 1000;
      const segEnd = Math.min(a1, dayEnd);
      out.push({ key, seconds: (segEnd - cursor) / 1000, interval: [cursor, segEnd] });
      cursor = segEnd;
    }
    return out;
  }

  let cursor = a0;
  while (cursor < a1) {
    const d = new Date(cursor);
    const hourStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
    const hourEnd = hourStart + 60 * 60 * 1000;
    const segEnd = Math.min(a1, hourEnd);
    const key = `${new Date(hourStart).toISOString().slice(0, 13)}:00Z`;
    out.push({ key, seconds: (segEnd - cursor) / 1000, interval: [cursor, segEnd] });
    cursor = segEnd;
  }
  return out;
}

/**
 * Split clipped session time into hour or day buckets (IST day keys / UTC hour keys).
 * Prefer subtracting idle first, then call bucketInterval on active pieces.
 */
export function bucketSession(session, fromMs, toMs, nowMs, mode, ceilingMs = null) {
  const start = Date.parse(session.started_at);
  const end = sessionEffectiveEnd(session, nowMs, ceilingMs);
  const a0 = Math.max(start, fromMs);
  const a1 = Math.min(end, toMs);
  if (!(a1 > a0)) return [];
  return bucketInterval([a0, a1], mode).map(({ key, seconds }) => ({ key, seconds }));
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/**
 * Merge overlapping intervals into exclusive seconds, keyed for ranking maps.
 * @param {Map<string, {key:string,name:string,incomplete:boolean,intervals:number[][]}>} map
 */
export function finalizeIntervalMap(map) {
  const ranked = new Map();
  for (const [key, entry] of map) {
    ranked.set(key, {
      key: entry.key,
      name: entry.name,
      incomplete: entry.incomplete,
      seconds: unionIntervalSeconds(entry.intervals),
    });
  }
  return toRanked(ranked);
}

export function buildAnalytics({
  appSessions,
  tabSessions,
  idlePeriods = [],
  fromMs,
  toMs,
  nowMs,
  macActivityCeilingMs = null,
  chromeActivityCeilingMs = null,
  macLastEventAtMs = null,
  checkInLastAtMs = null,
  excludedBundles = [],
  excludedNames = [],
} = {}) {
  const appMap = new Map();
  const domainMap = new Map();
  const categoryIntervals = {
    Development: [],
    Communication: [],
    Browsing: [],
    Other: [],
  };
  const spanDays = (toMs - fromMs) / (24 * 60 * 60 * 1000);
  const bucketMode = spanDays > 1.5 ? 'day' : 'hour';
  const bucketIntervals = new Map();
  const allAppIntervals = [];
  let attributedAppSeconds = 0;
  let openAppSessions = 0;
  let openTabSessions = 0;
  let excludedAppSessions = 0;
  const appOpts = { excludedBundles, excludedNames };
  const idleWindows = idleWindowsFromRows(idlePeriods, nowMs, {
    fromMs,
    toMs,
    checkInLastAtMs: Number.isFinite(checkInLastAtMs) ? checkInLastAtMs : null,
    macLastEventAtMs: Number.isFinite(macLastEventAtMs) ? macLastEventAtMs : null,
  });
  /** Idle-excluded foreground intervals for browser apps (Chrome, …). */
  const browserFocusIntervals = [];

  for (const session of appSessions) {
    if (!shouldCountAppSession(session, appOpts)) {
      excludedAppSessions += 1;
      continue;
    }
    const { incomplete, interval } = clippedSessionSeconds(
      session, fromMs, toMs, nowMs, macActivityCeilingMs,
    );
    if (incomplete) openAppSessions += 1;
    if (!interval) continue;

    // Remove detected idle from this clipped focus span; keep active before/after.
    const activePieces = idleWindows.length
      ? subtractIntervals([interval], idleWindows)
      : [interval];

    if (isBrowserForegroundSession(session)) {
      for (const piece of activePieces) {
        if (piece[1] > piece[0]) browserFocusIntervals.push(piece);
      }
    }

    const key = session.bundle_identifier || session.app_name || session.id;
    const category = categorizeApp(session);

    for (const piece of activePieces) {
      const seconds = (piece[1] - piece[0]) / 1000;
      if (seconds <= 0) continue;
      attributedAppSeconds += seconds;
      allAppIntervals.push(piece);

      const prev = appMap.get(key) || {
        key,
        name: session.app_name || key,
        incomplete: false,
        intervals: [],
      };
      prev.intervals.push(piece);
      prev.incomplete = prev.incomplete || incomplete;
      appMap.set(key, prev);

      categoryIntervals[category].push(piece);

      for (const b of bucketInterval(piece, bucketMode)) {
        if (b.seconds <= 0 || !b.interval) continue;
        const list = bucketIntervals.get(b.key) || [];
        list.push(b.interval);
        bucketIntervals.set(b.key, list);
      }
    }
  }

  const tabIntervals = [];
  let attributedBrowserSeconds = 0;
  for (const session of tabSessions) {
    const { seconds, incomplete, interval } = clippedSessionSeconds(
      session, fromMs, toMs, nowMs, chromeActivityCeilingMs,
    );
    if (incomplete) openTabSessions += 1;
    if (seconds <= 0 || !interval) continue;
    attributedBrowserSeconds += seconds;
    tabIntervals.push(interval);
    const domain = session.domain || 'unknown';
    const prev = domainMap.get(domain) || {
      key: domain,
      name: websiteDisplayName(domain),
      incomplete: false,
      intervals: [],
    };
    prev.intervals.push(interval);
    prev.incomplete = prev.incomplete || incomplete;
    domainMap.set(domain, prev);
  }

  // Overview totals must be exclusive wall-clock time. Summing concurrent open/orphan
  // sessions (agent/extension restarts) massively inflates "random looking" hour totals.
  const exclusiveAppSeconds = unionIntervalSeconds(allAppIntervals);
  // Raw / diagnostic tab wall-clock (may include background while Chrome not frontmost).
  const exclusiveBrowserSeconds = unionIntervalSeconds(tabIntervals);
  const exclusiveBrowserFocusSeconds = unionIntervalSeconds(browserFocusIntervals);
  // Active browsing: tabs ∩ idle-excluded browser foreground (no background inflation).
  const exclusiveActiveBrowsingSeconds = activeBrowsingSeconds(
    tabIntervals,
    browserFocusIntervals,
  );

  const apps = finalizeIntervalMap(appMap);
  const websites = finalizeIntervalMap(domainMap);

  const categories = { Development: 0, Communication: 0, Browsing: 0, Other: 0 };
  for (const [label, intervals] of Object.entries(categoryIntervals)) {
    categories[label] = unionIntervalSeconds(intervals);
  }
  const categoryTotal = Object.values(categories).reduce((a, b) => a + b, 0);
  const categoryItems = Object.entries(categories)
    .map(([name, seconds]) => ({
      name,
      seconds,
      percent: categoryTotal > 0 ? (seconds / categoryTotal) * 100 : 0,
    }))
    .filter((x) => x.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds);

  const timeline = [...bucketIntervals.entries()]
    .map(([key, intervals]) => ({
      key,
      seconds: unionIntervalSeconds(intervals.filter(Boolean)),
    }))
    .filter((x) => x.seconds > 0)
    .sort((a, b) => a.key.localeCompare(b.key));

  return {
    range: {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      bucketMode,
    },
    notes: {
      appWebsiteSeparate: true,
      categoryRule:
        'Heuristic from app bundle/name (Development, Communication, Browsing, Other). Unknown apps stay Other.',
      browserTimeRule:
        'totalBrowserTabSeconds (alias totalBrowserSeconds) is exclusive raw tab wall-clock (overlapping tabs merged). May include time while Chrome is not frontmost — diagnostic only. totalActiveBrowsingSeconds = exclusive(tab ∩ idle-excluded browser foreground). Do not add browser metrics to tracked app time or PACA measured time.',
      appTimeRule:
        'totalTrackedAppSeconds is exclusive elapsed foreground app time (overlaps merged), with detected idle_periods removed. Active time before/after idle in the same session is kept. loginwindow/screensaver excluded. Open apps freeze at last Mac activity when the agent is stale.',
      idleRule:
        'Idle is subtracted from app intervals and from browser-foreground intervals used for active browsing. Raw tab totals do not subtract idle by themselves. Per-app ranks use exclusive union within each app; overall app total uses exclusive union across all apps. App and browser metrics must not be added together.',
      browserMetricsSeparate: true,
      pacaUsesAppFocusOnly: true,
      openSessions: {
        apps: openAppSessions,
        tabs: openTabSessions,
        excludedApps: excludedAppSessions,
        note: 'Open sessions clip to min(now, collector activity ceiling). Stale collectors freeze orphans at last event time. System/excluded apps are listed in excludedApps; idle-marked sessions are still counted after idle subtraction.',
        macActivityCeiling: macActivityCeilingMs != null ? new Date(macActivityCeilingMs).toISOString() : null,
        chromeActivityCeiling: chromeActivityCeilingMs != null ? new Date(chromeActivityCeilingMs).toISOString() : null,
      },
    },
    summary: {
      totalTrackedAppSeconds: exclusiveAppSeconds,
      totalTrackedAppSecondsAttributed: attributedAppSeconds,
      /** @deprecated Prefer totalBrowserTabSeconds; kept for dashboard compatibility. */
      totalBrowserSeconds: exclusiveBrowserSeconds,
      totalBrowserTabSeconds: exclusiveBrowserSeconds,
      totalBrowserSecondsAttributed: attributedBrowserSeconds,
      totalActiveBrowsingSeconds: exclusiveActiveBrowsingSeconds,
      totalBrowserForegroundSeconds: exclusiveBrowserFocusSeconds,
      appCount: apps.items.length,
      websiteCount: websites.items.length,
      topApplication: apps.items[0] || null,
      topWebsite: websites.items[0] || null,
    },
    applications: apps,
    websites,
    categories: {
      totalSeconds: categoryTotal,
      items: categoryItems,
    },
    usageOverTime: timeline,
  };
}

/** Exact [start,end) for one bucket key overlapping a session. */
export function intervalForBucket(session, fromMs, toMs, nowMs, mode, key, ceilingMs = null) {
  const start = Date.parse(session.started_at);
  const end = sessionEffectiveEnd(session, nowMs, ceilingMs);
  const a0 = Math.max(start, fromMs);
  const a1 = Math.min(end, toMs);
  if (!(a1 > a0)) return null;

  if (mode === 'day') {
    let dayStart;
    try {
      dayStart = istMidnightUtcMs(key);
    } catch {
      return null;
    }
    const dayEnd = dayStart + 24 * 60 * 60 * 1000;
    const s = Math.max(a0, dayStart);
    const e = Math.min(a1, dayEnd);
    return e > s ? [s, e] : null;
  }

  const hourStart = Date.parse(key);
  if (Number.isNaN(hourStart)) return null;
  const hourEnd = hourStart + 60 * 60 * 1000;
  const s = Math.max(a0, hourStart);
  const e = Math.min(a1, hourEnd);
  return e > s ? [s, e] : null;
}

export async function queryOverlappingSessions(db, table, fromIso, toIso) {
  return await db.prepare(`
    SELECT * FROM ${table}
    WHERE started_at < ?
      AND (ended_at IS NULL OR ended_at > ?)
    ORDER BY started_at ASC
  `).all(toIso, fromIso);
}

/**
 * Persist closed ends for open sessions when a collector is stale.
 * Reversible: rows keep started_at; end_reason documents the repair.
 * Does not delete history.
 */
export async function healStaleOpenSessions(db, { now = Date.now(), staleMs = COLLECTOR_STALE_MS } = {}) {
  let status;
  try {
    const { deviceId } = getLocalContext();
    status = await db.prepare(`
      SELECT last_mac_event_at, last_chrome_event_at FROM tracker_status WHERE device_id = ?
    `).get(deviceId) || {};
  } catch {
    status = {};
  }

  const chromeCeil = activityCeilingMs(status.last_chrome_event_at, now, staleMs);
  const macCeil = activityCeilingMs(status.last_mac_event_at, now, staleMs);
  const chromeStale = status.last_chrome_event_at
    && chromeCeil === Date.parse(status.last_chrome_event_at);
  const macStale = status.last_mac_event_at
    && macCeil === Date.parse(status.last_mac_event_at);

  let tabsHealed = 0;
  let appsHealed = 0;

  if (chromeStale) {
    const endIso = status.last_chrome_event_at;
    const endMs = Date.parse(endIso);
    const rows = await db.prepare(`SELECT id, started_at FROM tab_sessions WHERE ended_at IS NULL`).all();
    const upd = db.prepare(`
      UPDATE tab_sessions
      SET ended_at = ?, duration_seconds = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL
    `);
    for (const row of rows) {
      const startMs = Date.parse(row.started_at);
      if (!Number.isFinite(startMs)) continue;
      const finalEnd = endMs > startMs ? endIso : row.started_at;
      const dur = Math.max(0, (Date.parse(finalEnd) - startMs) / 1000);
      await upd.run(finalEnd, dur, 'stale_orphan_clipped_to_last_chrome_activity', row.id);
      tabsHealed += 1;
    }
  }

  if (macStale) {
    const endIso = status.last_mac_event_at;
    const endMs = Date.parse(endIso);
    const rows = await db.prepare(`SELECT id, started_at FROM app_sessions WHERE ended_at IS NULL`).all();
    const upd = db.prepare(`
      UPDATE app_sessions
      SET ended_at = ?, duration_seconds = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL
    `);
    for (const row of rows) {
      const startMs = Date.parse(row.started_at);
      if (!Number.isFinite(startMs)) continue;
      const finalEnd = endMs > startMs ? endIso : row.started_at;
      const dur = Math.max(0, (Date.parse(finalEnd) - startMs) / 1000);
      await upd.run(finalEnd, dur, 'stale_orphan_clipped_to_last_mac_activity', row.id);
      appsHealed += 1;
    }
  }

  return {
    tabsHealed,
    appsHealed,
    chromeStale: Boolean(chromeStale),
    macStale: Boolean(macStale),
    chromeCeiling: status.last_chrome_event_at || null,
    macCeiling: status.last_mac_event_at || null,
  };
}

export async function getAnalytics(db, {
  from,
  to,
  now = Date.now(),
  excludedBundles = [],
  excludedNames = [],
  heal = true,
} = {}) {
  const healInfo = heal ? await healStaleOpenSessions(db, { now }) : null;
  const range = parseRange({ from, to, now });
  let status = {};
  let checkInLastAtMs = null;
  try {
    const { deviceId } = getLocalContext();
    status = await db.prepare(`
      SELECT last_mac_event_at, last_chrome_event_at FROM tracker_status WHERE device_id = ?
    `).get(deviceId) || {};
    const device = await db.prepare(
      'SELECT last_check_in_at FROM devices WHERE id = ?',
    ).get(deviceId);
    const cin = device?.last_check_in_at ? Date.parse(device.last_check_in_at) : NaN;
    if (Number.isFinite(cin)) checkInLastAtMs = cin;
  } catch {
    status = {};
  }
  const macActivityCeilingMs = activityCeilingMs(status.last_mac_event_at, range.nowMs);
  const chromeActivityCeilingMs = activityCeilingMs(status.last_chrome_event_at, range.nowMs);
  const appSessions = await queryOverlappingSessions(db, 'app_sessions', range.fromIso, range.toIso);
  const tabSessions = await queryOverlappingSessions(db, 'tab_sessions', range.fromIso, range.toIso);
  const idlePeriods = await queryOverlappingIdlePeriods(db, range.fromIso, range.toIso);
  const macLastEventAtMs = status.last_mac_event_at
    ? Date.parse(status.last_mac_event_at)
    : null;
  const result = buildAnalytics({
    appSessions,
    tabSessions,
    idlePeriods,
    fromMs: range.fromMs,
    toMs: range.toMs,
    nowMs: range.nowMs,
    macActivityCeilingMs,
    chromeActivityCeilingMs,
    macLastEventAtMs: Number.isFinite(macLastEventAtMs) ? macLastEventAtMs : null,
    checkInLastAtMs,
    excludedBundles,
    excludedNames,
  });
  if (healInfo) {
    result.notes.staleSessionHeal = healInfo;
  }
  return result;
}
