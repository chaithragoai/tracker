/**
 * Local overrides for Paca cards (Step A: manual story points).
 * Keyed by (employee_id, paca_task_id). Never writes to Paca.
 */
import { validateStoryPoints } from './pacaStoryPoints.js';
import { getLocalContext } from '../db/pg/database.js';

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

/**
 * @returns {Promise<Map<string, { manualStoryPoints: number|null, cardKey: string|null, title: string|null, updatedAt: string }>>}
 */
export async function listManualStoryPoints(db) {
  const map = new Map();
  let rows = [];
  try {
    rows = await db.prepare(`
      SELECT paca_task_id, card_key, title, manual_story_points, updated_at
      FROM paca_card_overrides
    `).all();
  } catch {
    return map;
  }
  for (const row of rows) {
    const checked = validateStoryPoints(row.manual_story_points);
    map.set(row.paca_task_id, {
      pacaTaskId: row.paca_task_id,
      cardKey: row.card_key || null,
      title: row.title || null,
      manualStoryPoints: checked.ok ? checked.value : null,
      updatedAt: row.updated_at,
    });
  }
  return map;
}

export async function getManualStoryPoints(db, pacaTaskId) {
  if (!pacaTaskId) return null;
  try {
    const { employeeId } = getLocalContext();
    const row = await db.prepare(`
      SELECT paca_task_id, card_key, title, manual_story_points, updated_at
      FROM paca_card_overrides
      WHERE employee_id = ? AND paca_task_id = ?
    `).get(employeeId, String(pacaTaskId));
    if (!row) return null;
    const checked = validateStoryPoints(row.manual_story_points);
    return {
      pacaTaskId: row.paca_task_id,
      cardKey: row.card_key || null,
      title: row.title || null,
      manualStoryPoints: checked.ok ? checked.value : null,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

/**
 * Upsert or clear manual story points for a Paca task.
 * Passing null/empty clears the override (card may fall back to Paca or needs attention).
 */
export async function setManualStoryPoints(db, {
  pacaTaskId,
  storyPoints,
  cardKey = null,
  title = null,
  nowMs = Date.now(),
} = {}) {
  if (!pacaTaskId || !String(pacaTaskId).trim()) {
    throw new Error('pacaTaskId is required');
  }
  const id = String(pacaTaskId).trim();
  const { employeeId } = getLocalContext();

  if (storyPoints == null || storyPoints === '') {
    await db.prepare(
      'DELETE FROM paca_card_overrides WHERE employee_id = ? AND paca_task_id = ?',
    ).run(employeeId, id);
    return { pacaTaskId: id, manualStoryPoints: null, cleared: true };
  }

  const checked = validateStoryPoints(storyPoints);
  if (!checked.ok) {
    const err = new Error(`Invalid story points: ${checked.reason || 'invalid'}`);
    err.code = 'invalid_story_points';
    err.reason = checked.reason;
    throw err;
  }

  const ts = nowIso(nowMs);
  await db.prepare(`
    INSERT INTO paca_card_overrides (
      employee_id, paca_task_id, card_key, title, manual_story_points, updated_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (employee_id, paca_task_id) DO UPDATE SET
      card_key = COALESCE(excluded.card_key, paca_card_overrides.card_key),
      title = COALESCE(excluded.title, paca_card_overrides.title),
      manual_story_points = excluded.manual_story_points,
      updated_at = excluded.updated_at
  `).run(
    employeeId,
    id,
    cardKey ? String(cardKey).slice(0, 128) : null,
    title ? String(title).slice(0, 512) : null,
    checked.value,
    ts,
    ts,
  );

  return {
    pacaTaskId: id,
    cardKey: cardKey || null,
    title: title || null,
    manualStoryPoints: checked.value,
    cleared: false,
    updatedAt: ts,
  };
}
