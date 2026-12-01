/**
 * Sticky Paca task attribution (local only).
 * Measured = exclusive union of app sessions overlapping selection windows,
 * with detected idle periods removed from active app-focus time.
 * Phases/tools = inferred from that evidence. No Paca writes. No silent guessing.
 */
import {
  unionIntervalSeconds,
  clippedSessionSeconds,
  formatDuration,
  subtractIntervals,
  idleWindowsFromRows,
} from './analytics.js';
import { classifyWorkKind, queryAiEvidenceForWindow } from './workUnderstanding.js';
import {
  WORK_PHASE_KEYS as CLASSIFICATION_PHASE_KEYS,
  WORK_PHASE_LABELS as CLASSIFICATION_PHASE_LABELS,
  categoryToPhase,
} from './workClassification.js';
import {
  shouldEndStickyAttribution,
  isTerminalStatus,
  isInProgressStatus,
  describeStickyEligibility,
} from './pacaStatusRules.js';
import { websiteDisplayName } from './prPilot.js';
import { getLocalContext } from '../db/pg/database.js';

/** Local manual sticky ids (MANUAL-001). Kept here to avoid import cycles with manualTasks.js */
function isManualTaskId(id) {
  return /^MANUAL-\d+$/i.test(String(id || ''));
}

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

async function ensureState(db) {
  const employeeId = getLocalContext().employeeId;
  const row = await db.prepare('SELECT * FROM paca_attribution_state WHERE employee_id = ?').get(employeeId);
  if (row) return row;
  await db.prepare(`
    INSERT INTO paca_attribution_state
      (employee_id, paca_task_id, card_key, title, project_name, status_label, active_interval_id, selected_at, updated_at)
    VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)
    ON CONFLICT (employee_id) DO NOTHING
  `).run(employeeId, nowIso());
  return await db.prepare('SELECT * FROM paca_attribution_state WHERE employee_id = ?').get(employeeId);
}

async function closeOpenInterval(db, reason, endMs) {
  const state = await ensureState(db);
  if (!state.active_interval_id) return null;
  const row = await db.prepare('SELECT * FROM paca_attribution_intervals WHERE id = ?').get(state.active_interval_id);
  if (row && !row.ended_at) {
    const startMs = Date.parse(row.started_at);
    let endIso = nowIso(endMs);
    if (Number.isFinite(startMs) && Date.parse(endIso) < startMs) {
      endIso = row.started_at;
    }
    await db.prepare(`
      UPDATE paca_attribution_intervals SET ended_at = ?, closed_reason = ? WHERE id = ?
    `).run(endIso, reason, row.id);
  }
  return row;
}

/**
 * Close open intervals that are not referenced by attribution state.
 * Prevents ghost sticky windows after state clears without ending the interval.
 */
async function healOrphanOpenAttributionIntervals(db, { nowMs = Date.now() } = {}) {
  try {
    const state = await ensureState(db);
    const activeId = state?.active_interval_id || null;
    const openRows = await db.prepare(`
      SELECT id, started_at FROM paca_attribution_intervals
      WHERE ended_at IS NULL
    `).all();
    for (const row of openRows || []) {
      if (activeId && row.id === activeId) continue;
      let endIso = nowIso(nowMs);
      const startMs = Date.parse(row.started_at);
      if (Number.isFinite(startMs) && Date.parse(endIso) < startMs) endIso = row.started_at;
      await db.prepare(`
        UPDATE paca_attribution_intervals
        SET ended_at = ?, closed_reason = COALESCE(closed_reason, 'orphan_interval_heal')
        WHERE id = ? AND ended_at IS NULL
      `).run(endIso, row.id);
    }
  } catch {
    /* best-effort heal */
  }
}

function ineligibleMessage(reason, statusLabel, cardKey) {
  if (!reason) return null;
  const who = cardKey ? `${cardKey}` : 'Previous sticky card';
  if (reason === 'status_terminal') {
    return `${who} reached terminal Paca status "${statusLabel || 'done'}" — no longer eligible for sticky attribution.`;
  }
  if (reason === 'left_in_progress') {
    return `${who} left In Progress (now "${statusLabel || 'unknown'}") — no longer eligible for sticky attribution.`;
  }
  if (reason === 'missing_from_assigned_list') {
    return `${who} is absent from the Paca assigned list — sticky attribution closed (not marked Done).`;
  }
  return `${who} is no longer eligible for sticky attribution (${reason}).`;
}

function mapState(row) {
  const ineligibleReason = row?.ineligible_reason || null;
  const base = {
    ineligibleReason,
    ineligibleStatus: row?.ineligible_status || null,
    ineligibleAt: row?.ineligible_at || null,
    ineligibleMessage: ineligibleMessage(
      ineligibleReason,
      row?.ineligible_status || row?.status_label,
      row?.card_key,
    ),
    stickyEligible: !ineligibleReason,
  };
  if (!row?.paca_task_id) {
    return {
      active: false,
      pacaTaskId: null,
      // Keep last card identity when sticky ended for status (UI banner); clear otherwise
      cardKey: ineligibleReason ? (row.card_key || null) : null,
      title: ineligibleReason ? (row.title || null) : null,
      projectName: ineligibleReason ? (row.project_name || null) : null,
      statusLabel: ineligibleReason ? (row.status_label || null) : null,
      selectedAt: null,
      activeIntervalId: null,
      updatedAt: row?.updated_at || null,
      ...base,
    };
  }
  return {
    active: true,
    pacaTaskId: row.paca_task_id,
    cardKey: row.card_key,
    title: row.title,
    projectName: row.project_name,
    statusLabel: row.status_label,
    selectedAt: row.selected_at,
    activeIntervalId: row.active_interval_id,
    updatedAt: row.updated_at,
    ...base,
    stickyEligible: true,
  };
}

export async function getAttributionState(db) {
  return mapState(await ensureState(db));
}

/**
 * After an explicit sticky select: attach currently-open AI sessions that have no
 * paca_task_id yet to this card. Does not rewrite sessions already linked to another
 * task, does not invent measured time, and does not guess among In Progress cards.
 * ChatGPT/Cursor evidence then travels with the sticky window for classification.
 */
export async function linkUnassignedOpenAiSessionsToSticky(db, pacaTaskId, { nowMs = Date.now() } = {}) {
  if (!pacaTaskId || !db) return { linked: 0 };
  try {
    const info = await db.prepare(
      'UPDATE ai_sessions SET paca_task_id = ? WHERE paca_task_id IS NULL AND ended_at IS NULL',
    ).run(String(pacaTaskId));
    void nowMs;
    return { linked: Number(info?.changes || 0) };
  } catch {
    return { linked: 0 };
  }
}

/**
 * Select a live Paca task as sticky active. Closes any previous selection window.
 * Does not create Tracker cards or write to Paca.
 */
export async function selectPacaTask(db, task, { nowMs = Date.now(), closedReason = 'switch' } = {}) {
  const pacaTaskId = task?.pacaTaskId || task?.paca_task_id || task?.id;
  const cardKey = task?.cardKey || task?.card_key;
  const title = task?.title;
  if (!pacaTaskId || !cardKey || !title) {
    throw new Error('paca_task_required');
  }
  const statusName = task.status || task.statusLabel || task.status_label || null;
  const statusCategory = task.statusCategory || task.status_category || null;
  if (isTerminalStatus({ statusName, statusCategory })) {
    const err = new Error(
      `Cannot select ${cardKey}: Paca status "${statusName || 'unknown'}" is terminal.`,
    );
    err.code = 'sticky_terminal';
    throw err;
  }
  if (!isInProgressStatus({ statusName, statusCategory })) {
    const err = new Error(
      `Cannot select ${cardKey}: sticky attribution requires an In Progress Paca status `
      + `(got "${statusName || 'unknown'}").`,
    );
    err.code = 'sticky_not_in_progress';
    throw err;
  }
  const state = await ensureState(db);
  if (state.paca_task_id === pacaTaskId && state.active_interval_id) {
    // Still attach any open AI chats that started before select (null paca_task_id).
    await linkUnassignedOpenAiSessionsToSticky(db, pacaTaskId, { nowMs });
    return await getAttributionState(db);
  }
  if (state.active_interval_id) {
    const reason = closedReason === 'evidence_switch' ? 'evidence_switch' : (closedReason || 'switch');
    await closeOpenInterval(db, reason, nowMs);
  }
  const intervalId = crypto.randomUUID();
  const employeeId = getLocalContext().employeeId;
  await db.prepare(`
    INSERT INTO paca_attribution_intervals
      (id, employee_id, paca_task_id, card_key, title, project_name, status_label, started_at, ended_at, closed_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `).run(
    intervalId,
    employeeId,
    pacaTaskId,
    cardKey,
    title,
    task.projectName || task.project_name || null,
    statusName,
    nowIso(nowMs)
  );
  const hasIneligibleCols = true;
  if (hasIneligibleCols) {
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = ?, card_key = ?, title = ?, project_name = ?, status_label = ?,
          active_interval_id = ?, selected_at = ?, updated_at = ?,
          ineligible_reason = NULL, ineligible_status = NULL, ineligible_at = NULL
      WHERE employee_id = ?
    `).run(
      pacaTaskId,
      cardKey,
      title,
      task.projectName || task.project_name || null,
      statusName,
      intervalId,
      nowIso(nowMs),
      nowIso(nowMs),
      employeeId,
    );
  } else {
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = ?, card_key = ?, title = ?, project_name = ?, status_label = ?,
          active_interval_id = ?, selected_at = ?, updated_at = ?
      WHERE employee_id = ?
    `).run(
      pacaTaskId,
      cardKey,
      title,
      task.projectName || task.project_name || null,
      statusName,
      intervalId,
      nowIso(nowMs),
      nowIso(nowMs),
      employeeId,
    );
  }
  await linkUnassignedOpenAiSessionsToSticky(db, pacaTaskId, { nowMs });
  return await getAttributionState(db);
}

export async function clearPacaTask(db, { nowMs = Date.now() } = {}) {
  await closeOpenInterval(db, 'clear', nowMs);
  const hasIneligibleCols = true;
  if (hasIneligibleCols) {
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = NULL, card_key = NULL, title = NULL, project_name = NULL,
          status_label = NULL, active_interval_id = NULL, selected_at = NULL, updated_at = ?,
          ineligible_reason = NULL, ineligible_status = NULL, ineligible_at = NULL
      WHERE employee_id = ?
    `).run(nowIso(nowMs), getLocalContext().employeeId);
  } else {
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = NULL, card_key = NULL, title = NULL, project_name = NULL,
          status_label = NULL, active_interval_id = NULL, selected_at = NULL, updated_at = ?
      WHERE employee_id = ?
    `).run(nowIso(nowMs), getLocalContext().employeeId);
  }
  return await getAttributionState(db);
}

/**
 * True when this sync event means the card is newly eligible for sticky auto-select:
 * - transition into In Progress (e.g. To Do → In Progress), or
 * - first local observation (baseline) already In Progress (e.g. SM-1 first seen as IP).
 * Unchanged polls emit no events and never match.
 */
function isNewlyInProgressSyncEvent(event, task) {
  if (!event?.pacaTaskId) return false;

  if (event.kind === 'transition') {
    const becameIp = isInProgressStatus({
      statusName: event.to,
      statusCategory: event.toCategory,
    });
    const wasIp = isInProgressStatus({
      statusName: event.from,
      statusCategory: event.fromCategory,
    });
    if (!becameIp || wasIp) return false;
  } else if (event.kind === 'baseline') {
    // First local sighting — no prior Todo observation. If already IP, treat like
    // a single new In Progress entry for auto-select (still ambiguous if several).
  } else {
    return false;
  }

  const status = {
    statusName: task?.status || task?.statusName || event.to || event.statusName || null,
    statusCategory: task?.statusCategory || event.toCategory || event.statusCategory || null,
  };
  return isInProgressStatus(status) && !isTerminalStatus(status);
}

/**
 * After status sync: if exactly one card newly entered In Progress (transition or
 * first-seen baseline already IP) and nothing is sticky-active, auto-select it
 * via selectPacaTask (local only).
 *
 * Does not replace an existing active sticky. Does not guess when multiple cards
 * newly become In Progress in the same poll. Does not pick among cards that were
 * already In Progress from earlier polls. Repeated unchanged polls create no
 * events and therefore do not create duplicate intervals.
 */
/**
 * Sticky is obsolete when it can no longer be the intended active card:
 * - manual local tasks are never obsolete from Paca sync
 * - missing from a *complete* assigned snapshot
 * - present but no longer In Progress (or terminal)
 */
export function isStickyObsoleteAgainstSnapshot(state, {
  tasks = [],
  snapshotComplete = true,
} = {}) {
  if (!state?.active || !state.pacaTaskId) return false;
  if (isManualTaskId(state.pacaTaskId)) return false;
  const match = (tasks || []).find((t) => String(t.pacaTaskId || t.paca_task_id || t.id) === String(state.pacaTaskId));
  if (!match) return !!snapshotComplete;
  const status = {
    statusName: match.status || match.statusName || match.statusLabel || null,
    statusCategory: match.statusCategory || match.status_category || null,
  };
  if (isTerminalStatus(status)) return true;
  return !isInProgressStatus(status);
}

export async function maybeAutoSelectStickyFromStatusSync(db, {
  tasks = [],
  events = [],
  nowMs = Date.now(),
  snapshotComplete = true,
} = {}) {
  let state = await getAttributionState(db);

  const byId = new Map();
  for (const e of events || []) {
    if (!e?.pacaTaskId) continue;
    const task = (tasks || []).find((t) => t.pacaTaskId === e.pacaTaskId);
    if (!task) continue;
    if (!isNewlyInProgressSyncEvent(e, task)) continue;
    byId.set(task.pacaTaskId, task);
  }

  const candidates = [...byId.values()];

  if (state.active && state.pacaTaskId) {
    const obsolete = isStickyObsoleteAgainstSnapshot(state, { tasks, snapshotComplete });
    // Eligible sticky still In Progress: keep (manual or intentional multi-IP choice).
    if (!obsolete) {
      return {
        selected: false,
        reason: 'already_active',
        pacaTaskId: state.pacaTaskId,
        state,
      };
    }
    // Obsolete sticky must not block a single newly eligible In Progress card.
    if (candidates.length === 1 && String(candidates[0].pacaTaskId) !== String(state.pacaTaskId)) {
      await closeOpenInterval(db, 'obsolete_replaced', nowMs);
      const { employeeId } = getLocalContext();
      await db.prepare(`
        UPDATE paca_attribution_state
        SET paca_task_id = NULL, active_interval_id = NULL, selected_at = NULL,
            status_label = ?, updated_at = ?,
            ineligible_reason = ?, ineligible_status = ?, ineligible_at = ?
        WHERE employee_id = ?
      `).run(
        state.statusLabel || null,
        nowIso(nowMs),
        'obsolete_replaced',
        state.statusLabel || null,
        nowIso(nowMs),
        employeeId,
      );
      state = await getAttributionState(db);
    } else {
      return {
        selected: false,
        reason: obsolete ? 'obsolete_sticky_no_single_replacement' : 'already_active',
        pacaTaskId: state.pacaTaskId,
        state,
      };
    }
  }

  if (candidates.length === 0) {
    return {
      selected: false,
      reason: 'no_new_in_progress',
      state: await getAttributionState(db),
    };
  }
  if (candidates.length > 1) {
    return {
      selected: false,
      reason: 'ambiguous_multiple_new_in_progress',
      candidates: candidates.map((t) => ({
        pacaTaskId: t.pacaTaskId,
        cardKey: t.cardKey || null,
      })),
      state: await getAttributionState(db),
      note: 'Multiple cards entered In Progress in this sync — left unassigned (no automatic pick).',
    };
  }

  const task = candidates[0];
  try {
    const next = await selectPacaTask(db, {
      pacaTaskId: task.pacaTaskId,
      cardKey: task.cardKey,
      title: task.title,
      status: task.status || task.statusName || task.statusLabel,
      statusCategory: task.statusCategory,
      projectName: task.projectName,
    }, { nowMs });
    return {
      selected: true,
      reason: 'auto_select_single_new_in_progress',
      pacaTaskId: task.pacaTaskId,
      cardKey: task.cardKey || null,
      state: next,
      note: 'Automatically selected sticky attribution for the single newly In Progress card.',
    };
  } catch (err) {
    return {
      selected: false,
      reason: err.code || 'auto_select_failed',
      message: err.message || String(err),
      pacaTaskId: task.pacaTaskId,
      state: await getAttributionState(db),
    };
  }
}

/**
 * First status-history row for a task (earliest observation).
 */
async function firstStatusHistoryRow(db, pacaTaskId) {
  try {
    return await db.prepare(`
      SELECT kind, status_name, meta_json, observed_at, created_at
      FROM paca_status_history
      WHERE paca_task_id = ?
      ORDER BY observed_at ASC, created_at ASC
      LIMIT 1
    `).get(String(pacaTaskId));
  } catch {
    return null;
  }
}

async function attributionIntervalCount(db, pacaTaskId) {
  try {
    return Number(
      await db.prepare(
        'SELECT COUNT(*) AS n FROM paca_attribution_intervals WHERE paca_task_id = ?',
      ).get(String(pacaTaskId))?.n || 0,
    );
  } catch {
    return 0;
  }
}

function baselineHistoryWasInProgress(row) {
  if (!row || row.kind !== 'baseline') return false;
  let statusCategory = null;
  try {
    statusCategory = JSON.parse(row.meta_json || '{}')?.statusCategory || null;
  } catch {
    statusCategory = null;
  }
  return isInProgressStatus({
    statusName: row.status_name,
    statusCategory,
  });
}

/**
 * Assigned In Progress cards that were first seen as baseline already-IP and have
 * never received a sticky attribution interval (orphans after a missed auto-select).
 */
export async function listOrphanBaselineInProgressTasks(db, { tasks = [] } = {}) {
  const orphans = [];
  for (const task of tasks || []) {
    const pacaTaskId = task?.pacaTaskId || task?.paca_task_id || task?.id;
    if (!pacaTaskId || isManualTaskId(pacaTaskId)) continue;
    const status = {
      statusName: task.status || task.statusName || task.statusLabel || null,
      statusCategory: task.statusCategory || task.status_category || null,
    };
    if (!isInProgressStatus(status) || isTerminalStatus(status)) continue;
    if (await attributionIntervalCount(db, pacaTaskId) > 0) continue;
    const first = await firstStatusHistoryRow(db, pacaTaskId);
    if (!baselineHistoryWasInProgress(first)) continue;
    orphans.push(task);
  }
  return orphans;
}

/**
 * Recover sticky selection for a single orphaned baseline-IP card when idle.
 * Does not invent past measured time (interval starts at nowMs via selectPacaTask).
 * Does not replace an active sticky. Does not guess among multiple orphans.
 */
export async function maybeRecoverOrphanBaselineInProgressSticky(db, {
  tasks = [],
  nowMs = Date.now(),
} = {}) {
  const state = await getAttributionState(db);
  if (state.active && state.pacaTaskId) {
    return {
      selected: false,
      reason: 'already_active',
      pacaTaskId: state.pacaTaskId,
      state,
    };
  }

  const orphans = await listOrphanBaselineInProgressTasks(db, { tasks });
  if (orphans.length === 0) {
    return {
      selected: false,
      reason: 'no_orphan_in_progress',
      state: await getAttributionState(db),
    };
  }
  if (orphans.length > 1) {
    return {
      selected: false,
      reason: 'ambiguous_orphan_in_progress',
      candidates: orphans.map((t) => ({
        pacaTaskId: t.pacaTaskId || t.paca_task_id || t.id,
        cardKey: t.cardKey || t.card_key || null,
      })),
      state: await getAttributionState(db),
      note: 'Multiple orphaned baseline In Progress cards — left unassigned (no automatic pick).',
    };
  }

  const task = orphans[0];
  const pacaTaskId = task.pacaTaskId || task.paca_task_id || task.id;
  try {
    const next = await selectPacaTask(db, {
      pacaTaskId,
      cardKey: task.cardKey || task.card_key,
      title: task.title,
      status: task.status || task.statusName || task.statusLabel,
      statusCategory: task.statusCategory || task.status_category,
      projectName: task.projectName || task.project_name,
    }, { nowMs });
    return {
      selected: true,
      reason: 'recover_orphan_baseline_in_progress',
      pacaTaskId,
      cardKey: task.cardKey || task.card_key || null,
      state: next,
      note: 'Recovered sticky attribution for a single orphaned baseline In Progress card. Attribution starts at recovery time; past unassigned activity is not rewritten.',
    };
  } catch (err) {
    return {
      selected: false,
      reason: err.code || 'orphan_recover_failed',
      message: err.message || String(err),
      pacaTaskId,
      state: await getAttributionState(db),
    };
  }
}

/**
 * Close sticky on leave-IP/terminal, then optionally auto-select a single newly
 * In Progress card when idle (transition or first-seen baseline already IP).
 * If still idle, attempt orphan recovery for a single missed baseline-IP card.
 * Used by status sync (read-only toward Paca).
 */
export async function applyStickyAttributionAfterStatusSync(db, options = {}) {
  const closed = await reconcileStickyAttributionWithStatuses(db, options);
  const autoSelect = await maybeAutoSelectStickyFromStatusSync(db, options);
  // Do not immediately hop to an orphan in the same sync that just closed sticky
  // (preserves "other already-IP cards stay untouched" on terminal/leave-IP).
  // Orphans are recovered on a later idle sync (e.g. unchanged poll).
  let orphanRecovery;
  if (autoSelect.selected) {
    orphanRecovery = {
      selected: false,
      reason: 'skipped_after_auto_select',
      state: autoSelect.state,
    };
  } else if (closed.closed) {
    orphanRecovery = {
      selected: false,
      reason: 'skipped_after_sticky_close',
      state: autoSelect.state || closed.state,
    };
  } else {
    orphanRecovery = await maybeRecoverOrphanBaselineInProgressSticky(db, options);
  }
  const selected = !!(autoSelect.selected || orphanRecovery.selected);
  const state = orphanRecovery.selected
    ? orphanRecovery.state
    : (autoSelect.state || closed.state);
  return {
    closed: closed.closed,
    closeReason: closed.reason || null,
    autoSelect,
    orphanRecovery,
    selected,
    state,
    sticky: closed,
  };
}

/**
 * After a status sync: if the sticky card left In Progress, became terminal, or is
 * absent from a *complete* assigned-task snapshot, close the open interval (without
 * deleting history) and clear active selection.
 * Exact transition time unknown → end at last confirmed previousLastSeenAt when provided.
 */
export async function reconcileStickyAttributionWithStatuses(db, {
  tasks = [],
  events = [],
  nowMs = Date.now(),
  observedAtIso = null,
  /** False when assigned-task fetch had project errors — do not treat absence as deletion. */
  snapshotComplete = true,
} = {}) {
  // Heal orphan open intervals left after state clears (e.g. Phase-3 migration).
  await healOrphanOpenAttributionIntervals(db, { nowMs });

  const state = await getAttributionState(db);
  if (!state.active || !state.pacaTaskId) {
    return { closed: false, reason: null, state };
  }

  // Local manual tasks are not Paca cards — never close them as missing/terminal from sync.
  if (isManualTaskId(state.pacaTaskId)) {
    return {
      closed: false,
      reason: 'manual_task_keep_sticky',
      state,
      note: 'Sticky manual task ignored by Paca status sync.',
    };
  }

  const task = (tasks || []).find((t) => t.pacaTaskId === state.pacaTaskId);
  const transition = (events || []).find(
    (e) => e.kind === 'transition' && e.pacaTaskId === state.pacaTaskId,
  );
  const missingEv = (events || []).find(
    (e) => e.kind === 'missing' && e.pacaTaskId === state.pacaTaskId,
  );

  // Absent from assigned list
  if (!task) {
    if (snapshotComplete === false) {
      return { closed: false, reason: 'incomplete_snapshot_keep_sticky', state };
    }

    const latest = await db.prepare(
      'SELECT last_seen_at, status_name FROM paca_task_latest_status WHERE paca_task_id = ?',
    ).get(state.pacaTaskId);
    const prevSeen = missingEv?.previousLastSeenAt || latest?.last_seen_at || null;
    const endMs = prevSeen && Number.isFinite(Date.parse(prevSeen))
      ? Date.parse(prevSeen)
      : (observedAtIso && Number.isFinite(Date.parse(observedAtIso))
        ? Date.parse(observedAtIso)
        : nowMs);
    const reason = 'missing_from_assigned_list';
    const statusLabel = latest?.status_name || state.statusLabel || null;

    await closeOpenInterval(db, reason, endMs);

    const { employeeId } = getLocalContext();
    const hasIneligibleCols = true;
    if (hasIneligibleCols) {
      await db.prepare(`
        UPDATE paca_attribution_state
        SET paca_task_id = NULL, active_interval_id = NULL, selected_at = NULL,
            status_label = ?, updated_at = ?,
            ineligible_reason = ?, ineligible_status = ?, ineligible_at = ?
        WHERE employee_id = ?
      `).run(
        statusLabel,
        nowIso(nowMs),
        reason,
        statusLabel,
        observedAtIso || nowIso(nowMs),
        employeeId,
      );
    } else {
      await db.prepare(`
        UPDATE paca_attribution_state
        SET paca_task_id = NULL, card_key = NULL, title = NULL, project_name = NULL,
            status_label = NULL, active_interval_id = NULL, selected_at = NULL, updated_at = ?
        WHERE employee_id = ?
      `).run(nowIso(nowMs), employeeId);
    }

    return {
      closed: true,
      reason,
      endedAt: nowIso(endMs),
      statusName: statusLabel,
      cardKey: state.cardKey,
      state: await getAttributionState(db),
      note: 'Sticky closed because card was absent from a complete assigned-task snapshot. Not marked Done. Historical rows preserved.',
    };
  }

  const status = {
    statusName: task.status || task.statusName || null,
    statusCategory: task.statusCategory || null,
  };
  const decision = shouldEndStickyAttribution(status);
  if (!decision.end) {
    // Still IP — refresh status label on state/interval
    {
      const { employeeId } = getLocalContext();
      await db.prepare(`
        UPDATE paca_attribution_state SET status_label = ?, updated_at = ? WHERE employee_id = ?
      `).run(status.statusName, nowIso(nowMs), employeeId);
    }
    return { closed: false, reason: null, state: await getAttributionState(db), eligibility: describeStickyEligibility(status) };
  }

  const prevSeen = transition?.previousLastSeenAt || null;
  const endMs = prevSeen && Number.isFinite(Date.parse(prevSeen))
    ? Date.parse(prevSeen)
    : (observedAtIso && Number.isFinite(Date.parse(observedAtIso))
      ? Date.parse(observedAtIso)
      : nowMs);

  await closeOpenInterval(db, decision.reason, endMs);

  const { employeeId } = getLocalContext();
  const hasIneligibleCols = true;
  if (hasIneligibleCols) {
    // Clear active selection; keep card identity for ineligible banner. Do not delete intervals.
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = NULL, active_interval_id = NULL, selected_at = NULL,
          status_label = ?, updated_at = ?,
          ineligible_reason = ?, ineligible_status = ?, ineligible_at = ?
      WHERE employee_id = ?
    `).run(
      status.statusName,
      nowIso(nowMs),
      decision.reason,
      status.statusName,
      observedAtIso || nowIso(nowMs),
      employeeId,
    );
  } else {
    await db.prepare(`
      UPDATE paca_attribution_state
      SET paca_task_id = NULL, card_key = NULL, title = NULL, project_name = NULL,
          status_label = NULL, active_interval_id = NULL, selected_at = NULL, updated_at = ?
      WHERE employee_id = ?
    `).run(nowIso(nowMs), employeeId);
  }

  return {
    closed: true,
    reason: decision.reason,
    endedAt: nowIso(endMs),
    statusName: status.statusName,
    cardKey: state.cardKey,
    state: await getAttributionState(db),
    note: 'Sticky interval closed. Historical rows preserved. Inter-poll gap may be review-required.',
  };
}

export async function listAttributionIntervals(db, pacaTaskId = null) {
  if (pacaTaskId) {
    return await db.prepare(`
      SELECT * FROM paca_attribution_intervals WHERE paca_task_id = ? ORDER BY started_at ASC
    `).all(pacaTaskId);
  }
  return await db.prepare('SELECT * FROM paca_attribution_intervals ORDER BY started_at ASC').all();
}

function windowsFromIntervals(rows, nowMs) {
  const windows = [];
  for (const row of rows) {
    const a0 = Date.parse(row.started_at);
    const a1 = row.ended_at ? Date.parse(row.ended_at) : nowMs;
    if (Number.isFinite(a0) && Number.isFinite(a1) && a1 > a0) windows.push([a0, a1]);
  }
  return windows;
}

function mergeWindows(windows) {
  const sorted = [...windows].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const w of sorted) {
    if (!merged.length || w[0] > merged[merged.length - 1][1]) merged.push([...w]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], w[1]);
  }
  return merged;
}

function invertWindows(covered, fromMs, toMs) {
  if (fromMs == null || toMs == null || toMs <= fromMs) return [];
  const gaps = [];
  let cursor = fromMs;
  for (const [a, b] of covered) {
    if (a > cursor) gaps.push([cursor, Math.min(a, toMs)]);
    cursor = Math.max(cursor, b);
    if (cursor >= toMs) break;
  }
  if (cursor < toMs) gaps.push([cursor, toMs]);
  return gaps.filter(([a, b]) => b > a);
}

async function loadSessionsInRange(db, minIso, maxIso) {
  const apps = await db.prepare(`
    SELECT * FROM app_sessions
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at ASC LIMIT 8000
  `).all(maxIso, minIso);
  const tabs = await db.prepare(`
    SELECT * FROM tab_sessions
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at ASC LIMIT 8000
  `).all(maxIso, minIso);
  return { apps, tabs };
}

/**
 * Idle windows overlapping [minIso, maxIso].
 * Uses the same idleWindowsFromRows helper as Overview (stale open orphans ignored).
 */
async function loadIdleWindows(db, minIso, maxIso, nowMs) {
  const rows = await db.prepare(`
    SELECT started_at, ended_at FROM idle_periods
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    ORDER BY started_at ASC LIMIT 8000
  `).all(maxIso, minIso);
  const fromMs = Date.parse(minIso);
  const toMs = Date.parse(maxIso);
  let macLastEventAtMs = null;
  let checkInLastAtMs = null;
  try {
    const { deviceId } = getLocalContext();
    const status = await db.prepare(
      'SELECT last_mac_event_at FROM tracker_status WHERE device_id = ?',
    ).get(deviceId);
    const t = status?.last_mac_event_at ? Date.parse(status.last_mac_event_at) : NaN;
    if (Number.isFinite(t)) macLastEventAtMs = t;
    const device = await db.prepare(
      'SELECT last_check_in_at FROM devices WHERE id = ?',
    ).get(deviceId);
    const cin = device?.last_check_in_at ? Date.parse(device.last_check_in_at) : NaN;
    if (Number.isFinite(cin)) checkInLastAtMs = cin;
  } catch {
    macLastEventAtMs = null;
    checkInLastAtMs = null;
  }
  return idleWindowsFromRows(rows, nowMs, {
    fromMs: Number.isFinite(fromMs) ? fromMs : null,
    toMs: Number.isFinite(toMs) ? toMs : null,
    macLastEventAtMs,
    checkInLastAtMs,
  });
}

/**
 * Clip sessions to attribution windows, then remove idle gaps.
 * Each active piece becomes its own evidence item so phases never classify idle
 * wall-clock as Planning/Development/etc.
 */
function clipToWindows(sessions, windows, nowMs, mapFn, { excludeIntervals = [] } = {}) {
  const pieces = [];
  const items = [];
  for (const session of sessions) {
    for (const [w0, w1] of windows) {
      const { interval, incomplete } = clippedSessionSeconds(session, w0, w1, nowMs);
      if (!interval) continue;
      const activePieces = excludeIntervals.length
        ? subtractIntervals([interval], excludeIntervals)
        : [interval];
      for (const piece of activePieces) {
        const pieceSeconds = (piece[1] - piece[0]) / 1000;
        if (pieceSeconds <= 0) continue;
        pieces.push(piece);
        items.push(mapFn(session, pieceSeconds, incomplete, piece));
      }
    }
  }
  return { items, exclusiveSeconds: unionIntervalSeconds(pieces), pieces };
}

/** Human-readable durations for phase summary (e.g. 45 min, 2 hr, 1 hr 15 min). */
export function formatPhaseDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} sec`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0 && m > 0) return `${h} hr ${m} min`;
  if (h > 0) return `${h} hr`;
  return `${m} min`;
}

export const WORK_PHASE_KEYS = [...CLASSIFICATION_PHASE_KEYS];
export const WORK_PHASE_LABELS = { ...CLASSIFICATION_PHASE_LABELS };

/**
 * Map classifier category → work phase, or uncertain.
 * Low-confidence / app-open-only evidence stays Uncertain (never force a phase).
 */
export function mapCategoryToWorkPhase(category, { confidence = 'low', reliable = false } = {}) {
  return categoryToPhase(category, { confidence, reliable });
}

function tabsOverlappingInterval(tabItems, a0, a1) {
  return (tabItems || []).filter((t) => {
    const t0 = t.intervalStartMs ?? Date.parse(t.startedAt);
    const t1 = t.intervalEndMs ?? (t.endedAt ? Date.parse(t.endedAt) : a1);
    return Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 && t0 < a1 && t1 > a0;
  });
}

/** Resolve [startMs, endMs] for a clipped evidence item (supports older payloads). */
export function evidenceIntervalMs(item) {
  if (!item) return null;
  let a0 = item.intervalStartMs;
  let a1 = item.intervalEndMs;
  if (Number.isFinite(a0) && Number.isFinite(a1) && a1 > a0) return [a0, a1];
  a0 = Date.parse(item.startedAt);
  if (!Number.isFinite(a0)) return null;
  if (item.endedAt) {
    a1 = Date.parse(item.endedAt);
  } else if (Number.isFinite(item.seconds) && item.seconds > 0) {
    a1 = a0 + Number(item.seconds) * 1000;
  } else {
    return null;
  }
  if (!Number.isFinite(a1) || a1 <= a0) return null;
  return [a0, a1];
}

export async function aggregateWorkPhases(appItems = [], tabItems = [], { db = null, pacaTaskId = null } = {}) {
  const buckets = Object.fromEntries(
    [...WORK_PHASE_KEYS, 'uncertain'].map((k) => [k, []])
  );
  const allPieces = [];
  const segmentNotes = [];

  for (const item of appItems) {
    const bounds = evidenceIntervalMs(item);
    if (!bounds) continue;
    const [a0, a1] = bounds;
    allPieces.push([a0, a1]);

    const overlapTabs = tabsOverlappingInterval(tabItems, a0, a1).map((t) => ({
      domain: t.domain,
      title: t.title,
      url: t.url,
      started_at: t.startedAt,
      ended_at: t.endedAt,
      engagement_score: t.engagementScore ?? 1,
    }));
    const aiEvidence = db
      ? await queryAiEvidenceForWindow(db, a0, a1, pacaTaskId ? { pacaTaskId } : {})
      : null;
    const classified = classifyWorkKind({
      appSessions: [{
        app_name: item.appName,
        bundle_identifier: item.bundleId,
        window_title: item.windowTitle,
        started_at: item.startedAt,
        ended_at: item.endedAt,
        project_hint: item.projectHint || null,
      }],
      tabEvidence: overlapTabs,
      events: [],
      notes: [],
      aiEvidence,
    });
    const confidence = classified.confidence || 'low';
    const reliable = confidence === 'medium' || confidence === 'high';
    // Prefer classifier phase (includes AI file-edit signals) over category remap alone
    let phaseKey = classified.phase
      || mapCategoryToWorkPhase(classified.category, { confidence, reliable });
    if (!WORK_PHASE_KEYS.includes(phaseKey) && phaseKey !== 'uncertain') {
      phaseKey = mapCategoryToWorkPhase(classified.category, { confidence, reliable });
    }
    buckets[phaseKey].push([a0, a1]);
    segmentNotes.push({
      appName: item.appName,
      phase: WORK_PHASE_LABELS[phaseKey],
      category: classified.category,
      confidence,
      reliable,
      seconds: (a1 - a0) / 1000,
    });
  }

  const rows = WORK_PHASE_KEYS.map((key) => {
    const seconds = unionIntervalSeconds(buckets[key]);
    return {
      key,
      label: WORK_PHASE_LABELS[key],
      seconds,
      durationLabel: formatPhaseDuration(seconds),
      factType: 'inferred',
      estimate: true,
    };
  });
  const uncertainSeconds = unionIntervalSeconds(buckets.uncertain);
  const uncertainRow = {
    key: 'uncertain',
    label: WORK_PHASE_LABELS.uncertain,
    seconds: uncertainSeconds,
    durationLabel: formatPhaseDuration(uncertainSeconds),
    factType: 'inferred',
    estimate: true,
  };
  const totalSeconds = unionIntervalSeconds(allPieces);
  const phaseSum = rows.reduce((s, r) => s + r.seconds, 0) + uncertainSeconds;

  return {
    rows,
    uncertain: uncertainRow,
    totalSeconds,
    totalLabel: formatPhaseDuration(totalSeconds),
    phaseSumSeconds: phaseSum,
    estimate: true,
    factType: 'inferred',
    note: 'Phase durations are estimates from classified app segments (with overlapping tabs as supporting evidence). An app being open is not enough to assign a phase. Low-confidence activity is listed under Uncertain. Total is exclusive measured app-focus time and is authoritative; phase rows may not sum to Total when segments overlap across phases.',
    empty: allPieces.length === 0,
    segmentCount: segmentNotes.length,
  };
}

/**
 * Always return a displayable summary. If measured activity exists but no segments
 * classified into a confident phase, phases stay at 0 and Uncertain/Total carry the time.
 */
export function ensureWorkPhaseSummary(summary, { measuredSeconds = 0 } = {}) {
  const base = summary && typeof summary === 'object'
    ? summary
    : { rows: [], uncertain: null, totalSeconds: 0, note: null };
  const rows = WORK_PHASE_KEYS.map((key) => {
    const existing = (base.rows || []).find((r) => r.key === key);
    return existing || {
      key,
      label: WORK_PHASE_LABELS[key],
      seconds: 0,
      durationLabel: formatPhaseDuration(0),
      factType: 'inferred',
      estimate: true,
    };
  });
  let uncertain = base.uncertain || {
    key: 'uncertain',
    label: WORK_PHASE_LABELS.uncertain,
    seconds: 0,
    durationLabel: formatPhaseDuration(0),
    factType: 'inferred',
    estimate: true,
  };
  let totalSeconds = Number(base.totalSeconds) || 0;
  const measured = Math.max(0, Number(measuredSeconds) || 0);
  if (measured > 0 && totalSeconds <= 0) {
    totalSeconds = measured;
    uncertain = {
      ...uncertain,
      seconds: measured,
      durationLabel: formatPhaseDuration(measured),
    };
  } else if (measured > 0 && totalSeconds > 0 && uncertain.seconds <= 0) {
    const phaseOnly = rows.reduce((s, r) => s + (r.seconds || 0), 0);
    if (phaseOnly <= 0) {
      uncertain = {
        ...uncertain,
        seconds: totalSeconds,
        durationLabel: formatPhaseDuration(totalSeconds),
      };
    }
  }
  return {
    ...base,
    rows,
    uncertain,
    totalSeconds,
    totalLabel: formatPhaseDuration(totalSeconds),
    empty: measured <= 0 && totalSeconds <= 0,
    estimate: true,
    note: base.note
      || 'Phase durations are estimates. Uncertain holds activity without reliable phase evidence. Total is exclusive measured app-focus time.',
  };
}

async function buildPhaseBreakdown(appItems, tabItems, { db = null, pacaTaskId = null } = {}) {
  const summary = await aggregateWorkPhases(appItems, tabItems, { db, pacaTaskId });
  if (summary.empty) {
    return {
      reliable: false,
      confidence: 'uncertain',
      factType: 'observed',
      note: 'No app/tab evidence inside selection windows yet.',
      phases: [],
      workPhaseSummary: summary,
      signals: [],
    };
  }
  const dominant = [...summary.rows, summary.uncertain]
    .filter((r) => r.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds)[0];
  return {
    reliable: dominant && dominant.key !== 'uncertain',
    confidence: dominant?.key === 'uncertain' ? 'uncertain' : 'medium',
    factType: 'inferred',
    category: dominant?.key || 'uncertain',
    phase: dominant?.label || 'Uncertain',
    note: summary.note,
    phases: [...summary.rows, summary.uncertain].filter((r) => r.seconds > 0).map((r) => ({
      phase: r.label,
      category: r.key,
      confidence: r.key === 'uncertain' ? 'uncertain' : 'inferred',
      factType: 'inferred',
      label: r.label,
      seconds: r.seconds,
      durationLabel: r.durationLabel,
      estimate: true,
    })),
    workPhaseSummary: summary,
    signals: [],
  };
}

function toolsUsed(appItems, tabItems) {
  const apps = [...new Set(appItems.map((a) => a.appName).filter(Boolean))];
  const domains = [...new Set(
    tabItems.map((t) => websiteDisplayName(t.domain || t.url)).filter(Boolean),
  )];
  return { apps: apps.slice(0, 20), domains: domains.slice(0, 20) };
}

/**
 * Report for one Paca task: measured app time in sticky windows + inferred phases.
 */
export async function getPacaTaskAttributionReport(db, pacaTaskId, { nowMs = Date.now() } = {}) {
  const intervals = await listAttributionIntervals(db, pacaTaskId);
  if (!intervals.length) {
    return {
      pacaTaskId,
      measuredSeconds: 0,
      measuredLabel: formatDuration(0),
      measuredNote: 'Measured time is exclusive app focus overlapping sticky selection windows for this Paca task.',
      selectionSeconds: 0,
      selectionLabel: formatDuration(0),
      tools: { apps: [], domains: [] },
      phaseBreakdown: {
        reliable: false,
        confidence: 'uncertain',
        note: 'Select this task as active, then work — activity during selection will appear here.',
        phases: [],
        workPhaseSummary: await aggregateWorkPhases([], []),
      },
      workPhaseSummary: ensureWorkPhaseSummary(await aggregateWorkPhases([], []), { measuredSeconds: 0 }),
      evidence: { apps: [], tabs: [] },
      intervals: [],
      attribution: 'none',
    };
  }
  const windows = windowsFromIntervals(intervals, nowMs);
  const selectionSeconds = unionIntervalSeconds(windows);
  const minIso = new Date(Math.min(...windows.map((w) => w[0]))).toISOString();
  const maxIso = new Date(Math.max(...windows.map((w) => w[1]))).toISOString();
  const { apps, tabs } = await loadSessionsInRange(db, minIso, maxIso);
  const idleWindows = await loadIdleWindows(db, minIso, maxIso, nowMs);
  const appEv = clipToWindows(apps, windows, nowMs, (s, seconds, incomplete, interval) => ({
    id: s.id,
    appName: s.app_name,
    bundleId: s.bundle_identifier,
    windowTitle: s.window_title || null,
    projectHint: s.project_hint || null,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    seconds,
    incomplete: !!incomplete,
    confidence: incomplete ? 'uncertain' : 'measured',
    intervalStartMs: interval[0],
    intervalEndMs: interval[1],
  }), { excludeIntervals: idleWindows });
  const tabEv = clipToWindows(tabs, windows, nowMs, (s, seconds, incomplete, interval) => ({
    id: s.id,
    domain: s.domain,
    title: s.title,
    url: s.url,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    seconds,
    incomplete: !!incomplete,
    engagementScore: s.engagement_score,
    confidence: 'inferred',
    intervalStartMs: interval[0],
    intervalEndMs: interval[1],
  }), { excludeIntervals: idleWindows });
  const meta = intervals[intervals.length - 1];
  const phaseBreakdown = await buildPhaseBreakdown(appEv.items, tabEv.items, { db, pacaTaskId });
  const workPhaseSummary = ensureWorkPhaseSummary(phaseBreakdown.workPhaseSummary, {
    measuredSeconds: appEv.exclusiveSeconds,
  });
  phaseBreakdown.workPhaseSummary = workPhaseSummary;
  return {
    pacaTaskId,
    cardKey: meta.card_key,
    title: meta.title,
    projectName: meta.project_name,
    statusLabel: meta.status_label,
    measuredSeconds: appEv.exclusiveSeconds,
    measuredLabel: formatDuration(appEv.exclusiveSeconds),
    measuredNote: 'Measured = exclusive frontmost app focus overlapping sticky selection windows, with detected idle periods removed. Idle is not counted as active work and is not classified into a work phase.',
    selectionSeconds,
    selectionLabel: formatDuration(selectionSeconds),
    selectionNote: 'Selection clock = how long this task was sticky-active (may include idle). Not added on top of measured.',
    tools: toolsUsed(appEv.items, tabEv.items),
    phaseBreakdown,
    workPhaseSummary,
    evidence: {
      apps: appEv.items.slice(0, 40),
      tabs: tabEv.items.slice(0, 40),
    },
    intervals: intervals.map((r) => ({
      id: r.id,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      closedReason: r.closed_reason,
      open: !r.ended_at,
    })),
    attribution: 'sticky_selection',
    source: 'paca',
    readOnlyPaca: true,
  };
}

export async function getUnassignedAttributionReport(db, { nowMs = Date.now(), fromMs = null, toMs = null } = {}) {
  const end = toMs ?? nowMs;
  const start = fromMs ?? (end - 24 * 3600 * 1000);
  const covered = mergeWindows(windowsFromIntervals(await listAttributionIntervals(db), nowMs));
  const gaps = invertWindows(covered, start, end);
  if (!gaps.length) {
    return {
      measuredSeconds: 0,
      measuredLabel: formatDuration(0),
      note: 'No unassigned window in this range (all time was under a sticky Paca selection, or no activity).',
      tools: { apps: [], domains: [] },
      evidence: { apps: [], tabs: [] },
      phaseBreakdown: { reliable: false, confidence: 'uncertain', phases: [], note: 'Nothing unassigned.' },
    };
  }
  const minIso = new Date(Math.min(...gaps.map((g) => g[0]))).toISOString();
  const maxIso = new Date(Math.max(...gaps.map((g) => g[1]))).toISOString();
  const { apps, tabs } = await loadSessionsInRange(db, minIso, maxIso);
  const idleWindows = await loadIdleWindows(db, minIso, maxIso, nowMs);
  const appEv = clipToWindows(apps, gaps, nowMs, (s, seconds, incomplete, interval) => ({
    id: s.id,
    appName: s.app_name,
    bundleId: s.bundle_identifier,
    windowTitle: s.window_title || null,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    seconds,
    incomplete: !!incomplete,
    confidence: 'inferred',
    intervalStartMs: interval[0],
    intervalEndMs: interval[1],
  }), { excludeIntervals: idleWindows });
  const tabEv = clipToWindows(tabs, gaps, nowMs, (s, seconds, incomplete, interval) => ({
    id: s.id,
    domain: s.domain,
    title: s.title,
    url: s.url,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    seconds,
    incomplete: !!incomplete,
    confidence: 'inferred',
    intervalStartMs: interval[0],
    intervalEndMs: interval[1],
  }), { excludeIntervals: idleWindows });
  const phaseBreakdown = await buildPhaseBreakdown(appEv.items, tabEv.items, { db });
  return {
    measuredSeconds: appEv.exclusiveSeconds,
    measuredLabel: formatDuration(appEv.exclusiveSeconds),
    note: 'Unassigned = app focus outside any sticky Paca selection (idle periods excluded). Not silently linked to a task.',
    confidence: 'inferred',
    tools: toolsUsed(appEv.items, tabEv.items),
    evidence: { apps: appEv.items.slice(0, 40), tabs: tabEv.items.slice(0, 40) },
    phaseBreakdown,
    workPhaseSummary: phaseBreakdown.workPhaseSummary,
  };
}

/**
 * Suggest Paca cards from cardKey tokens and local lexicon (titles/URLs/paths).
 * Suggestions only — never auto-selects. knownTasks: [{ cardKey, pacaTaskId, title }]
 */
export async function suggestPacaTasksFromEvidence(db, knownTasks = [], { nowMs = Date.now(), lookbackMs = 2 * 3600 * 1000 } = {}) {
  const keys = (knownTasks || [])
    .map((t) => ({
      cardKey: String(t.cardKey || t.card_key || '').trim(),
      pacaTaskId: t.pacaTaskId || t.paca_task_id || t.id,
      title: t.title || null,
      projectName: t.projectName || t.project_name || null,
    }))
    .filter((t) => t.cardKey && t.pacaTaskId);
  if (!keys.length) return { suggestions: [], note: 'No known Paca task keys to match.' };

  const fromIso = new Date(nowMs - lookbackMs).toISOString();
  const toIso = nowIso(nowMs);
  const apps = await db.prepare(`
    SELECT window_title, app_name, project_hint, started_at FROM app_sessions
    WHERE started_at >= ? AND started_at <= ?
    ORDER BY started_at DESC LIMIT 200
  `).all(fromIso, toIso);
  const tabs = await db.prepare(`
    SELECT title, url, domain, started_at FROM tab_sessions
    WHERE started_at >= ? AND started_at <= ?
    ORDER BY started_at DESC LIMIT 200
  `).all(fromIso, toIso);

  const hits = new Map();
  function consider(card, evidenceType, snippet, at) {
    const prev = hits.get(card.cardKey);
    if (!prev) {
      hits.set(card.cardKey, {
        cardKey: card.cardKey,
        pacaTaskId: card.pacaTaskId,
        title: card.title,
        evidenceType,
        snippet: String(snippet || '').slice(0, 120),
        seenAt: at,
        confidence: 'inferred',
        factType: 'observed',
        note: 'Matched card key or local lexicon in title/URL — suggestion only, not auto-selected.',
      });
    }
  }

  for (const card of keys) {
    // Match KEY as a token (e.g. IP-16), case-insensitive
    const re = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(card.cardKey)}([^A-Za-z0-9]|$)`, 'i');
    for (const a of apps) {
      if (a.window_title && re.test(a.window_title)) {
        consider(card, 'window_title', a.window_title, a.started_at);
      }
    }
    for (const t of tabs) {
      const blob = `${t.title || ''} ${t.url || ''} ${t.domain || ''}`;
      if (re.test(blob)) {
        consider(card, 'tab_url_or_title', blob.trim(), t.started_at);
      }
    }
  }

  // Lexicon suggestions (content keywords) — still suggestion-only
  try {
    const { scoreCardsFromEvidence, loadCardEvidenceLexicon } = await import('./cardEvidenceAttribution.js');
    const scored = scoreCardsFromEvidence(keys, { tabs, apps, aiSessions: [] }, loadCardEvidenceLexicon());
    for (const s of scored.scores) {
      if (s.score < 2 || hits.has(s.cardKey)) continue;
      const top = (s.matched || [])[0];
      consider(
        { cardKey: s.cardKey, pacaTaskId: s.pacaTaskId, title: s.title },
        top?.tier === 'strong' ? 'lexicon_strong' : 'lexicon',
        top?.term || s.cardKey,
        toIso,
      );
    }
  } catch {
    // Lexicon optional for older deploys
  }

  return {
    suggestions: [...hits.values()],
    note: hits.size
      ? 'Suggestions come from task IDs and local lexicon matches in titles/URLs. Not auto-selected.'
      : 'No task IDs or lexicon matches found in recent window titles or tab URLs.',
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
