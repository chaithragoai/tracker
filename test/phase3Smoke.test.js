/**
 * Phase 3 smoke: Postgres-only ingest + ownership stamping.
 * Requires DATABASE_URL (Docker Postgres).
 * Uses credential-safe bootPgTestDb (seeded copy of live /data files).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasDatabaseUrl, bootPgTestDb, shutdownPgTestDb } from './pgTestHelper.js';
import { insertEvent } from '../src/services/events.js';
import { getLocalContext } from '../src/db/pg/database.js';
import { query } from '../src/db/pg/pool.js';
import { initPostgres, closePostgres, getPostgresHealth } from '../src/db/pg/index.js';

const hasDb = hasDatabaseUrl();

test('startup fails clearly without DATABASE_URL', async () => {
  const prev = process.env.DATABASE_URL;
  const prevReq = process.env.TRACKER_PG_REQUIRED;
  delete process.env.DATABASE_URL;
  process.env.TRACKER_PG_REQUIRED = '1';
  try {
    await closePostgres();
    await assert.rejects(() => initPostgres(), /DATABASE_URL is required/);
  } finally {
    if (prev === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev;
    if (prevReq === undefined) delete process.env.TRACKER_PG_REQUIRED;
    else process.env.TRACKER_PG_REQUIRED = prevReq;
    await closePostgres();
  }
});

test(
  'insertEvent writes to PostgreSQL with device_id',
  { skip: !hasDb },
  async () => {
    const support = process.env.TRACKER_SUPPORT_DIR;
    const db = await bootPgTestDb();
    try {
      const ctx = getLocalContext();
      const id = `phase3-smoke-${Date.now()}`;
      const result = await insertEvent(
        db,
        {
          id,
          timestamp: new Date().toISOString(),
          type: 'trackerStarted',
          outcome: 'success',
          app: { name: 'Phase3Smoke', bundleIdentifier: 'com.tracker.phase3' },
        },
        'mac-agent',
        { deviceId: ctx.deviceId }
      );
      assert.equal(result.inserted, true);
      assert.equal(result.device_id, ctx.deviceId);

      const row = await query('SELECT id, device_id, type, source FROM events WHERE id = $1', [id]);
      assert.equal(row.rows.length, 1);
      assert.equal(row.rows[0].device_id, ctx.deviceId);
      assert.equal(row.rows[0].source, 'mac-agent');

      const health = getPostgresHealth();
      assert.equal(health.configured, true);
      assert.equal(health.ok, true);
      assert.equal(health.db, 'postgresql');
    } finally {
      await query('DELETE FROM events WHERE id LIKE $1', ['phase3-smoke-%']).catch(() => {});
      await shutdownPgTestDb(process.env.TRACKER_SUPPORT_DIR || support);
    }
  }
);
