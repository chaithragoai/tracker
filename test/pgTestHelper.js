/**
 * Shared helpers for PostgreSQL-backed tests (Phase 3).
 *
 * Credential safety: initPostgres() calls ensureLocalDeviceCredentials().
 * An empty TRACKER_SUPPORT_DIR would revoke live device secrets in Postgres.
 * Always seed identity + credentials from the live server volume (read-only copy)
 * before calling initPostgres against the shared DATABASE_URL.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resetPoolForTests } from '../src/db/pg/pool.js';
import { initPostgres, closePostgres } from '../src/db/pg/index.js';
import { openPgDatabase, resetPgDatabaseForTests } from '../src/db/pg/database.js';
import { clearPostgresState } from '../src/db/pg/state.js';

const DOCKER_SERVER = process.env.TRACKER_TEST_DOCKER_SERVER || 'mac-activity-tracker-server';
const SEED_FILES = ['device-credentials.json', 'pg-local-identity.json'];

export function hasDatabaseUrl() {
  return Boolean(String(process.env.DATABASE_URL || '').trim());
}

export function tempSupportDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-pg-'));
  process.env.TRACKER_SUPPORT_DIR = dir;
  process.env.TRACKER_PG_LOCAL_IDENTITY_PATH = path.join(dir, 'pg-local-identity.json');
  return dir;
}

/**
 * Copy live identity + credentials into destDir without mutating the source.
 * Prefers TRACKER_TEST_SUPPORT_SEED, else docker cp from the running server /data.
 */
export function seedSupportCredentials(destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const seedRoot = String(process.env.TRACKER_TEST_SUPPORT_SEED || '').trim();
  if (seedRoot) {
    for (const name of SEED_FILES) {
      const src = path.join(seedRoot, name);
      if (!fs.existsSync(src)) {
        throw new Error(`TRACKER_TEST_SUPPORT_SEED missing ${name}: ${src}`);
      }
      fs.copyFileSync(src, path.join(destDir, name));
    }
    return { method: 'seed_dir', destDir };
  }

  try {
    for (const name of SEED_FILES) {
      execFileSync(
        'docker',
        ['cp', `${DOCKER_SERVER}:/data/${name}`, path.join(destDir, name)],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }
    return { method: 'docker_cp', destDir };
  } catch (err) {
    throw new Error(
      `Cannot seed test credentials (refusing to call initPostgres with empty support dir — that would rotate live device secrets). ` +
        `Set TRACKER_TEST_SUPPORT_SEED to a directory containing ${SEED_FILES.join(' + ')}, ` +
        `or ensure docker container ${DOCKER_SERVER} is running. ` +
        `Detail: ${err?.message || err}`
    );
  }
}

export async function bootPgTestDb() {
  if (!hasDatabaseUrl()) {
    throw new Error('DATABASE_URL required for PG tests');
  }
  process.env.TRACKER_PG_REQUIRED = '1';
  const dir = tempSupportDir();
  seedSupportCredentials(dir);
  await resetPoolForTests();
  resetPgDatabaseForTests();
  clearPostgresState();
  await initPostgres();
  return openPgDatabase();
}

export async function shutdownPgTestDb(supportDir) {
  await closePostgres();
  await resetPoolForTests();
  resetPgDatabaseForTests();
  clearPostgresState();
  if (supportDir) {
    try {
      fs.rmSync(supportDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  delete process.env.TRACKER_SUPPORT_DIR;
  delete process.env.TRACKER_PG_LOCAL_IDENTITY_PATH;
}
