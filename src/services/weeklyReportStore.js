/**
 * Step E — Local weekly time-report edits and submission (SQLite only).
 * Never writes to Paca. Original measured snapshots stay immutable once saved.
 */

import crypto from 'node:crypto';
import { ALLOCATOR_CATEGORY_KEYS } from './pacaTimeAllocator.js';
import { buildWeeklyTimeReport } from './weeklyTimeReport.js';
import { isInProgressStatus } from './pacaStatusRules.js';
import { listManualStoryPoints } from './pacaCardOverrides.js';
import { getLocalContext } from '../db/pg/database.js';

export const WEEKLY_REPORT_SCHEMA_VERSION = 1;

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function emptyHours() {
  return Object.fromEntries(ALLOCATOR_CATEGORY_KEYS.map((k) => [k, 0]));
}

/** Validate a decimal-hours value from the user. */
export function validateCategoryHours(raw) {
  if (raw == null || raw === '') {
    return { ok: true, hours: 0, reason: null };
  }
  if (typeof raw === 'boolean') {
    return { ok: false, hours: null, reason: 'invalid_type' };
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) {
    return { ok: false, hours: null, reason: 'not_finite' };
  }
  if (n < 0) {
    return { ok: false, hours: null, reason: 'negative' };
  }
  return { ok: true, hours: n, reason: null };
}

export function hoursToSeconds(hours) {
  return Number(hours) * 3600;
}

export function secondsToHoursValue(seconds) {
  return Number(seconds) / 3600;
}

/** Max hours accepted for a single day/category timesheet cell (reject unreasonable). */
export const MAX_DAILY_CATEGORY_HOURS = 24;

/** Validate a single daily timesheet hour value. */
export function validateDailyHours(raw) {
  const checked = validateCategoryHours(raw);
  if (!checked.ok) return checked;
  if (checked.hours > MAX_DAILY_CATEGORY_HOURS) {
    return { ok: false, hours: null, reason: 'unreasonable' };
  }
  return checked;
}

/**
 * Sum seven daily hour values for one category (null/undefined → 0).
 * @param {object} dailyHoursByDate - { [localDate]: { [category]: number } }
 * @param {string[]} weekDays
 * @param {string} category
 */
export function sumDailyCategoryHours(dailyHoursByDate, weekDays, category) {
  let total = 0;
  for (const localDate of weekDays || []) {
    const v = dailyHoursByDate?.[localDate]?.[category];
    if (v == null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) total += n;
  }
  return total;
}

/**
 * Build display daily hours: explicit overrides win; else measured seconds→hours.
 * Returns { [localDate]: { [category]: number|null } } where null means empty ("—").
 */
export function resolveDailyCategoryHours({
  weekDays = [],
  measuredDailySeconds = null,
  editedDailyHours = null,
} = {}) {
  const out = {};
  for (const localDate of weekDays) {
    const day = emptyHours();
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      const override = editedDailyHours?.[localDate]?.[key];
      if (override != null && override !== '' && Number.isFinite(Number(override))) {
        day[key] = Number(override);
        continue;
      }
      const sec = Number(measuredDailySeconds?.[localDate]?.[key] || 0);
      day[key] = sec > 0 ? secondsToHoursValue(sec) : null;
    }
    out[localDate] = day;
  }
  return out;
}

/**
 * Week category totals = sum of the seven effective daily values (override replaces
 * measured for that cell; empty "—" counts as 0). Uses full precision; callers
 * may round only for display.
 *
 * Intentionally independent of story-point allocation (`allocatedCategoryHours`).
 */
export function weekCategoryHoursFromDailies({
  weekDays = [],
  measuredDailySeconds = null,
  editedDailyHours = null,
} = {}) {
  const resolved = resolveDailyCategoryHours({
    weekDays,
    measuredDailySeconds,
    editedDailyHours,
  });
  const hours = emptyHours();
  for (const key of ALLOCATOR_CATEGORY_KEYS) {
    let sum = 0;
    for (const localDate of weekDays || []) {
      const v = resolved[localDate]?.[key];
      if (v != null && v !== '' && Number.isFinite(Number(v))) sum += Number(v);
    }
    hours[key] = sum;
  }
  return hours;
}

/** Apply daily-sum week totals onto every editable card (keeps allocated* unchanged). */
export function applyWeekTotalsFromEffectiveDailies(report) {
  if (!report?.editableCards) return report;
  const weekDays = report?.week?.days || [];
  const editableCards = report.editableCards.map((card) => {
    const hours = weekCategoryHoursFromDailies({
      weekDays,
      measuredDailySeconds: card.dailyCategorySeconds || null,
      editedDailyHours: card.editedDailyCategoryHours || null,
    });
    const seconds = emptyHours();
    let totalSeconds = 0;
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      seconds[key] = hoursToSeconds(hours[key]);
      totalSeconds += seconds[key];
    }
    return {
      ...card,
      editedCategoryHours: hours,
      editedCategorySeconds: seconds,
      editedTotalSeconds: totalSeconds,
      editedTotalHours: secondsToHoursValue(totalSeconds),
    };
  });
  return { ...report, editableCards };
}

/**
 * Normalize a partial/full edited-daily map; only finite non-negative values kept.
 */
export function normalizeEditedDailyHours(raw = {}) {
  const out = {};
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: true, editedDailyHours: out, errors };
  }
  for (const [localDate, cats] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(localDate))) continue;
    if (!cats || typeof cats !== 'object') continue;
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      if (!(key in cats)) continue;
      const checked = validateDailyHours(cats[key]);
      if (!checked.ok) {
        errors.push({ localDate, category: key, reason: checked.reason });
        continue;
      }
      if (!out[localDate]) out[localDate] = {};
      out[localDate][key] = checked.hours;
    }
  }
  if (errors.length) return { ok: false, errors, editedDailyHours: out };
  return { ok: true, editedDailyHours: out, errors };
}

/**
 * Normalize edited category hours map → seconds map.
 * @returns {{ ok: true, categorySeconds: object, categoryHours: object } | { ok: false, errors: Array }}
 */
export function normalizeEditedCategories(categoriesHours = {}) {
  const categoryHours = emptyHours();
  const categorySeconds = emptyHours();
  const errors = [];
  for (const key of ALLOCATOR_CATEGORY_KEYS) {
    const checked = validateCategoryHours(categoriesHours[key]);
    if (!checked.ok) {
      errors.push({ category: key, reason: checked.reason });
      continue;
    }
    categoryHours[key] = checked.hours;
    categorySeconds[key] = hoursToSeconds(checked.hours);
  }
  if (errors.length) return { ok: false, errors };
  const totalHours = ALLOCATOR_CATEGORY_KEYS.reduce((s, k) => s + categoryHours[k], 0);
  const totalSeconds = ALLOCATOR_CATEGORY_KEYS.reduce((s, k) => s + categorySeconds[k], 0);
  return { ok: true, categoryHours, categorySeconds, totalHours, totalSeconds };
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Build editable card rows from a live weekly report.
 * allocated* = story-point allocation (reference only).
 * edited* = sum of effective daily measured hours (source of truth for week totals).
 */
export function editableCardsFromLiveReport(liveReport) {
  const weekDays = liveReport?.week?.days || [];
  const dailyById = new Map(
    (liveReport?.cards || []).map((c) => [c.pacaTaskId, c.dailyCategorySeconds || null]),
  );
  const rows = [];
  for (const card of liveReport?.allocation?.cards || []) {
    const allocatedSeconds = emptyHours();
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      allocatedSeconds[key] = Number(card.categories?.[key] || 0);
    }
    const allocatedHours = emptyHours();
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      allocatedHours[key] = secondsToHoursValue(allocatedSeconds[key]);
    }
    const dailyCategorySeconds = dailyById.get(card.pacaTaskId) || null;
    const editedHours = weekCategoryHoursFromDailies({
      weekDays,
      measuredDailySeconds: dailyCategorySeconds,
      editedDailyHours: {},
    });
    const editedSeconds = emptyHours();
    let editedTotalSeconds = 0;
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      editedSeconds[key] = hoursToSeconds(editedHours[key]);
      editedTotalSeconds += editedSeconds[key];
    }
    rows.push({
      pacaTaskId: card.pacaTaskId,
      cardKey: card.cardKey || null,
      title: card.title || null,
      storyPoints: card.storyPoints ?? null,
      allocatedCategorySeconds: { ...allocatedSeconds },
      allocatedCategoryHours: { ...allocatedHours },
      editedCategorySeconds: editedSeconds,
      editedCategoryHours: editedHours,
      editedTotalSeconds,
      editedTotalHours: secondsToHoursValue(editedTotalSeconds),
      dailyCategorySeconds,
      editedDailyCategoryHours: {},
    });
  }
  return rows;
}

export async function getSavedWeeklyReport(db, weekStartLocal) {
  if (!weekStartLocal) return null;
  let row;
  try {
    const { employeeId } = getLocalContext();
    row = await db.prepare(`
      SELECT * FROM weekly_time_reports WHERE employee_id = ? AND week_start_local = ?
    `).get(employeeId, String(weekStartLocal));
  } catch {
    return null;
  }
  if (!row) return null;
  const cards = await db.prepare(`
    SELECT * FROM weekly_time_report_cards
    WHERE report_id = ?
    ORDER BY card_key ASC
  `).all(row.id);
  return {
    id: row.id,
    weekStartLocal: row.week_start_local,
    weekEndLocal: row.week_end_local,
    status: row.status,
    schemaVersion: row.schema_version,
    measured: parseJson(row.measured_json, {}),
    allocated: parseJson(row.allocated_json, {}),
    review: parseJson(row.review_json, {}),
    editedTotals: parseJson(row.edited_totals_json, {}),
    notes: row.notes || null,
    submittedAt: row.submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cards: cards.map((c) => {
      const editedCategorySeconds = parseJson(c.edited_categories_json, emptyHours());
      const editedCategoryHours = emptyHours();
      for (const key of ALLOCATOR_CATEGORY_KEYS) {
        editedCategoryHours[key] = secondsToHoursValue(editedCategorySeconds[key] || 0);
      }
      const dailyRaw = parseJson(c.edited_daily_json, {});
      const dailyNorm = normalizeEditedDailyHours(dailyRaw);
      return {
        pacaTaskId: c.paca_task_id,
        cardKey: c.card_key,
        title: c.title,
        storyPoints: c.story_points,
        allocatedCategorySeconds: parseJson(c.allocated_categories_json, emptyHours()),
        editedCategorySeconds,
        editedCategoryHours,
        editedDailyCategoryHours: dailyNorm.editedDailyHours,
      };
    }),
  };
}

/**
 * Submit (or replace) a local weekly report.
 * @param {object} options.replace - if true, overwrite existing submitted week
 */
export async function submitWeeklyReport(db, body = {}, { nowMs = Date.now(), replace = false } = {}) {
  const weekStart = body.weekStartLocal || body.weekStart;
  if (!weekStart) {
    const err = new Error('weekStartLocal is required');
    err.code = 'missing_week';
    throw err;
  }

  const existing = await getSavedWeeklyReport(db, weekStart);
  if (existing && existing.status === 'submitted' && !replace) {
    const err = new Error(
      `A local submission already exists for week ${weekStart}. Confirm replace to overwrite.`,
    );
    err.code = 'already_submitted';
    err.existing = {
      id: existing.id,
      submittedAt: existing.submittedAt,
      weekStartLocal: existing.weekStartLocal,
    };
    throw err;
  }

  // Fresh live snapshot for immutable measured/allocated/review
  const live = await buildWeeklyTimeReport(db, {
    weekStartLocal: weekStart,
    nowMs,
  });

  const inputCards = Array.isArray(body.cards) ? body.cards : [];
  if (!inputCards.length) {
    const err = new Error('At least one card with edited hours is required');
    err.code = 'no_cards';
    throw err;
  }

  const normalizedCards = [];
  const allErrors = [];
  const weekDays = live.week?.days || [];
  for (const card of inputCards) {
    if (!card?.pacaTaskId) {
      allErrors.push({ pacaTaskId: null, reason: 'missing_paca_task_id' });
      continue;
    }
    const existingCard = (existing?.cards || []).find((c) => c.pacaTaskId === card.pacaTaskId);
    const dailySource = card.editedDailyCategoryHours || card.dailyCategoryHours
      || existingCard?.editedDailyCategoryHours || {};
    const dailyNorm = normalizeEditedDailyHours(dailySource);
    if (!dailyNorm.ok) {
      for (const e of dailyNorm.errors) {
        allErrors.push({ pacaTaskId: card.pacaTaskId, ...e });
      }
      continue;
    }
    // Week totals always = sum of effective dailies (saved overrides replace measured).
    const liveCardForDaily = (live.cards || []).find((c) => c.pacaTaskId === card.pacaTaskId);
    const categoryHoursInput = weekCategoryHoursFromDailies({
      weekDays,
      measuredDailySeconds: liveCardForDaily?.dailyCategorySeconds || null,
      editedDailyHours: dailyNorm.editedDailyHours,
    });
    const norm = normalizeEditedCategories(categoryHoursInput);
    if (!norm.ok) {
      for (const e of norm.errors) {
        allErrors.push({ pacaTaskId: card.pacaTaskId, ...e });
      }
      continue;
    }
    // Initial allocated from live report when available
    const liveCard = (live.allocation?.cards || []).find((c) => c.pacaTaskId === card.pacaTaskId);
    const allocatedSeconds = emptyHours();
    if (liveCard?.categories) {
      for (const key of ALLOCATOR_CATEGORY_KEYS) {
        allocatedSeconds[key] = Number(liveCard.categories[key] || 0);
      }
    }
    normalizedCards.push({
      pacaTaskId: String(card.pacaTaskId),
      cardKey: card.cardKey || liveCard?.cardKey || null,
      title: card.title || liveCard?.title || null,
      storyPoints: card.storyPoints ?? liveCard?.storyPoints ?? null,
      allocatedCategorySeconds: allocatedSeconds,
      editedCategorySeconds: norm.categorySeconds,
      editedCategoryHours: norm.categoryHours,
      editedDailyCategoryHours: dailyNorm.editedDailyHours,
      editedTotalSeconds: norm.totalSeconds,
      editedTotalHours: norm.totalHours,
    });
  }

  if (allErrors.length) {
    const err = new Error('Invalid category hours in submission');
    err.code = 'invalid_hours';
    err.errors = allErrors;
    throw err;
  }

  const editedTotals = {
    totalSeconds: normalizedCards.reduce((s, c) => s + c.editedTotalSeconds, 0),
    totalHours: normalizedCards.reduce((s, c) => s + c.editedTotalHours, 0),
    categoriesSeconds: emptyHours(),
    categoriesHours: emptyHours(),
  };
  for (const card of normalizedCards) {
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      editedTotals.categoriesSeconds[key] += card.editedCategorySeconds[key];
      editedTotals.categoriesHours[key] += card.editedCategoryHours[key];
    }
  }

  const measuredSeconds = live.originalMeasured?.measuredActiveSeconds || 0;
  const allocatedSeconds = live.allocation?.allocatedTotalSeconds || 0;
  const reviewSeconds = live.review?.totalSeconds || 0;

  const reconciliation = {
    measuredActiveSeconds: measuredSeconds,
    initialAllocatedSeconds: allocatedSeconds,
    editedTotalSeconds: editedTotals.totalSeconds,
    reviewRequiredSeconds: reviewSeconds,
    editedMinusMeasuredSeconds: editedTotals.totalSeconds - measuredSeconds,
    editedMinusAllocatedSeconds: editedTotals.totalSeconds - allocatedSeconds,
    note:
      'Edited totals are user-corrected and may differ from measured or initial allocated time. '
      + 'Review-required time is never silently assigned to cards.',
  };

  const ts = nowIso(nowMs);
  const reportId = existing?.id || `wtr_${crypto.randomUUID()}`;

  const measuredSnapshot = {
    ...live.originalMeasured,
    week: live.week,
  };
  const allocatedSnapshot = {
    allocatedTotalSeconds: allocatedSeconds,
    cards: (live.allocation?.cards || []).map((c) => ({
      pacaTaskId: c.pacaTaskId,
      cardKey: c.cardKey,
      storyPoints: c.storyPoints,
      totalSeconds: c.totalSeconds,
      categories: { ...c.categories },
    })),
    storyPointSum: live.allocation?.storyPointSum,
  };
  const reviewSnapshot = {
    ...live.review,
  };

  const run = db.transaction(async () => {
    if (existing) {
      await db.prepare('DELETE FROM weekly_time_report_cards WHERE report_id = ?').run(existing.id);
      await db.prepare(`
        UPDATE weekly_time_reports SET
          week_end_local = ?,
          status = 'submitted',
          schema_version = ?,
          measured_json = ?,
          allocated_json = ?,
          review_json = ?,
          edited_totals_json = ?,
          notes = ?,
          submitted_at = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        live.week.weekEndLocal,
        WEEKLY_REPORT_SCHEMA_VERSION,
        JSON.stringify(measuredSnapshot),
        JSON.stringify(allocatedSnapshot),
        JSON.stringify(reviewSnapshot),
        JSON.stringify({ ...editedTotals, reconciliation }),
        body.notes ? String(body.notes).slice(0, 2000) : null,
        ts,
        ts,
        reportId,
      );
    } else {
      const { employeeId } = getLocalContext();
      await db.prepare(`
        INSERT INTO weekly_time_reports (
          id, employee_id, week_start_local, week_end_local, status, schema_version,
          measured_json, allocated_json, review_json, edited_totals_json,
          notes, submitted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reportId,
        employeeId,
        live.week.weekStartLocal,
        live.week.weekEndLocal,
        WEEKLY_REPORT_SCHEMA_VERSION,
        JSON.stringify(measuredSnapshot),
        JSON.stringify(allocatedSnapshot),
        JSON.stringify(reviewSnapshot),
        JSON.stringify({ ...editedTotals, reconciliation }),
        body.notes ? String(body.notes).slice(0, 2000) : null,
        ts,
        ts,
        ts,
      );
    }

    const insertCard = db.prepare(`
      INSERT INTO weekly_time_report_cards (
        id, report_id, paca_task_id, card_key, title, story_points,
        allocated_categories_json, edited_categories_json, edited_daily_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const card of normalizedCards) {
      await insertCard.run(
        `wtrc_${crypto.randomUUID()}`,
        reportId,
        card.pacaTaskId,
        card.cardKey,
        card.title,
        card.storyPoints,
        JSON.stringify(card.allocatedCategorySeconds),
        JSON.stringify(card.editedCategorySeconds),
        JSON.stringify(card.editedDailyCategoryHours || {}),
      );
    }
  });
  await run();

  return {
    ok: true,
    localOnly: true,
    sentToPaca: false,
    replaced: !!existing,
    report: await getSavedWeeklyReport(db, weekStart),
    reconciliation,
  };
}

/**
 * Zero-hour editable stub so an In Progress assigned card appears in Weekly
 * before any measured attribution exists. Does not invent category time.
 */
export function editableCardStubFromAssignedTask(task = {}, weekDays = []) {
  const zeros = emptyHours();
  const hours = emptyHours();
  const dailyCategorySeconds = {};
  for (const localDate of weekDays || []) {
    dailyCategorySeconds[localDate] = { ...zeros };
  }
  return {
    pacaTaskId: task.pacaTaskId,
    cardKey: task.cardKey || null,
    title: task.title || null,
    storyPoints: task.storyPoints ?? null,
    status: task.status || task.statusName || null,
    statusCategory: task.statusCategory || null,
    projectName: task.projectName || null,
    allocatedCategorySeconds: { ...zeros },
    allocatedCategoryHours: { ...hours },
    editedCategorySeconds: { ...zeros },
    editedCategoryHours: { ...hours },
    editedTotalSeconds: 0,
    editedTotalHours: 0,
    dailyCategorySeconds,
    visibleWithoutAttribution: true,
    inProgress: true,
  };
}

function normalizeAssignedCandidate(task) {
  if (!task?.pacaTaskId) return null;
  const statusName = task.status || task.statusName || null;
  const statusCategory = task.statusCategory || null;
  if (!isInProgressStatus({ statusName, statusCategory })) return null;
  return {
    pacaTaskId: task.pacaTaskId,
    cardKey: task.cardKey || null,
    title: task.title || null,
    status: statusName,
    statusCategory,
    projectName: task.projectName || null,
    storyPoints: task.storyPoints ?? null,
    needsAttention: !!task.needsAttention,
  };
}

async function candidatesFromLatestStatus(db, localLatestRows = []) {
  const manual = db ? await listManualStoryPoints(db) : new Map();
  const out = [];
  for (const row of localLatestRows || []) {
    const id = row.paca_task_id || row.pacaTaskId;
    if (!id || row.missing_since) continue;
    const statusName = row.status_name || row.statusName || null;
    const statusCategory = row.status_category || row.statusCategory || null;
    if (!isInProgressStatus({ statusName, statusCategory })) continue;
    const override = manual.get(id);
    out.push({
      pacaTaskId: id,
      cardKey: row.card_key || row.cardKey || null,
      title: row.title || null,
      status: statusName,
      statusCategory,
      projectName: row.project_name || row.projectName || null,
      storyPoints: override?.manualStoryPoints ?? null,
      needsAttention: override?.manualStoryPoints == null,
    });
  }
  return out;
}

/**
 * Ensure assigned In Progress Paca cards appear in Weekly editableCards/cards
 * even with zero attributed time. Preserves existing rows; never invents hours.
 */
export async function mergeInProgressAssignedIntoWeeklyReport(report, {
  assignedTasks = [],
  localLatestRows = [],
  db = null,
} = {}) {
  if (!report) return report;
  const editableCards = [...(report.editableCards || [])];
  const cards = [...(report.cards || [])];
  const byId = new Map(editableCards.map((c) => [c.pacaTaskId, c]));

  const candidates = [];
  const seenCand = new Set();
  for (const raw of assignedTasks || []) {
    const c = normalizeAssignedCandidate(raw);
    if (!c || seenCand.has(c.pacaTaskId)) continue;
    seenCand.add(c.pacaTaskId);
    candidates.push(c);
  }
  for (const c of await candidatesFromLatestStatus(db, localLatestRows)) {
    if (seenCand.has(c.pacaTaskId)) continue;
    seenCand.add(c.pacaTaskId);
    candidates.push(c);
  }

  const weekDays = report?.week?.days || [];
  const dailyFromCards = new Map(
    cards.map((c) => [c.pacaTaskId, c.dailyCategorySeconds || null]),
  );

  for (const task of candidates) {
    const existing = byId.get(task.pacaTaskId);
    if (existing) {
      existing.status = task.status || existing.status || null;
      existing.statusCategory = task.statusCategory || existing.statusCategory || null;
      existing.inProgress = true;
      if (!existing.title && task.title) existing.title = task.title;
      if (existing.storyPoints == null && task.storyPoints != null) {
        existing.storyPoints = task.storyPoints;
      }
      if (!existing.dailyCategorySeconds && dailyFromCards.get(task.pacaTaskId)) {
        existing.dailyCategorySeconds = dailyFromCards.get(task.pacaTaskId);
      }
      continue;
    }
    const stub = editableCardStubFromAssignedTask(task, weekDays);
    const measuredDaily = dailyFromCards.get(task.pacaTaskId);
    if (measuredDaily) stub.dailyCategorySeconds = measuredDaily;
    editableCards.push(stub);
    byId.set(task.pacaTaskId, stub);
    if (!cards.some((c) => c.pacaTaskId === task.pacaTaskId)) {
      const spOk = task.storyPoints != null && Number(task.storyPoints) > 0;
      const zeros = emptyHours();
      const dailyCategorySeconds = {};
      for (const localDate of weekDays) dailyCategorySeconds[localDate] = { ...zeros };
      cards.push({
        pacaTaskId: task.pacaTaskId,
        cardKey: task.cardKey,
        title: task.title,
        projectName: task.projectName,
        storyPoints: task.storyPoints,
        inProgress: true,
        reliableAttribution: false,
        statusInferredInProgress: false,
        attributedSeconds: 0,
        needsAttention: !spOk,
        attentionLabel: !spOk ? 'Needs attention' : null,
        allocatable: false,
        status: task.status,
        statusCategory: task.statusCategory,
        visibleWithoutAttribution: true,
        dailyCategorySeconds,
      });
    }
  }

  return {
    ...report,
    editableCards,
    cards,
    assignedInProgress: {
      count: candidates.length,
      note: 'In Progress assigned cards are listed even with 0 attributed hours. Category hours stay 0 until measured activity is attributed.',
    },
  };
}

/**
 * Attach persistence + editable cards to a live weekly report response.
 */
export async function attachWeeklyPersistence(db, liveReport) {
  // Custom ranges share live calculation rules but are not weekly submission keys.
  if ((liveReport?.mode || liveReport?.week?.mode) === 'custom') {
    const editableCards = editableCardsFromLiveReport(liveReport);
    return {
      ...liveReport,
      persistence: {
        status: 'unsaved',
        submittedAt: null,
        note: 'Custom ranges are read-only previews. Return to Weekly mode to submit locally.',
      },
      editableCards,
      savedMeasured: null,
    };
  }
  const weekStart = liveReport?.week?.weekStartLocal;
  const weekDays = liveReport?.week?.days || [];
  const saved = weekStart ? await getSavedWeeklyReport(db, weekStart) : null;
  const editableFromLive = editableCardsFromLiveReport(liveReport);

  let editableCards = editableFromLive;
  let status = 'unsaved';
  if (saved && (saved.status === 'submitted' || saved.status === 'draft')) {
    status = saved.status;
    // Prefer saved edited hours + daily overrides; keep live measured for comparison
    const byId = new Map(editableFromLive.map((c) => [c.pacaTaskId, c]));
    editableCards = saved.cards.map((c) => {
      const live = byId.get(c.pacaTaskId);
      const editedDaily = c.editedDailyCategoryHours || {};
      const dailyCategorySeconds = live?.dailyCategorySeconds || null;
      // Week totals always come from effective dailies (override replaces measured).
      // Do not fall back to story-point allocation or legacy week-only edited totals.
      const editedHours = weekCategoryHoursFromDailies({
        weekDays,
        measuredDailySeconds: dailyCategorySeconds,
        editedDailyHours: editedDaily,
      });
      const editedSeconds = emptyHours();
      for (const key of ALLOCATOR_CATEGORY_KEYS) {
        editedSeconds[key] = hoursToSeconds(editedHours[key]);
      }
      const totalSeconds = ALLOCATOR_CATEGORY_KEYS.reduce((s, k) => s + editedSeconds[k], 0);
      return {
        pacaTaskId: c.pacaTaskId,
        cardKey: c.cardKey,
        title: c.title,
        storyPoints: c.storyPoints,
        status: live?.status || null,
        statusCategory: live?.statusCategory || null,
        allocatedCategorySeconds: c.allocatedCategorySeconds || live?.allocatedCategorySeconds || emptyHours(),
        allocatedCategoryHours: live?.allocatedCategoryHours || emptyHours(),
        editedCategorySeconds: editedSeconds,
        editedCategoryHours: editedHours,
        editedTotalSeconds: totalSeconds,
        editedTotalHours: secondsToHoursValue(totalSeconds),
        dailyCategorySeconds,
        editedDailyCategoryHours: editedDaily,
        fromSavedSubmission: saved.status === 'submitted',
        fromDraft: saved.status === 'draft',
      };
    });
    // Include any new live allocatable cards not in saved (start at allocated)
    for (const live of editableFromLive) {
      if (!editableCards.some((c) => c.pacaTaskId === live.pacaTaskId)) {
        editableCards.push({ ...live, fromSavedSubmission: false });
      }
    }
  }

  return {
    ...liveReport,
    persistence: {
      status,
      hasSavedSubmission: status === 'submitted',
      hasDraft: status === 'draft',
      reportId: saved?.id || null,
      submittedAt: saved?.submittedAt || null,
      schemaVersion: saved?.schemaVersion || null,
      localOnly: true,
      sentToPaca: false,
      note: status === 'draft'
        ? 'Local draft hours saved. Submit to create a weekly submission. Nothing is sent to Paca.'
        : undefined,
    },
    savedSubmission: saved
      ? {
          id: saved.id,
          status: saved.status,
          submittedAt: saved.submittedAt,
          editedTotals: saved.editedTotals,
          measured: saved.measured,
          allocated: saved.allocated,
          review: saved.review,
        }
      : null,
    editableCards,
  };
}

/**
 * Save one daily timesheet cell into a local draft (or update draft fields on an
 * existing row). Never sets status to submitted. Never writes to Paca.
 * Does not rewrite measured activity / attribution intervals.
 *
 * On first daily edit for a card+category, seeds other weekdays from measured
 * hours so the week total is the sum of the seven daily values.
 */
/** Ensure v16 daily-edit column exists (safe if migration already applied). */
export async function ensureEditedDailyColumn(db) {
  // PostgreSQL schema already includes edited_daily_json; no runtime ALTER.
  void db;
  return true;
}

export async function saveDailyHourEdit(db, body = {}, { nowMs = Date.now() } = {}) {
  await ensureEditedDailyColumn(db);
  const weekStart = body.weekStartLocal || body.weekStart;
  const pacaTaskId = body.pacaTaskId ? String(body.pacaTaskId) : null;
  const localDate = body.localDate ? String(body.localDate) : null;
  const category = body.category ? String(body.category) : null;

  if (!weekStart) {
    const err = new Error('weekStartLocal is required');
    err.code = 'missing_week';
    throw err;
  }
  if (!pacaTaskId) {
    const err = new Error('pacaTaskId is required');
    err.code = 'missing_paca_task_id';
    throw err;
  }
  if (!localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    const err = new Error('localDate (YYYY-MM-DD) is required');
    err.code = 'missing_local_date';
    throw err;
  }
  if (!ALLOCATOR_CATEGORY_KEYS.includes(category)) {
    const err = new Error(`Invalid category: ${category}`);
    err.code = 'invalid_category';
    throw err;
  }

  const checked = validateDailyHours(body.hours);
  if (!checked.ok) {
    const err = new Error(`Invalid daily hours: ${checked.reason}`);
    err.code = 'invalid_hours';
    err.reason = checked.reason;
    throw err;
  }

  const live = await buildWeeklyTimeReport(db, { weekStartLocal: weekStart, nowMs });
  if ((live.mode || live.week?.mode) === 'custom') {
    const err = new Error('Daily edits are only for Monday–Sunday weekly reports');
    err.code = 'custom_range_not_editable';
    throw err;
  }
  const weekDays = live.week?.days || [];
  if (!weekDays.includes(localDate)) {
    const err = new Error(`localDate ${localDate} is outside week ${weekStart}`);
    err.code = 'date_out_of_week';
    throw err;
  }

  const liveAlloc = (live.allocation?.cards || []).find((c) => c.pacaTaskId === pacaTaskId);
  const liveCard = (live.cards || []).find((c) => c.pacaTaskId === pacaTaskId);
  const measuredDaily = liveCard?.dailyCategorySeconds || null;

  let existing = await getSavedWeeklyReport(db, weekStart);
  const ts = nowIso(nowMs);

  // Seed draft row if none exists (status=draft — never submitted by this path)
  if (!existing) {
    const reportId = `wtr_${crypto.randomUUID()}`;
    const measuredSnapshot = { ...live.originalMeasured, week: live.week };
    const allocatedSnapshot = {
      allocatedTotalSeconds: live.allocation?.allocatedTotalSeconds || 0,
      cards: (live.allocation?.cards || []).map((c) => ({
        pacaTaskId: c.pacaTaskId,
        cardKey: c.cardKey,
        storyPoints: c.storyPoints,
        totalSeconds: c.totalSeconds,
        categories: { ...c.categories },
      })),
      storyPointSum: live.allocation?.storyPointSum,
    };
    const reviewSnapshot = { ...live.review };
    const { employeeId } = getLocalContext();
    await db.prepare(`
      INSERT INTO weekly_time_reports (
        id, employee_id, week_start_local, week_end_local, status, schema_version,
        measured_json, allocated_json, review_json, edited_totals_json,
        notes, submitted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      reportId,
      employeeId,
      live.week.weekStartLocal,
      live.week.weekEndLocal,
      WEEKLY_REPORT_SCHEMA_VERSION,
      JSON.stringify(measuredSnapshot),
      JSON.stringify(allocatedSnapshot),
      JSON.stringify(reviewSnapshot),
      JSON.stringify({}),
      ts,
      ts,
    );
    existing = await getSavedWeeklyReport(db, weekStart);
  }

  const reportId = existing.id;
  const priorCard = (existing.cards || []).find((c) => c.pacaTaskId === pacaTaskId);
  // Deep-copy day maps so we never mutate the in-memory priorCard snapshot.
  const editedDaily = {};
  for (const [d, cats] of Object.entries(priorCard?.editedDailyCategoryHours || {})) {
    editedDaily[d] = { ...(cats || {}) };
  }

  // First edit for this category: seed other days from measured so totals are well-defined
  const categoryAlreadySeeded = weekDays.some(
    (d) => editedDaily[d] && Object.prototype.hasOwnProperty.call(editedDaily[d], category),
  );
  if (!categoryAlreadySeeded) {
    for (const d of weekDays) {
      if (!editedDaily[d]) editedDaily[d] = {};
      const sec = Number(measuredDaily?.[d]?.[category] || 0);
      editedDaily[d][category] = sec > 0 ? secondsToHoursValue(sec) : 0;
    }
  }
  if (!editedDaily[localDate]) editedDaily[localDate] = {};
  editedDaily[localDate][category] = checked.hours;

  // Week totals = sum of seven effective dailies (edited cells + measured for others).
  // Never fall back to story-point allocation for the displayed/saved week total.
  const categoryHours = weekCategoryHoursFromDailies({
    weekDays,
    measuredDailySeconds: measuredDaily,
    editedDailyHours: editedDaily,
  });
  const norm = normalizeEditedCategories(categoryHours);
  if (!norm.ok) {
    const err = new Error('Invalid category hours after daily edit');
    err.code = 'invalid_hours';
    err.errors = norm.errors;
    throw err;
  }

  const cardKey = body.cardKey || priorCard?.cardKey || liveAlloc?.cardKey || liveCard?.cardKey || null;
  const title = body.title || priorCard?.title || liveAlloc?.title || liveCard?.title || null;
  const storyPoints = body.storyPoints ?? priorCard?.storyPoints ?? liveAlloc?.storyPoints ?? liveCard?.storyPoints ?? null;
  const allocatedSeconds = emptyHours();
  if (liveAlloc?.categories) {
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      allocatedSeconds[key] = Number(liveAlloc.categories[key] || 0);
    }
  } else if (priorCard?.allocatedCategorySeconds) {
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      allocatedSeconds[key] = Number(priorCard.allocatedCategorySeconds[key] || 0);
    }
  }

  const run = db.transaction(async () => {
    // Keep submitted status if already submitted; otherwise stay/become draft.
    // Never promote to submitted here.
    if (existing.status === 'submitted') {
      await db.prepare(`
        UPDATE weekly_time_reports SET updated_at = ? WHERE id = ?
      `).run(ts, reportId);
    } else {
      await db.prepare(`
        UPDATE weekly_time_reports SET status = 'draft', updated_at = ?, submitted_at = NULL
        WHERE id = ?
      `).run(ts, reportId);
    }

    if (priorCard) {
      await db.prepare(`
        UPDATE weekly_time_report_cards SET
          card_key = ?,
          title = ?,
          story_points = ?,
          allocated_categories_json = ?,
          edited_categories_json = ?,
          edited_daily_json = ?
        WHERE report_id = ? AND paca_task_id = ?
      `).run(
        cardKey,
        title,
        storyPoints,
        JSON.stringify(allocatedSeconds),
        JSON.stringify(norm.categorySeconds),
        JSON.stringify(editedDaily),
        reportId,
        pacaTaskId,
      );
    } else {
      await db.prepare(`
        INSERT INTO weekly_time_report_cards (
          id, report_id, paca_task_id, card_key, title, story_points,
          allocated_categories_json, edited_categories_json, edited_daily_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `wtrc_${crypto.randomUUID()}`,
        reportId,
        pacaTaskId,
        cardKey,
        title,
        storyPoints,
        JSON.stringify(allocatedSeconds),
        JSON.stringify(norm.categorySeconds),
        JSON.stringify(editedDaily),
      );
    }
  });
  await run();

  const saved = await getSavedWeeklyReport(db, weekStart);
  const savedCard = (saved?.cards || []).find((c) => c.pacaTaskId === pacaTaskId);
  return {
    ok: true,
    localOnly: true,
    sentToPaca: false,
    submitted: false,
    status: saved?.status || 'draft',
    weekStartLocal: weekStart,
    pacaTaskId,
    localDate,
    category,
    hours: checked.hours,
    editedDailyCategoryHours: savedCard?.editedDailyCategoryHours || editedDaily,
    editedCategoryHours: savedCard?.editedCategoryHours || norm.categoryHours,
    weekTotalHours: norm.categoryHours[category],
    measuredUnchanged: true,
    note: 'Daily hours saved as local draft. Weekly total recalculated from daily values. Nothing was sent to Paca.',
  };
}
