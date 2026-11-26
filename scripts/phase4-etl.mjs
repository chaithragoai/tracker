#!/usr/bin/env node
/**
 * Phase 4 — Historical SQLite → PostgreSQL ETL (idempotent).
 * - Reads SQLite source (prefer a backup copy).
 * - Never writes to the SQLite file.
 * - Uses INSERT … ON CONFLICT DO NOTHING (no truncate / no overwrite of live PG rows).
 * - Stamps default employee_id / device_id per Phase 4 plan.
 *
 * Usage:
 *   DATABASE_URL=... ETL_SOURCE=... ETL_EMPLOYEE_ID=... ETL_DEVICE_ID=... \
 *     node server/scripts/phase4-etl.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';

const SOURCE = process.env.ETL_SOURCE;
const DATABASE_URL = process.env.DATABASE_URL;
const EMPLOYEE_ID = process.env.ETL_EMPLOYEE_ID;
const DEVICE_ID = process.env.ETL_DEVICE_ID;
const REPORT_PATH =
  process.env.ETL_REPORT ||
  path.resolve('test-results/PHASE4_ETL_REPORT.json');

if (!SOURCE || !fs.existsSync(SOURCE)) {
  console.error('ETL_SOURCE missing or not found:', SOURCE);
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error('DATABASE_URL required');
  process.exit(1);
}
if (!EMPLOYEE_ID || !DEVICE_ID) {
  console.error('ETL_EMPLOYEE_ID and ETL_DEVICE_ID required');
  process.exit(1);
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function tableColumns(sqlite, table) {
  return sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

/**
 * @param {import('pg').Pool} pool
 * @param {string} table
 * @param {Record<string, unknown>[]} rows
 * @param {string} conflictSql e.g. "(id)" or "(employee_id, day)"
 */
async function insertRows(pool, table, rows, conflictSql) {
  let inserted = 0;
  let skipped = 0;
  const failures = [];
  if (!rows.length) return { inserted, skipped, failures, source: 0 };

  for (const batch of chunk(rows, 200)) {
    for (const row of batch) {
      const cols = Object.keys(row);
      const vals = cols.map((c) => row[c]);
      const ph = vals.map((_, i) => `$${i + 1}`).join(', ');
      const sql = `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${ph}) ON CONFLICT ${conflictSql} DO NOTHING`;
      try {
        const res = await pool.query(sql, vals);
        if ((res.rowCount || 0) > 0) inserted += 1;
        else skipped += 1;
      } catch (err) {
        failures.push({
          table,
          id: row.id ?? row.day ?? row.dedupe_key ?? row.paca_task_id ?? null,
          error: String(err.message || err),
        });
      }
    }
  }
  return { inserted, skipped, failures, source: rows.length };
}

function pick(row, cols) {
  const out = {};
  for (const c of cols) {
    if (Object.prototype.hasOwnProperty.call(row, c)) out[c] = row[c];
  }
  return out;
}

async function main() {
  const sqlite = new Database(SOURCE, { readonly: true, fileMustExist: true });
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });

  const report = {
    started_at: new Date().toISOString(),
    source: SOURCE,
    employee_id: EMPLOYEE_ID,
    device_id: DEVICE_ID,
    tables: {},
    failures: [],
    notes: [],
  };

  const employeeExists = await pool.query('SELECT id FROM employees WHERE id = $1', [EMPLOYEE_ID]);
  if (!employeeExists.rows.length) {
    throw new Error(`Default employee ${EMPLOYEE_ID} not found in PostgreSQL`);
  }
  const deviceExists = await pool.query('SELECT id FROM devices WHERE id = $1', [DEVICE_ID]);
  if (!deviceExists.rows.length) {
    throw new Error(`Default device ${DEVICE_ID} not found in PostgreSQL`);
  }
  report.notes.push('Verified default employee/device exist in PostgreSQL');

  /** @type {Array<{ name: string, run: () => Promise<void> }>} */
  const steps = [];

  const record = async (name, fn) => {
    const result = await fn();
    report.tables[name] = result;
    if (result.failures?.length) report.failures.push(...result.failures);
    console.log(
      `[etl] ${name}: source=${result.source} inserted=${result.inserted} skipped=${result.skipped} failed=${result.failures?.length || 0}`
    );
  };

  // --- devices (add employee_id) ---
  await record('devices', async () => {
    const cols = tableColumns(sqlite, 'devices');
    const rows = sqlite.prepare(`SELECT * FROM devices`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'devices', rows, '(id)');
  });

  await record('device_credentials', async () => {
    const cols = tableColumns(sqlite, 'device_credentials');
    const rows = sqlite.prepare(`SELECT * FROM device_credentials`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'device_credentials', rows, '(id)');
  });

  await record('enrollment_tokens', async () => {
    const cols = tableColumns(sqlite, 'enrollment_tokens');
    const rows = sqlite.prepare(`SELECT * FROM enrollment_tokens`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'enrollment_tokens', rows, '(id)');
  });

  await record('audit_logs', async () => {
    const cols = tableColumns(sqlite, 'audit_logs');
    const rows = sqlite.prepare(`SELECT * FROM audit_logs`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'audit_logs', rows, '(id)');
  });

  // --- device-owned ---
  await record('events', async () => {
    const cols = tableColumns(sqlite, 'events');
    const rows = sqlite.prepare(`SELECT * FROM events`).all().map((r) => ({
      ...pick(r, cols),
      device_id: r.device_id || DEVICE_ID,
    }));
    return insertRows(pool, 'events', rows, '(id)');
  });

  await record('app_sessions', async () => {
    const cols = tableColumns(sqlite, 'app_sessions');
    const rows = sqlite.prepare(`SELECT * FROM app_sessions`).all().map((r) => ({
      ...pick(r, cols),
      device_id: r.device_id || DEVICE_ID,
    }));
    return insertRows(pool, 'app_sessions', rows, '(id)');
  });

  await record('tab_sessions', async () => {
    const cols = tableColumns(sqlite, 'tab_sessions');
    const rows = sqlite.prepare(`SELECT * FROM tab_sessions`).all().map((r) => ({
      ...pick(r, cols),
      device_id: r.device_id || DEVICE_ID,
    }));
    return insertRows(pool, 'tab_sessions', rows, '(id)');
  });

  await record('idle_periods', async () => {
    const cols = tableColumns(sqlite, 'idle_periods');
    const rows = sqlite.prepare(`SELECT * FROM idle_periods`).all().map((r) => ({
      ...pick(r, cols),
      device_id: DEVICE_ID,
    }));
    return insertRows(pool, 'idle_periods', rows, '(id)');
  });

  await record('tracking_gaps', async () => {
    const cols = tableColumns(sqlite, 'tracking_gaps');
    const rows = sqlite.prepare(`SELECT * FROM tracking_gaps`).all().map((r) => ({
      ...pick(r, cols),
      device_id: DEVICE_ID,
    }));
    return insertRows(pool, 'tracking_gaps', rows, '(id)');
  });

  await record('tracker_status', async () => {
    const row = sqlite.prepare(`SELECT * FROM tracker_status WHERE id = 1`).get();
    if (!row) return { source: 0, inserted: 0, skipped: 0, failures: [] };
    const mapped = {
      device_id: DEVICE_ID,
      status: row.status,
      current_app_name: row.current_app_name,
      current_bundle_identifier: row.current_bundle_identifier,
      current_tab_title: row.current_tab_title,
      current_tab_url: row.current_tab_url,
      last_event_at: row.last_event_at,
      updated_at: row.updated_at,
      last_mac_event_at: row.last_mac_event_at,
      last_chrome_event_at: row.last_chrome_event_at,
      extension_last_seen_at: row.extension_last_seen_at,
      extension_connected: row.extension_connected ?? 0,
    };
    // Do not overwrite live status if already present — skip conflict
    return insertRows(pool, 'tracker_status', [mapped], '(device_id)');
  });

  await record('daily_summaries', async () => {
    const cols = tableColumns(sqlite, 'daily_summaries');
    const rows = sqlite.prepare(`SELECT * FROM daily_summaries`).all().map((r) => ({
      device_id: DEVICE_ID,
      ...pick(r, cols),
    }));
    return insertRows(pool, 'daily_summaries', rows, '(device_id, day)');
  });

  // --- employee-owned assistant ---
  await record('projects', async () => {
    const cols = tableColumns(sqlite, 'projects');
    const rows = sqlite.prepare(`SELECT * FROM projects`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'projects', rows, '(id)');
  });

  await record('activity_labels', async () => {
    const cols = tableColumns(sqlite, 'activity_labels');
    const rows = sqlite.prepare(`SELECT * FROM activity_labels`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'activity_labels', rows, '(id)');
  });

  await record('tasks', async () => {
    const cols = tableColumns(sqlite, 'tasks');
    const rows = sqlite.prepare(`SELECT * FROM tasks`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'tasks', rows, '(id)');
  });

  await record('memories', async () => {
    const cols = tableColumns(sqlite, 'memories');
    const rows = sqlite.prepare(`SELECT * FROM memories`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'memories', rows, '(id)');
  });

  await record('daily_briefings', async () => {
    const cols = tableColumns(sqlite, 'daily_briefings');
    const rows = sqlite.prepare(`SELECT * FROM daily_briefings`).all().map((r) => ({
      employee_id: EMPLOYEE_ID,
      ...pick(r, cols),
    }));
    return insertRows(pool, 'daily_briefings', rows, '(employee_id, day)');
  });

  await record('manual_tasks', async () => {
    const cols = tableColumns(sqlite, 'manual_tasks');
    const rows = sqlite.prepare(`SELECT * FROM manual_tasks`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'manual_tasks', rows, '(id)');
  });

  // --- work ---
  await record('work_sessions', async () => {
    const cols = tableColumns(sqlite, 'work_sessions');
    const rows = sqlite.prepare(`SELECT * FROM work_sessions`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'work_sessions', rows, '(id)');
  });

  await record('work_session_evidence', async () => {
    const cols = tableColumns(sqlite, 'work_session_evidence');
    const rows = sqlite.prepare(`SELECT * FROM work_session_evidence`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'work_session_evidence', rows, '(id)');
  });

  await record('work_notes', async () => {
    const cols = tableColumns(sqlite, 'work_notes');
    const rows = sqlite.prepare(`SELECT * FROM work_notes`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'work_notes', rows, '(id)');
  });

  await record('work_classifications', async () => {
    const cols = tableColumns(sqlite, 'work_classifications');
    const rows = sqlite.prepare(`SELECT * FROM work_classifications`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'work_classifications', rows, '(id)');
  });

  await record('work_cards', async () => {
    const cols = tableColumns(sqlite, 'work_cards');
    const rows = sqlite.prepare(`SELECT * FROM work_cards`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'work_cards', rows, '(id)');
  });

  await record('work_card_timer_intervals', async () => {
    const cols = tableColumns(sqlite, 'work_card_timer_intervals');
    const rows = sqlite.prepare(`SELECT * FROM work_card_timer_intervals`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'work_card_timer_intervals', rows, '(id)');
  });

  await record('work_card_evidence', async () => {
    const cols = tableColumns(sqlite, 'work_card_evidence');
    const rows = sqlite.prepare(`SELECT * FROM work_card_evidence`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'work_card_evidence', rows, '(id)');
  });

  await record('work_card_runtime', async () => {
    const row = sqlite.prepare(`SELECT * FROM work_card_runtime WHERE id = 1`).get();
    if (!row) return { source: 0, inserted: 0, skipped: 0, failures: [] };
    const mapped = {
      employee_id: EMPLOYEE_ID,
      selected_card_id: row.selected_card_id,
      timer_status: row.timer_status || 'idle',
      active_interval_id: row.active_interval_id,
      updated_at: row.updated_at,
    };
    return insertRows(pool, 'work_card_runtime', [mapped], '(employee_id)');
  });

  // --- PACA ---
  await record('paca_attribution_intervals', async () => {
    const cols = tableColumns(sqlite, 'paca_attribution_intervals');
    const rows = sqlite.prepare(`SELECT * FROM paca_attribution_intervals`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'paca_attribution_intervals', rows, '(id)');
  });

  await record('paca_attribution_state', async () => {
    const row = sqlite.prepare(`SELECT * FROM paca_attribution_state WHERE id = 1`).get();
    if (!row) return { source: 0, inserted: 0, skipped: 0, failures: [] };
    const mapped = {
      employee_id: EMPLOYEE_ID,
      paca_task_id: row.paca_task_id,
      card_key: row.card_key,
      title: row.title,
      project_name: row.project_name,
      status_label: row.status_label,
      active_interval_id: row.active_interval_id,
      selected_at: row.selected_at,
      updated_at: row.updated_at,
      ineligible_reason: row.ineligible_reason ?? null,
      ineligible_status: row.ineligible_status ?? null,
      ineligible_at: row.ineligible_at ?? null,
    };
    // Skip if live sticky already present
    return insertRows(pool, 'paca_attribution_state', [mapped], '(employee_id)');
  });

  await record('paca_card_overrides', async () => {
    const cols = tableColumns(sqlite, 'paca_card_overrides');
    const rows = sqlite.prepare(`SELECT * FROM paca_card_overrides`).all().map((r) => ({
      employee_id: EMPLOYEE_ID,
      ...pick(r, cols),
    }));
    return insertRows(pool, 'paca_card_overrides', rows, '(employee_id, paca_task_id)');
  });

  await record('paca_status_sync_runs', async () => {
    const cols = tableColumns(sqlite, 'paca_status_sync_runs');
    const rows = sqlite.prepare(`SELECT * FROM paca_status_sync_runs`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'paca_status_sync_runs', rows, '(id)');
  });

  await record('paca_task_latest_status', async () => {
    const cols = tableColumns(sqlite, 'paca_task_latest_status');
    const rows = sqlite.prepare(`SELECT * FROM paca_task_latest_status`).all().map((r) => ({
      employee_id: EMPLOYEE_ID,
      ...pick(r, cols),
    }));
    return insertRows(pool, 'paca_task_latest_status', rows, '(employee_id, paca_task_id)');
  });

  await record('paca_status_history', async () => {
    const cols = tableColumns(sqlite, 'paca_status_history');
    const rows = sqlite.prepare(`SELECT * FROM paca_status_history`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'paca_status_history', rows, '(id)');
  });

  // --- weekly ---
  await record('weekly_time_reports', async () => {
    const cols = tableColumns(sqlite, 'weekly_time_reports');
    const rows = sqlite.prepare(`SELECT * FROM weekly_time_reports`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'weekly_time_reports', rows, '(id)');
  });

  await record('weekly_time_report_cards', async () => {
    const cols = tableColumns(sqlite, 'weekly_time_report_cards');
    // Ensure edited_daily_json present
    const rows = sqlite.prepare(`SELECT * FROM weekly_time_report_cards`).all().map((r) => {
      const base = pick(r, cols);
      if (!('edited_daily_json' in base) || base.edited_daily_json == null) {
        base.edited_daily_json = '{}';
      }
      return base;
    });
    return insertRows(pool, 'weekly_time_report_cards', rows, '(id)');
  });

  // --- AI ---
  await record('ai_sessions', async () => {
    const cols = tableColumns(sqlite, 'ai_sessions');
    const rows = sqlite.prepare(`SELECT * FROM ai_sessions`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'ai_sessions', rows, '(id)');
  });

  await record('ai_messages', async () => {
    const cols = tableColumns(sqlite, 'ai_messages');
    const rows = sqlite.prepare(`SELECT * FROM ai_messages`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'ai_messages', rows, '(id)');
  });

  await record('ai_tool_events', async () => {
    const cols = tableColumns(sqlite, 'ai_tool_events');
    const rows = sqlite.prepare(`SELECT * FROM ai_tool_events`).all().map((r) => pick(r, cols));
    return insertRows(pool, 'ai_tool_events', rows, '(id)');
  });

  await record('ai_hook_dedupe', async () => {
    const cols = tableColumns(sqlite, 'ai_hook_dedupe');
    const rows = sqlite.prepare(`SELECT * FROM ai_hook_dedupe`).all().map((r) => ({
      employee_id: EMPLOYEE_ID,
      ...pick(r, cols),
    }));
    return insertRows(pool, 'ai_hook_dedupe', rows, '(employee_id, dedupe_key)');
  });

  await record('ai_import_runs', async () => {
    const cols = tableColumns(sqlite, 'ai_import_runs');
    const rows = sqlite.prepare(`SELECT * FROM ai_import_runs`).all().map((r) => ({
      ...pick(r, cols),
      employee_id: EMPLOYEE_ID,
    }));
    return insertRows(pool, 'ai_import_runs', rows, '(id)');
  });

  // Rebuild activity_search from migrated events (idempotent upsert)
  await record('activity_search_rebuild_events', async () => {
    const res = await pool.query(
      `
      INSERT INTO activity_search (
        doc_id, doc_type, employee_id, device_id, title, body, source, day, search_vector
      )
      SELECT
        e.id,
        'event',
        $1,
        e.device_id,
        COALESCE(e.app_name, e.type),
        trim(both ' ' FROM concat_ws(' ', e.type, e.app_name, e.bundle_identifier, e.source)),
        e.source,
        substr(e.timestamp, 1, 10),
        to_tsvector('english', coalesce(e.app_name, '') || ' ' || coalesce(e.type, '') || ' ' || coalesce(e.source, ''))
      FROM events e
      ON CONFLICT (doc_type, doc_id) DO UPDATE SET
        title = EXCLUDED.title,
        body = EXCLUDED.body,
        source = EXCLUDED.source,
        day = EXCLUDED.day,
        device_id = EXCLUDED.device_id,
        employee_id = EXCLUDED.employee_id,
        search_vector = EXCLUDED.search_vector
      `,
      [EMPLOYEE_ID]
    );
    return {
      source: Number(res.rowCount || 0),
      inserted: Number(res.rowCount || 0),
      skipped: 0,
      failures: [],
      note: 'upserted from events',
    };
  });

  await record('activity_search_rebuild_memories', async () => {
    const res = await pool.query(
      `
      INSERT INTO activity_search (
        doc_id, doc_type, employee_id, device_id, title, body, source, day, search_vector
      )
      SELECT
        m.id,
        'memory',
        m.employee_id,
        NULL,
        m.title,
        m.body,
        m.kind,
        substr(m.created_at, 1, 10),
        to_tsvector('english', coalesce(m.title, '') || ' ' || coalesce(m.body, ''))
      FROM memories m
      ON CONFLICT (doc_type, doc_id) DO UPDATE SET
        title = EXCLUDED.title,
        body = EXCLUDED.body,
        source = EXCLUDED.source,
        day = EXCLUDED.day,
        employee_id = EXCLUDED.employee_id,
        search_vector = EXCLUDED.search_vector
      `
    );
    return {
      source: Number(res.rowCount || 0),
      inserted: Number(res.rowCount || 0),
      skipped: 0,
      failures: [],
      note: 'upserted from memories',
    };
  });

  // Validation counts
  const validateTables = [
    'events',
    'app_sessions',
    'tab_sessions',
    'idle_periods',
    'tracking_gaps',
    'daily_summaries',
    'ai_sessions',
    'ai_messages',
    'ai_tool_events',
    'ai_hook_dedupe',
    'devices',
    'device_credentials',
    'work_sessions',
    'work_session_evidence',
    'manual_tasks',
    'memories',
    'tasks',
    'paca_attribution_intervals',
    'paca_status_history',
    'paca_task_latest_status',
    'paca_card_overrides',
    'weekly_time_reports',
    'weekly_time_report_cards',
  ];

  report.validation = {};
  for (const t of validateTables) {
    const src = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    const pg = await pool.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
    report.validation[t] = {
      sqlite_source: Number(src),
      postgres_total: Number(pg.rows[0].n),
      etl_inserted: report.tables[t]?.inserted ?? null,
      etl_skipped: report.tables[t]?.skipped ?? null,
      etl_failed: report.tables[t]?.failures?.length ?? 0,
    };
  }

  // Ownership null checks
  const nullChecks = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM events WHERE device_id IS NULL) AS events_null_device,
      (SELECT COUNT(*) FROM ai_sessions WHERE employee_id IS NULL) AS ai_null_employee,
      (SELECT COUNT(*) FROM work_sessions WHERE employee_id IS NULL) AS work_null_employee,
      (SELECT COUNT(*) FROM idle_periods WHERE device_id IS NULL) AS idle_null_device
  `);
  report.ownership_nulls = nullChecks.rows[0];

  report.finished_at = new Date().toISOString();
  report.ok =
    report.failures.length === 0 &&
    Number(report.ownership_nulls.events_null_device) === 0 &&
    Number(report.ownership_nulls.ai_null_employee) === 0 &&
    Number(report.ownership_nulls.work_null_employee) === 0 &&
    Number(report.ownership_nulls.idle_null_device) === 0;

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[etl] report written to ${REPORT_PATH}`);
  console.log(`[etl] ok=${report.ok} failures=${report.failures.length}`);

  sqlite.close();
  await pool.end();
  process.exit(report.ok ? 0 : 2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
