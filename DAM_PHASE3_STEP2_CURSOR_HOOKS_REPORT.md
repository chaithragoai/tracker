# DAM Phase 3 – Step 2: Cursor Coding Hooks Integration

**Date:** 2026-11-30 (IST ~13:35–13:45)  
**Cursor version:** **3.25.6** (`/Applications/Cursor.app`, package.json)  
**Prior:** Step 1 window titles SUCCESSFUL (`DAM_PHASE3_STEP1_FINAL_VERIFICATION_REPORT.md`)

---

## Final verdict: **SUCCESSFUL**

Real Cursor Agent actions (file edit, shell, tool use, agent thought) were traced:

**Cursor → hooks.json → `dam-forward.py` → `POST /api/ai-capture/cursor-hook` → PostgreSQL `ai_*` tables.**

This is **coding-evidence capture via Agent/Tab hooks**, not “every keystroke / every manual Save.” Manual editor saves without Agent/Tab do **not** emit `afterFileEdit` (Cursor product limitation).

---

## 1. Inspection (before changes)

| Item | Finding |
|------|---------|
| Prior `~/.cursor/hooks.json` | **Absent** (Phase 2) |
| Prior project `.cursor/hooks.json` | **Absent** |
| DAM receiver | `POST /api/ai-capture/cursor-hook` — `src/http.js` ~L645–672 |
| Ingest | `src/services/cursorHooks.js` — consent, dedupe, `ai_sessions` / `ai_tool_events` / `ai_messages` |
| Host settings consents | `cursorCaptureConsent: true` |
| Live API `/api/settings` **before** fix | All AI consents **false** (Docker defaults) — **blocking** |
| PG baseline | Last `ai_tool_events` / `ai_hook_dedupe`: **2026-10-23** |

### Supported Cursor hooks (docs + v3.25.6)

From [Cursor Hooks docs](https://cursor.com/docs/hooks): Agent hooks include `sessionStart`/`sessionEnd`, `preToolUse`/`postToolUse`/`postToolUseFailure`, shell/MCP before/after, `afterFileEdit`, `beforeSubmitPrompt`, `afterAgentResponse`/`afterAgentThought`, `preCompact`, `stop`, subagent hooks; Tab: `afterTabFileEdit`; App: `workspaceOpen`.

### Wired to DAM (server `CAPTURED_HOOK_EVENTS`)

| Hook | Wired in user `hooks.json` | Server stores as |
|------|----------------------------|------------------|
| `sessionStart` / `sessionEnd` | Yes | `session_start` / `session_end` |
| `beforeSubmitPrompt` | Yes | `ai_messages` (user) |
| `afterAgentResponse` | Yes | `ai_messages` (assistant) |
| `afterAgentThought` | Yes | `agent_thought` |
| `postToolUse` / `postToolUseFailure` | Yes | `tool_use` / `tool_failure` |
| `afterShellExecution` | Yes | `shell` |
| `afterFileEdit` / `afterTabFileEdit` | Yes | `file_edit` / `tab_file_edit` |
| `afterMCPExecution` | Yes | `mcp_use` / `mcp_failure` |
| `preCompact` / `stop` | Yes | `pre_compact` / `stop` |
| `subagentStart` / `subagentStop` | Yes | `subagent_start` / `subagent_stop` |

### Not wired (server would return `unsupported_hook`)

`preToolUse`, `beforeShellExecution`, `beforeMCPExecution`, `beforeReadFile`, `beforeTabFileRead`, `workspaceOpen` — observational DAM path does not ingest these; blocking hooks are intentionally omitted so DAM never gates the agent.

---

## 2. Configuration changes

### Backup

| Path | Contents |
|------|----------|
| `~/Library/Application Support/MacActivityTracker/backups/cursor-hooks-before-phase3-step2-2026-11-30T08-05-00Z/` | `PRIOR_STATE.txt` (no prior hooks), `host-settings.json`, installed copies of `hooks.json` + forwarder |

### Created / installed

| File | Role |
|------|------|
| `~/.cursor/hooks.json` | User-level hooks (global) → absolute path to forwarder |
| `scripts/cursor-hooks/hooks.json` | Same config, versioned in repo |
| `scripts/cursor-hooks/dam-forward.py` | Fail-open stdin→API forwarder (device-config auth, 1 retry, privacy drops) |
| `~/.cursor/hooks/dam-forward.py` | Mirror copy |
| `scripts/cursor-hooks/DAM_HOOK_PROBE.txt` | Designated safe probe file |

### Server fix (required for consent)

| Change | Why |
|--------|-----|
| `src/services/settings.js` — settings path = `supportDir()/settings.json` | Docker had **no** settings file under `/home/node/...`; defaults forced `cursorCaptureConsent: false` |
| Copied host settings → `/data/settings.json` | Seed consents into `TRACKER_SUPPORT_DIR` volume |
| Rebuild + `docker compose up -d --no-deps --force-recreate tracker-server` | Load code + settings; **Postgres not stopped** |

`/api/settings` after fix: `cursorCaptureConsent: true`, `pauseAiCapture: false`.

---

## 3. Events actually captured (real Cursor activity)

Forwarder log + Cursor hooks log show `dam-forward.py` exit **0**. PostgreSQL after **2026-11-30T08:07:00Z**:

| `event_type` | Count (sample window) | Examples |
|--------------|----------------------|----------|
| `tool_use` | 5+ | Shell, Read, Write |
| `shell` | 3+ | Real agent shell commands |
| `file_edit` | 3+ | `path_basename=DAM_HOOK_PROBE.txt` |
| `agent_thought` | 3+ | Agent thought text (redacted/truncated by ingest) |
| `ai_hook_dedupe` new rows | 10+ | Last ~`2026-11-30T08:08:38Z` |
| New `ai_sessions` channel `cursor` | Yes | e.g. `ais_ba92d17e-…` @ `2026-11-30T08:08:02.994Z` |

**Probe edit:** `DAM_HOOK_PROBE.txt` marker `V1` → `V2` produced `afterFileEdit` → PG `file_edit`.

**Duplicate test:** second identical forward of fixed payload → log `reason=duplicate`, HTTP still fail-open `{}`.

**Not observed in this window:** `ai_messages` rows for today (`beforeSubmitPrompt` / `afterAgentResponse`) — hooks were installed **mid-conversation**, so those lifecycle/prompt events did not re-fire. They remain **wired** and will run on the next prompt submit / agent response.

---

## 4. API verification

- Auth: `Authorization: Device <id> <secret>` from `GET /api/local/device-config` (live device `5c893388…`).
- Endpoint: `POST /api/ai-capture/cursor-hook`.
- Failures logged to `~/Library/Application Support/MacActivityTracker/cursor-hooks.log` (earlier `consent_disabled` until settings fix; then `ok=True`).
- One network/auth retry in forwarder; always exit 0 + safe stdout.

---

## 5. PostgreSQL verification

| Check | Result |
|-------|--------|
| New tool events after Oct 23 gap | **Yes** (from 08:07Z UTC today) |
| `file_edit` basename | `DAM_HOOK_PROBE.txt` |
| Dedupe | Duplicate second post accepted as duplicate |
| Activity tables intact | Cursor titled `app_sessions` still present (count **5** at end); no deletes |
| Postgres container | Remained up (~3 weeks); only `tracker-server` recreated |

Evidence is **not** fake inserts — produced by Cursor spawning `dam-forward.py` (confirmed in Cursor hooks output logs) and by controlled forwarder smoke/dup tests.

---

## 6. Real test matrix

| Test | Result |
|------|--------|
| Open project / files | Environment already in `tracker` workspace |
| Small safe edit to probe file | **PASS** → `file_edit` in PG |
| Agent coding tools (Read/Write/Shell) | **PASS** → `tool_use` / `shell` |
| Harmless shell | **PASS** |
| Manual Save-only without Agent | **Not expected to hook** (document limitation) |
| Duplicate upload | **PASS** |
| Mac agent still running | **PASS** PID **74031** |
| PACA / focus duration | Hooks store AI evidence only — **do not** add app-focus seconds (by design in `cursorHooks.js`) |

---

## 7. Unsupported / remaining limitations

1. **Manual typing/Save** without Agent or Tab does not emit `afterFileEdit`.  
2. **`preToolUse` / before-* gates** not ingested by DAM (avoid controlling the agent).  
3. **`workspaceOpen`** not in server capture set.  
4. **Prompt/response messages** wired but not re-proven in this mid-session install window (`ai_messages` today = 0).  
5. **`project_hint` from hooks** uses workspace root basenames in metadata — not a substitute for window titles (Step 1).  
6. Host vs container settings drift can recur if `/data/settings.json` is removed — mitigated by `supportDir()` path fix.  
7. Device credential dual-identity (Step 1 note) still exists for Mac agent; hooks used **device-config** `5c893388…` successfully.

---

## 8. Reliability summary

| Concern | Status |
|---------|--------|
| Handler errors logged | **Yes** (`cursor-hooks.log`) |
| Upload retry | **Yes** (1 retry + fresh device-config on auth fail) |
| Duplicates | **Yes** (`ai_hook_dedupe`) |
| Fail-open for Cursor | **Yes** (exit 0, empty/`continue`/`allow` stdout) |
| App tracking continues | **Yes** (MacActivityAgent 74031; titled sessions retained) |
| Secrets | Edit bodies replaced with placeholders before POST; server redacts further; `user_email` / `transcript_path` dropped |

---

## 9. Verdict rationale

**SUCCESSFUL** because real Agent coding actions produced live `ai_tool_events` / dedupe / cursor `ai_sessions` through the full hook→API→PostgreSQL path after a multi-week outage (last prior evidence 2026-10-23).

**Not claimed:** complete capture of all Cursor UX surfaces (manual edits, every hook type in one session, cloud agents).

---

## 10. Files touched (this step)

- `~/.cursor/hooks.json` (new)
- `scripts/cursor-hooks/*` (new)
- `src/services/settings.js` (supportDir settings path)
- `/data/settings.json` in Docker volume (seeded from host)
- `tracker-server` image rebuilt/recreated (`--no-deps`)

*End of Phase 3 Step 2 report.*
