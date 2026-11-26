/**
 * Async PostgreSQL database facade for Phase 3.
 * Mimics the better-sqlite3 call shape (prepare/get/all/run/transaction)
 * but all statement methods are async. SQL is lightly normalized for PG.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getPool } from './pool.js';
import { getPostgresState } from './state.js';

const txStore = new AsyncLocalStorage();

/** @type {PgDatabase | null} */
let singleton = null;

export function getLocalContext() {
  const st = getPostgresState();
  if (!st?.ok || !st.employee_id || !st.device_id) {
    const err = new Error('PostgreSQL local employee/device context is not initialized');
    err.code = 'pg_context_missing';
    throw err;
  }
  return {
    employeeId: st.employee_id,
    deviceId: st.device_id,
    employeeDisplayName: st.employee_display_name,
    deviceDisplayName: st.device_display_name,
  };
}

/**
 * Normalize SQLite-ish SQL for PostgreSQL.
 * - INSERT OR IGNORE → INSERT … ON CONFLICT DO NOTHING
 * - datetime('now') → unused (we use ISO strings in app code)
 */
export function normalizeSql(sql) {
  let s = String(sql);
  const orIgnore = /INSERT\s+OR\s+IGNORE\s+/i.test(s);
  if (orIgnore) {
    s = s.replace(/INSERT\s+OR\s+IGNORE\s+/i, 'INSERT ');
    if (!/ON\s+CONFLICT/i.test(s)) {
      s = s.replace(/\s*;\s*$/, '') + ' ON CONFLICT DO NOTHING';
    }
  }
  return s;
}

/**
 * Bind ? or @name / :name placeholders to pg $n params.
 * @returns {{ text: string, values: unknown[] }}
 */
export function bindParams(sql, params) {
  const text0 = normalizeSql(sql);
  const isNamedObject =
    params.length === 1 &&
    params[0] != null &&
    typeof params[0] === 'object' &&
    !Array.isArray(params[0]) &&
    !(params[0] instanceof Date);

  if (isNamedObject && /@([a-zA-Z_][a-zA-Z0-9_]*)/.test(text0)) {
    const obj = params[0];
    const values = [];
    const text = text0.replace(/@([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
      values.push(obj[name]);
      return `$${values.length}`;
    });
    if (/\?/.test(text)) {
      throw new Error('Mixed ? and @named parameters are not supported');
    }
    return { text, values };
  }

  const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : [...params];
  let i = 0;
  const text = text0.replace(/\?/g, () => `$${++i}`);
  return { text, values: flat };
}

export class PgStatement {
  /**
   * @param {PgDatabase} db
   * @param {string} sql
   */
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
  }

  async get(...params) {
    const { text, values } = bindParams(this.sql, params);
    const res = await this.db._query(text, values);
    return res.rows[0];
  }

  async all(...params) {
    const { text, values } = bindParams(this.sql, params);
    const res = await this.db._query(text, values);
    return res.rows;
  }

  async run(...params) {
    const { text, values } = bindParams(this.sql, params);
    const res = await this.db._query(text, values);
    return {
      changes: res.rowCount ?? 0,
      lastInsertRowid: null,
    };
  }
}

export class PgDatabase {
  constructor() {
    this.dialect = 'postgres';
  }

  prepare(sql) {
    return new PgStatement(this, sql);
  }

  async exec(sql) {
    await this._query(normalizeSql(sql), []);
  }

  /**
   * @template T
   * @param {(db: PgDatabase) => Promise<T> | T} fn
   * @returns {Promise<() => Promise<T>>} better-sqlite3 style: transaction returns runner
   */
  transaction(fn) {
    const self = this;
    return async (...args) => {
      const pool = getPool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await txStore.run(client, async () => fn(...args));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      } finally {
        client.release();
      }
    };
  }

  /** Direct query helper */
  async query(sql, params = []) {
    const { text, values } = bindParams(sql, Array.isArray(params) ? params : [params]);
    return this._query(text, values);
  }

  async _query(text, values) {
    const client = txStore.getStore();
    if (client) return client.query(text, values);
    return getPool().query(text, values);
  }

  /**
   * Online backup not supported like SQLite; use pg_dump via backup service.
   */
  async backup() {
    throw new Error('SQLite backup() is not available; use PostgreSQL dump backup API');
  }
}

export function openPgDatabase() {
  if (!singleton) singleton = new PgDatabase();
  return singleton;
}

export function resetPgDatabaseForTests() {
  singleton = null;
}

/**
 * Replace PRAGMA table_info checks.
 */
export async function columnExists(db, table, column) {
  const row = await db.prepare(`
    SELECT 1 AS ok
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ?
      AND column_name = ?
    LIMIT 1
  `).get(table, column);
  return Boolean(row);
}

export async function tableExists(db, table) {
  const row = await db.prepare(`
    SELECT to_regclass('public.' || ?) AS reg
  `).get(table);
  return Boolean(row?.reg);
}
