# DAM Phase 3 – Step 1 Final Verification: Cursor Window-Title Capture

**Date:** 2026-11-30 (IST ~13:20–13:55)  
**Prior report:** `DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT.md`  
**Ops precondition (user):** Screen Recording enabled for MacActivityAgent; LaunchAgent restarted  

---

## Final verdict: **SUCCESSFUL**

All seven success criteria passed against **real Cursor activity → MacActivityAgent → events.jsonl → POST /api/events → PostgreSQL**. No source-code changes were required; the prior empty-title failure was resolved by **effective Screen Recording + agent relaunch**.

| # | Criterion | Evidence | Result |
|---|-----------|----------|--------|
| 1 | Agent obtains non-empty Cursor window title | stderr `title=DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT…`; live titles after restart | **PASS** |
| 2 | Title in local `events.jsonl` | `contextUpdated` id `A0C5F2D3-…` with `windowTitle` | **PASS** |
| 3 | `contextUpdated` when title changes / becomes available | Same event @ `2026-11-30T07:54:47.129Z` for Cursor | **PASS** |
| 4 | Event reaches API | Row present in PG `events` with that id/timestamp | **PASS** |
| 5 | New Cursor `app_sessions` with non-empty `window_title` | Session `8B04E9ED-…` + two earlier titled sessions | **PASS** |
| 6 | `project_hint` where extractable | `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md` (and prior PHASE3 hints) | **PASS** |
| 7 | Agent still running after verification | PID **74031**, LaunchAgent `running` | **PASS** |

---

## 1. What was tested

1. Confirmed LaunchAgent `com.macactivitytracker.agent` and binary identity after user restart.  
2. Inspected `/tmp/macactivitytracker-agent.err` for `title=` (permission effectiveness — not Settings alone).  
3. Drove real focus / file opens: Chrome → Cursor, opened `DAM_PHASE2_…` then `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md` via `open -a Cursor`.  
4. Waited for the 20s window-context sampler.  
5. Traced local JSONL → Postgres `events` + `app_sessions` for the new session.  
6. Compared titled Cursor session counts before vs after the test window.

**Not done:** fake event injection, DB mutation, schema/credential/Docker changes, Cursor hooks / ChatGPT work, automatic TCC changes, speculative code edits.

---

## 2. What was working before this verification step

| Item | State before user grant+restart (Phase 3 Step 1 investigation) |
|------|------------------------------------------------------------------|
| Frontmost app detection | Working (Cursor / Chrome sessions) |
| Idle / upload | Working |
| Window titles | **Not working** — 0 titled sessions; 0 `contextUpdated`; stderr never showed `title=` |
| Separate CGWindowList probe | Could read titles (different process identity) |

After **user** enabled Screen Recording and restarted the agent (before this verification chat completed its tests):

| Item | Immediate post-restart observation |
|------|-----------------------------------|
| New PID | **74031** (old PID was **4546**) |
| stderr | Titles for Chrome, Terminal, **and Cursor** |
| PG | Already **2** titled Cursor sessions (`07:51:27Z`, `07:52:40Z`) before the deliberate file-switch test |

---

## 3. What was failing (historical root cause)

- Long-running agent (PID 4546, since 2026-11-19) did not effectively receive window names via `CGWindowList` / `kCGWindowName`.  
- Without non-empty titles, `attachWindowContext` / `sampleWindowContext` skipped metadata → no `contextUpdated`, empty `app_sessions.window_title`.  
- Code path itself was largely correct; ops gap was **Screen Recording for this binary + relaunch**.

---

## 4. Actual changes made

| Change | Done? |
|--------|-------|
| Source code (`WindowTitleSampler` / `AgentController` / server) | **None** |
| Rebuild Mac agent | **Not required** |
| Unit tests | **Not required** (no code change) |
| DB / Docker / hooks / ChatGPT / credentials files | **None** |
| Permissions / process stop | **None by agent** — user already granted + restarted |

---

## 5. Build and test results

- **Build:** N/A (unchanged binary SHA-256 `64087985d335672c6ce825523b98cd4fa2fc50e5ff90a12f444f880e4d8adea7`, mtime 2026-11-19).  
- **Automated unit tests:** Not re-run (no code delta).  
- **Live activity test:** Executed and passed (sections 7–10).

---

## 6. Process IDs

| Role | PID | Notes |
|------|-----|-------|
| Previous agent (pre-permission restart) | **4546** | Started 2026-11-19; no titles |
| Current agent (post-restart) | **74031** | Started 2026-11-30 13:20:06 IST; titles effective |
| Binary | `…/mac-agent/.build/release/MacActivityAgent` | Same inode/SHA as `arm64-apple-macosx/release/…` |
| LaunchAgent | `com.macactivitytracker.agent` | `state=running`, `runs=3`, KeepAlive |

Agent remained **74031** through end of verification.

---

## 7. Real captured Cursor window-title examples

From agent stderr (truncated to 40 chars in status line):

```text
[RUNNING] frontmost=Cursor bundle=com.todesktop.230313mzl4w4u92 title=DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT
```

From PostgreSQL / events (full strings):

| When (UTC) | `window_title` | `project_hint` |
|------------|----------------|----------------|
| 2026-11-30T07:51:27.002Z | `DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT.md — tracker` | `DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT.md` |
| 2026-11-30T07:52:40.207Z | `DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT.md — tracker` | `DAM_PHASE3_STEP1_SCREEN_RECORDING_REPORT.md` |
| 2026-11-30T07:54:31.395Z session → updated by context @ 07:54:47.129Z | `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md — tracker` | `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md` |

Also observed non-Cursor titles (permission not Cursor-only): Chrome `GitHub setup guidance (2) 🔊`, Terminal `chaithra — -zsh — 120×30`.

---

## 8. Local event verification

**File:** `~/Library/Application Support/MacActivityTracker/events.jsonl`

Primary trail for session `8B04E9ED-4D4A-41D5-AFC2-DC9A54ED5014`:

1. **`sessionStarted`** `2026-11-30T07:54:31.395Z`  
   - id `FA50407E-0039-4DFF-BB20-297A4605C4D4`  
   - app Cursor / `com.todesktop.230313mzl4w4u92`  
   - `metadata: {}` (title not ready on that frontmost sample — see remaining issues)

2. **`contextUpdated`** `2026-11-30T07:54:47.129Z` (~16s later, within sampler period)  
   - id `A0C5F2D3-A09A-4CA5-882C-9B45AA67D7A9`  
   - `windowTitle`: `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md — tracker`  
   - `projectHint`: `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md`  
   - `semantic`: `window_context`

Earlier titled `sessionStarted` events (07:51:27Z, 07:52:40Z) already included full `windowTitle` / `projectHint` in metadata when the first sample succeeded.

---

## 9. API upload verification

- Events appear in Postgres `events` with matching ids/timestamps → `POST /api/events` accepted them.  
- `contextUpdated` row: device_id `8bb3c75d-798f-4b95-ae60-b81caaf3e201`, app_name `Cursor`.  
- `/api/health` still reports primary local device `5c893388-…` (credential dual-identity — see remaining issues); upload of title events **did succeed** under `8bb3c75d`.

---

## 10. PostgreSQL verification

### Counts

| Metric | Before deliberate file-switch test | After |
|--------|--------------------------------------|-------|
| Cursor sessions with non-empty `window_title` | **2** (already post-restart) | **3** |
| `events` where `type='contextUpdated'` | **1** (Chrome @ 07:49:49Z) | **2** (+ Cursor @ 07:54:47Z) |
| Cursor sessions total | ~665–667 empty historically + new | **668** total / **3** titled |

### Latest titled Cursor session (complete path)

| Column | Value |
|--------|-------|
| `id` | `8B04E9ED-4D4A-41D5-AFC2-DC9A54ED5014` |
| `app_name` | `Cursor` |
| `window_title` | `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md — tracker` |
| `project_hint` | `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md` |
| `started_at` | `2026-11-30T07:54:31.395Z` |
| `ended_at` | NULL (open at inspect) |
| `device_id` | `8bb3c75d-798f-4b95-ae60-b81caaf3e201` |

**Trace:** empty `sessionStarted` metadata at `07:54:31.395Z` → `contextUpdated` at `07:54:47.129Z` → `applyAppContext` updated `app_sessions` (server `events.js`) so the session row shows the non-empty title/hint.

### Before vs after (this test window)

- **Before Phase 3 grant/restart (investigation report):** 0/661+ titled; 0 `contextUpdated`.  
- **After grant/restart + verification:** titled Cursor rows exist; Cursor `contextUpdated` stored; agent stderr shows live titles.

---

## 11. Success criteria detail

1. **Non-empty title in agent** — **PASS** (stderr + sampler).  
2. **Local events** — **PASS**.  
3. **`contextUpdated` on title change/availability** — **PASS** (Cursor file title after open / sample).  
4. **API** — **PASS** (PG `events`).  
5. **PG `window_title`** — **PASS**.  
6. **`project_hint`** — **PASS** (filename segment for 2-part `file — workspace` titles; see note below).  
7. **Agent healthy** — **PASS** (PID 74031 still running).

---

## 12. Remaining issues (not blocking Step 1 SUCCESS)

| Issue | Severity | Notes |
|-------|----------|-------|
| Occasional empty title on first `sessionStarted` | Low | Self-heals via `contextUpdated` within ~20s; PG session ends correct after apply |
| `project_hint` often = **filename** not folder | Low | Cursor CG title is often `file — tracker` (2 parts); code uses `parts[0]` when `< 3` segments |
| Status line truncates title to 40 chars | Cosmetic | Full string is in event metadata / PG |
| Host `device-credentials.json` vs `/api/health` device | Medium (ops) | Post-restart stderr showed sink device `8bb3c75d…`; health still `5c893388…`. Title events stored under `8bb3c75d`. Align credentials in a later ops step — **out of scope** here |
| `/api/tracking/health` `last_mac_event_at` may lag if filtered to another device id | Medium | Observed stale mac age while `8bb3c75d` events were fresh |
| No `CGRequestScreenCaptureAccess` in agent | Low | Manual Settings grant worked; optional hardening later |
| Old `ActivityTracker` PID may still exist | Unrelated | Not part of this title path |

**No code fix applied:** empty-first-sample race and hint heuristics are documented; behavior meets the stated success bar without speculative edits.

---

## 13. Conclusion

**Step 1 is SUCCESSFUL.**  

After Screen Recording was enabled for `MacActivityAgent` and the LaunchAgent was restarted (PID **4546 → 74031**), the running agent obtained real Cursor window titles, emitted local `contextUpdated` events, uploaded them through the API, and Postgres `app_sessions` / `events` show non-empty `window_title` and `project_hint` for new Cursor activity. No application source changes were required for this outcome.

*Evidence-based verification only; nothing claimed fixed without the full activity→PostgreSQL path.*
