/**
 * Local employee + device bootstrap (Phase 2).
 * - Permanent identity: generated UUID stored in employees.id / devices.id
 * - Display name: TRACKER_EMPLOYEE_DISPLAY_NAME or OS username (label only)
 * - Idempotent across restarts; never mints a new UUID when rows already exist
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { supportDir } from '../../config.js';
import { query, withTransaction } from './pool.js';

function nowIso() {
  return new Date().toISOString();
}

function localIdentityPath() {
  if (process.env.TRACKER_PG_LOCAL_IDENTITY_PATH) {
    return process.env.TRACKER_PG_LOCAL_IDENTITY_PATH;
  }
  return path.join(supportDir(), 'pg-local-identity.json');
}

export function resolveEmployeeDisplayName() {
  const fromEnv = String(process.env.TRACKER_EMPLOYEE_DISPLAY_NAME || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const u = os.userInfo().username;
    if (u && String(u).trim()) return String(u).trim();
  } catch {
    // ignore
  }
  return 'Local user';
}

export function resolveDeviceDisplayName() {
  const fromEnv = String(process.env.TRACKER_DEVICE_DISPLAY_NAME || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const host = os.hostname();
    if (host && String(host).trim()) return String(host).trim();
  } catch {
    // ignore
  }
  return 'Local Mac';
}

function readIdentityFile() {
  const file = localIdentityPath();
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const employeeId = String(raw?.employee_id || '').trim();
    const deviceId = String(raw?.device_id || '').trim();
    if (!employeeId || !deviceId) return null;
    return { employee_id: employeeId, device_id: deviceId, path: file };
  } catch {
    return null;
  }
}

function writeIdentityFile({ employee_id, device_id }) {
  const file = localIdentityPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    employee_id,
    device_id,
    updated_at: nowIso(),
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return file;
}

async function loadEmployee(id) {
  const res = await query('SELECT id, display_name FROM employees WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function loadDevice(id) {
  const res = await query(
    'SELECT id, employee_id, display_name FROM devices WHERE id = $1',
    [id]
  );
  return res.rows[0] || null;
}

async function findSoleEmployee() {
  const res = await query(
    `SELECT id, display_name FROM employees ORDER BY created_at ASC, id ASC LIMIT 2`
  );
  if (res.rows.length === 1) return res.rows[0];
  return null;
}

async function findDeviceForEmployee(employeeId) {
  const res = await query(
    `SELECT id, employee_id, display_name
     FROM devices
     WHERE employee_id = $1
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    [employeeId]
  );
  return res.rows[0] || null;
}

async function ensureSideRows(client, { employeeId, deviceId, ts }) {
  await client.query(
    `INSERT INTO tracker_status (device_id, status, updated_at)
     VALUES ($1, 'stopped', $2)
     ON CONFLICT (device_id) DO NOTHING`,
    [deviceId, ts]
  );
  await client.query(
    `INSERT INTO paca_attribution_state (employee_id, updated_at)
     VALUES ($1, $2)
     ON CONFLICT (employee_id) DO NOTHING`,
    [employeeId, ts]
  );
  await client.query(
    `INSERT INTO work_card_runtime (employee_id, timer_status, updated_at)
     VALUES ($1, 'idle', $2)
     ON CONFLICT (employee_id) DO NOTHING`,
    [employeeId, ts]
  );
}

/**
 * Ensure one local employee + one local device exist in Postgres.
 * @returns {Promise<{
 *   employee_id: string,
 *   device_id: string,
 *   employee_display_name: string,
 *   device_display_name: string,
 *   created: boolean,
 *   identity_file: string,
 * }>}
 */
export async function ensureLocalEmployeeAndDevice() {
  const displayName = resolveEmployeeDisplayName();
  const deviceName = resolveDeviceDisplayName();
  const ts = nowIso();

  const fromFile = readIdentityFile();
  if (fromFile) {
    const emp = await loadEmployee(fromFile.employee_id);
    const dev = await loadDevice(fromFile.device_id);
    if (emp && dev && dev.employee_id === emp.id) {
      await withTransaction(async (client) => {
        await ensureSideRows(client, {
          employeeId: emp.id,
          deviceId: dev.id,
          ts,
        });
      });
      return {
        employee_id: emp.id,
        device_id: dev.id,
        employee_display_name: emp.display_name,
        device_display_name: dev.display_name,
        created: false,
        identity_file: fromFile.path,
      };
    }
  }

  const sole = await findSoleEmployee();
  if (sole) {
    let device = await findDeviceForEmployee(sole.id);
    if (!device) {
      const deviceId = crypto.randomUUID();
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO devices (
             id, employee_id, display_name, os, os_version,
             enrollment_status, employee_display_name, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7)`,
          [
            deviceId,
            sole.id,
            deviceName,
            process.platform,
            os.release(),
            displayName,
            ts,
          ]
        );
        await ensureSideRows(client, {
          employeeId: sole.id,
          deviceId,
          ts,
        });
      });
      device = await loadDevice(deviceId);
    } else {
      await withTransaction(async (client) => {
        await ensureSideRows(client, {
          employeeId: sole.id,
          deviceId: device.id,
          ts,
        });
      });
    }
    const identityFile = writeIdentityFile({
      employee_id: sole.id,
      device_id: device.id,
    });
    return {
      employee_id: sole.id,
      device_id: device.id,
      employee_display_name: sole.display_name,
      device_display_name: device.display_name,
      created: false,
      identity_file: identityFile,
    };
  }

  const employeeId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO employees (id, display_name, created_at, updated_at)
       VALUES ($1, $2, $3, $3)`,
      [employeeId, displayName, ts]
    );
    await client.query(
      `INSERT INTO devices (
         id, employee_id, display_name, os, os_version,
         enrollment_status, employee_display_name, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7)`,
      [
        deviceId,
        employeeId,
        deviceName,
        process.platform,
        os.release(),
        displayName,
        ts,
      ]
    );
    await ensureSideRows(client, { employeeId, deviceId, ts });
  });

  const identityFile = writeIdentityFile({
    employee_id: employeeId,
    device_id: deviceId,
  });

  return {
    employee_id: employeeId,
    device_id: deviceId,
    employee_display_name: displayName,
    device_display_name: deviceName,
    created: true,
    identity_file: identityFile,
  };
}
