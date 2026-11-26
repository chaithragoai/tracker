-- Mac Activity Tracker — PostgreSQL 16 schema (Phase 1)
-- Classified ownership (Option 3). Empty foundation only — no data migration.
-- Applied by Postgres Docker entrypoint on first volume init.
--
-- Categories:
--   GLOBAL   — system / not employee- or device-scoped
--   EMPLOYEE — employee_id (or inherit via parent FK)
--   DEVICE   — device_id only (employee via devices.employee_id)
--   DERIVED  — rebuildable cache (scoped when persisted)

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ---------------------------------------------------------------------------
-- GLOBAL
-- ---------------------------------------------------------------------------

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE enrollment_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  token_salt TEXT NOT NULL,
  display_name_hint TEXT,
  expires_at TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  revoked_at TEXT,
  consumed_device_id TEXT
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  actor TEXT,
  device_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_audit_logs_created ON audit_logs (created_at);

-- ---------------------------------------------------------------------------
-- EMPLOYEE + DEVICE identity foundations
-- employees.id is a permanent UUID; display_name is label only (not identity).
-- ---------------------------------------------------------------------------

CREATE TABLE employees (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  employee_id TEXT REFERENCES employees (id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  os TEXT,
  os_version TEXT,
  agent_version TEXT,
  enrollment_status TEXT NOT NULL DEFAULT 'active',
  employee_display_name TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  last_check_in_at TEXT,
  last_mac_event_at TEXT,
  last_chrome_event_at TEXT,
  revoked_at TEXT
);

CREATE INDEX idx_devices_status ON devices (enrollment_status);
CREATE INDEX idx_devices_employee ON devices (employee_id);

CREATE TABLE device_credentials (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL,
  secret_salt TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  revoked_at TEXT
);

CREATE INDEX idx_device_credentials_device ON device_credentials (device_id);

-- ---------------------------------------------------------------------------
-- DEVICE-owned capture
-- ---------------------------------------------------------------------------

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  type TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'unknown',
  app_name TEXT,
  bundle_identifier TEXT,
  process_identifier INTEGER,
  session_id TEXT,
  tab_session_id TEXT,
  duration_seconds DOUBLE PRECISION,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL
);

CREATE INDEX idx_events_timestamp ON events (timestamp);
CREATE INDEX idx_events_type ON events (type);
CREATE INDEX idx_events_bundle ON events (bundle_identifier);
CREATE INDEX idx_events_session ON events (session_id);
CREATE INDEX idx_events_device ON events (device_id);

CREATE TABLE app_sessions (
  id TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  bundle_identifier TEXT,
  process_identifier INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_seconds DOUBLE PRECISION,
  was_idle SMALLINT NOT NULL DEFAULT 0,
  end_reason TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL,
  window_title TEXT,
  project_hint TEXT
);

CREATE INDEX idx_app_sessions_started ON app_sessions (started_at);
CREATE INDEX idx_app_sessions_bundle ON app_sessions (bundle_identifier);
CREATE INDEX idx_app_sessions_device ON app_sessions (device_id);

CREATE TABLE tab_sessions (
  id TEXT PRIMARY KEY,
  browser TEXT NOT NULL,
  tab_id INTEGER,
  title TEXT,
  url TEXT,
  domain TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_seconds DOUBLE PRECISION,
  end_reason TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL,
  engagement_score DOUBLE PRECISION NOT NULL DEFAULT 0
);

CREATE INDEX idx_tab_sessions_started ON tab_sessions (started_at);
CREATE INDEX idx_tab_sessions_domain ON tab_sessions (domain);
CREATE INDEX idx_tab_sessions_device ON tab_sessions (device_id);

CREATE TABLE idle_periods (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_seconds DOUBLE PRECISION,
  interrupted_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL
);

CREATE INDEX idx_idle_periods_device ON idle_periods (device_id);

CREATE TABLE tracking_gaps (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_seconds DOUBLE PRECISION,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL
);

CREATE INDEX idx_tracking_gaps_device ON tracking_gaps (device_id);

-- Per-device status (replaces SQLite singleton id = 1)
CREATE TABLE tracker_status (
  device_id TEXT PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'stopped',
  current_app_name TEXT,
  current_bundle_identifier TEXT,
  current_tab_title TEXT,
  current_tab_url TEXT,
  last_event_at TEXT,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  last_mac_event_at TEXT,
  last_chrome_event_at TEXT,
  extension_last_seen_at TEXT,
  extension_connected SMALLINT NOT NULL DEFAULT 0
);

-- ---------------------------------------------------------------------------
-- DERIVED (rebuildable cache) — scoped by device + day
-- ---------------------------------------------------------------------------

CREATE TABLE daily_summaries (
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  active_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  idle_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  app_breakdown_json TEXT NOT NULL DEFAULT '{}',
  domain_breakdown_json TEXT NOT NULL DEFAULT '{}',
  operation_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  gap_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  PRIMARY KEY (device_id, day)
);

-- Search corpus (FTS5 replacement). Rebuild from source tables in a later phase.
CREATE TABLE activity_search (
  doc_id TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  employee_id TEXT REFERENCES employees (id) ON DELETE CASCADE,
  device_id TEXT REFERENCES devices (id) ON DELETE SET NULL,
  title TEXT,
  body TEXT,
  source TEXT,
  day TEXT,
  search_vector tsvector,
  PRIMARY KEY (doc_type, doc_id)
);

CREATE INDEX idx_activity_search_vector ON activity_search USING GIN (search_vector);
CREATE INDEX idx_activity_search_employee ON activity_search (employee_id);

-- ---------------------------------------------------------------------------
-- EMPLOYEE-owned
-- ---------------------------------------------------------------------------

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  UNIQUE (employee_id, name)
);

CREATE TABLE activity_labels (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_activity_labels_target ON activity_labels (target_type, target_id);
CREATE INDEX idx_activity_labels_employee ON activity_labels (employee_id);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  due_at TEXT,
  project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'user',
  confirmed SMALLINT NOT NULL DEFAULT 1,
  linked_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_tasks_status ON tasks (status);
CREATE INDEX idx_tasks_employee ON tasks (employee_id);

CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_memories_employee ON memories (employee_id);

CREATE TABLE daily_briefings (
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  content_json TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'deterministic',
  PRIMARY KEY (employee_id, day)
);

CREATE TABLE manual_tasks (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE INDEX idx_manual_tasks_status ON manual_tasks (status, updated_at DESC);
CREATE INDEX idx_manual_tasks_employee ON manual_tasks (employee_id);

CREATE TABLE work_sessions (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  estimated_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  summary TEXT,
  problems_json TEXT NOT NULL DEFAULT '[]',
  fixes_json TEXT NOT NULL DEFAULT '[]',
  tests_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'inferred',
  confidence TEXT NOT NULL DEFAULT 'low',
  user_edited SMALLINT NOT NULL DEFAULT 0,
  project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
  merged_into_id TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  phase TEXT,
  classification_reason TEXT,
  classification_source TEXT,
  classified_at TEXT
);

CREATE INDEX idx_work_sessions_day ON work_sessions (day);
CREATE INDEX idx_work_sessions_started ON work_sessions (started_at);
CREATE INDEX idx_work_sessions_employee ON work_sessions (employee_id);

CREATE TABLE work_session_evidence (
  id TEXT PRIMARY KEY,
  work_session_id TEXT NOT NULL REFERENCES work_sessions (id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL,
  evidence_id TEXT,
  label TEXT,
  detail TEXT,
  fact_type TEXT NOT NULL DEFAULT 'observed',
  started_at TEXT,
  ended_at TEXT,
  seconds DOUBLE PRECISION,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_work_evidence_session ON work_session_evidence (work_session_id);

CREATE TABLE work_notes (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  work_session_id TEXT REFERENCES work_sessions (id) ON DELETE SET NULL,
  day TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_work_notes_day ON work_notes (day);
CREATE INDEX idx_work_notes_employee ON work_notes (employee_id);

CREATE TABLE work_classifications (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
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
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_work_classifications_day ON work_classifications (day, classified_at);
CREATE INDEX idx_work_classifications_subject ON work_classifications (subject_type, subject_id);
CREATE INDEX idx_work_classifications_employee ON work_classifications (employee_id);

CREATE TABLE work_cards (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  card_key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  source TEXT NOT NULL DEFAULT 'manual',
  external_ref TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  UNIQUE (employee_id, card_key)
);

CREATE INDEX idx_work_cards_status ON work_cards (status);
CREATE INDEX idx_work_cards_employee ON work_cards (employee_id);

CREATE TABLE work_card_timer_intervals (
  id TEXT PRIMARY KEY,
  card_id TEXT REFERENCES work_cards (id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  closed_reason TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_work_card_timers_card ON work_card_timer_intervals (card_id, started_at);

CREATE TABLE work_card_runtime (
  employee_id TEXT PRIMARY KEY REFERENCES employees (id) ON DELETE CASCADE,
  selected_card_id TEXT REFERENCES work_cards (id) ON DELETE SET NULL,
  timer_status TEXT NOT NULL DEFAULT 'idle',
  active_interval_id TEXT,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE TABLE work_card_evidence (
  id TEXT PRIMARY KEY,
  card_id TEXT REFERENCES work_cards (id) ON DELETE SET NULL,
  evidence_type TEXT NOT NULL,
  evidence_id TEXT,
  source TEXT NOT NULL DEFAULT 'tracker',
  confidence TEXT NOT NULL DEFAULT 'inferred',
  phase TEXT,
  started_at TEXT,
  ended_at TEXT,
  seconds DOUBLE PRECISION,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_work_card_evidence_card ON work_card_evidence (card_id, started_at);

CREATE TABLE paca_attribution_state (
  employee_id TEXT PRIMARY KEY REFERENCES employees (id) ON DELETE CASCADE,
  paca_task_id TEXT,
  card_key TEXT,
  title TEXT,
  project_name TEXT,
  status_label TEXT,
  active_interval_id TEXT,
  selected_at TEXT,
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  ineligible_reason TEXT,
  ineligible_status TEXT,
  ineligible_at TEXT
);

CREATE TABLE paca_attribution_intervals (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  paca_task_id TEXT NOT NULL,
  card_key TEXT,
  title TEXT,
  project_name TEXT,
  status_label TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  closed_reason TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_paca_attr_task ON paca_attribution_intervals (paca_task_id, started_at);
CREATE INDEX idx_paca_attr_employee ON paca_attribution_intervals (employee_id);

CREATE TABLE paca_card_overrides (
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  paca_task_id TEXT NOT NULL,
  card_key TEXT,
  title TEXT,
  manual_story_points DOUBLE PRECISION,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  PRIMARY KEY (employee_id, paca_task_id)
);

CREATE INDEX idx_paca_card_overrides_card_key ON paca_card_overrides (card_key);

CREATE TABLE paca_task_latest_status (
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  paca_task_id TEXT NOT NULL,
  card_key TEXT,
  title TEXT,
  project_id TEXT,
  project_name TEXT,
  status_id TEXT,
  status_name TEXT,
  status_category TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  missing_since TEXT,
  last_poll_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (employee_id, paca_task_id)
);

CREATE TABLE paca_status_sync_runs (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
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

CREATE INDEX idx_paca_status_sync_runs_started ON paca_status_sync_runs (started_at DESC);
CREATE INDEX idx_paca_status_sync_runs_employee ON paca_status_sync_runs (employee_id);

CREATE TABLE paca_status_history (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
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
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_paca_status_history_task_time ON paca_status_history (paca_task_id, observed_at);
CREATE INDEX idx_paca_status_history_observed ON paca_status_history (observed_at);
CREATE INDEX idx_paca_status_history_employee ON paca_status_history (employee_id);

CREATE TABLE weekly_time_reports (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  week_start_local TEXT NOT NULL,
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
  updated_at TEXT NOT NULL,
  UNIQUE (employee_id, week_start_local)
);

CREATE INDEX idx_weekly_time_reports_status ON weekly_time_reports (status, submitted_at);
CREATE INDEX idx_weekly_time_reports_employee ON weekly_time_reports (employee_id);

CREATE TABLE weekly_time_report_cards (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES weekly_time_reports (id) ON DELETE CASCADE,
  paca_task_id TEXT NOT NULL,
  card_key TEXT,
  title TEXT,
  story_points DOUBLE PRECISION,
  allocated_categories_json TEXT NOT NULL,
  edited_categories_json TEXT NOT NULL,
  edited_daily_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (report_id, paca_task_id)
);

CREATE INDEX idx_weekly_time_report_cards_report ON weekly_time_report_cards (report_id);

CREATE TABLE ai_sessions (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  source TEXT NOT NULL,
  channel TEXT NOT NULL,
  external_conversation_id TEXT,
  title TEXT,
  started_at TEXT,
  ended_at TEXT,
  paca_task_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_ai_sessions_channel ON ai_sessions (channel, started_at);
CREATE INDEX idx_ai_sessions_provider ON ai_sessions (provider, started_at);
CREATE INDEX idx_ai_sessions_external ON ai_sessions (external_conversation_id);
CREATE INDEX idx_ai_sessions_employee ON ai_sessions (employee_id);

CREATE TABLE ai_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_sessions (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  external_message_id TEXT,
  content_redacted TEXT,
  content_length INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_ai_messages_session ON ai_messages (session_id, occurred_at);
CREATE UNIQUE INDEX idx_ai_messages_session_external
  ON ai_messages (session_id, external_message_id)
  WHERE external_message_id IS NOT NULL;

CREATE TABLE ai_tool_events (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES ai_sessions (id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  tool_name TEXT,
  summary TEXT,
  exit_code INTEGER,
  path_basename TEXT,
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_ai_tool_events_session ON ai_tool_events (session_id, occurred_at);

CREATE TABLE ai_hook_dedupe (
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  hook_event_name TEXT NOT NULL,
  conversation_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  PRIMARY KEY (employee_id, dedupe_key)
);

CREATE INDEX idx_ai_hook_dedupe_conv ON ai_hook_dedupe (conversation_id, hook_event_name);

CREATE TABLE ai_import_runs (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  filename TEXT,
  status TEXT NOT NULL,
  conversations_seen INTEGER NOT NULL DEFAULT 0,
  messages_inserted INTEGER NOT NULL DEFAULT 0,
  messages_skipped INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT,
  paca_task_id TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

CREATE INDEX idx_ai_import_runs_employee ON ai_import_runs (employee_id);

-- Schema baseline version (mirrors SQLite feature set through v17 + PG foundations)
INSERT INTO schema_migrations (version) VALUES (100)
ON CONFLICT (version) DO NOTHING;
