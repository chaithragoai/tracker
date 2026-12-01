# DAM Phase 3 – Step 18: Idle Lifecycle Correction (Overnight + Freshness)

**Date:** 2026-11-30 (IST ~18:48–19:10)  
**Mode:** Inspect → implement → test → verify — **no historical PG rewrite**, sticky/classification unchanged, legacy process not killed, no external deploy  

**Prior:** Step 17 PARTIAL audit — overnight genuine idle misclassified as orphan; open-idle freshness keyed to `last_mac_event_at` (not check-in).

---

## Final verdict: **SUCCESSFUL**

Both Step 17 defects are fixed in measurement:

1. **Overnight** — pre-range closed idle is orphan only when wall span **&gt;24 h** (`HISTORICAL_ORPHAN_MIN_WALL_MS`). Genuine 1 h / 2 h / 8 h overnight subtracts full intersection on **both** IST days.
2. **Open-idle freshness** — liveness prefers **`devices.last_check_in_at`**; fresh check-in continues open-idle subtract past 15 m even when Mac activity is frozen at `idleStarted`. Stale check-in freezes (no unlimited wipe). Ancient open orphans still skipped.

Mega-orphan protection preserved. Automated tests **48/48** (idle/overnight/browser) + classification **13/13**. Live: agent/device OK, check-in≠Mac age, sticky **IP-16**, recon green. Live HID overnight soak: **NOT VERIFIED** (simulation only). Live open idle &gt;15 m with check-in: **verified** (row `13:19:25Z` still open at ~16 m, subtracted); pure Mac-stale&gt;15 m isolation during that soak was incomplete because Mac activity refreshed mid-wait — Mac-only failure mode proven by **simulation**.

---

## 1. Root causes and fixes

### Overnight

**Cause:** `isHistoricalOrphanIdle` treated any pre-`fromMs` closed idle with wall span **&gt;30 m** as orphan, then clamped from `started_at` → often **zero** overlap with the next local day.

**Fix:** Orphan wall threshold raised to **`HISTORICAL_ORPHAN_MIN_WALL_MS = 24 h`**. Overnight (≤8 h) spanning midnight is **not** an orphan; measurement uses full `ended_at`, then clips to `[fromMs,toMs]` on each day. Multi-day/mega rows remain orphans and stay capped at 30 m from start (no day wipe). Uncertain pre-range spans **&lt;24 h** default to **genuine** (do not silently orphan).

### Open-idle freshness

**Cause:** Agent freshness used `last_mac_event_at`. During HID idle only `idleStarted` updates Mac activity; check-in updates **`last_check_in_at` only**. After 15 m the agent looked “stale” and open idle was frozen/skipped → false work.

**Fix:** Prefer `checkInLastAtMs` (`devices.last_check_in_at`) for open-idle liveness; fall back to Mac only if check-in unavailable. Keep `last_mac_event_at` for session ceilings / activity. Ancient open orphans (age before range &gt;24 h) are **skipped** even with fresh check-in.

---

## 2. Files changed

| File | Change |
|------|--------|
| `src/services/analytics.js` | `HISTORICAL_ORPHAN_MIN_WALL_MS`; orphan rule; `checkInLastAtMs` in `idleWindowsFromRows` / `buildAnalytics` / DB loader |
| `src/services/weeklyTimeReport.js` | Pass check-in into idle windows |
| `src/services/workUnderstanding.js` | Same |
| `src/services/pacaAttribution.js` | Same |
| `test/overnightIdleFreshness.test.js` | **Added** (overnight + freshness + recon + browsing) |
| `test/idleLifecycleAccuracy.test.js` | Unchanged (still pass) |
| `test/focusIdleMeasurement.test.js` | Unchanged (still pass) |

---

## 3. Backup

`backups/idle-lifecycle-before-phase3-step18-2026-11-30T13-19-57Z/`

(analytics, weeklyTimeReport, workUnderstanding, pacaAttribution, tests, cardwise/weekly before JSON — measured **13317 s**)

---

## 4. Automated test results

| Suite | Result |
|-------|--------|
| Overnight 1 h / 2 h / 8 h both days | Pass |
| Same-day 1 h / 2 h closed | Pass |
| Mega orphan Oct→Nov | Pass |
| Open 30 / 45 / 120 m fresh check-in + stale Mac | Pass |
| Stale check-in freeze | Pass |
| Check-in interrupt → recovery | Pass |
| Daily recon + active browsing + buildAnalytics | Pass |
| Prior idleLifecycle / focusIdle / browser | Pass |
| **Focused total** | **48/48** |
| `workClassificationAccuracy` | **13/13** |

**Corrected simulation (stale Mac at idle start, fresh check-in):** open 45 m → **2700 s** with check-in, **0 s** Mac-only (Step 16 failure mode).

**Overnight simulation (8 h, 2 h pre / 6 h post):** prev **7200 s**, cur **21600 s**, `orphan: false`.

---

## 5. Live verification evidence

| Check | Kind | Result |
|-------|------|--------|
| Mac agent | Live | PID **75966**; device **`5c893388…`** |
| Legacy ActivityTracker | Live | PID **1236** (not killed) |
| Server | Live | Rebuilt/recreated `tracker-server` |
| Check-in vs Mac | Live | e.g. check-in age **~5 s**, Mac age **~245 s** (independent) |
| Open idle `3BE6D019` / `13:19:25Z` | Live | Still open at **~16.1 m**; with check-in subtracted **~966 s** |
| Mac stale &gt;15 m during that open row | Live | **NOT isolated** — Mac refreshed to `13:28:31Z` mid-wait (~7 m age at sample) |
| Overnight HID across midnight | Live | **NOT VERIFIED** — automated simulation only |
| Mega orphan `86E5526D` | Live | Untouched in PG; today windows **[]** |
| Card-wise / weekly | Live | measured **13317 s** (same as backup before); recon **true** |
| Sticky | Live | **IP-16** (`aa77e86b-…`); phases unchanged pattern |

---

## 6. Before / after report metrics

| Metric | Before (Step 18 backup) | After |
|--------|------------------------:|------:|
| Card-wise `measuredActiveSeconds` | 13 317 | 13 317 |
| Weekly measured / day sum | 13 317 | 13 317 |
| Recon | green | green |
| Sticky | IP-16 | IP-16 |

Today had no genuine overnight multi-hour closed idle in PG, so totals did not shift — expected. Correctness is covered by overnight/freshness tests and live open-idle + check-in evidence.

---

## 7. Remaining risks and limitations

1. **24 h orphan wall** — a genuine continuous idle **&gt;24 h** starting before the day is still capped as orphan (rare; preserves mega-orphan defense).
2. **Live overnight** not soaked — do not treat overnight as field-verified.
3. **Live Mac-stale&gt;15 m + open idle** not cleanly isolated in one soak (Mac can refresh without `idleEnded`); Mac-only bug is proven in simulation.
4. No `end_reason` column yet.
5. Check-in stale window still **15 m** (`COLLECTOR_STALE_MS`) — aligned with activity-stale, not the shorter online check-in threshold (5 m).

---

## 8. Safety checklist

- [x] Timestamped backup  
- [x] No historical delete/rewrite  
- [x] Sticky / classification unchanged  
- [x] Legacy agent not killed  
- [x] No external deploy  
- [x] Mega-orphan protection preserved  
- [x] Live overnight not claimed  

---

## Verdict rationale

**SUCCESSFUL** — both confirmed Step 17 defects are corrected with a safe orphan rule (24 h wall, uncertain → genuine) and check-in-based open-idle freshness; tests and live checks (device, check-in independence, open idle subtract past 15 m wall-clock, orphan row, recon, sticky) support the fix without inventing hours or rewriting history.
