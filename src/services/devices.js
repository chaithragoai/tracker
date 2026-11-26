/**
 * Device enrollment, credentials, and auth for event ingest (PostgreSQL).
 * Plain device secrets are returned once at enrollment and never stored or logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hashSecret, verifySecret, randomToken } from './cryptoSecrets.js';
import {
  supportDir,
  credentialsFilePath,
  isLocalMode,
} from '../config.js';
import { getLocalContext } from '../db/pg/database.js';

function nowIso() {
  return new Date().toISOString();
}

async function writeAudit(db, { action, actor = 'system', deviceId = null, detail = {} }) {
  try {
    await db.prepare(`
      INSERT INTO audit_logs (id, action, actor, device_id, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      action,
      actor,
      deviceId,
      JSON.stringify(detail),
      nowIso()
    );
  } catch {
    // audit table may not exist mid-migration
  }
}

export async function createEnrollmentToken(db, {
  displayNameHint = null,
  ttlSeconds = 3600,
  maxUses = 1,
  actor = 'admin',
} = {}) {
  const plain = randomToken(32);
  const { salt, hash } = hashSecret(plain);
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + Math.max(60, ttlSeconds) * 1000).toISOString();
  await db.prepare(`
    INSERT INTO enrollment_tokens (
      id, token_hash, token_salt, display_name_hint, expires_at, max_uses, use_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(id, hash, salt, displayNameHint, expiresAt, maxUses, nowIso());
  await writeAudit(db, {
    action: 'enrollment_token_created',
    actor,
    detail: { token_id: id, expires_at: expiresAt, max_uses: maxUses },
  });
  return {
    token_id: id,
    enrollment_token: plain,
    expires_at: expiresAt,
    max_uses: maxUses,
  };
}

async function findValidEnrollmentToken(db, plainToken) {
  const now = nowIso();
  const rows = await db.prepare(`
    SELECT * FROM enrollment_tokens
    WHERE revoked_at IS NULL
      AND expires_at >= ?
      AND use_count < max_uses
  `).all(now);
  for (const row of rows) {
    if (verifySecret(plainToken, row.token_salt, row.token_hash)) return row;
  }
  return null;
}

export async function enrollDevice(db, {
  enrollmentToken,
  displayName,
  osName = null,
  osVersion = null,
  agentVersion = null,
} = {}) {
  if (!enrollmentToken || typeof enrollmentToken !== 'string') {
    const err = new Error('enrollment_token is required');
    err.status = 400;
    err.code = 'missing_enrollment_token';
    throw err;
  }
  const name = String(displayName || '').trim() || 'Unnamed device';
  const tokenRow = await findValidEnrollmentToken(db, enrollmentToken);
  if (!tokenRow) {
    const err = new Error('Invalid, expired, or already used enrollment token');
    err.status = 401;
    err.code = 'invalid_enrollment_token';
    throw err;
  }

  const deviceId = crypto.randomUUID();
  const secretPlain = randomToken(32);
  const { salt, hash } = hashSecret(secretPlain);
  const ts = nowIso();
  let employeeId = null;
  try {
    employeeId = getLocalContext().employeeId;
  } catch {
    employeeId = null;
  }

  const runTx = db.transaction(async () => {
    await db.prepare(`
      INSERT INTO devices (
        id, employee_id, display_name, os, os_version, agent_version,
        enrollment_status, created_at, updated_at, last_check_in_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(deviceId, employeeId, name, osName, osVersion, agentVersion, ts, ts, ts);

    await db.prepare(`
      INSERT INTO device_credentials (id, device_id, secret_hash, secret_salt, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), deviceId, hash, salt, ts);

    await db.prepare(`
      UPDATE enrollment_tokens
      SET use_count = use_count + 1, consumed_device_id = ?
      WHERE id = ?
    `).run(deviceId, tokenRow.id);

    await db.prepare(`
      INSERT INTO tracker_status (device_id, status, updated_at)
      VALUES (?, 'stopped', ?)
      ON CONFLICT (device_id) DO NOTHING
    `).run(deviceId, ts);
  });
  await runTx();

  await writeAudit(db, {
    action: 'device_enrolled',
    actor: 'enrollment',
    deviceId,
    detail: { display_name: name, token_id: tokenRow.id },
  });

  return {
    device_id: deviceId,
    device_secret: secretPlain,
    display_name: name,
    enrollment_status: 'active',
    created_at: ts,
  };
}

export async function revokeDevice(db, deviceId, { actor = 'admin' } = {}) {
  const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  if (!device) {
    const err = new Error('Device not found');
    err.status = 404;
    err.code = 'device_not_found';
    throw err;
  }
  const ts = nowIso();
  await db.prepare(`
    UPDATE devices SET enrollment_status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?
  `).run(ts, ts, deviceId);
  await db.prepare(`
    UPDATE device_credentials SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL
  `).run(ts, deviceId);
  await writeAudit(db, { action: 'device_revoked', actor, deviceId, detail: {} });
  return { device_id: deviceId, enrollment_status: 'revoked', revoked_at: ts };
}

export async function listDevices(db) {
  return db.prepare(`
    SELECT id, display_name, os, os_version, agent_version, enrollment_status,
           employee_display_name, created_at, updated_at, last_check_in_at,
           last_mac_event_at, last_chrome_event_at, revoked_at
    FROM devices
    ORDER BY created_at DESC
  `).all();
}

export async function getDevicePublic(db, deviceId) {
  return (await db.prepare(`
    SELECT id, display_name, os, os_version, agent_version, enrollment_status,
           employee_display_name, created_at, updated_at, last_check_in_at,
           last_mac_event_at, last_chrome_event_at, revoked_at
    FROM devices WHERE id = ?
  `).get(deviceId)) || null;
}

/**
 * Authenticate Device Authorization header.
 * Format: Authorization: Device <device_id> <secret>
 */
export async function authenticateDevice(db, req) {
  const header = req.headers.authorization || '';
  const match = /^Device\s+(\S+)\s+(\S+)\s*$/i.exec(header);
  if (!match) {
    const err = new Error('Missing or malformed Authorization: Device <device_id> <secret>');
    err.status = 401;
    err.code = 'missing_device_credentials';
    throw err;
  }
  const deviceId = match[1];
  const secret = match[2];

  const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  if (!device) {
    const err = new Error('Unknown device');
    err.status = 401;
    err.code = 'unknown_device';
    throw err;
  }
  if (device.enrollment_status !== 'active' || device.revoked_at) {
    const err = new Error('Device revoked or inactive');
    err.status = 403;
    err.code = 'device_revoked';
    throw err;
  }

  const cred = await db.prepare(`
    SELECT * FROM device_credentials
    WHERE device_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `).get(deviceId);
  if (!cred || !verifySecret(secret, cred.secret_salt, cred.secret_hash)) {
    const err = new Error('Invalid device credentials');
    err.status = 401;
    err.code = 'invalid_device_credentials';
    throw err;
  }

  return { deviceId, device };
}

export async function touchDeviceCheckIn(db, deviceId, { source = null, timestamp = null } = {}) {
  const ts = timestamp || nowIso();
  const patch = { last_check_in_at: ts, updated_at: ts };
  if (source === 'mac-agent') patch.last_mac_event_at = ts;
  if (source === 'chrome-extension') patch.last_chrome_event_at = ts;
  const fields = Object.keys(patch);
  const sets = fields.map((f) => `${f} = @${f}`).join(', ');
  const params = { id: deviceId, ...patch };
  await db.prepare(`UPDATE devices SET ${sets} WHERE id = @id`).run(params);
}

export async function recordDeviceActivity(db, deviceId, source, timestamp) {
  const ts = timestamp || nowIso();
  await touchDeviceCheckIn(db, deviceId, { source, timestamp: ts });
}

/** Persist plaintext credentials for local agent/extension. Never logged. */
export function writeLocalCredentialsFile({
  deviceId,
  deviceSecret,
  displayName,
  serverUrl = 'http://127.0.0.1:8787',
}) {
  const dir = supportDir();
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    device_id: deviceId,
    device_secret: deviceSecret,
    display_name: displayName,
    server_url: serverUrl,
    created_at: nowIso(),
    note: 'Local device credentials. Do not commit or share. Rotate by re-enrolling.',
  };
  const file = credentialsFilePath();
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows may ignore chmod
  }
  return file;
}

export function readLocalCredentialsFile() {
  const file = credentialsFilePath();
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.device_id || !data.device_secret) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * @deprecated Phase 3 — identity comes from Postgres bootstrap + localCredentials.
 * Kept as no-op async stub so callers do not break during transition.
 */
export async function ensureLocalDeviceProvisioned(_db) {
  return null;
}

/** SQLite-era file backup helper retained for Phase 4 ETL tooling only. */
export function backupDatabaseIfNeeded(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const dir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `tracker-pre-v3-${stamp}.sqlite`);
  fs.copyFileSync(dbPath, dest);
  for (const suffix of ['-wal', '-shm']) {
    const side = dbPath + suffix;
    if (fs.existsSync(side)) {
      try {
        fs.copyFileSync(side, dest + suffix);
      } catch {
        // ignore
      }
    }
  }
  return dest;
}

export { isLocalMode, credentialsFilePath, os };
