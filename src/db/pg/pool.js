/**
 * PostgreSQL connection pool (Phase 2).
 * Credentials come only from DATABASE_URL / PG* env — never hardcoded.
 */
import pg from 'pg';

const { Pool } = pg;

/** @type {import('pg').Pool | null} */
let pool = null;

export function databaseUrlConfigured() {
  return Boolean(String(process.env.DATABASE_URL || '').trim());
}

export function getPoolConfig() {
  const connectionString = String(process.env.DATABASE_URL || '').trim();
  if (!connectionString) return null;
  const max = Number(process.env.PGPOOL_MAX || 10);
  return {
    connectionString,
    max: Number.isFinite(max) && max > 0 ? max : 10,
    idleTimeoutMillis: Number(process.env.PGPOOL_IDLE_MS || 30_000),
    connectionTimeoutMillis: Number(process.env.PGPOOL_CONNECT_TIMEOUT_MS || 10_000),
  };
}

/**
 * Create or return the shared pool. Throws if DATABASE_URL is missing.
 * @returns {import('pg').Pool}
 */
export function getPool() {
  if (pool) return pool;
  const cfg = getPoolConfig();
  if (!cfg) {
    const err = new Error('DATABASE_URL is not set');
    err.code = 'pg_not_configured';
    throw err;
  }
  pool = new Pool(cfg);
  pool.on('error', (err) => {
    console.error('[tracker] postgres pool error', err.message);
  });
  return pool;
}

export async function closePool() {
  if (!pool) return;
  const p = pool;
  pool = null;
  await p.end();
}

/** @param {string} text @param {unknown[]} [params] */
export async function query(text, params = []) {
  return getPool().query(text, params);
}

/**
 * Run work inside a transaction.
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Test helper — reset module pool between tests. */
export async function resetPoolForTests() {
  await closePool();
}
