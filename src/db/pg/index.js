/**
 * PostgreSQL integration entrypoint (Phase 2–3).
 * Phase 3: DATABASE_URL is required; app data lives in Postgres only.
 */
import {
  databaseUrlConfigured,
  getPool,
  closePool,
  query,
} from './pool.js';
import { checkPostgresSchema, PG_SCHEMA_BASELINE } from './schemaCheck.js';
import { ensureLocalEmployeeAndDevice } from './bootstrap.js';
import { ensureLocalDeviceCredentials } from './localCredentials.js';
import { setPostgresState, getPostgresState, clearPostgresState } from './state.js';
import { openPgDatabase } from './database.js';

function pgRequired() {
  const v = String(process.env.TRACKER_PG_REQUIRED || '').trim();
  if (v === '1' || v.toLowerCase() === 'true') return true;
  if (v === '0' || v.toLowerCase() === 'false') return false;
  return true;
}

export { getPostgresState };

/**
 * Snapshot for GET /api/health (additive fields only).
 */
export function getPostgresHealth() {
  if (!databaseUrlConfigured()) {
    return { configured: false, ok: false, error: 'DATABASE_URL_missing' };
  }
  const state = getPostgresState();
  if (!state) {
    return { configured: true, ok: false, error: 'not_initialized' };
  }
  return {
    configured: true,
    ok: state.ok,
    db: 'postgresql',
    schema_version: state.schema_version,
    employee_id: state.employee_id,
    device_id: state.device_id,
    ...(state.error ? { error: state.error } : {}),
  };
}

/**
 * Require DATABASE_URL, connect, verify schema, bootstrap identity + device credentials.
 * @returns {Promise<import('./database.js').PgDatabase>}
 */
export async function initPostgres() {
  if (!databaseUrlConfigured()) {
    const msg =
      'DATABASE_URL is required. PostgreSQL is the only live application database (Phase 3). Set DATABASE_URL and retry.';
    setPostgresState({
      configured: false,
      ok: false,
      schema_version: null,
      employee_id: null,
      device_id: null,
      employee_display_name: null,
      device_display_name: null,
      error: msg,
    });
    throw new Error(msg);
  }

  try {
    getPool();
    await query('SELECT 1 AS ok');
    const schema = await checkPostgresSchema();
    if (!schema.ok) {
      const msg = `PostgreSQL schema check failed (${schema.reason}${
        schema.version != null ? `, version=${schema.version}` : ''
      }). Expected baseline >= ${PG_SCHEMA_BASELINE}.`;
      setPostgresState({
        configured: true,
        ok: false,
        schema_version: schema.version,
        employee_id: null,
        device_id: null,
        employee_display_name: null,
        device_display_name: null,
        error: msg,
      });
      throw new Error(msg);
    }

    const boot = await ensureLocalEmployeeAndDevice();
    setPostgresState({
      configured: true,
      ok: true,
      schema_version: schema.version,
      employee_id: boot.employee_id,
      device_id: boot.device_id,
      employee_display_name: boot.employee_display_name,
      device_display_name: boot.device_display_name,
    });

    const creds = await ensureLocalDeviceCredentials({
      deviceId: boot.device_id,
      displayName: boot.device_display_name,
    });

    console.log(
      `[tracker] postgres ok schema=${schema.version} employee=${boot.employee_id} device=${boot.device_id}${
        boot.created ? ' (created)' : ' (reused)'
      } credentials=${creds.wrote ? 'written' : 'ok'}`
    );
    return openPgDatabase();
  } catch (err) {
    setPostgresState({
      configured: true,
      ok: false,
      schema_version: null,
      employee_id: null,
      device_id: null,
      employee_display_name: null,
      device_display_name: null,
      error: String(err?.message || err),
    });
    if (pgRequired()) throw err;
    throw err;
  }
}

export async function closePostgres() {
  await closePool();
  clearPostgresState();
}

export { databaseUrlConfigured, query, PG_SCHEMA_BASELINE };
export { ensureLocalEmployeeAndDevice } from './bootstrap.js';
export { openPgDatabase, getLocalContext, columnExists, tableExists } from './database.js';
