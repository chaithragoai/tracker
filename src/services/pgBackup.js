/**
 * PostgreSQL logical backup via pg_dump (Phase 3 replacement for SQLite db.backup()).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * @param {{ destDir?: string, filename?: string }} [opts]
 * @returns {Promise<{ ok: true, file: string, filename: string, contentType: string }>}
 */
export async function dumpPostgresBackup(opts = {}) {
  const connectionString = String(process.env.DATABASE_URL || '').trim();
  if (!connectionString) {
    const err = new Error('DATABASE_URL is required for backup');
    err.code = 'pg_not_configured';
    throw err;
  }

  const destDir =
    opts.destDir ||
    process.env.TRACKER_BACKUPS_DIR ||
    path.join(os.homedir(), 'Library/Application Support/MacActivityTracker/backups');
  fs.mkdirSync(destDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = opts.filename || `tracker-backup-${stamp}.sql`;
  const dest = path.join(destDir, filename);

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    const child = spawn(
      'pg_dump',
      ['--no-owner', '--no-acl', '--dbname', connectionString],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdout.pipe(out);
    child.on('error', (err) => {
      reject(
        Object.assign(new Error(`pg_dump failed to start: ${err.message}`), {
          code: 'pg_dump_missing',
        })
      );
    });
    child.on('close', (code) => {
      out.end();
      if (code === 0) resolve();
      else {
        reject(
          Object.assign(new Error(`pg_dump exited ${code}: ${stderr.slice(0, 500)}`), {
            code: 'pg_dump_failed',
          })
        );
      }
    });
  });

  return {
    ok: true,
    file: dest,
    filename,
    contentType: 'application/sql',
  };
}
