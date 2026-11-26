# Mac Activity Tracker — Activity / Phase Zero Root-Cause Report

**Investigation time:** 2026-11-18T10:51Z–10:56Z (IST 16:21–16:26)  
**Mode:** Investigation only — no application code changes, no service restarts, no DB deletes/migrations, no config changes  
**Project:** `/Users/chaithra/Desktop/tracker`  
**Runtime:** Docker `mac-activity-tracker-server` (`127.0.0.1:8787`) + Postgres `mac_activity_tracker`

---

## Executive verdict

The tracker **is not inserting Mac frontmost-app activity into PostgreSQL** for the past ~7 days, even though the Mac agent process is still running and **is writing a local event backlog**.

Dashboard **Planning / Development / Testing / … = 0** is therefore **mostly correct given the database**: phase totals are computed from **`app_sessions` ∩ sticky PACA windows**. Those `app_sessions` stopped appearing after **2026-11-11T07:43:55.068Z**.

Chrome tab capture resumed today and Schedule Management URLs are visible, but **tabs alone do not create named phase seconds**. Sticky card **ACS-42** is selected; measured app time for that card was **0** until a single investigation replay proved ingest still works.

| Component | Classification |
|---|---|
| Tracker server (Docker :8787) | **Working** |
| PostgreSQL | **Working** (accepts inserts when posted) |
| Chrome extension (tab/heartbeat) | **Partially working** (live today; not a phase source) |
| Mac agent process | **Failing** (alive but not syncing to server; binary from Trash; high CPU) |
| Local Mac capture (`events.jsonl`) | **Working** (Cursor/Chrome through today) |
| Postgres raw Mac ingest (natural) | **Failing** since 2026-11-11 |
| PACA sticky attribution | **Working** (ACS-42 In Progress selected) |
| Phase classification / dashboard math | **Working as designed** on empty app evidence → zeros |
| Schedule Management recognition (tabs) | **Partially working** (Chrome evidence only) |
| Weekly / card-wise phase reports | **Working queries; zero because inputs missing** |

---

## 1. Overall tracker health

| Check | Result |
|---|---|
| `GET /api/health` | `ok: true`, Postgres schema 100, employee `72ae977e-…`, server device `5c893388-…` |
| Server container | Up, healthy, listening `127.0.0.1:8787` |
| Postgres container | Up 12 days, healthy |
| `GET /api/tracking/health` | `extension_connected: true`; **`last_mac_event_at: 2026-11-10T17:10:51.170Z`** on primary device status (stale); Chrome last event seconds ago |
| `current_app_name` on status | Still shows **`Phase3Smoke`** / `com.tracker.phase3` — leftover smoke-test status, **not** live Cursor |

**Overall:** Server/DB healthy. **Mac→Postgres pipeline broken.** Chrome→Postgres alive today.

---

## 2. Mac agent status — **Failing**

### Process

- PID **92969**, started ~34 days ago (`--quiet`), often **80–99% CPU**.
- `ps` command path: `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent`
- Actual binary on disk (`lsof` txt):  
  **`/Users/chaithra/.Trash/tracker/mac-agent/.build/arm64-apple-macosx/release/MacActivityAgent`**
- **`/Users/chaithra/Desktop/tracker/mac-agent` does not exist** (folder removed earlier; process still running from Trash).

### Local capture (still working)

Support dir: `~/Library/Application Support/MacActivityTracker/`

| Artifact | Evidence |
|---|---|
| `events.jsonl` | ~4.7 MB, **15 395** lines; still appending (mtime during investigation) |
| Latest local event | **`2026-11-18T10:51:37.520Z`** `idleStarted` on **Cursor** (`com.todesktop.230313mzl4w4u92`) |
| `agent-state.json` | `status: running`, open session **Cursor** |
| `settings.json` | `pauseTracking: false`, AI/Cursor consents on |
| Local volume since Nov 11 | Nov 11: 1184; 12: 940; 13: 674; 15: 326; 16: 1004; 17: 608; 18: 649+ events in recent file scan |

Local event shape is valid for the server (`app: { name, bundleIdentifier, processIdentifier }`).

### Server communication

- TCP `127.0.0.1:8787` **ESTABLISHED** from the agent.
- Agent device credentials (`device-credentials.json`): device **`8bb3c75d-…`** (not the server bootstrap device `5c893388-…`).
- Manual auth probe with agent credentials → **HTTP 200** insert OK.
- Manual replay of one real local `sessionStarted` (Cursor) → **HTTP 200** and **`app_sessions` row created**.

**Conclusion:** Credentials and server ingest path work. The **running agent is not flushing its backlog** (≈ **5 063+** local events after the last natural PG Mac sync). Likely stuck/orphaned process after project directory move to Trash.

---

## 3. Raw activity capture status

### PostgreSQL (last 14 days)

| Day (UTC) | `mac-agent` events | `chrome-extension` events | `app_sessions` | `tab_sessions` |
|---|---:|---:|---:|---:|
| 2026-11-04 | (present earlier window) | high | 79 | 573 |
| 2026-11-05 | | | 27 | 157 |
| 2026-11-06 | 341 | 1061 | 70 (Cursor dominant) | 308 |
| 2026-11-10 | | | 26 | 52 |
| 2026-11-11 | 315 | 264 | 67 | 35 |
| **2026-11-12 … 17** | **0** | **0** | **0** | **0** |
| 2026-11-18 | **0 natural** (only investigation probes) | **467+** | **1** (investigation replay) | **148** |

### Exact latest successful natural Mac activity in Postgres

**`2026-11-11T07:43:55.068Z`** — `mac-agent` `sessionStarted` / app switch involving Cursor ↔ Chrome (device `8bb3c75d-…`).

### Chrome (today)

Types today include heartbeats, `tabSessionStarted/Ended`, clicks. Titles/URLs include Schedule Management HTML under `file:///Users/chaithra/Desktop/schedule%20mgmt/...`.

### Idle

- Last idle in Postgres: **2026-11-11T07:31:39.892Z**
- Local agent still emits `idleStarted` today → not reaching PG.

### Gaps

- **Nov 12–17:** no Mac or Chrome rows in Postgres (extension also offline that week).
- **Nov 18:** Chrome returns; Mac still not syncing.

---

## 4. PostgreSQL insertion status

| Path | Status |
|---|---|
| Chrome `POST /api/events` | **Working** today (`extension_connected: true`) |
| Mac agent natural `POST /api/events` | **Failing** (no natural rows since Nov 11) |
| Server acceptance of Mac payload | **Working** (replay proved insert + `app_sessions`) |
| Employee/device association | Agent posts as **`8bb3c75d-…`**; server local identity **`5c893388-…`**; both belong to same employee. Attribution queries `app_sessions` **without requiring the bootstrap device**, so device split is not the phase-zero cause once rows exist. |
| Rejected/lost rows | No evidence of server-side reject for valid Mac payloads; backlog remains **local-only**. |

`daily_summaries` for device `5c893388-…`: **active_seconds = 0** for Nov 12–18 (Nov 18 has chrome `operation_count` only).

---

## 5. Phase-classification status — **Working as designed (on empty input)**

There is **no separate failing phase job**. Phases are computed on read from:

1. Sticky attribution intervals (`paca_attribution_intervals`)
2. Overlapping **`app_sessions`** (measured focus), minus idle
3. Classifier (`workClassification`) → Planning / Development / Debugging / Testing / … / **Uncertain**

Code note (enforced in UI/API): *an app merely being open is not enough for a confident phase; low-confidence time goes to Uncertain; Total is exclusive measured app-focus.*

### Current sticky card

- **ACS-42** — “Create Designs for AI Scehdule Management Application”
- Selected **2026-11-18T07:22:15.255Z**, interval open, status In Progress
- Project: AI Contractor Schedule

### ACS-42 attribution API (before meaningful Mac sync)

- `measuredSeconds: 0`, all named phases **0**
- Tab **tools/domains** listed Schedule Management files / ChatGPT / Zoho / Teams — tabs present, **apps evidence empty**

### After one investigation Cursor `sessionStarted` replay

- `measuredSeconds ≈ 3–4 min` (open incomplete session)
- Named phases still **0**; **Uncertain ≈ 3 min** (`confidence: uncertain`, `reliable: false`)
- Confirms classifier path runs; **does not** put bare incomplete Cursor focus into Development

**Execution:** not a first-class stored phase key in this codebase (keys are planning/development/debugging/testing/documentation/research/miscellaneous + uncertain). UI “Execution” maps onto those categories / weekly allocation — still zero from missing measured input.

`work_classifications` table last rows dated **2026-10-23** — historical; not a live batch job for the last 2–3 days.

---

## 6. Schedule Management attribution status — **Partially working**

| Signal | Status |
|---|---|
| User working in Cursor on schedule mgmt | Local agent sees Cursor; **not in PG** |
| Browser Schedule Management HTML | Chrome tab sessions **in PG today** |
| Correct PACA card sticky | **ACS-42 selected** (Schedule Management designs) |
| Time linked to ACS-42 phases | **No** — no overlapping `app_sessions` until probe |
| Weekly report cards list | Includes ACS-42 / ACS-35 / SM-1 etc., but **categorySeconds all 0** for week starting 2026-11-16 |

So: **card selection works; project work is partially observed via Chrome; Mac development focus never reaches the DB → phases stay 0.**

---

## 7. Dashboard / reporting status — **Working (zeros reflect DB)**

| API / view | Observation |
|---|---|
| `GET /api/paca/attribution/:taskId` | Returns zeros / Uncertain only; matches DB |
| `GET /api/paca/weekly-report` | Week 2026-11-16…22: `originalMeasured.categorySeconds` all **0** |
| `GET /api/reports/card-wise?from=2026-11-11&to=2026-11-18` | Essentially legacy **SM-1** slice (~100s), not last-2-days Schedule work |
| Dashboard phase rows | Render `workPhaseSummary`; with `measuredSeconds=0` show **0 sec** |

**Not a display bug:** comparing API output to Postgres `app_sessions` / attribution intervals shows the UI is faithfully reporting missing measured app focus.

---

## 8. Exact latest successful activity timestamps

| Stream | Timestamp (UTC) | Notes |
|---|---|---|
| Last **natural** `mac-agent` event in Postgres | **2026-11-11T07:43:55.068Z** | Last healthy Mac→PG sync |
| Last **local** Mac agent event (disk) | **2026-11-18T10:51:37.520Z** | Cursor idle; ongoing |
| Last Chrome event in Postgres (at health check) | **2026-11-18T10:51:11.754Z** | Live |
| Last natural `app_sessions` row | **2026-11-11T07:43:55.068Z** | Until investigation replay |
| Last idle_period in Postgres | **2026-11-11T07:31:39.892Z** | |
| ACS-42 sticky selected | **2026-11-18T07:22:15.255Z** | Card OK; time not measured |

---

## 9. Exact first failing component

**First break:** **Mac agent → Tracker server event sync (upload/flush of locally captured events).**

Everything downstream (Postgres Mac tables empty → no `app_sessions` in sticky windows → phase totals 0 → weekly/card reports 0) follows from that break.

Not first failure: phase classifier, dashboard queries, PACA sticky selection, or Postgres availability.

---

## 10. Confirmed root cause (with evidence)

### Primary (confirmed)

1. **Mac agent stopped successfully inserting events into PostgreSQL after 2026-11-11T07:43:55Z**, while continuing to append rich events to `events.jsonl` (Cursor/Chrome/idle through 2026-11-18).
2. Phase and weekly **Planning/Development/Testing totals are derived from measured `app_sessions`**, not from Chrome tabs or “card selected”. With no Mac sessions in range → **zeros are expected**.
3. The live agent is an **orphaned Trash binary** (`~/.Trash/tracker/mac-agent/...`) with **no `Desktop/tracker/mac-agent` tree**, sustained **high CPU**, and a large **unflushed local backlog (~5k+ events)**. Manual POST of the same event shape succeeds — so the server is not the blocker.

### Secondary (confirmed, design)

4. Even when incomplete Cursor focus exists, classifier keeps it **Uncertain**, not Development — so named phase rows can stay 0 unless reliable evidence exists. This is by design, not the multi-day outage cause.

### Contributing context

5. **Nov 12–17** also had **no Chrome** rows (extension offline that week); today Chrome returned after prior PACA/extension work.
6. Tracker status still shows stale **Phase3Smoke** app metadata — misleading health UI, not the phase math itself.
7. Dual devices (`8bb3…` agent vs `5c893388…` server bootstrap) are confusing but **not** the reason phases are zero given empty `app_sessions`.

---

## 11. Missing evidence / unverified possibilities

| Item | Status |
|---|---|
| Exact Swift flush/error reason inside agent (no console log captured; process not restarted) | **Not verified** |
| Whether `events.jsonl` is the upload queue vs an archive beside an internal queue | **Partially verified** (file grows; PG does not; mechanism opaque without agent source on Desktop) |
| Accessibility permission revocation | **Unlikely** (local capture still sees Cursor/Chrome) |
| Postgres disk full / constraint errors | **Not observed** (manual inserts OK; server healthy) |
| User-visible “Execution” label mapping nuances | **Not fully mapped** to a single DB column; zeros still explained by missing measured input |
| Full backfill fidelity of 5k local events (ordering, duplicates, open sessions) | **Not verified** (would be a fix/ops task) |

### Investigator artifacts (not natural traffic)

- Two `extensionHeartbeat` probes and one Cursor `sessionStarted` replay under `metadata.diag` — created the only post–Nov-11 Mac rows and ~3 minutes Uncertain on ACS-42. **Do not treat as restored tracking.**

---

## 12. Recommended permanent fix (do not implement in this task)

1. **Stop the Trash-based agent** and restore/rebuild `mac-agent` under the live project; start a single healthy agent with current device credentials.
2. **Backfill** `events.jsonl` from `2026-11-11T07:43:55Z` forward into `POST /api/events` (idempotent by event `id`), then recompute daily summaries.
3. **Liveness monitor:** alert when `agent-state.json` / process alive but `last_mac_event_at` age exceeds N minutes, or local jsonl mtime advances without PG inserts.
4. **Health UI:** stop displaying stale Phase3Smoke as “current app” when Mac events are stale.
5. Optionally align agent device id with server bootstrap device to reduce dual-device confusion.
6. Document that **named phases require Mac app focus in sticky windows**; Chrome tabs are supporting evidence only.

---

## 13. Regression tests required

1. Agent sync liveness: after local `sessionStarted`, Postgres `events` + `app_sessions` gain a row within timeout.  
2. Orphan binary / missing install dir: health endpoint reports Mac capture degraded.  
3. Sticky ACS card + Cursor `app_sessions` overlap → `measuredSeconds > 0`.  
4. Reliable Cursor/dev signals → **Development > 0** (not only Uncertain).  
5. Incomplete open session → Uncertain allowed; named phases may stay 0 (lock current design).  
6. Chrome-only day → tabs present, **named phases remain 0**, Total measured 0 (document expected).  
7. Weekly report week with no `app_sessions` → all categorySeconds 0 and `empty`/limitations truthful.  
8. Backfill replay: duplicate event ids do not double-count sessions.  
9. Idle local→PG: `idle_periods` insert when agent syncs.  
10. `tracking/health.last_mac_event_at` updates on Mac ingest (not only Chrome).

---

## Compare: working vs zero-phase period

| | **Working example: 2026-11-06** | **Broken: 2026-11-16–18 (user’s 2–3 days)** |
|---|---|---|
| Mac events in PG | 341 | 0 natural |
| App sessions | 70; Cursor ~374k sec aggregate | None (until probe) |
| Chrome | 1061 | 0 until Nov 18, then tabs only |
| Sticky + phases | Historical activity available | ACS-42 sticky OK; measured/phases **0** |
| What changed | Healthy Desktop agent + server ingest | Agent left running from **Trash** after tracker tree removal; Mac ingest silent; extension gap mid-week |

---

## Bottom line

**Activity capture has not fully stopped on the Mac** — the agent still records Cursor/Schedule work locally. **PostgreSQL has not received that Mac activity since 2026-11-11**, so phase classification and dashboards correctly show **0** Planning/Development/Testing time. Chrome tabs and PACA card ACS-42 prove you are working on Schedule Management in the browser/card sense, but **without synced `app_sessions`, phase totals cannot leave zero.**

**No fix was implemented in this investigation.**
