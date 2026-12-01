# DAM Phase 3 – Step 12: Fix Multi-Week Idle Window Bug

**Date:** 2026-11-30 (IST ~17:14–17:25)  
**Mode:** Safe measurement + write-path caps — **no PG row rewrites/deletes**, classification unchanged, sticky unchanged, legacy process not killed, no external deploy  

**Prior:** Step 11 SUCCESSFUL (investigation) — closed idle orphans spanning Oct→Nov 30 wiped measured focus until ~16:36 IST.

---

## Final verdict: **SUCCESSFUL**

Report measurement now clamps every idle row’s contribution to **30 minutes** from `started_at` (same policy as `OPEN_IDLE_EXTEND_MAX_MS`), and orphan closes on ingest no longer write multi-week `ended_at` spans. Today’s measured active time rose from **~2 067 s (~0.57 h)** to **~10 272 s (~2.85 h)** without inventing sessions, rewriting historical idle rows, or changing sticky/classification rules. Automated tests **30/30** (+ Swift **16/16**); daily/weekly reconciliation green.

---

## 1. Root cause (recap)

Step 9 `openIdle` closed other still-open idle rows at the **new** `idleStarted` timestamp. Ancient open orphans (from **2026-10-15** onward) received `ended_at = 2026-11-30T11:06:29.995Z`, producing **closed** spans of hundreds of hours.

`OPEN_IDLE_EXTEND_MAX_MS` only limited **still-open** extension to “now.” Closed multi-week rows fully subtracted via `idleWindowsFromRows` → `measuredActiveIntervals` / analytics, zeroing nearly all focus before ~11:06Z.

---

## 2. Fix

### Part 2 — Report measurement (`analytics.js`)

| Addition | Behavior |
|----------|----------|
| `IDLE_CONTRIBUTION_MAX_MS` | Alias of 30m policy |
| `clampIdleEndMs(start, end)` | `end = min(end, start + 30m)` |
| `idleWindowsFromRows` | Closed **and** open contributions clamped; optional `fromMs`/`toMs` clip to report range |
| Call sites | `weeklyTimeReport.measuredActiveIntervals`, `buildAnalytics`, `workUnderstanding`, `pacaAttribution.loadIdleWindows` pass range when known |

**Does not modify PostgreSQL.** Mega rows still exist; their excess duration no longer subtracts.

### Part 3 — Write paths (`events.js`)

| Path | Change |
|------|--------|
| `openIdle` (close other opens) | `ended_at` / `duration_seconds` use `clampIdleEndMs` — **prevents new multi-week closed orphans** |
| `closeIdle` (`idleEnded` / `wake`) | Same clamp on stored span — wake cannot seal a weeks-old open to “now” as a mega row |
| App activation | Untouched — still not HID; `IdleMonitor.noteFrontmostChanged` unchanged |
| Genuine short HID idle | Unchanged when span ≤ 30m |

Agent HID 60s threshold and SessionManager wake→`idleEnded` behavior unchanged (Swift tests still pass).

---

## 3. Backup

`backups/idle-window-before-phase3-step12-2026-11-30T11-44-46Z/`

- `analytics.js`, `events.js`, `focusIdleMeasurement.test.js`
- `cardwise-before.json`, `weekly-before.json`

---

## 4. Files changed

| File | Role |
|------|------|
| `src/services/analytics.js` | Cap + clamp + range clip |
| `src/services/events.js` | Capped orphan / closeIdle writes |
| `src/services/weeklyTimeReport.js` | Pass `fromMs`/`toMs` into idle windows |
| `src/services/workUnderstanding.js` | Pass range into idle windows |
| `src/services/pacaAttribution.js` | Pass range into idle windows |
| `test/focusIdleMeasurement.test.js` | Step 12 cases |

**Not changed:** classification / PACA sticky / Mac agent source / historical PG idle rows.

---

## 5. Automated tests

| Suite | Result |
|-------|--------|
| `test/focusIdleMeasurement.test.js` | New: multi-week wipe blocked, 30m exact, long closed clamp, overlap merge, range clip, clamp helper, day reconcile |
| + classification / tab suites | **30/30 pass** |
| `ActivityCoreTestRunner` (wake closes idle, app switch, …) | **16/16 pass** |

Classification Dev/Testing/Documentation tests **unchanged and green**.

---

## 6. Live verification

| Check | Result |
|-------|--------|
| Rebuild | `tracker-server` rebuilt + recreated (`--no-deps`) |
| Container constants | `OPEN_IDLE=1800000`, `IDLE_CONTRIBUTION=1800000` |
| Mac agent | PID **75966** still running; device **`5c893388…`** |
| Legacy PID 1236 | Not killed |
| Mega idle row `86E5526D…` | **Untouched** — still `2026-10-15…` → `2026-11-30T11:06:29.995Z` (~1105 h) |
| Open idles | **0** |
| Recent idles today | Short (15–105 s) |
| Sticky | **IP-16** / `aa77e86b…` / In Progress |
| Artificial hours | None — only previously captured sessions now count after idle cap |
| Cursor raw sum (unchanged capture) | ~**4 232 s** |

### Before → after reports (local day 2026-11-30)

| Source | Before | After |
|--------|-------:|------:|
| Card-wise `measuredActiveSeconds` | **2 067** | **10 272** |
| Weekly `measuredActiveSeconds` | **2 067** | **10 272** |
| Δ measured | | **+8 205** (~+2.28 h recovered) |

**Phases after (card-wise / weekly cats):** Planning 2335, Development 1680, Debugging 5, Testing **560** (unchanged), Documentation 2496, Research 249; review/uncertain **2948** (recovered weak-evidence slices — `eligible + review = measured`).

**Reconciliation:** `dayMeasuredMatchesExclusive`, `allocationMatches`, `measuredEqualsEligiblePlusReview` all **true**; card-wise excluded **0**.

**Analytics:** `totalTrackedAppSeconds` ~**10 241**; Cursor ~**1 898 s** exclusive after capped idle (vs ~560s while mega-idle dominated).

---

## 7. Remaining limitations

1. **Historical mega idle rows remain in PG** (by design). Measurement ignores excess; optional future ops cleanup needs explicit approval.  
2. **30m contribution cap** means a genuine continuous idle longer than 30 minutes only subtracts 30 minutes of focus — intentional policy alignment with Step 9/12.  
3. **Morning Cursor gap** (no sessions before ~12:26 IST) is still a capture/coverage issue from Step 11 — this fix restores **already-stored** afternoon/noon focus that idle had erased, not missing morning Cursor rows.  
4. Recovered time includes **uncertain/unclassified** slices (~2948 s) that need evidence quality work, not classification rule hacks.

---

## 8. Safety checklist

- [x] No historical PG delete/rewrite  
- [x] No manually added hours  
- [x] No classification rule changes  
- [x] Sticky IP-16 unchanged  
- [x] Legacy agent not killed  
- [x] No external deploy  
- [x] Backups taken before edit  

---

## Verdict rationale

**SUCCESSFUL** — multi-week closed idle contribution no longer wipes the day; write path cannot recreate mega closed orphans; tests and live reports show large recovery of previously captured time with recon intact and historical rows left as-is.
