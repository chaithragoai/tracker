# DAM Phase 3 – Step 20: IST Timezone and Report Date Accuracy Fix

**Date:** 2026-12-01 (IST ~10:22–10:55)  
**Mode:** Inspect → implement → test → verify — **no historical PG rewrite**, sticky/classification unchanged, agents not killed, no external deploy  

**Prior:** Step 19 PARTIAL — Docker UTC made “local day” bounds UTC midnight; card-wise `?day=` ignored.

---

## Final verdict: **SUCCESSFUL**

Report windows are now derived from an explicit **`Asia/Kolkata`** calendar (IST midnight → next IST midnight), independent of container OS timezone (still UTC). Card-wise accepts **`day`**, **`from`/`to`**, and **`preset`** with clear precedence; invalid dates return **400** (no silent today). Live APIs return IST ISO bounds; Nov 30 / Dec 1 / weekly recon green; sticky **IP-16**; mega orphan untouched. Automated tests **75/75** (timezone + idle/browser/classification). Morning Cursor capture was **not** investigated (out of scope).

---

## 1. Root cause

| Issue | Cause |
|-------|--------|
| Wrong day windows in Docker | `parseLocalDate` / `formatLocalDate` / `localDayBounds` used `new Date(y, m, d)` → **process local TZ**. Container is **UTC**, so “Nov 30” became `2026-11-30T00:00:00Z`–`12-01T00:00:00Z` instead of IST `11-29T18:30Z`–`11-30T18:30Z`. |
| Work report day bounds | `dayBoundsUtc` literally used `` `${day}T00:00:00.000Z` `` (UTC midnight). |
| Card-wise `?day=` ignored | `http.js` only passed `preset` / `from` / `to`; `resolveCardWiseRange` had no `day` branch. |

DB event timestamps were already UTC instants — **not** rewritten.

---

## 2. Design implemented

- New `src/services/reportTimezone.js`: `REPORT_TIMEZONE = 'Asia/Kolkata'`, `istMidnightUtcMs`, `formatLocalDate` via `Intl`, `addLocalDays`, `mondayOfLocalWeek`, `localDayBounds`.
- IST has no DST → day length fixed at 24 h.
- `weeklyTimeReport` week/custom/day bounds use IST helpers; re-export for callers.
- `cardWiseTimeReport.resolveCardWiseRange` precedence: **`from`+`to` → `day` → `preset` → today**; invalid → throw.
- `http.js` card-wise passes `day`; unknown/invalid → 400.
- `workUnderstanding.dayBoundsUtc` now wraps IST `localDayBounds` (name kept).

---

## 3. Files changed

| File | Change |
|------|--------|
| `src/services/reportTimezone.js` | **Added** — IST calendar helpers |
| `src/services/weeklyTimeReport.js` | IST week/custom/day bounds |
| `src/services/cardWiseTimeReport.js` | IST ranges + `day` param |
| `src/http.js` | Card-wise `day`; summary weekly default IST today |
| `src/services/workUnderstanding.js` | IST day bounds |
| `test/reportTimezone.test.js` | **Added** |

---

## 4. Backup

`backups/timezone-before-phase3-step20-2026-12-01T04-53-01Z/`

(weeklyTimeReport, cardWiseTimeReport, http, workUnderstanding, before API JSON)

---

## 5. Before / after report boundaries

| Window | Before (Docker UTC) | After (explicit IST) |
|--------|---------------------|----------------------|
| Nov 30 day | `2026-11-30T00:00:00.000Z` → `12-01T00:00:00.000Z` | **`2026-11-29T18:30:00.000Z` → `11-30T18:30:00.000Z`** |
| Dec 1 day | UTC Dec 1 calendar | **`2026-11-30T18:30:00.000Z` → `12-01T18:30:00.000Z`** |
| Week of Dec 1 | `11-30T00:00Z` → `12-07T00:00Z` | **`11-29T18:30Z` → `12-06T18:30Z`** |

Container OS remains UTC (`offsetMin: 0`); **`REPORT_TIMEZONE: Asia/Kolkata`** drives bounds.

---

## 6. Automated tests

| Suite | Result |
|-------|--------|
| `reportTimezone.test.js` (IST bounds, midnight, week, card-wise day/from/to/invalid, overnight, browsing) | Pass |
| overnight / idle / browser / focus / classification | Pass |
| **Total** | **75/75** |

---

## 7. Live verification

| Check | Kind | Result |
|-------|------|--------|
| Container process TZ | Live | UTC / `TZ` null |
| Effective reporting TZ | Live | **Asia/Kolkata** (`todayIST: 2026-12-01`) |
| `GET .../card-wise?day=2026-11-30` | Live | range IST; measured **13473**; preset **`day`**; card **IP-16** |
| `GET .../card-wise?day=2026-12-01` | Live | IST bounds; measured **830**; recon green |
| `from`/`to` Nov 30 | Live | Same IST bounds / **13473** |
| Invalid `day=bogus` | Live | **HTTP 400** `invalid_range_dates` |
| Weekly report | Live | week `fromIso` **`2026-11-29T18:30:00.000Z`**; days Nov30 **13473** + Dec1 **830**; recon **true** |
| Sticky | Live | **IP-16** active |
| Agents | Live | MacActivityAgent **75966**, legacy **1236** |
| Mega orphan row | Live | Unchanged `86E5526D` Oct→Nov |
| Dashboard UI click path | Live | **NOT separately UI-automated** — API contract matches dashboard `from`/`to`/`preset`; `day` now works for clients that pass it |

Totals changed vs UTC windows where expected (day cut moved 5.5 h); values were **not** invented to match prior numbers.

---

## 8. Reconciliation

- Card-wise: `cardsTotalEqualsOverall` / `measuredMinusExcludedApproxCards` **true**  
- Weekly: `dayMeasuredMatchesExclusive` / `allocationMatches` / measured = eligible + review **true**

---

## 9. Remaining risks

1. Other legacy helpers still use `` `T00:00:00.000Z` `` (`events.js` day summary, `briefing.js`, `reports.js`, analytics bucket keys) — **not** all migrated; primary card-wise/weekly/work day paths are fixed.  
2. Dashboard may still omit `day=` (uses preset/from/to) — API fixed for callers that use `day`.  
3. Morning Cursor capture gap (Step 19) unchanged — out of scope.  
4. Optional: set `TZ=Asia/Kolkata` in compose for OS-level consistency (not required now that math is explicit).

---

## 10. Safety checklist

- [x] Timestamped backup  
- [x] No PG historical rewrite/delete  
- [x] Sticky / classification unchanged  
- [x] Agents not killed  
- [x] No external deploy  
- [x] Idle/orphan protections preserved  
- [x] No morning-Cursor investigation  

---

## Verdict rationale

**SUCCESSFUL** — report dates are timezone-aware IST end-to-end for weekly/card-wise/work day bounds; card-wise `day` works with safe precedence and errors; live Docker proof shows correct ISO windows while OS stays UTC; tests and recon pass without rewriting history.
