/**
 * Phase 2 — Postgres pool + idempotent local employee/device bootstrap.
 * Requires DATABASE_URL pointing at a running Postgres with Phase 1 schema.
 * Skips cleanly when DATABASE_URL is unset.
 *
 * Credential safety: any test that calls initPostgres() seeds live identity +
 * credentials into a temp support dir (copy only) so secrets are not rotated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetPoolForTests, query } from '../src/db/pg/pool.js';
import { checkPostgresSchema, PG_SCHEMA_BASELINE } from '../src/db/pg/schemaCheck.js';
import {
  ensureLocalEmployeeAndDevice,
  resolveEmployeeDisplayName,
} from '../src/db/pg/bootstrap.js';
import {
  initPostgres,
  closePostgres,
  getPostgresHealth,
  getPostgresState,
} from '../src/db/pg/index.js';
import { seedSupportCredentials } from './pgTestHelper.js';

const hasDb = Boolean(String(process.env.DATABASE_URL || '').trim());

function tempIdentityDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-pg-id-'));
  process.env.TRACKER_SUPPORT_DIR = dir;
  process.env.TRACKER_PG_LOCAL_IDENTITY_PATH = path.join(dir, 'pg-local-identity.json');
  return dir;
}

test('resolveEmployeeDisplayName uses env override as label only', () => {
  const prev = process.env.TRACKER_EMPLOYEE_DISPLAY_NAME;
  process.env.TRACKER_EMPLOYEE_DISPLAY_NAME = 'Phase2 Test User';
  try {
    assert.equal(resolveEmployeeDisplayName(), 'Phase2 Test User');
  } finally {
    if (prev === undefined) delete process.env.TRACKER_EMPLOYEE_DISPLAY_NAME;
    else process.env.TRACKER_EMPLOYEE_DISPLAY_NAME = prev;
  }
});

test(
  'postgres schema baseline present',
  { skip: !hasDb },
  async () => {
    await resetPoolForTests();
    const schema = await checkPostgresSchema();
    assert.equal(schema.ok, true);
    assert.ok(schema.version >= PG_SCHEMA_BASELINE);
    await resetPoolForTests();
  }
);

test(
  'bootstrap creates stable UUID employee/device and is idempotent',
  { skip: !hasDb },
  async () => {
    await resetPoolForTests();
    const dir = tempIdentityDir();
    process.env.TRACKER_EMPLOYEE_DISPLAY_NAME = 'Phase2 Bootstrap';
    try {
      const first = await ensureLocalEmployeeAndDevice();
      assert.ok(first.employee_id);
      assert.ok(first.device_id);
      assert.notEqual(first.employee_id, 'Phase2 Bootstrap');
      assert.match(first.employee_id, /^[0-9a-f-]{36}$/i);
      assert.match(first.device_id, /^[0-9a-f-]{36}$/i);
      assert.ok(fs.existsSync(first.identity_file));

      const second = await ensureLocalEmployeeAndDevice();
      assert.equal(second.employee_id, first.employee_id);
      assert.equal(second.device_id, first.device_id);
      assert.equal(second.created, false);

      // Assert the resolved rows exist (do not require sole-device DBs).
      const emp = await query('SELECT id FROM employees WHERE id = $1', [first.employee_id]);
      assert.equal(emp.rows.length, 1);
      const dev = await query(
        'SELECT id FROM devices WHERE id = $1 AND employee_id = $2',
        [first.device_id, first.employee_id]
      );
      assert.equal(dev.rows.length, 1);

      const status = await query(
        'SELECT device_id FROM tracker_status WHERE device_id = $1',
        [first.device_id]
      );
      assert.equal(status.rows.length, 1);
      const attr = await query(
        'SELECT employee_id FROM paca_attribution_state WHERE employee_id = $1',
        [first.employee_id]
      );
      assert.equal(attr.rows.length, 1);
    } finally {
      await resetPoolForTests();
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.TRACKER_EMPLOYEE_DISPLAY_NAME;
      delete process.env.TRACKER_SUPPORT_DIR;
      delete process.env.TRACKER_PG_LOCAL_IDENTITY_PATH;
    }
  }
);

test(
  'initPostgres health snapshot when DATABASE_URL set',
  { skip: !hasDb },
  async () => {
    const dir = tempIdentityDir();
    try {
      seedSupportCredentials(dir);
      await closePostgres();
      const db = await initPostgres();
      assert.ok(db);
      assert.equal(db.dialect, 'postgres');
      const st = getPostgresState();
      assert.equal(st.configured, true);
      assert.equal(st.ok, true);
      assert.ok(st.employee_id);
      assert.ok(st.device_id);
      const health = getPostgresHealth();
      assert.equal(health.configured, true);
      assert.equal(health.ok, true);
      assert.equal(health.db, 'postgresql');
      assert.equal(health.employee_id, st.employee_id);
    } finally {
      await closePostgres();
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.TRACKER_SUPPORT_DIR;
      delete process.env.TRACKER_PG_LOCAL_IDENTITY_PATH;
    }
  }
);

test('initPostgres fails without DATABASE_URL (Phase 3)', async () => {
  const prev = process.env.DATABASE_URL;
  const prevReq = process.env.TRACKER_PG_REQUIRED;
  delete process.env.DATABASE_URL;
  process.env.TRACKER_PG_REQUIRED = '1';
  try {
    await closePostgres();
    await assert.rejects(() => initPostgres(), /DATABASE_URL is required/);
  } finally {
    await closePostgres();
    if (prev === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev;
    if (prevReq === undefined) delete process.env.TRACKER_PG_REQUIRED;
    else process.env.TRACKER_PG_REQUIRED = prevReq;
  }
});
