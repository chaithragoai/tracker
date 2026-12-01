# DAM – Phase 1: Runtime and Source-Code Stabilisation Report

**Date:** 2026-11-30 (IST)  
**Mode:** READ-ONLY evidence collection — no process stops, no server restart, no DB/schema/credential changes, no classification/capture logic edits  
**Basis:** Live host + Docker + Postgres inspection; prior context from `DAM_CURRENT_ROOT_CAUSE_INVESTIGATION.md`  
**Git HEAD (desktop tree):** `3b94079` — *Sync latest DAM tracker work onto main.*

---

## Executive summary

| Topic | Finding | Label |
|-------|---------|-------|
| Running Mac trackers | **Two** processes: LaunchAgent `MacActivityAgent` (PID 4546) and old `ActivityTracker` (PID 1236) | **CONFIRMED** |
| Which one DAM uses | LaunchAgent **MacActivityAgent** has the only live TCP session to `:8787` | **CONFIRMED** |
| Is old ActivityTracker needed? | **No** for DAM — local SQLite prototype; no HTTP upload | **CONFIRMED** |
| Duplicate PG events from dual agents? | **No proven duplicates** from dual writers in the last 7–14 days | **CONFIRMED** (absence of evidence under stated probes) |
| Running Docker server vintage | Image/container created **2026-11-20**; healthy 10 days | **CONFIRMED** |
| Desktop vs container code | **5 differing runtime files** under `/app` (plus compose/Dockerfile not in image) | **CONFIRMED** |
| Most important drift | Container **missing** Mode B sticky-fallback + `await` fix on AI message query; desktop has both (Nov 23) | **CONFIRMED** |
| Backups | External Docker volumes persist; **no fresh Postgres dump** since **2026-11-10** | **CONFIRMED** |
| Credential file drift | Host `device-credentials.json` still shows device `8bb3c75d…`; live agent/server use `5c893388…` | **CONFIRMED** |

**Phase 1 conclusion:** Runtime is operable but **not source-aligned**. Safe next step (after approval) is backup → rebuild/redeploy server from desktop tree → optionally retire the unused ActivityTracker process. **Do not** change classification rules in Phase 1.

---

## 1. Running Mac activity tracker processes

### 1.1 Process table

| PID | User | PPID | Started | Elapsed (at inspect) | %CPU | Executable (argv0) | Actual Mach-O (`lsof` txt) | SHA-256 |
|-----|------|------|---------|----------------------|------|--------------------|----------------------------|---------|
| **4546** | chaithra | 1 (launchd) | 2026-11-19 | ~11 days | 0.0 | `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet` | Same content as `…/arm64-apple-macosx/release/MacActivityAgent` (identical SHA) | `64087985d335…` |
| **1236** | chaithra | 1 (launchd/RunningBoard) | **2026-10-14 13:06** | ~47 days | 0.0 | `/Users/chaithra/Desktop/MacActivityTracker/src/ActivityTracker` | same path | `f27a6b00c082…` |

**CONFIRMED:** Exactly these two tracker-related binaries were running. No other `MacActivity*` / `ActivityTracker` PIDs.

### 1.2 Network / support-dir evidence

| PID | TCP to `127.0.0.1:8787` | Notes |
|-----|-------------------------|-------|
| 4546 | **ESTABLISHED** (`127.0.0.1:63565→8787`) | DAM upload path |
| 1236 | **None** | No connection to API or Postgres |

**CONFIRMED.**

### 1.3 Launch services registration

| Label | Manager | Program | State |
|-------|---------|---------|-------|
| `com.macactivitytracker.agent` | LaunchAgent (`~/Library/LaunchAgents/…`) | `MacActivityAgent --quiet` | **running**, pid **4546** |
| `application.ActivityTracker.9550FDBF-…` | **RunningBoard** submitted job (not a user LaunchAgent plist) | `…/MacActivityTracker/src/ActivityTracker` | **running**, pid **1236** |

Also present under `packaging/launchd/` (templates only; not all loaded): `com.macactivitytracker.server.plist`, `com.macactivitytracker.dailyreport.plist`.  
Loaded user agent observed: **only** `com.macactivitytracker.agent`.

**CONFIRMED.**

---

## 2. LaunchAgent configuration (DAM agent)

**Installed plist:** `/Users/chaithra/Library/LaunchAgents/com.macactivitytracker.agent.plist` (mtime 2026-11-19 12:34)

| Key | Value |
|-----|-------|
| Label | `com.macactivitytracker.agent` |
| ProgramArguments | `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent`, `--quiet` |
| RunAtLoad | true |
| KeepAlive | true |
| ThrottleInterval | 5 |
| StandardOutPath | `/tmp/macactivitytracker-agent.log` |
| StandardErrorPath | `/tmp/macactivitytracker-agent.err` |

**launchctl print** confirms: `program` matches plist; `pid = 4546`; `runs = 2`; last terminating signal historically `Terminated: 15`.

Binary on disk: Mach-O arm64, **484 768** bytes, built **2026-11-19 12:33**.  
`release/` and `arm64-apple-macosx/release/` binaries share the **same SHA-256**.

**CONFIRMED.**

---

## 3. Old ActivityTracker — what it is / whether needed

### 3.1 Location and nature

- Path: `/Users/chaithra/Desktop/MacActivityTracker/src/ActivityTracker` (+ `ActivityTracker.swift`)
- Tree contains **only** `src/` with that prototype — not the DAM monorepo
- Source uses **Cocoa + local SQLite** (`Documents/activityTracker.sqlite`), writes HTML to `/Users/chaithra/Desktop/MacActivityTracker/report.html`
- **No** `URLSession` / `8787` / `/api/events` references in `ActivityTracker.swift` (grep)

### 3.2 Need for DAM?

| Question | Answer | Label |
|----------|--------|-------|
| Required for DAM Postgres / dashboard? | **No** | **CONFIRMED** |
| Uploading to DAM API now? | **No** (no TCP to 8787) | **CONFIRMED** |
| Safe to leave running during Phase 1? | Yes (per safety rules); low CPU | **CONFIRMED** |
| Recommended later (post-approval) | Quit/unload RunningBoard job so only LaunchAgent remains | Recommendation only |

---

## 4. Duplicate-event investigation (database evidence)

Probes used (Postgres `mac_activity_tracker`):

1. `events` PK duplicate groups: **`0`** (`GROUP BY id HAVING COUNT(*)>1`) — total events **32 844**  
2. Exact duplicate `app_sessions` (same `started_at` + `app_name` + `device_id`, last 14d): **`0` rows**  
3. Near-duplicate `app_sessions` (same app+device, start within **2s**, last 7d): **2 pairs** only (Cursor / loginwindow on 2026-11-27) — consistent with rapid focus switches, **not** two agents posting the same id  
4. Duplicate `events` same timestamp+type+app (7d): **1** tabSessionStarted pair, **same single device**, same source — Chrome flake, not dual Mac agents  

### Device writers

| device_id | Role | app_sessions 24h / 7d | last app session | last mac-agent event |
|-----------|------|------------------------|------------------|----------------------|
| `5c893388-…` | Current bootstrap / health device | 15 / 223 | **2026-11-30** live | **live** |
| `8bb3c75d-…` | Older “local-auto” device | 0 / 0 | 2026-11-18 | 2026-11-18 |
| null device_id | Orphan rows | 2 / 49 | rare loginwindow | — |
| test devices | Phase3/4 smoke | 0 | Oct/Nov test | inactive |

**CONFIRMED:** Current Mac uploads are from **`5c893388…` via source `mac-agent`**.  
**CONFIRMED:** No evidence that PID 1236 writes to Postgres.  
**CONFIRMED:** No systematic duplicate Mac event IDs from dual processes in the probed windows.  
**NOT VERIFIED:** Historical period before 2026-11-18 when `8bb3c75d` was active (out of Phase 1 dual-process scope for *current* duplication).

---

## 5. Docker image / running server version

| Item | Value | Label |
|------|-------|-------|
| Container | `mac-activity-tracker-server` | **CONFIRMED** |
| Image | `mac-activity-tracker-server:local` | **CONFIRMED** |
| Image ID | `sha256:5740045441de8a0ce046127de0fa06e9ffdf5142567eb0eca9772d1b82993732` | **CONFIRMED** |
| Image created | **2026-11-20T07:00:50Z** | **CONFIRMED** |
| Container created / started | **2026-11-20T07:00:51Z** / same | **CONFIRMED** |
| Status | Up ~10 days, **healthy** | **CONFIRMED** |
| Cmd | `node src/index.js` | **CONFIRMED** |
| Mounts | bind `.env` → `/app/.env`; volume `mac-activity-tracker-data` → `/data` | **CONFIRMED** |
| Postgres | `mac-activity-tracker-postgres` (`postgres:16-alpine`), up ~3 weeks, healthy; port `127.0.0.1:5432` | **CONFIRMED** |
| Volumes | `mac-activity-tracker-pg-data`, `mac-activity-tracker-data` (**external**, created 2026-11-06) | **CONFIRMED** |

Runtime code baked into image at build (COPY `src`, `public`, lexicon, …). **Not** bind-mounted from desktop `src/`.

**CONFIRMED:** Running server ≠ live-editing desktop files until rebuild/recreate.

---

## 6. Desktop source vs running `/app` — exact differences

Compared SHA-256 of host files vs `docker exec … sha256sum /app/…` for all `src/**/*.js|sql`, `public` web assets, `package.json`, `card_evidence_lexicon.json`.

| Result | Count |
|--------|------:|
| **SAME** | **53** |
| **DIFF** | **5** |
| **MISSING in image** | Dockerfile, docker-compose.yml (expected — not copied into `/app`) |

### 6.1 Differing files (important)

| File | Host mtime | Container mtime | Approx diff | What changed on desktop vs container |
|------|------------|-----------------|-------------|--------------------------------------|
| `src/services/cardEvidenceAttribution.js` | 2026-11-23 12:47 | 2026-11-20 05:45 | +48 / −7 | Mode B **sticky fallback** for weak evidence; clearer ambiguous handling; `normalizeStickyCard` |
| `src/services/weeklyTimeReport.js` | 2026-11-23 12:49 | 2026-11-20 05:38 | +6 / −2 | Optional `evidenceCutoffMs` / pass `cutoffMs` into resolver |
| `src/services/cardWiseTimeReport.js` | 2026-11-23 12:49 | 2026-11-20 | +8 / −3 | Same cutoff plumbing; comment that weak+sticky is sticky upstream |
| `src/services/workUnderstanding.js` | 2026-11-23 11:57 | 2026-11-06 12:28 | +3 / −2 | **`await db.prepare(…).all(…)` before `.map`** (Pg promise fix) |
| `package.json` | 2026-11-23 12:48 | (image) | +6 / −4 | `test:attribution`, `test:swift`, concurrency=1, extension test paths |

### 6.2 Critical files that **match**

Including: `workClassification.js`, `pacaAttribution.js`, `events.js`, `http.js`, `index.js`, most other services, `card_evidence_lexicon.json`, public UI assets checked in the batch.

**CONFIRMED** via checksum matrix.

### 6.3 Sticky fallback specifically

| Location | `mode_b_sticky_fallback` string count |
|----------|--------------------------------------:|
| Desktop | **1** |
| Running container `/app/.../cardEvidenceAttribution.js` | **0** |

**CONFIRMED:** Live `:8787` does **not** include the Nov-23 sticky-fallback report fix (desktop has it; image does not).

---

## 7. API, PostgreSQL, and Mac agent health (now)

| Check | Result | Label |
|-------|--------|-------|
| `GET /api/health` | `ok: true`, Postgres ok, `schema_version: 100`, employee `72ae977e-…`, device `5c893388-…` | **CONFIRMED** |
| `GET /api/tracking/health` | `status: running`, extension connected, Mac+Chrome ages ~tens of seconds | **CONFIRMED** |
| Mac agent LaunchAgent | running, connected to 8787 | **CONFIRMED** |
| Agent stderr | Idle/frontmost lines updating (`/tmp/macactivitytracker-agent.err`) | **CONFIRMED** |
| Host `agent-state.json` | `status: running`, open session Cursor | **CONFIRMED** |

### Credential consistency (stabilisation risk)

| Store | device_id |
|-------|-----------|
| Host `~/Library/Application Support/MacActivityTracker/device-credentials.json` | **`8bb3c75d-…`** (stale vs live traffic) |
| Container `/data/device-credentials.json` | **`5c893388-…`** |
| `/api/health` postgres.device_id | **`5c893388-…`** |
| Live `events`/`app_sessions` (24h) | **`5c893388-…`** |

Agent is successfully checking in as `5c893388` (hot-reload / device-config path likely). Host JSONL credential file is **out of sync**.  
**CONFIRMED** mismatch; **NOT VERIFIED** whether a future restart would prefer the stale host file without recovery logic.

---

## 8. Database and backup status

### 8.1 Persistence

| Asset | Status | Label |
|-------|--------|-------|
| Volume `mac-activity-tracker-pg-data` | External, created 2026-11-06 — **survives container recreate** per compose comments | **CONFIRMED** |
| Volume `mac-activity-tracker-data` | External; holds `/data` credentials + legacy sqlite | **CONFIRMED** |
| Compose | `external: true` for both named volumes | **CONFIRMED** |

### 8.2 Existing backups

| Location | Contents | Freshness |
|----------|----------|-----------|
| `~/Library/Application Support/MacActivityTracker/backups/` | ~33 files: mostly **SQLite** snapshots Oct–Nov; **one** `pg-pre-etl-phase4-2026-11-10T17-24-43Z.sql` (~69 KB) | **Last PG dump: 2026-11-10** |
| `/data` in server | `tracker.sqlite` (legacy), credentials — **not** a PG dump | **CONFIRMED** |
| Repo `backups/phase1-20261015/` | Old extension file backups from git sync | Not a DB backup |

`src/services/pgBackup.js` implements `pg_dump` to the Application Support backups folder — **no evidence of a dump after 2026-11-10**.

| Question | Answer | Label |
|----------|--------|-------|
| Is PG data on a durable volume? | Yes | **CONFIRMED** |
| Is there a **recent logical backup** safe for rebuild day? | **No** (20+ days since last SQL dump) | **CONFIRMED** |
| Are credentials preserved across rebuild if volumes kept? | Yes (`/data` volume + bind `.env`) | **CONFIRMED** |

**Recommendation before any deploy:** take a fresh `pg_dump` (and note volume names) — see §11.

---

## 9. How to make desktop and running app the same verified version

### 9.1 Target of truth

**Desktop tree at git `3b94079` (plus any uncommitted local-only files you intentionally keep)** should become the image contents for `mac-activity-tracker-server:local`.

Mac agent binary is already the LaunchAgent target under `tracker/mac-agent/.build/release/` (Nov 19 build). Server drift is the main Phase 1 alignment gap.

### 9.2 Safe alignment sequence (recommended — **not executed**)

1. **Backup Postgres** to a dated `.sql` under Application Support backups (or external disk).  
2. **Record** image id `5740045441de…` and container id for rollback.  
3. `docker compose build tracker-server` from `/Users/chaithra/Desktop/tracker` (or documented service name).  
4. `docker compose up -d --no-deps --force-recreate tracker-server` — **postgres untouched** if `--no-deps` / external volume honored.  
5. Verify checksums: host `src/services/*.js` == `/app/...` for the five former DIFF files.  
6. Verify health endpoints + sticky-fallback string present in container.  
7. **Later (separate approval):** unload old ActivityTracker RunningBoard job; refresh host `device-credentials.json` from working `/data` or device-config so disk matches `5c893388`.

### 9.3 Out of Phase 1 scope

- Classification keyword / Teams→Planning changes  
- Window-title / ChatGPT-live / Cursor-hooks capture fixes  
- Stopping agents or restarting server **without** explicit approval  

---

## 10. Recommended safe changes (approval required)

| Priority | Change | Risk | Rollback |
|----------|--------|------|----------|
| **P1** | Fresh `pg_dump` before any recreate | Low | N/A (additive file) |
| **P1** | Rebuild + recreate **only** `tracker-server` from desktop tree | Medium (brief API downtime) | Retag/run previous image `57400454…` |
| **P2** | Align host `device-credentials.json` with live device `5c893388` (copy from `/data` or regenerate via existing recovery) | Medium if done wrong | Keep backup of current JSON |
| **P3** | Quit old `ActivityTracker` (PID 1236) / prevent RunningBoard relaunch | Low for DAM | Relaunch binary if needed for unrelated experiments |
| **Avoid in Phase 1** | `docker compose down -v`, deleting volumes, schema migrations, event deletes | High | — |

---

## 11. Rollback instructions

### Server image rollback

```bash
# Identify previous image (recorded above)
docker images mac-activity-tracker-server:local

# Recreate container from known-good image id (example)
docker stop mac-activity-tracker-server
docker rm mac-activity-tracker-server
# Re-run with prior image sha256:5740045441de8a0ce046127de0fa06e9ffdf5142567eb0eca9772d1b82993732
# Prefer: docker compose up using a previously tagged alias, e.g. mac-activity-tracker-server:2026-11-20
```

Prefer tagging before rebuild:

```bash
docker tag mac-activity-tracker-server:local mac-activity-tracker-server:2026-11-20-phase1
```

### Data rollback

- **Volumes not deleted** → PG data remains.  
- Restore logical backup: `psql` / `docker exec -i … psql` from dated `.sql` **only if** a dump was taken and a restore is explicitly approved.  
- Never use `docker volume rm` for rollback of code.

### Agent rollback

- LaunchAgent already points at project `MacActivityAgent`; keep plist unchanged unless replacing binary.  
- Old ActivityTracker: if stopped later, restore by running the binary again (not required for DAM).

---

## 12. Verification commands and expected results

### Processes

```bash
ps aux | grep -E 'MacActivityAgent|ActivityTracker' | grep -v grep
launchctl print gui/$(id -u)/com.macactivitytracker.agent | head -40
lsof -nP -iTCP:8787 -a -p $(pgrep -f MacActivityAgent)
```

**Expect (after optional ActivityTracker retirement):** one `MacActivityAgent` line; LaunchAgent pid matches; ESTABLISHED to 8787.  
**Expect (now):** two processes; only Agent has 8787.

### Health

```bash
curl -sS http://127.0.0.1:8787/api/health
curl -sS http://127.0.0.1:8787/api/tracking/health
```

**Expect:** `ok: true`; fresh `last_mac_event_at` / `last_chrome_event_at`.

### Duplicate probes

```bash
docker exec -e PGPASSWORD=tracker-phase1-local-dev mac-activity-tracker-postgres \
  psql -U tracker -d mac_activity_tracker -c \
  "SELECT COUNT(*) FROM (SELECT id FROM events GROUP BY id HAVING COUNT(*)>1) t;"
```

**Expect:** `0`.

### Source alignment (post-rebuild)

```bash
HOST_SHA=$(shasum -a 256 src/services/cardEvidenceAttribution.js | awk '{print $1}')
CTR_SHA=$(docker exec mac-activity-tracker-server sha256sum /app/src/services/cardEvidenceAttribution.js | awk '{print $1}')
test "$HOST_SHA" = "$CTR_SHA" && echo ALIGNED || echo DRIFT

docker exec mac-activity-tracker-server grep -c mode_b_sticky_fallback /app/src/services/cardEvidenceAttribution.js
```

**Expect after successful Phase 1 deploy:** `ALIGNED` and count **`1`**.  
**Expect now:** `DRIFT` and count **`0`**.

### Backup freshness

```bash
ls -lt "$HOME/Library/Application Support/MacActivityTracker/backups"/*.sql | head
```

**Expect before rebuild:** a **new** dated `.sql` from today (create when approved).  
**Expect now:** newest PG sql is **2026-11-10**.

---

## 13. Findings label index

| ID | Finding | Label |
|----|---------|-------|
| F1 | Two Mac tracker processes running | **CONFIRMED** |
| F2 | LaunchAgent manages PID 4546 `MacActivityAgent` | **CONFIRMED** |
| F3 | ActivityTracker is unrelated local SQLite demo; not needed for DAM | **CONFIRMED** |
| F4 | ActivityTracker not connected to :8787 | **CONFIRMED** |
| F5 | No PK-duplicate events; no systematic dual-agent session clones in probed windows | **CONFIRMED** |
| F6 | Server image/container from 2026-11-20; healthy | **CONFIRMED** |
| F7 | Five `/app` files differ from desktop; sticky fallback absent in container | **CONFIRMED** |
| F8 | API/PG/agent healthy for live capture | **CONFIRMED** |
| F9 | No fresh PG dump since 2026-11-10 | **CONFIRMED** |
| F10 | Host device-credentials.json device id ≠ live uploading device | **CONFIRMED** |
| F11 | Near-duplicate session pairs (2 in 7d) caused by dual agents | **NOT VERIFIED** (more likely normal rapid switches) |
| F12 | ActivityTracker historically wrote to DAM PG | **NOT VERIFIED** (source shows local SQLite only) |

---

## 14. Phase 1 gate

**Report complete.** No implementation performed.

Awaiting approval to:

1. Take a fresh Postgres backup, then  
2. Rebuild/recreate **only** the tracker server from the desktop tree, then  
3. Optionally retire ActivityTracker and align host credentials.

Classification and capture-logic changes remain **out of scope** until a later phase.
