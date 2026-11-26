/**
 * Read-only Paca task preview — assigned-to-me across accessible projects.
 * Does not write to Paca. Optional local DB merges manual story-point overrides.
 */
import { pacaGet, getPacaConfig, redactSecrets, PacaApiError } from './pacaClient.js';
import { attachStoryPointsToCard } from './pacaStoryPoints.js';
import { listManualStoryPoints } from './pacaCardOverrides.js';
import {
  normalizePacaTaskCard,
  collectAssignedPacaTasks,
} from '../../../extension/lib/pacaAssignedCollect.js';

export { normalizePacaTaskCard };

/**
 * Last successfully synced assigned cards from local PostgreSQL.
 * Used when live Paca fetch fails so Work Cards do not go blank.
 */
export async function listLocalCachedPacaTasks(db, {
  includeMissing = false,
  /** When non-missing rows are empty, fall back to missing rows as stale cache. */
  fallbackToMissing = true,
} = {}) {
  if (!db) return [];
  const mapRow = (row) => ({
    pacaTaskId: row.paca_task_id,
    cardKey: row.card_key || row.paca_task_id,
    title: row.title || '(untitled)',
    status: row.status_name || 'unknown',
    statusId: row.status_id || null,
    statusCategory: row.status_category || null,
    projectId: row.project_id || null,
    projectName: row.project_name || null,
    source: 'paca_cache',
    stale: true,
    lastSeenAt: row.last_seen_at || null,
    missingSince: row.missing_since || null,
    assignee: null,
    assigneeIds: [],
  });
  try {
    if (includeMissing) {
      const rows = await db.prepare(`
        SELECT * FROM paca_task_latest_status
        ORDER BY lower(card_key) ASC
      `).all();
      return rows.map(mapRow);
    }
    const live = await db.prepare(`
      SELECT * FROM paca_task_latest_status
      WHERE missing_since IS NULL
      ORDER BY lower(card_key) ASC
    `).all();
    if (live.length || !fallbackToMissing) return live.map(mapRow);
    // After an empty-snapshot wipe, prefer stale missing rows over a blank UI.
    const missing = await db.prepare(`
      SELECT * FROM paca_task_latest_status
      WHERE missing_since IS NOT NULL
      ORDER BY last_seen_at DESC NULLS LAST, lower(card_key) ASC
    `).all();
    return missing.map(mapRow);
  } catch {
    return [];
  }
}

/**
 * Live preview of tasks assigned to the authenticated Paca user (API-key transport).
 */
export async function fetchMyAssignedPacaTasks({
  fetchImpl = globalThis.fetch,
  db = null,
} = {}) {
  const cfg = getPacaConfig();
  if (!cfg.configured) {
    throw new PacaApiError('Paca is not configured', { errorCode: 'NOT_CONFIGURED' });
  }

  const getJson = (path, query) => pacaGet(path, { query, fetchImpl });
  let collected;
  try {
    collected = await collectAssignedPacaTasks({ getJson });
  } catch (err) {
    throw new PacaApiError(err.message || 'paca_request_failed', {
      status: err.status || 0,
      errorCode: err.errorCode || 'paca_error',
    });
  }

  const manualByTaskId = db ? await listManualStoryPoints(db) : new Map();
  const cards = collected.tasks.map((base) => {
    const rawTask = base.__rawTask || { id: base.pacaTaskId };
    const { __rawTask: _drop, ...safe } = base;
    const override = manualByTaskId.get(safe.pacaTaskId);
    return attachStoryPointsToCard(safe, {
      rawTask,
      manualStoryPoints: override?.manualStoryPoints ?? null,
    });
  });

  const needsAttentionCount = cards.filter((c) => c.needsAttention).length;
  const allocatableCount = cards.filter((c) => c.allocatable).length;

  return {
    source: 'paca',
    readOnly: true,
    persisted: false,
    storyPointsNote:
      'Story points come from Paca only when a genuine story_points field is present. '
      + 'Otherwise enter manual story points locally. Missing/invalid values are Needs attention and are not allocatable.',
    user: { hasId: true, username: collected.user?.username || null },
    projectCount: collected.projectCount,
    taskCount: cards.length,
    allocatableCount,
    needsAttentionCount,
    tasks: cards,
    errors: (collected.errors || []).map((e) => ({
      ...e,
      error: redactSecrets(e.error || ''),
    })),
  };
}
