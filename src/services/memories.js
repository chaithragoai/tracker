import { getLocalContext } from '../db/pg/database.js';

function nowIso() {
  return new Date().toISOString();
}

export async function listMemories(db) {
  return await db.prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT 200').all();
}

export async function createMemory(db, body) {
  const id = body.id || crypto.randomUUID();
  const { employeeId } = getLocalContext();
  await db.prepare(`
    INSERT INTO memories (id, employee_id, title, body, kind, project_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    employeeId,
    String(body.title || '').trim() || 'Note',
    String(body.body || '').trim(),
    body.kind || 'note',
    body.project_id || null
  );
  await indexMemory(db, id);
  return await db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

export async function updateMemory(db, id, patch) {
  const cur = await db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!cur) return null;
  await db.prepare(`
    UPDATE memories SET title=?, body=?, kind=?, project_id=?,
      updated_at=?
    WHERE id=?
  `).run(
    patch.title ?? cur.title,
    patch.body ?? cur.body,
    patch.kind ?? cur.kind,
    patch.project_id ?? cur.project_id,
    nowIso(),
    id
  );
  await db.prepare(`DELETE FROM activity_search WHERE doc_id = ? AND doc_type = 'memory'`).run(id);
  await indexMemory(db, id);
  return await db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

export async function deleteMemory(db, id) {
  await db.prepare(`DELETE FROM activity_search WHERE doc_id = ? AND doc_type = 'memory'`).run(id);
  return (await db.prepare('DELETE FROM memories WHERE id = ?').run(id)).changes > 0;
}

async function indexMemory(db, id) {
  const m = await db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!m) return;
  const { employeeId } = getLocalContext();
  const title = m.title || '';
  const body = m.body || '';
  await db.prepare(`
    INSERT INTO activity_search (doc_id, doc_type, employee_id, title, body, source, day, search_vector)
    VALUES (?, 'memory', ?, ?, ?, 'memory', ?, to_tsvector('english', coalesce(?, '') || ' ' || coalesce(?, '')))
    ON CONFLICT (doc_type, doc_id) DO UPDATE SET
      employee_id = excluded.employee_id,
      title = excluded.title,
      body = excluded.body,
      source = excluded.source,
      day = excluded.day,
      search_vector = excluded.search_vector
  `).run(
    id,
    employeeId,
    title,
    body,
    String(m.created_at).slice(0, 10),
    title,
    body,
  );
}

export async function listProjects(db) {
  return await db.prepare('SELECT * FROM projects ORDER BY name').all();
}

export async function createProject(db, body) {
  const id = body.id || crypto.randomUUID();
  const { employeeId } = getLocalContext();
  await db.prepare(`INSERT INTO projects (id, employee_id, name, color, notes) VALUES (?, ?, ?, ?, ?)`).run(
    id,
    employeeId,
    String(body.name || '').trim(),
    body.color || null,
    body.notes || null
  );
  return await db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

export async function deleteProject(db, id) {
  return (await db.prepare('DELETE FROM projects WHERE id = ?').run(id)).changes > 0;
}
