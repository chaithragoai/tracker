# DAM Phase 3 – Step 16: Accurate Idle Lifecycle and Orphan Protection

**Date:** 2026-11-30 (IST ~18:00–18:15)  
**Mode:** Measurement + write-path fix — **no historical PG deletes/rewrites**, sticky/classification unchanged, legacy process not killed, no external deploy  

**Prior:** Step 15 SUCCESSFUL (audit) — universal 30m idle cap caused false working time on genuine long idle.

---

## Final verdict: **SUCCESSFUL**

Idle measurement now distinguishes **genuine in-range idle** (full subtract) from **historical orphans** (safety-capped) using **start-before-report-range** evidence, not duration alone. Live open idle continues to subtract past 30 minutes while the Mac agent is fresh (`last_mac_event_at`); stale collectors freeze at last Mac event. Genuine `idleEnded` timestamps are stored without 30m truncation. Orphan mega-rows remain untouched in PostgreSQL and still cannot wipe today. Tests **46/46** (+ Swift **16/16**); daily/weekly recon green; sticky **IP-16** unchanged.

---

## 1. Root cause

Step 12 applied `IDLE_CONTRIBUTION_MAX_MS` (30m) to **every** idle row and clamped **all** `closeIdle` writes. That stopped Oct→Nov orphan wipes but under-subtracted real 1–2h HID idle and ignored open idles older than 30m — false working time (Step 15).

---

## 2. Design implemented

### Orphan identification (not duration-only)

`isHistoricalOrphanIdle(row, { fromMs })`:

- Requires a reporting `fromMs`.
- **False** if `started_at >= fromMs` (same-range / same-day starts are genuine even if multi-hour).
- **True** if started **before** the range and (still open **or** closed wall span **>** 30m) — covers mega closed orphans overlapping the day without treating a 2h lunch that started today as an orphan.

### Measurement (`idleWindowsFromRows`)

| Kind | Behavior |
|------|----------|
| Genuine closed | Full `started_at → ended_at`, then clip to `[fromMs,toMs]` |
| Historical orphan | Cap contribution from `started_at` with `clampIdleEndMs`, then clip to range |
| Latest open + agent fresh | Extend to `nowMs` (may exceed 30m) |
| Latest open + agent stale | Freeze at `macLastEventAtMs`; skip if unusable |
| Pre-range open + stale agent | Do not extend across the day |

`macLastEventAtMs` comes from `tracker_status.last_mac_event_at` (freshness vs `COLLECTOR_STALE_MS`).

### Write paths (`events.js`)

| Path | Behavior |
|------|----------|
| `closeIdle` (`idleEnded` / `wake`) | Store **true** `ended_at` + duration — **no** 30m truncate |
| `openIdle` closing other opens | If span to new idle **>** 30m → capped end (ancient open superseded); short spans close at real transition |

No `end_reason` column added (schema baseline 100; avoid speculative migration). Orphan supersede remains visible via capped `ended_at` on those updates only.

### Unchanged

- HID 60s threshold; activation ≠ HID (Swift)  
- PACA sticky / classification  
- Historical idle row contents (mega orphan `86E5526D…` still Oct 15 → Nov 30 11:06Z)

---

## 3. Files changed

| File | Change |
|------|--------|
| `src/services/analytics.js` | `isHistoricalOrphanIdle`, rewritten `idleWindowsFromRows`, pass `macLastEventAtMs` |
| `src/services/events.js` | Genuine `closeIdle`; capped orphan supersede on `openIdle` |
| `src/services/weeklyTimeReport.js` | Pass Mac last-event into idle windows |
| `src/services/workUnderstanding.js` | Same |
| `src/services/pacaAttribution.js` | Same |
| `test/idleLifecycleAccuracy.test.js` | **Added** |
| `test/focusIdleMeasurement.test.js` | Updated for orphan vs genuine |

---

## 4. Backup

`backups/idle-lifecycle-before-phase3-step16-2026-11-30T12-30-01Z/`

(analytics, events, weeklyTimeReport, workUnderstanding, pacaAttribution, tests, cardwise/weekly before JSON)

---

## 5. Automated tests

| Suite | Result |
|-------|--------|
| Genuine 30m / 1h / 2h closed idle full subtract | Pass |
| Open idle &gt; 30m with fresh agent | Pass |
| Historical multi-week orphan | Pass |
| Stale open after disconnect | Pass |
| Overlap merge; browser active + full idle; buildAnalytics | Pass |
| Prior focusIdle / browser / classification | Pass |
| **Node total** | **46/46** |
| ActivityCoreTestRunner (wake / activation contract) | **16/16** |

---

## 6. Live verification

| Check | Result |
|-------|--------|
| Agent | PID **75966**; device **`5c893388…`** |
| Server | Rebuilt/recreated `tracker-server` |
| Mega orphan row | **Unchanged** in PG |
| Orphan helper in container | `orphan: true`, same-day 2h `genuine: false` |
| Recent HID idle | `idleStarted`/`idleEnded` present; open idle `A57C1DC9` at `12:30:35Z` |
| Card-wise / weekly measured | **12 067 → 12 101 s** (~+34s clock drift); recon **true** |
| Sticky | **IP-16**; excluded **0** |
| Active browsing / raw tabs | ~**9 167 s** / ~**28 431 s** (PACA still app-focus only) |
| Historical wipe regression | Not observed (measured stays ~3.2h, not ~0.5h) |

Today’s stored same-day idles were mostly **&lt; 30m**, so before/after totals barely moved — expected. Correctness for 1–2h genuine idle is covered by automated cases and write-path restore.

---

## 7. Before / after (local day)

| Metric | Before (Step 16 backup) | After |
|--------|------------------------:|------:|
| Card-wise `measuredActiveSeconds` | 12 067 | 12 101 |
| Weekly measured | 12 067 | 12 101 |
| Weekly recon | — | dayMeasuredMatchesExclusive / allocationMatches **true** |

---

## 8. Remaining limitations

1. **No `end_reason` column** yet — orphan supersede not labeled in SQL; optional future additive column.  
2. **Orphan heuristic needs `fromMs`** — callers without a range cannot mark historical orphans (safe default: treat as genuine).  
3. **Agent freshness** uses `last_mac_event_at` stale window (15m), not a dedicated idle heartbeat.  
4. **Pre-Step-16 clamped writes** of long genuine idles (if any) remain short in PG until new genuine `idleEnded` events arrive — measurement no longer truncates new closes.  
5. Did not run a controlled 2h live away-from-keyboard soak in this step (covered by unit simulation).

---

## 9. Safety checklist

- [x] Timestamped backup  
- [x] No historical delete/rewrite  
- [x] No invented hours  
- [x] Sticky / classification unchanged  
- [x] Legacy ActivityTracker not killed  
- [x] No external deploy  
- [x] Reliable orphan rule implemented (start-before-range + long span / open) — not duration-only for in-range idles  

---

## Verdict rationale

**SUCCESSFUL** — genuine idle is fully excluded again; historical orphans remain capped without wiping the day; open idle tracks live agent state; tests and live reports confirm no PACA/sticky regression and no return of mega-idle wipe.
