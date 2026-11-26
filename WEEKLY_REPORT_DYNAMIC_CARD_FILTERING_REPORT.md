# Weekly Time Report – Dynamic Card Filtering

**Date:** 2026-11-20  
**Scope:** Weekly Time Report UI only (`public/app.js`). No attribution, capture, phase, or database logic changes.

---

## Root cause

Zero-hour cards were still present in the **API payload** on purpose:

- `mergeInProgressAssignedIntoWeeklyReport` in `src/services/weeklyReportStore.js` injects assigned **In Progress** Paca cards into `editableCards` / `cards` **even with 0 attributed hours**.
- Open manual tasks can also be merged with zero hours until attributed.

So `/api/paca/weekly-report` often returns 4 editable cards for a week where only 1–2 have recorded time (e.g. week of 16–22 Nov 2026 includes SM-1 / ACS-35 stubs at 0.00 hrs).

The Weekly table previously rendered **all** `editableCards`. Status-based stubs therefore appeared as expand/collapse headers with `0.00 hrs`.

---

## Fix (rendering)

Filtering is applied in **`renderWeeklyAllocation`** when the selected week’s report is drawn (and again on every week navigation / refresh):

1. **`cardHasRecordedWeekTime(card, meta, dayList)`**  
   Uses the same `cardWeekTotalHours` / `weekTotalFromDailies` / `effectiveDailyHours` path as the header total (measured + manual edits).  
   Requires displayed hours **> 0.00** (`Number(hoursDisplay(hours)) > 0`).  
   **Does not** use In Progress / status.

2. **`workedCards`**  
   Only these cards are rendered (headers + phase rows). Zero-hour stubs are never written into the DOM.

3. **Needs-attention promotion**  
   Zero-hour needs-attention stubs are no longer pushed into the render list.

4. **Week-switch hygiene**  
   `clearWeeklyAllocationTable()` runs at the start of `loadWeeklyReport` / `loadCustomRangeReport` so prior-week rows cannot linger while the next week loads.

Empty states:

- Report `empty`: `No measured activity for this week.`
- Cards exist but none with time: `No recorded card time for this week.`

Preserved: header format `ID – Name – X.XX hrs`, expand/collapse, phase breakdown, story-point column, historical data.

---

## Deploy

- Host: `public/app.js`
- Image rebuilt / recreated: `mac-activity-tracker-server:local` (static assets baked; no `public` bind-mount)

Hard-refresh the browser if an older `app.js` was cached.

---

## Browser verification (live UI)

Verified by loading each week in the actual Weekly Time Report and reading rendered DOM (`tr.weekly-card-head-row` / `.weekly-card-total-hours`). Confirmed `cardHasRecordedWeekTime` is present in the served page.

| Week | API editable (incl. zeros) | Rendered cards | Totals | Zero-hour headers |
|------|----------------------------|----------------|--------|-------------------|
| **2026-11-16 → 22** (2 worked) | 4 | **IP-16**, **ACS-42** | `0.21 hrs`, `1.19 hrs` | none |
| **2026-10-26 → 11-01** (2 worked) | 4 | **IP-16**, **SM-1** | `0.45 hrs`, `1.93 hrs` | none |
| **2026-11-09 → 15** (1 worked) | 4 | **SM-1** | `41.21 hrs` | none |
| **2026-10-19 → 25** (0 worked) | 4 | *(none)* | — | message: No recorded card time |
| **2025-11-17 → 23** (empty) | 4 | *(none)* | — | message: No measured activity |

For week **16–22 Nov** specifically:

| Card | Hours | Result |
|------|-------|--------|
| IP-16 | 0.21 | SHOW |
| ACS-42 | 1.19 | SHOW |
| SM-1 | 0.00 | HIDE |
| ACS-35 | 0.00 | HIDE |
| ACS-LIVE (if present as stub) | 0.00 | HIDE |

Header totals matched phase Week-total sums for every rendered card.

**Note on “4 active cards”:** No week in the current local dataset has four cards with recorded time. Filtering is count-agnostic (any week shows only cards with `> 0.00 hrs`). Closest multi-card weeks verified: two cards (16–22 Nov and 26 Oct–1 Nov).

Week navigation (`loadWeeklyReport` via previous/next) recalculates from that week’s report data; lists do not carry over from the previous week.

---

## Out of scope (unchanged)

- PACA attribution / sticky / evidence scoring  
- Mac / Chrome / hooks capture  
- Phase classification  
- Database schema or historical rows  
- Server still may return zero-hour In Progress stubs in JSON; the **table no longer displays them**
