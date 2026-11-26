# Final Post-Fix Stability Report

**Check time (UTC):** 2026-11-19T07:10:00Z (±)  
**Mode:** Read-only — no code changes, no credential rotation, no restarts, no PG reset, no JSONL replay  

**Overall:** Device-auth recovery is holding. Mac agent **PID 4546** is uploading continuously; credentials consistent; PACA/Chrome healthy; no 401s in the current agent log. Phase APIs show non-zero Planning on weekly/card-wise for today. A short +20s idle window produced no new Mac rows (expected if frontmost did not change).

---

## Check results

### 1. Mac agent PID running — **PASS**
- LaunchAgent `com.macactivitytracker.agent`: **state = running**, **pid = 4546**
- Program: `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet`
- Observed uptime ~**5m53s+** at sample (same PID as post-fix install)
- Stderr shows LaunchAgent-safe start (`stdin is not a TTY`) and frontmost transitions

### 2. Fresh Mac events continuously reaching PostgreSQL — **PASS**
| Metric | Value |
|--------|--------|
| Last Mac event | **2026-11-19T07:09:44.391Z** |
| Age at health check | **~40s** |
| Events last 5 minutes | **26** |
| Events last 30 minutes | **46** |
| Events since fix window (`≥07:02Z`) | **46** |
| Latest types | `sessionStarted` / `sessionEnded` / app activate-deactivate (Cursor ↔ Chrome) |
| Device | `5c893388-…` |

`/api/tracking/health`: `last_mac_event_at` matches DB; `status: running`.

**+20s observation:** last Mac timestamp unchanged at `07:09:44Z` while frontmost stayed Google Chrome — no new switch events expected. Not treated as a stall given 26 events in the prior 5 minutes.

### 3. New `app_sessions` created correctly — **PASS**
- Last session start: **2026-11-19T07:09:44.391Z** (Google Chrome, open)
- Recent closed rows with coherent durations (e.g. Cursor **5.1s**, Chrome **128.0s**, Cursor **130.5s**)
- Open sessions: **1** (current frontmost)
- Sessions last 30 minutes: **12**
- Duplicate session ids (24h): **0**

### 4. No repeated HTTP 401 authentication errors — **PASS**
- Current `/tmp/macactivitytracker-agent.err` (since new agent start): **`401_count = 0`**, **`http sink status: 401` = 0**, **`validation failed` = 0**
- Log content: startup, frontmost/idle only — no auth spam

### 5. Device credentials Mac ↔ server consistent — **PASS**
- Host disk id prefix `5c893388` = device-config id
- Secret fingerprints match: **`e261a8ed6bb79762`**
- Host check-in: **200**; device-config check-in: **200**
- No secret values printed

### 6. PACA API and Chrome session connected / syncing — **PASS**
- `/api/paca/status`: **`connected: true`**, `error: null`
- Chrome: **`connected: true`**, `stale: false`, `needsLogin: false`, `taskCount: 10`, last success **07:06:15Z**
- Status sync: **`lastRun: ok`**, `stale: false`, `tasks: 10`, last success **07:06:27Z**
- Extension: `extension_connected: true`; Chrome event age ~**13s**

### 7. PACA card status reflected in tracker — **PASS** (current state) / **NEEDS OBSERVATION** (live transition)
- Sticky: **ACS-42** active, `statusLabel: In Progress`, `stickyEligible: true`, `updatedAt: 07:06:22Z`
- `/api/paca/my-tasks`: ACS-42 **In Progress** / `inprogress`, list `live: true`, `stale: false`, 10 tasks
- **NEEDS OBSERVATION:** No card status *transition* occurred during this verification window; current In Progress state is correctly reflected. Watching a deliberate status change would further harden this check.

### 8. CPU usage normal — **PASS**
- PID 4546: **%CPU = 0.0** at multiple samples (including after +20s observe)

### 9. Weekly / daily / card-wise using latest activity — **PASS** (data path) with known scope caveats
Live recomputed APIs at check time:

| Surface | Latest signal |
|---------|----------------|
| Tracking health | `last_mac_event_at = 07:09:44Z` (matches PG) |
| Weekly day 2026-11-19 | `measuredActiveSeconds = 2817`, `eligible = 1275`, **planning = 1275** |
| Card-wise 2026-11-19 ACS-42 | `total = 2816`, **planning = 1275**, unclassified = 1541 |
| Attribution ACS-42 | measured ≈ **3474** (full sticky window), Planning **1025**, Development **30** |
| Daily work report 2026-11-19 | Planning ≈ **3822**, Development ≈ **20** (different day-scope classifier) |

Weekly and card-wise **agree** on today’s planning eligible seconds. Absolute totals still differ by design across sticky-lifetime vs day vs work-report scopes (documented earlier). Reports are live and reflect post-fix measured activity (non-zero Planning; day totals in the ~2816–2817s band).

### 10. Historical activity intact — **PASS**
| Store | Evidence |
|-------|----------|
| PostgreSQL `events` total | **26 005** |
| `app_sessions` total | **1 991** |
| Mac events before Nov 11 cutoff | **9 226** |
| Gap window Nov 11–18 (still probe-only) | **3** (unchanged; no JSONL replay) |
| `events.jsonl` | **16 137** lines, ~4.98 MB; first `2026-10-15T05:40:22Z`; last **`2026-11-19T07:09:44Z`** (matches PG) |

---

## Classification summary

| # | Check | Result |
|---|--------|--------|
| 1 | Agent PID 4546 running | **PASS** |
| 2 | Fresh Mac events → PostgreSQL | **PASS** |
| 3 | New `app_sessions` | **PASS** |
| 4 | No repeated 401s | **PASS** |
| 5 | Credentials consistent | **PASS** |
| 6 | PACA + Chrome connected | **PASS** |
| 7 | Card status reflected | **PASS** / **NEEDS OBSERVATION** (no live status change during window) |
| 8 | CPU normal | **PASS** |
| 9 | Reports use latest activity | **PASS** (scope differences remain) |
| 10 | Historical data intact | **PASS** |

---

## Failures

**None** in this read-only stability window for the device-auth recovery goals.

---

## Needs observation (non-blocking)

1. **PACA status transition:** Confirm a future In Progress → other (or reverse) appears in tracker/history without manual intervention.
2. **Longer soak:** Multi-hour run with zero 401s and continuous uploads under idle + active switching.
3. **Phase absolute equality across APIs:** Still not identical by design; monitor that weekly≈card-wise planning remains aligned as new day activity accrues.

---

## Conclusion

Post device-auth fix, the tracker is **stable in this verification window**: PID **4546**, credentials aligned, **no 401s**, Mac events and `app_sessions` current through **07:09:44Z**, PACA/Chrome healthy, history preserved. No changes were made during this check.
