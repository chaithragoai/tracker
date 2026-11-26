/** Shared Postgres runtime state (avoids circular imports). */

/** @type {null | {
 *   configured: boolean,
 *   ok: boolean,
 *   schema_version: number | null,
 *   employee_id: string | null,
 *   device_id: string | null,
 *   employee_display_name: string | null,
 *   device_display_name: string | null,
 *   error?: string,
 * }} */
let state = null;

export function setPostgresState(next) {
  state = next;
}

export function getPostgresState() {
  return state;
}

export function clearPostgresState() {
  state = null;
}
