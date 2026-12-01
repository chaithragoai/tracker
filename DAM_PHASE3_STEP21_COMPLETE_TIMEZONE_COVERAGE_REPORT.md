# DAM Phase 3 – Step 21: Complete Timezone Coverage Audit and Fix

**Date:** 2026-12-01  
**Mode:** Audit → implement confirmed gaps → test → live API + dashboard UI verification  

**Prior:** Step 20 SUCCESSFUL for primary IST helpers and card-wise `day`/`from`/`to`. Remaining UTC-midnight helpers and incomplete day validation were left open.

---

## Final verdict: **SUCCESSFUL**

Every live DAM daily report, summary, briefing, analytics date-only range, card-wise, weekly, and dashboard date-selection path now uses the explicit **Asia/Kolkata** civil calendar via `reportTimezone.js`. Invalid calendar dates return **HTTP 400** (no silent today). Dashboard UI was exercised for Yesterday (Nov 30), Today (Dec 1), Custom, Weekly Mon–Sun, and Card-wise Nov 30 — values match the corresponding APIs. Both Mac agents left running; no PG historical rewrite; sticky/classification unchanged.

---

## 1. Remaining UTC helper findings (pre-fix)

| Location | Finding | Action |
|----------|---------|--------|
| `src/services/events.js` `refreshDailySummary` / briefing / reports | Still used `` `T00:00:00.000Z` `` or UTC `slice(0,10)` before Step 21 mid-work; after Step 20 migration of bounds, **event projection** still keyed daily summaries with **UTC date from ISO** (`timestamp.slice(0, 10)`). | **Fixed** — `formatLocalDate(timestamp)` |
| `src/services/analytics.js` `parseRange` | Bare `YYYY-MM-DD` parsed as **UTC midnight** via `Date.parse`. Dashboard sent full ISO (OK); API date-only callers wrong. | **Fixed** — bare dates → `localDayBounds` |
| `src/http.js` `resolveDayParam` | Regex-only `sanitizeDay` accepted `2026-13-40`; downstream throw → **500**. | **Fixed** — `isValidLocalDate` → **400** |
| Analytics day buckets / `intervalForBucket` | Already IST after Step 20. | Kept |
| Weekly / card-wise / workUnderstanding | Already IST after Step 20. | Kept |
| Hour timeline buckets | Still **UTC hour** labels (documented). | Intentional — not civil-day |
| `server/src/**` | Legacy tree still has UTC helpers. | **Not in Docker path** (`COPY src`); noted as risk |
| `test/**` fixtures using `T00:00:00.000Z` | Explicit UTC **instants** in tests. | OK — not calendar-day helpers |

`src/` after this step: **zero** `` `T00:00:00.000Z` `` calendar helpers remain.

---

## 2. Fixes implemented

- **`reportTimezone.js`**: calendar validation (reject Feb 30 / month 13 via UTC rollover); export `isValidLocalDate`.
- **`analytics.parseRange`**: bare `YYYY-MM-DD` → IST day start / inclusive end → next IST midnight; full ISO preserved.
- **`events.js`**: search `day` + `refreshDailySummary` keyed by IST civil date.
- **`http.js`**: `resolveDayParam` validates calendar; weekly summary, AI summary, daily HTML report, work rebuild, tasks suggest use it → 400 on invalid.
- **`public/app.js`**: Yesterday / Last 7 Days use IST civil arithmetic (`addIstDays`); weekly day param via `formatIstYmd` (not UTC `slice`).
- Idle daily summary path (from earlier Step 21 work): clipped `idleWindowsFromRows` / `unionIntervalSeconds` (not raw `SUM(duration_seconds)` over mega-orphans).

---

## 3. Files changed (Step 21)

| File | Change |
|------|--------|
| `src/services/reportTimezone.js` | Calendar validation + `isValidLocalDate` |
| `src/services/analytics.js` | IST-aware `parseRange`; day buckets (prior) |
| `src/services/events.js` | IST day keys; IST summary bounds; clipped idle |
| `src/services/briefing.js` | IST range + clipped idle (prior mid-step) |
| `src/services/reports.js` | IST weekly/daily (prior) |
| `src/services/weeklyTimeReport.js` | Re-export `isValidLocalDate` |
| `src/http.js` | Strict day params; more endpoints → 400 |
| `public/app.js` | IST presets / weekly day |
| `test/reportTimezone.test.js` | parseRange + invalid calendar tests |

Backup (pre-Step-21 snapshot of key files):

`backups/timezone-complete-before-phase3-step21-2026-12-01T05-01-22Z/`

---

## 4. Before / after date boundaries

| Civil day (IST) | Before (UTC midnight / process TZ) | After (Asia/Kolkata) |
|-----------------|------------------------------------|----------------------|
| 2026-11-30 | `2026-11-30T00:00:00.000Z` → `12-01T00:00:00.000Z` | **`2026-11-29T18:30:00.000Z` → `2026-11-30T18:30:00.000Z`** |
| 2026-12-01 | `2026-12-01T00:00:00.000Z` → `12-02T00:00:00.000Z` | **`2026-11-30T18:30:00.000Z` → `2026-12-01T18:30:00.000Z`** |
| Week Mon 11-30 → Sun 12-06 | UTC midnights | **`2026-11-29T18:30:00.000Z` → `2026-12-06T18:30:00.000Z`** |

---

## 5. Automated test results

| Suite | Result |
|-------|--------|
| `test/reportTimezone.test.js` | Pass (incl. parseRange IST, invalid dates, overnight idle, buckets) |
| `test/focusIdleMeasurement.test.js` | Pass |
| `test/browserActivityAccuracy.test.js` | Pass |
| `test/idleLifecycleAccuracy.test.js` | Pass |
| `test/overnightIdleFreshness.test.js` | Pass |
| `test/workClassificationAccuracy.test.js` | Pass |
| `test/classifySegmentTabs.test.js` | Pass |
| `test/stickyReportAttribution.regression.test.js` | Pass (Mode B skips as designed) |
| `test/pacaAttribution.test.js` | 1 fail: host `better-sqlite3` NODE_MODULE_VERSION mismatch (env), **not** a timezone regression |

Timezone + idle/browser/classification core: **green**.

---

## 6. Live API verification (Docker `tracker-server` rebuilt)

| Endpoint | Result |
|----------|--------|
| `GET /api/analytics?from=2026-11-30&to=2026-11-30` | Range IST 18:30Z→18:30Z; tracked **13431.66 s** |
| `GET /api/analytics?from=2026-12-01&to=2026-12-01` | Range IST; tracked **1133.54 s** |
| `GET /api/summary/daily?day=2026-11-30` | active **13431.66**; idle **26555.34** (clipped) |
| `GET /api/summary/daily?day=2026-12-01` | active **1133.54** |
| `GET /api/briefing/daily?day=2026-11-30` | `timeZone: Asia/Kolkata`; range IST; tracked matches |
| `GET /api/summary/weekly?day=2026-12-01` | `Asia/Kolkata`; 7 IST days ending Dec 1 |
| `GET /api/reports/card-wise?day=2026-11-30` | IST range; 1 card **13474 s** |
| `GET /api/paca/weekly-report?weekStart=2026-11-30` | Mon–Sun IST; `fromIso`/`toIso` correct |
| `?day=2026-13-40` / `2026-02-30` | **HTTP 400** `invalid_local_date` |
| `?day=not-a-date` | **HTTP 400** |

Agents left alive: `MacActivityAgent` (75966), legacy `ActivityTracker` (1236).

---

## 7. Dashboard UI verification (browser, not API-only)

| Action | Observed |
|--------|----------|
| **Yesterday** | `from=2026-11-29T18:30:00.000Z`, `to=2026-11-30T18:29:59.999Z`; label **30/11/2026**; Tracked app time **3h 43m** (= API ~13432 s) |
| **Today** | `from=2026-11-30T18:30:00.000Z`, `to=2026-12-01T18:29:59.999Z`; label **01/12/2026**; Tracked **18m** (= API ~1134 s) |
| **Custom Nov 30** | Same IST bounds; **3h 43m** |
| **Custom Dec 1** | Same IST bounds; **18m** |
| **Weekly Time Report** | Label **30 November – 6 December 2026**; days Mon…Sun; `fromIso`/`toIso` IST week |
| **Card-wise custom Nov 30** | Range label `2026-11-30 → 2026-11-30`; **1 card · 3h 44m** (= API 13474 s) |

---

## 8. Reconciliation

| Metric | Dashboard | API | Match |
|--------|-----------|-----|-------|
| Nov 30 tracked app | 3h 43m | analytics / summary 13431.66 s | **Yes** |
| Dec 1 tracked app | 18m | 1133.54 s | **Yes** |
| Nov 30 briefing tracked | — | 13431.66 s | Matches summary |
| Nov 30 card-wise attributed | 3h 44m (13474 s) | 13474 s | **Yes** (≠ raw tracked by design: phase attribution / rounding) |
| Weekly Mon–Sun IST | UI + API | `11-29T18:30Z` → `12-06T18:30Z` | **Yes** |

---

## 9. Remaining risks

1. **Historical `activity_search.day` / any pre-fix UTC day keys** were not rewritten (safety). New events use IST; old search day facets may disagree near UTC midnight.
2. **`server/` legacy package** still contains UTC-midnight helpers — unused by live Docker image.
3. **Usage-over-time hour buckets** remain UTC hour labels (by design).
4. **Step 19 morning Cursor gap** (first Cursor ~12:26 IST Nov 30) remains open — out of Step 21 scope.
5. Card-wise attributed seconds can differ slightly from overview tracked app time (attribution rules, not timezone).

---

## 10. Safety checklist

- [x] Timestamped backup before changes  
- [x] No historical PostgreSQL rewrite/delete  
- [x] PACA sticky attribution unchanged  
- [x] Classification rules unchanged  
- [x] Idle/orphan protections not weakened (clipped idle; 24h orphan / 30m caps intact)  
- [x] Neither Mac agent killed  
- [x] No external deployment  
- [x] No invented working hours  
- [x] Scope limited to timezone / date accuracy  

---

## Honest final verdict

**SUCCESSFUL.** Confirmed remaining UTC calendar helpers in the live `src/` path are removed or replaced with `reportTimezone.js`; invalid dates are 400; live Docker endpoints and the dashboard date-selection UI both verify Nov 30 / Dec 1 / weekly IST boundaries and matching totals.
