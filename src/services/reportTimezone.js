/**
 * Reporting calendar timezone — Asia/Kolkata (IST, UTC+05:30, no DST).
 * Day/week bounds are derived from civil YYYY-MM-DD dates, not the host/container TZ.
 * PostgreSQL event timestamps remain UTC instants; only report windows change.
 */

export const REPORT_TIMEZONE = 'Asia/Kolkata';

/** IST offset from UTC in milliseconds (no daylight saving). */
export const REPORT_UTC_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseYmdParts(dayStr) {
  const m = String(dayStr || '').match(YMD_RE);
  if (!m) throw new Error('invalid_local_date');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) throw new Error('invalid_local_date');
  // Reject non-calendar dates (e.g. 2026-02-30, 2026-13-40) via UTC rollover check.
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (
    probe.getUTCFullYear() !== y
    || probe.getUTCMonth() + 1 !== mo
    || probe.getUTCDate() !== d
  ) {
    throw new Error('invalid_local_date');
  }
  return { y, mo, d, dayStr: `${m[1]}-${m[2]}-${m[3]}` };
}

/** True when value is a real Asia/Kolkata civil YYYY-MM-DD. */
export function isValidLocalDate(dayStr) {
  try {
    parseYmdParts(dayStr);
    return true;
  } catch {
    return false;
  }
}

/** UTC epoch ms of 00:00:00.000 Asia/Kolkata on the given civil date. */
export function istMidnightUtcMs(dayStr) {
  const { y, mo, d } = parseYmdParts(dayStr);
  return Date.UTC(y, mo - 1, d) - REPORT_UTC_OFFSET_MS;
}

/**
 * Parse YYYY-MM-DD as a Date at IST midnight (UTC instant).
 * Do not use getFullYear/getMonth/getDate on the result for calendar math —
 * use addLocalDays / formatLocalDate instead.
 */
export function parseLocalDate(dayStr) {
  return new Date(istMidnightUtcMs(dayStr));
}

/** Format an instant (or pass-through YYYY-MM-DD) as Asia/Kolkata civil date. */
export function formatLocalDate(dateOrMs) {
  if (typeof dateOrMs === 'string' && YMD_RE.test(dateOrMs)) return dateOrMs;
  let ms;
  if (dateOrMs instanceof Date) {
    ms = dateOrMs.getTime();
  } else if (typeof dateOrMs === 'string') {
    ms = Date.parse(dateOrMs);
  } else {
    ms = Number(dateOrMs);
  }
  if (!Number.isFinite(ms)) throw new Error('invalid_local_date');
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/** Add delta civil days to a YYYY-MM-DD string (calendar arithmetic, TZ-independent). */
export function addLocalDays(dayStr, delta) {
  const { y, mo, d } = parseYmdParts(dayStr);
  const utc = Date.UTC(y, mo - 1, d + Number(delta || 0));
  const x = new Date(utc);
  const yy = x.getUTCFullYear();
  const mm = String(x.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(x.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Monday (IST civil) of the week containing the given local day. */
export function mondayOfLocalWeek(dayStrOrDate) {
  let dayStr;
  if (typeof dayStrOrDate === 'string') {
    dayStr = YMD_RE.test(dayStrOrDate) ? dayStrOrDate : formatLocalDate(dayStrOrDate);
  } else {
    dayStr = formatLocalDate(dayStrOrDate);
  }
  const { y, mo, d } = parseYmdParts(dayStr);
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); // 0=Sun … 6=Sat
  const delta = dow === 0 ? -6 : 1 - dow;
  return addLocalDays(dayStr, delta);
}

/**
 * IST day window: [fromMs, toMs) where fromMs is 00:00 IST and toMs is next 00:00 IST.
 */
export function localDayBounds(dayStr) {
  const { dayStr: normalized } = parseYmdParts(dayStr);
  const fromMs = istMidnightUtcMs(normalized);
  return {
    localDate: normalized,
    fromMs,
    toMs: fromMs + 24 * 60 * 60 * 1000,
    timeZone: REPORT_TIMEZONE,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(fromMs + 24 * 60 * 60 * 1000).toISOString(),
  };
}
