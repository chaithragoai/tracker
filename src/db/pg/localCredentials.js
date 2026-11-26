/**
 * Ensure Postgres device_credentials exist and local credentials file matches
 * the Phase 2 bootstrap device (for agent/extension auth).
 */
import crypto from 'node:crypto';
import { query } from './pool.js';
import { hashSecret, randomToken } from '../../services/cryptoSecrets.js';
import {
  writeLocalCredentialsFile,
  readLocalCredentialsFile,
  credentialsFilePath,
} from '../../services/devices.js';

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {{ deviceId: string, displayName: string }} opts
 */
export async function ensureLocalDeviceCredentials({ deviceId, displayName }) {
  const existingFile = readLocalCredentialsFile();
  if (existingFile?.device_id === deviceId && existingFile?.device_secret) {
    // Verify secret still validates against PG
    const cred = await query(
      `SELECT secret_hash, secret_salt FROM device_credentials
       WHERE device_id = $1 AND revoked_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [deviceId]
    );
    if (cred.rows[0]) {
      const { verifySecret } = await import('../../services/cryptoSecrets.js');
      if (verifySecret(existingFile.device_secret, cred.rows[0].secret_salt, cred.rows[0].secret_hash)) {
        return { wrote: false, path: credentialsFilePath(), device_id: deviceId };
      }
    }
  }

  const secretPlain = randomToken(32);
  const { salt, hash } = hashSecret(secretPlain);
  const ts = nowIso();

  // Revoke old active credentials for this device, then insert fresh
  await query(
    `UPDATE device_credentials SET revoked_at = $1
     WHERE device_id = $2 AND revoked_at IS NULL`,
    [ts, deviceId]
  );
  await query(
    `INSERT INTO device_credentials (id, device_id, secret_hash, secret_salt, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), deviceId, hash, salt, ts]
  );

  const path = writeLocalCredentialsFile({
    deviceId,
    deviceSecret: secretPlain,
    displayName: displayName || 'Local Mac',
  });

  return { wrote: true, path, device_id: deviceId };
}
