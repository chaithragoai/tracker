import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

export function defaultDbPath() {
  const home = process.env.HOME || process.env.USERPROFILE || '.';
  const dir = path.join(home, 'Library', 'Application Support', 'MacActivityTracker');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'tracker.sqlite');
}

export function openDatabase(dbPath = process.env.TRACKER_DB || defaultDbPath()) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  // Backup existing DB before applying v3+ migrations (skip temp test DBs without prior file).
  if (fs.existsSync(dbPath)) {
    try {
      const probe = new Database(dbPath, { readonly: true, fileMustExist: true });
      let ver = 0;
      try {
        const row = probe.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get();
        ver = row ? Number(row.version) : 0;
      } catch {
        ver = 0;
      }
      probe.close();
      if (ver < 3 && process.env.TRACKER_SKIP_BACKUP !== '1') {
        const { backupDatabaseIfNeeded } = awaitableBackup();
        backupDatabaseIfNeeded(dbPath);
      }
    } catch {
      // New or unreadable — migrate will create schema
    }
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function awaitableBackup() {
  // Lazy require to avoid circular imports during tests
  return {
    backupDatabaseIfNeeded(dbPath) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = path.join(path.dirname(dbPath), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const dest = path.join(backupDir, `tracker-pre-v3-${stamp}.sqlite`);
      fs.copyFileSync(dbPath, dest);
      return dest;
    },
  };
}

function currentVersion(db) {
  const row = db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get();
  return row ? Number(row.version) : 0;
}

function columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function addColumnIfMissing(db, table, column, typeSql) {
  if (!columnExists(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeSql}`);
  }
}

export function migrate(db) {
  const sql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(sql);
  if (currentVersion(db) < 1) {
    db.prepare('INSERT INTO schema_migrations (version) VALUES (1)').run();
  }

  if (currentVersion(db) < 2) {
    addColumnIfMissing(db, 'tracker_status', 'last_mac_event_at', 'TEXT');
    addColumnIfMissing(db, 'tracker_status', 'last_chrome_event_at', 'TEXT');
    addColumnIfMissing(db, 'tracker_status', 'extension_last_seen_at', 'TEXT');
    addColumnIfMissing(db, 'tracker_status', 'extension_connected', 'INTEGER NOT NULL DEFAULT 0');

    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS activity_labels (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        project_id TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_activity_labels_target ON activity_labels(target_type, target_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        due_at TEXT,
        project_id TEXT,
        source TEXT NOT NULL DEFAULT 'user',
        confirmed INTEGER NOT NULL DEFAULT 1,
        linked_event_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        project_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS daily_briefings (
        day TEXT PRIMARY KEY,
        generated_at TEXT NOT NULL,
        content_json TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'deterministic'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS activity_fts USING fts5(
        doc_id,
        doc_type,
        title,
        body,
        source,
        day,
        tokenize='porter'
      );
    `);

    db.prepare('INSERT INTO schema_migrations (version) VALUES (2)').run();
  }

  if (currentVersion(db) < 3) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        os TEXT,
        os_version TEXT,
        agent_version TEXT,
        enrollment_status TEXT NOT NULL DEFAULT 'active',
        employee_display_name TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        last_check_in_at TEXT,
        last_mac_event_at TEXT,
        last_chrome_event_at TEXT,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(enrollment_status);

      CREATE TABLE IF NOT EXISTS device_credentials (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        secret_salt TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        revoked_at TEXT,
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_device_credentials_device ON device_credentials(device_id);

      CREATE TABLE IF NOT EXISTS enrollment_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        token_salt TEXT NOT NULL,
        display_name_hint TEXT,
        expires_at TEXT NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 1,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        revoked_at TEXT,
        consumed_device_id TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor TEXT,
        device_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);
    `);

    addColumnIfMissing(db, 'events', 'device_id', 'TEXT');
    addColumnIfMissing(db, 'app_sessions', 'device_id', 'TEXT');
    addColumnIfMissing(db, 'tab_sessions', 'device_id', 'TEXT');

    db.exec(`CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_app_sessions_device ON app_sessions(device_id);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_tab_sessions_device ON tab_sessions(device_id);`);

    db.prepare('INSERT INTO schema_migrations (version) VALUES (3)').run();
  }

  if (currentVersion(db) < 4) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_sessions (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'other',
        started_at TEXT NOT NULL,
        ended_at TEXT,
        estimated_seconds REAL NOT NULL DEFAULT 0,
        summary TEXT,
        problems_json TEXT NOT NULL DEFAULT '[]',
        fixes_json TEXT NOT NULL DEFAULT '[]',
        tests_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'inferred',
        confidence TEXT NOT NULL DEFAULT 'low',
        user_edited INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        merged_into_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_work_sessions_day ON work_sessions(day);
      CREATE INDEX IF NOT EXISTS idx_work_sessions_started ON work_sessions(started_at);

      CREATE TABLE IF NOT EXISTS work_session_evidence (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL,
        evidence_type TEXT NOT NULL,
        evidence_id TEXT,
        label TEXT,
        detail TEXT,
        fact_type TEXT NOT NULL DEFAULT 'observed',
        started_at TEXT,
        ended_at TEXT,
        seconds REAL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(work_session_id) REFERENCES work_sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_work_evidence_session ON work_session_evidence(work_session_id);

      CREATE TABLE IF NOT EXISTS work_notes (
        id TEXT PRIMARY KEY,
        work_session_id TEXT,
        day TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(work_session_id) REFERENCES work_sessions(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_work_notes_day ON work_notes(day);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (4)').run();
  }

  if (currentVersion(db) < 5) {
    addColumnIfMissing(db, 'app_sessions', 'window_title', 'TEXT');
    addColumnIfMissing(db, 'app_sessions', 'project_hint', 'TEXT');
    addColumnIfMissing(db, 'tab_sessions', 'engagement_score', 'REAL NOT NULL DEFAULT 0');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (5)').run();
  }

  // Phase 1 — manual work cards + timers (Paca/AI integrations stubbed in metadata only)
  if (currentVersion(db) < 6) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_cards (
        id TEXT PRIMARY KEY,
        card_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        source TEXT NOT NULL DEFAULT 'manual',
        external_ref TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS work_card_timer_intervals (
        id TEXT PRIMARY KEY,
        card_id TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        closed_reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(card_id) REFERENCES work_cards(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS work_card_runtime (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        selected_card_id TEXT,
        timer_status TEXT NOT NULL DEFAULT 'idle',
        active_interval_id TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(selected_card_id) REFERENCES work_cards(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS work_card_evidence (
        id TEXT PRIMARY KEY,
        card_id TEXT,
        evidence_type TEXT NOT NULL,
        evidence_id TEXT,
        source TEXT NOT NULL DEFAULT 'tracker',
        confidence TEXT NOT NULL DEFAULT 'inferred',
        phase TEXT,
        started_at TEXT,
        ended_at TEXT,
        seconds REAL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(card_id) REFERENCES work_cards(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_work_cards_status ON work_cards(status);
      CREATE INDEX IF NOT EXISTS idx_work_cards_key ON work_cards(card_key);
      CREATE INDEX IF NOT EXISTS idx_work_card_timers_card ON work_card_timer_intervals(card_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_work_card_evidence_card ON work_card_evidence(card_id, started_at);
    `);
    db.prepare(`
      INSERT OR IGNORE INTO work_card_runtime (id, selected_card_id, timer_status, active_interval_id, updated_at)
      VALUES (1, NULL, 'idle', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `).run();
    db.prepare('INSERT INTO schema_migrations (version) VALUES (6)').run();
  }

  // Sticky Paca attribution — selection windows only; no Paca writes
  if (currentVersion(db) < 7) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS paca_attribution_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paca_task_id TEXT,
        card_key TEXT,
        title TEXT,
        project_name TEXT,
        status_label TEXT,
        active_interval_id TEXT,
        selected_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS paca_attribution_intervals (
        id TEXT PRIMARY KEY,
        paca_task_id TEXT NOT NULL,
        card_key TEXT,
        title TEXT,
        project_name TEXT,
        status_label TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        closed_reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX IF NOT EXISTS idx_paca_attr_task ON paca_attribution_intervals(paca_task_id, started_at);
    `);
    db.prepare(`
      INSERT OR IGNORE INTO paca_attribution_state
        (id, paca_task_id, card_key, title, project_name, status_label, active_interval_id, selected_at, updated_at)
      VALUES (1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `).run();
    db.prepare('INSERT INTO schema_migrations (version) VALUES (7)').run();
  }

  // Phase A — additive AI activity evidence tables (no drops, no data wipe)
  if (currentVersion(db) < 8) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_sessions (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        source TEXT NOT NULL,
        channel TEXT NOT NULL,
        external_conversation_id TEXT,
        title TEXT,
        started_at TEXT,
        ended_at TEXT,
        paca_task_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS ai_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        external_message_id TEXT,
        content_redacted TEXT,
        content_length INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT,
        occurred_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(session_id) REFERENCES ai_sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS ai_tool_events (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        event_type TEXT NOT NULL,
        tool_name TEXT,
        summary TEXT,
        exit_code INTEGER,
        path_basename TEXT,
        occurred_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY(session_id) REFERENCES ai_sessions(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ai_sessions_channel ON ai_sessions(channel, started_at);
      CREATE INDEX IF NOT EXISTS idx_ai_sessions_provider ON ai_sessions(provider, started_at);
      CREATE INDEX IF NOT EXISTS idx_ai_messages_session ON ai_messages(session_id, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_ai_tool_events_session ON ai_tool_events(session_id, occurred_at);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (8)').run();
  }

  // Phase B — Cursor Hooks dedupe index (additive only)
  if (currentVersion(db) < 9) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_hook_dedupe (
        dedupe_key TEXT PRIMARY KEY,
        hook_event_name TEXT NOT NULL,
        conversation_id TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX IF NOT EXISTS idx_ai_hook_dedupe_conv ON ai_hook_dedupe(conversation_id, hook_event_name);
      CREATE INDEX IF NOT EXISTS idx_ai_sessions_external ON ai_sessions(external_conversation_id);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (9)').run();
  }

  // Phase C — ChatGPT export import: unique message ids + import run log (additive)
  if (currentVersion(db) < 10) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_messages_session_external
        ON ai_messages(session_id, external_message_id)
        WHERE external_message_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS ai_import_runs (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        filename TEXT,
        status TEXT NOT NULL,
        conversations_seen INTEGER NOT NULL DEFAULT 0,
        messages_inserted INTEGER NOT NULL DEFAULT 0,
        messages_skipped INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT,
        paca_task_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (10)').run();
  }

  // Phase 2 — work classification metadata (additive; no drops)
  if (currentVersion(db) < 11) {
    try {
      db.exec(`ALTER TABLE work_sessions ADD COLUMN phase TEXT`);
    } catch {
      // column may already exist
    }
    try {
      db.exec(`ALTER TABLE work_sessions ADD COLUMN classification_reason TEXT`);
    } catch {
      /* ignore */
    }
    try {
      db.exec(`ALTER TABLE work_sessions ADD COLUMN classification_source TEXT`);
    } catch {
      /* ignore */
    }
    try {
      db.exec(`ALTER TABLE work_sessions ADD COLUMN classified_at TEXT`);
    } catch {
      /* ignore */
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_classifications (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT,
        phase TEXT NOT NULL,
        category TEXT,
        confidence TEXT NOT NULL,
        reason TEXT,
        source TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        classified_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_work_classifications_day ON work_classifications(day, classified_at);
      CREATE INDEX IF NOT EXISTS idx_work_classifications_subject ON work_classifications(subject_type, subject_id);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (11)').run();
  }

  // Step A — local Paca card overrides (manual story points). Additive only.
  // Justified: persist manual SP across refreshes/restarts when Paca API has none.
  if (currentVersion(db) < 12) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS paca_card_overrides (
        paca_task_id TEXT PRIMARY KEY,
        card_key TEXT,
        title TEXT,
        manual_story_points REAL,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_paca_card_overrides_card_key
        ON paca_card_overrides(card_key);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (12)').run();
  }

  // Step E — local weekly time report submissions (edits + immutable measured snapshot)
  if (currentVersion(db) < 13) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS weekly_time_reports (
        id TEXT PRIMARY KEY,
        week_start_local TEXT NOT NULL UNIQUE,
        week_end_local TEXT NOT NULL,
        status TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        measured_json TEXT NOT NULL,
        allocated_json TEXT NOT NULL,
        review_json TEXT NOT NULL,
        edited_totals_json TEXT NOT NULL DEFAULT '{}',
        notes TEXT,
        submitted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_weekly_time_reports_status
        ON weekly_time_reports(status, submitted_at);

      CREATE TABLE IF NOT EXISTS weekly_time_report_cards (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        paca_task_id TEXT NOT NULL,
        card_key TEXT,
        title TEXT,
        story_points REAL,
        allocated_categories_json TEXT NOT NULL,
        edited_categories_json TEXT NOT NULL,
        UNIQUE(report_id, paca_task_id),
        FOREIGN KEY(report_id) REFERENCES weekly_time_reports(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_weekly_time_report_cards_report
        ON weekly_time_report_cards(report_id);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (13)').run();
  }

  // Step G — local Paca status observations / transitions (read-only poll snapshots)
  if (currentVersion(db) < 14) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS paca_status_sync_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        task_count INTEGER NOT NULL DEFAULT 0,
        transition_count INTEGER NOT NULL DEFAULT 0,
        baseline_count INTEGER NOT NULL DEFAULT 0,
        missing_count INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_paca_status_sync_runs_started
        ON paca_status_sync_runs(started_at DESC);

      CREATE TABLE IF NOT EXISTS paca_task_latest_status (
        paca_task_id TEXT PRIMARY KEY,
        card_key TEXT,
        title TEXT,
        project_id TEXT,
        project_name TEXT,
        status_id TEXT,
        status_name TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        missing_since TEXT,
        last_poll_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paca_status_history (
        id TEXT PRIMARY KEY,
        paca_task_id TEXT NOT NULL,
        card_key TEXT,
        title TEXT,
        project_id TEXT,
        project_name TEXT,
        status_id TEXT,
        status_name TEXT,
        previous_status_id TEXT,
        previous_status_name TEXT,
        observed_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        poll_id TEXT,
        source TEXT NOT NULL DEFAULT 'paca_poll',
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_paca_status_history_task_time
        ON paca_status_history(paca_task_id, observed_at);
      CREATE INDEX IF NOT EXISTS idx_paca_status_history_observed
        ON paca_status_history(observed_at);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (14)').run();
  }

  // Step I — store Paca status category on latest snapshot (terminal = category "done")
  if (currentVersion(db) < 15) {
    try {
      db.exec(`ALTER TABLE paca_task_latest_status ADD COLUMN status_category TEXT`);
    } catch {
      /* column may already exist */
    }
    try {
      db.exec(`ALTER TABLE paca_attribution_state ADD COLUMN ineligible_reason TEXT`);
    } catch {
      /* ignore */
    }
    try {
      db.exec(`ALTER TABLE paca_attribution_state ADD COLUMN ineligible_status TEXT`);
    } catch {
      /* ignore */
    }
    try {
      db.exec(`ALTER TABLE paca_attribution_state ADD COLUMN ineligible_at TEXT`);
    } catch {
      /* ignore */
    }
    db.prepare('INSERT INTO schema_migrations (version) VALUES (15)').run();
  }

  // Weekly report draft daily hour overrides (timesheet edits; does not rewrite measured activity)
  if (currentVersion(db) < 16) {
    try {
      db.exec(`ALTER TABLE weekly_time_report_cards ADD COLUMN edited_daily_json TEXT NOT NULL DEFAULT '{}'`);
    } catch {
      /* column may already exist */
    }
    db.prepare('INSERT INTO schema_migrations (version) VALUES (16)').run();
  }

  // Local manual tasks (verbal / non-PACA work) — sticky attribution uses MANUAL-### ids
  if (currentVersion(db) < 17) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS manual_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_manual_tasks_status
        ON manual_tasks(status, updated_at DESC);
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (17)').run();
  }
}

export function closeDatabase(db) {
  db.close();
}
