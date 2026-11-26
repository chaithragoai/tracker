/**
 * Verify Phase 1 schema is present before bootstrap (Phase 2).
 */
import { query } from './pool.js';

export const PG_SCHEMA_BASELINE = 100;

/**
 * @returns {Promise<{ ok: true, version: number } | { ok: false, reason: string, version: number | null }>}
 */
export async function checkPostgresSchema() {
  try {
    const res = await query(
      'SELECT MAX(version)::int AS version FROM schema_migrations'
    );
    const version = res.rows[0]?.version != null ? Number(res.rows[0].version) : null;
    if (version == null || !Number.isFinite(version)) {
      return { ok: false, reason: 'schema_migrations_empty', version: null };
    }
    if (version < PG_SCHEMA_BASELINE) {
      return { ok: false, reason: 'schema_version_too_old', version };
    }
    // Identity foundations required for bootstrap
    await query('SELECT 1 FROM employees LIMIT 0');
    await query('SELECT 1 FROM devices LIMIT 0');
    return { ok: true, version };
  } catch (err) {
    return {
      ok: false,
      reason: 'schema_check_failed',
      version: null,
      message: String(err?.message || err),
    };
  }
}
