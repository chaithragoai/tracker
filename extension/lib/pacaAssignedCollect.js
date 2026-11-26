/**
 * Shared assigned-task collection (read-only).
 * Transport is injected via getJson(path, query?) → unwrapped Paca data.
 * Used by the server (API key) and the Chrome extension (session cookies).
 */

function membersFromPayload(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  if (data && Array.isArray(data.members)) return data.members;
  return [];
}

function statusesFromPayload(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

function displayKey(project, task) {
  const prefix = project?.task_id_prefix || project?.taskIdPrefix || '';
  const num = task?.task_number ?? task?.taskNumber;
  if (prefix && num != null) return `${prefix}-${num}`;
  if (num != null) return String(num);
  return task?.id || 'unknown';
}

/** Normalize one raw Paca task into a Tracker card (stable id = task.id). */
export function normalizePacaTaskCard(project, task, statusMap = new Map()) {
  const info = statusMap.get(task.status_id);
  const statusName = (info && typeof info === 'object' ? info.name : info) || null;
  const statusCategory = (info && typeof info === 'object' ? info.category : null) || null;
  return {
    pacaTaskId: task.id,
    cardKey: displayKey(project, task),
    title: task.title || '(untitled)',
    status: statusName || task.status_id || 'unknown',
    statusId: task.status_id || null,
    statusCategory,
    taskNumber: task.task_number ?? null,
    projectId: project.id,
    projectName: project.name || null,
    projectPrefix: project.task_id_prefix || null,
    assignee: null,
    assigneeIds: Array.isArray(task.assignee_ids) ? task.assignee_ids : [],
    source: 'paca',
    updatedAt: task.updated_at || null,
  };
}

async function listAllProjects(getJson) {
  const projects = [];
  let page = 1;
  for (;;) {
    const data = await getJson('/api/v1/projects', { page, page_size: 100 });
    const items = Array.isArray(data) ? data : (data?.items || []);
    projects.push(...items);
    const total = data?.total;
    if (!items.length || (total != null && projects.length >= total)) break;
    page += 1;
    if (page > 50) break;
  }
  return projects;
}

async function findMyMemberId(projectId, userId, getJson) {
  const data = await getJson(`/api/v1/projects/${projectId}/members`);
  const members = membersFromPayload(data);
  const mine = members.find((m) => m && (m.user_id === userId || m.id === userId));
  return mine
    ? {
        memberId: mine.id,
        displayName: mine.full_name || mine.username || null,
        username: mine.username || null,
      }
    : null;
}

async function listAssignedTasksForProject(projectId, memberId, getJson, pageSize = 100) {
  const out = [];
  let cursor = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const query = { page_size: pageSize, assignee_id: memberId };
    if (cursor) query.cursor = cursor;
    const data = await getJson(`/api/v1/projects/${projectId}/tasks`, query);
    const items = data?.items || [];
    out.push(...items);
    cursor = data?.next_cursor || null;
    if (!cursor || !items.length) break;
  }
  return out;
}

async function statusInfoMap(projectId, getJson) {
  try {
    const data = await getJson(`/api/v1/projects/${projectId}/task-statuses`);
    const map = new Map();
    for (const s of statusesFromPayload(data)) {
      if (s?.id) {
        map.set(s.id, {
          name: s.name || s.label || s.id,
          category: s.category || null,
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * @param {{ getJson: (path: string, query?: object) => Promise<any>, onProjectError?: Function }} opts
 */
export async function collectAssignedPacaTasks({ getJson, onProjectError = null } = {}) {
  if (typeof getJson !== 'function') {
    throw new Error('getJson transport is required');
  }
  const me = await getJson('/api/v1/users/me');
  if (!me?.id) {
    const err = new Error('Paca profile missing id');
    err.errorCode = 'INVALID_PROFILE';
    throw err;
  }

  const projects = await listAllProjects(getJson);
  const cards = [];
  const errors = [];

  for (const project of projects) {
    if (!project?.id) continue;
    try {
      const membership = await findMyMemberId(project.id, me.id, getJson);
      if (!membership) continue;

      const [tasks, statusMap] = await Promise.all([
        listAssignedTasksForProject(project.id, membership.memberId, getJson),
        statusInfoMap(project.id, getJson),
      ]);

      for (const task of tasks) {
        if (!task?.id) continue;
        const base = normalizePacaTaskCard(project, task, statusMap);
        base.assignee = {
          memberId: membership.memberId,
          displayName: membership.displayName,
          username: membership.username,
        };
        // Transient raw task for story-point extraction on the server; strip before network POST.
        base.__rawTask = task;
        cards.push(base);
      }
    } catch (err) {
      const entry = {
        projectId: project.id,
        projectName: project.name || null,
        error: String(err?.message || 'project_fetch_failed').slice(0, 200),
        errorCode: err?.errorCode || null,
      };
      errors.push(entry);
      if (typeof onProjectError === 'function') onProjectError(entry, err);
    }
  }

  cards.sort((a, b) => String(a.cardKey).localeCompare(String(b.cardKey)));
  return {
    user: { id: me.id, username: me.username || null },
    projectCount: projects.length,
    taskCount: cards.length,
    tasks: cards,
    errors,
    readOnly: true,
  };
}
