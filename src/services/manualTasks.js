/**
 * Local manual tasks (verbal / non-PACA work).
 * Sticky attribution reuses paca_attribution_* tables with MANUAL-### ids.
 * Never sent to Paca. Status sync must not treat these as missing Paca cards.
 */

import crypto from 'node:crypto';
import {
  clearPacaTask,
  getAttributionState,
} from './pacaAttribution.js';
import { getLocalContext } from '../db/pg/database.js';

const MANUAL_ID_RE = /^MANUAL-(\d+)$/i;

export function isManualTaskId(id) {
  return MANUAL_ID_RE.test(String(id || ''));
}

/** Soft-removed statuses — not selectable for new tracking. */
export function isManualTaskInactive(status) {
  const s = String(status || '');
  return s === 'archived' || s === 'deleted';
}

export function manualTaskDisplayStatus(task) {
  if (!task) return 'Manual';
  if (task.status === 'deleted') return 'Manual (deleted)';
  if (task.status === 'archived') return 'Manual (archived)';
  return 'Manual';
}

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function mapTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    pacaTaskId: row.id, // sticky attribution key (local only — not a Paca id)
    cardKey: row.id,
    title: row.title,
    description: row.description || null,
    status: row.status,
    source: 'manual',
    isManual: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at || null,
  };
}

export async function getManualTask(db, id) {
  if (!id) return null;
  try {
    return mapTask(await db.prepare('SELECT * FROM manual_tasks WHERE id = ?').get(String(id)));
  } catch {
    return null;
  }
}

export async function listManualTasks(db, { includeArchived = false } = {}) {
  try {
    const rows = includeArchived
      ? await db.prepare('SELECT * FROM manual_tasks ORDER BY created_at ASC').all()
      : await db.prepare(`
          SELECT * FROM manual_tasks
          WHERE status = 'open'
          ORDER BY created_at ASC
        `).all();
    return rows.map(mapTask);
  } catch {
    return [];
  }
}

/** Next unused MANUAL-NNN id (zero-padded to at least 3 digits). */
export async function nextManualTaskId(db) {
  let max = 0;
  try {
    const rows = await db.prepare('SELECT id FROM manual_tasks').all();
    for (const r of rows) {
      const m = String(r.id || '').match(MANUAL_ID_RE);
      if (m) max = Math.max(max, Number(m[1]) || 0);
    }
  } catch {
    /* table may be missing mid-migration */
  }
  const n = max + 1;
  return `MANUAL-${String(n).padStart(3, '0')}`;
}

/**
 * Create a local manual task. Never writes to Paca.
 */
export async function createManualTask(db, body = {}, { nowMs = Date.now() } = {}) {
  const title = String(body.title || '').trim();
  if (!title) {
    const err = new Error('title_required');
    err.code = 'title_required';
    throw err;
  }
  const description = body.description != null
    ? String(body.description).trim().slice(0, 4000) || null
    : null;

  let id = body.id ? String(body.id).trim().toUpperCase() : await nextManualTaskId(db);
  if (!MANUAL_ID_RE.test(id)) {
    const err = new Error('invalid_manual_task_id');
    err.code = 'invalid_manual_task_id';
    throw err;
  }
  // Normalize padding: MANUAL-1 → MANUAL-001 when numeric part < 1000
  const num = Number(id.match(MANUAL_ID_RE)[1]);
  id = `MANUAL-${String(num).padStart(3, '0')}`;

  if (await getManualTask(db, id)) {
    const err = new Error(`Manual task ${id} already exists`);
    err.code = 'duplicate_manual_task_id';
    throw err;
  }

  const ts = nowIso(nowMs);
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO manual_tasks (id, employee_id, title, description, status, created_at, updated_at, archived_at)
    VALUES (?, ?, ?, ?, 'open', ?, ?, NULL)
  `).run(id, employeeId, title, description, ts, ts);

  return await getManualTask(db, id);
}

/**
 * Activate sticky attribution for a manual task (closes any prior sticky safely).
 * Bypasses Paca In Progress rules via a local select path.
 */
export async function activateManualTask(db, taskId, { nowMs = Date.now() } = {}) {
  const task = await getManualTask(db, taskId);
  if (!task) {
    const err = new Error('manual_task_not_found');
    err.code = 'manual_task_not_found';
    throw err;
  }
  if (isManualTaskInactive(task.status)) {
    const err = new Error(`Cannot activate a ${task.status} manual task`);
    err.code = task.status === 'deleted' ? 'manual_task_deleted' : 'manual_task_archived';
    throw err;
  }

  const attr = await getAttributionState(db);
  if (attr.active && attr.pacaTaskId === task.id) {
    return {
      ok: true,
      localOnly: true,
      sentToPaca: false,
      state: attr,
      task,
      note: 'Manual task already sticky-active.',
    };
  }

  // Close any prior sticky (Paca or manual) without deleting history.
  await clearPacaTask(db, { nowMs });

  const intervalId = crypto.randomUUID();
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO paca_attribution_intervals
      (id, employee_id, paca_task_id, card_key, title, project_name, status_label, started_at, ended_at, closed_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `).run(
    intervalId,
    employeeId,
    task.id,
    task.cardKey,
    task.title,
    null,
    'Manual',
    nowIso(nowMs),
  );

  await db.prepare(`
    UPDATE paca_attribution_state
    SET paca_task_id = ?, card_key = ?, title = ?, project_name = NULL, status_label = ?,
        active_interval_id = ?, selected_at = ?, updated_at = ?,
        ineligible_reason = NULL, ineligible_status = NULL, ineligible_at = NULL
    WHERE employee_id = ?
  `).run(
    task.id,
    task.cardKey,
    task.title,
    'Manual',
    intervalId,
    nowIso(nowMs),
    nowIso(nowMs),
    employeeId,
  )

  return {
    ok: true,
    localOnly: true,
    sentToPaca: false,
    state: await getAttributionState(db),
    task,
    note: 'Manual task is now sticky-active. Eligible activity attributes locally. Nothing was sent to Paca.',
  };
}

/**
 * Soft-close a manual task (archive or delete): stop future attribution,
 * keep the DB row and all historical intervals / measured evidence.
 */
async function softCloseManualTask(db, taskId, { nowMs = Date.now(), status = 'archived' } = {}) {
  if (status !== 'archived' && status !== 'deleted') {
    const err = new Error('invalid_manual_close_status');
    err.code = 'invalid_manual_close_status';
    throw err;
  }
  const task = await getManualTask(db, taskId);
  if (!task) {
    const err = new Error('manual_task_not_found');
    err.code = 'manual_task_not_found';
    throw err;
  }
  if (task.status === status) {
    return {
      ok: true,
      task,
      state: await getAttributionState(db),
      alreadyClosed: true,
      status,
    };
  }

  const state = await getAttributionState(db);
  if (state.active && state.pacaTaskId === task.id) {
    await clearPacaTask(db, { nowMs });
  }

  const ts = nowIso(nowMs);
  await db.prepare(`
    UPDATE manual_tasks
    SET status = ?, archived_at = ?, updated_at = ?
    WHERE id = ?
  `).run(status, ts, ts, task.id);

  const verb = status === 'deleted' ? 'deleted' : 'archived';
  return {
    ok: true,
    localOnly: true,
    sentToPaca: false,
    status,
    task: await getManualTask(db, task.id),
    state: await getAttributionState(db),
    note: `Manual task ${verb}. Historical attribution intervals and measured activity preserved. Nothing was sent to Paca.`,
  };
}

/** Archive a manual task: stop future attribution, keep historical intervals. */
export async function archiveManualTask(db, taskId, { nowMs = Date.now() } = {}) {
  return await softCloseManualTask(db, taskId, { nowMs, status: 'archived' });
}

/**
 * Soft-delete a manual task (UI Delete). Does not erase intervals, sessions,
 * or submitted weekly reports. Row kept with status=deleted.
 */
export async function deleteManualTask(db, taskId, { nowMs = Date.now() } = {}) {
  return await softCloseManualTask(db, taskId, { nowMs, status: 'deleted' });
}

/**
 * Manual tasks shown in the normal Weekly Time Report UI:
 * open tasks only. Deleted tasks never appear as rows (history stays in DB).
 * Archived-with-history can still surface for continuity unless deleted.
 */
export async function listManualTasksForWeek(db, { fromMs, toMs, nowMs = Date.now() } = {}) {
  const open = await listManualTasks(db, { includeArchived: false });
  const byId = new Map(open.map((t) => [t.id, t]));

  try {
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const rows = await db.prepare(`
      SELECT DISTINCT paca_task_id FROM paca_attribution_intervals
      WHERE paca_task_id LIKE 'MANUAL-%'
        AND started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
    `).all(toIso, fromIso);
    for (const r of rows) {
      const id = r.paca_task_id;
      if (!id || byId.has(id)) continue;
      const t = await getManualTask(db, id);
      // Never reintroduce soft-deleted tasks into the normal card list.
      if (t && t.status !== 'deleted') byId.set(id, t);
    }
  } catch {
    /* ignore */
  }

  try {
    const st = await getAttributionState(db);
    if (st.active && isManualTaskId(st.pacaTaskId) && !byId.has(st.pacaTaskId)) {
      const t = await getManualTask(db, st.pacaTaskId);
      if (t && t.status !== 'deleted') byId.set(t.id, t);
    }
  } catch {
    /* ignore */
  }

  void nowMs;
  return [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** True when this weekly card id is a soft-deleted local manual task. */
export async function isDeletedManualCard(db, pacaTaskId) {
  if (!isManualTaskId(pacaTaskId)) return false;
  const t = await getManualTask(db, pacaTaskId);
  return !!(t && t.status === 'deleted');
}

/**
 * Strip soft-deleted manuals from weekly card arrays (UI must not show them).
 * Does not delete intervals, sessions, or submitted snapshots in SQLite.
 */
export async function stripDeletedManualCardsFromReport(report, db) {
  if (!report || !db) return report;
  async function filterKeep(list) {
    const out = [];
    for (const c of list || []) {
      if (!(await isDeletedManualCard(db, c?.pacaTaskId))) out.push(c);
    }
    return out;
  }
  const editableCards = await filterKeep(report.editableCards);
  const cards = await filterKeep(report.cards);
  const needsAttention = await filterKeep(report.needsAttention);
  // allocation.cards / needsAttention can re-surface deleted manuals in UI banners
  // or when needsAttention-only rows are promoted into the card list.
  let allocation = report.allocation;
  if (allocation) {
    allocation = {
      ...allocation,
      cards: await filterKeep(allocation.cards),
      needsAttention: await filterKeep(allocation.needsAttention),
      excludedContext: await filterKeep(allocation.excludedContext),
    };
  }
  return { ...report, editableCards, cards, needsAttention, allocation };
}

/**
 * Merge open manual tasks into weekly editableCards/cards (zero hours until attributed).
 * Soft-deleted manuals are excluded from all visible card lists.
 */
export async function mergeManualTasksIntoWeeklyReport(report, { db = null } = {}) {
  if (!report || !db) return report;

  // First drop any deleted manuals already present from measured attribution / drafts.
  let base = await stripDeletedManualCardsFromReport(report, db);

  const weekDays = base?.week?.days || [];
  const fromMs = base?.week?.fromMs;
  const toMs = base?.week?.toMs;
  const manuals = (await listManualTasksForWeek(db, { fromMs, toMs }))
    .filter((t) => t.status !== 'deleted');

  const editableCards = [...(base.editableCards || [])];
  const cards = [...(base.cards || [])];
  const byId = new Map(editableCards.map((c) => [c.pacaTaskId, c]));
  const attrState = await getAttributionState(db);

  const emptyCats = () => Object.fromEntries([
    'planning', 'development', 'debugging', 'testing',
    'documentation', 'research', 'miscellaneous',
  ].map((k) => [k, 0]));

  for (const task of manuals) {
    if (task.status === 'deleted') continue;
    const existing = byId.get(task.id);
    const isActive = !!(attrState.active && attrState.pacaTaskId === task.id);
    if (existing) {
      existing.isManual = true;
      existing.source = 'manual';
      existing.status = manualTaskDisplayStatus(task);
      existing.manualStatus = task.status;
      existing.needsAttention = false;
      existing.attentionLabel = null;
      existing.storyPoints = existing.storyPoints ?? null;
      existing.activeSticky = isActive;
      if (!existing.title) existing.title = task.title;
      continue;
    }

    const zeros = emptyCats();
    const dailyCategorySeconds = {};
    for (const d of weekDays) dailyCategorySeconds[d] = { ...zeros };

    const stub = {
      pacaTaskId: task.id,
      cardKey: task.cardKey,
      title: task.title,
      description: task.description,
      storyPoints: null,
      status: manualTaskDisplayStatus(task),
      manualStatus: task.status,
      source: 'manual',
      isManual: true,
      inProgress: task.status === 'open',
      reliableAttribution: false,
      needsAttention: false,
      attentionLabel: null,
      allocatable: false,
      visibleWithoutAttribution: true,
      activeSticky: isActive,
      allocatedCategorySeconds: { ...zeros },
      allocatedCategoryHours: { ...zeros },
      editedCategorySeconds: { ...zeros },
      editedCategoryHours: { ...zeros },
      editedTotalSeconds: 0,
      editedTotalHours: 0,
      dailyCategorySeconds,
    };
    editableCards.push(stub);
    byId.set(task.id, stub);

    if (!cards.some((c) => c.pacaTaskId === task.id)) {
      cards.push({
        pacaTaskId: task.id,
        cardKey: task.cardKey,
        title: task.title,
        storyPoints: null,
        inProgress: task.status === 'open',
        reliableAttribution: false,
        needsAttention: false,
        attentionLabel: null,
        allocatable: false,
        status: stub.status,
        source: 'manual',
        isManual: true,
        visibleWithoutAttribution: true,
        activeSticky: isActive,
        dailyCategorySeconds: { ...dailyCategorySeconds },
        attributedSeconds: 0,
      });
    }
  }

  // Annotate remaining measured manual cards (never deleted — those were stripped)
  for (const c of cards) {
    if (isManualTaskId(c.pacaTaskId)) {
      c.isManual = true;
      c.source = 'manual';
      c.needsAttention = false;
      c.attentionLabel = null;
      const t = await getManualTask(db, c.pacaTaskId);
      if (t) {
        c.status = manualTaskDisplayStatus(t);
        c.manualStatus = t.status;
      } else if (!c.status || !/manual/i.test(c.status)) {
        c.status = 'Manual';
      }
      c.activeSticky = !!(attrState.active && attrState.pacaTaskId === c.pacaTaskId);
    }
  }
  for (const c of editableCards) {
    if (isManualTaskId(c.pacaTaskId)) {
      c.isManual = true;
      c.source = 'manual';
      c.needsAttention = false;
      c.attentionLabel = null;
      const t = await getManualTask(db, c.pacaTaskId);
      if (t) {
        c.status = manualTaskDisplayStatus(t);
        c.manualStatus = t.status;
      }
      c.activeSticky = !!(attrState.active && attrState.pacaTaskId === c.pacaTaskId);
    }
  }

  // Final belt-and-suspenders strip (draft persistence / race)
  const cleaned = await stripDeletedManualCardsFromReport({
    ...base,
    editableCards,
    cards,
  }, db);

  return {
    ...cleaned,
    manualTasks: {
      count: manuals.filter((t) => t.status === 'open').length,
      note: 'Manual tasks are local-only sticky attribution targets. Soft-deleted manuals are omitted from the UI. Nothing is sent to Paca.',
    },
  };
}
