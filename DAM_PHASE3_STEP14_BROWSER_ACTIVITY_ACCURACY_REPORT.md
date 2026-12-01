# DAM Phase 3 – Step 14: Fix Browser Activity Accuracy

**Date:** 2026-11-30 (IST ~17:43–17:55)  
**Mode:** Measurement + dashboard clarity — **no PG tab rewrites/deletes**, no PACA/classification changes, no process kills, no external deploy  

**Prior:** Step 13 SUCCESSFUL — ~half of raw tab time accrued while Chrome was not frontmost.

---

## Final verdict: **SUCCESSFUL**

Active browsing is now **`exclusive(tab intervals ∩ idle-excluded browser foreground)`**. Live today: raw tab time remains ~**7h 36m** (diagnostic); **active browsing ~2h 29m**; Chrome foreground ~**2h 31m**. Tracked app / card-wise / weekly measured (~**3.1–3.2 h**, sticky **IP-16**) unchanged in meaning. Background tabs no longer inflate the primary browser KPI. Tests **35/35** pass.

---

## 1. Root cause (from Step 13)

`totalBrowserSeconds` was exclusive **tab_sessions** wall-clock with **no** requirement that Chrome be Mac-frontmost and **no** Mac idle subtract. Open/orphan tabs therefore accumulated hours during Cursor focus.

---

## 2. Fix

### Measurement (`src/services/analytics.js`)

| Export / field | Role |
|----------------|------|
| `intersectIntervals` | Pairwise exclusive intersection |
| `isBrowserForegroundSession` | Chrome/Safari/… detection |
| `activeBrowsingSeconds` | `union(intersect(tabs, browserFocus))` |
| `summary.totalBrowserTabSeconds` | Raw exclusive tab time (alias keeps `totalBrowserSeconds`) |
| `summary.totalActiveBrowsingSeconds` | **Primary** active browsing KPI |
| `summary.totalBrowserForegroundSeconds` | Idle-excluded browser app focus |
| Notes | `pacaUsesAppFocusOnly`, explicit “do not add” rules |

Browser focus intervals are the same idle-subtracted pieces used for tracked app Chrome time, so idle is excluded from active browsing.

### Dashboard (`public/index.html`, `public/app.js`)

- Metric label **Active browsing** (value = `totalActiveBrowsingSeconds`).
- Hint: raw tab time + Chrome focus + “do not add to app/PACA”.
- Tracked app hint: PACA uses app clock.
- Website chart labeled as **raw tab time (diagnostic)**.

### Not changed

- Historical `tab_sessions` rows  
- Weekly / card-wise / sticky / classification  
- App `totalTrackedAppSeconds` formula  

---

## 3. Backup

`backups/browser-activity-before-phase3-step14-2026-11-30T12-13-41Z/`

- `analytics.js`, `app.js`, `index.html`, `analytics-before.json`

---

## 4. Files changed

| File | Change |
|------|--------|
| `src/services/analytics.js` | Active browsing helpers + summary fields |
| `public/index.html` | Labels / hints |
| `public/app.js` | Render active browsing + diagnostic hint |
| `test/browserActivityAccuracy.test.js` | **Added** |

---

## 5. Tests

| Case | Result |
|------|--------|
| Background tabs excluded from active browsing | Pass |
| Foreground Chrome counted; overlapping tabs not double-counted | Pass |
| Idle excluded via Chrome focus path | Pass |
| Chrome → Cursor stops active browsing | Pass |
| `buildAnalytics` exposes raw / active / focus | Pass |
| Focus idle + classification suites | Pass |
| **Total** | **35/35** |

---

## 6. Live before / after (local day 2026-11-30)

| Metric | Before | After |
|--------|-------:|------:|
| Raw exclusive tab (`totalBrowserSeconds` / `totalBrowserTabSeconds`) | **27 308 s (~7h 35m)** | **27 418 s (~7h 36m)** |
| **Active browsing** | _(n/a)_ | **8 952 s (~2h 29m)** |
| Browser foreground (Chrome focus − idle) | _(implicit in app ranks)_ | **9 091 s (~2h 31m)** |
| Tracked app time | 11 566 s (~3h 12m) | 11 659 s (~3h 14m) |
| Card-wise / weekly measured | — | ~**11 701 s (~3h 15m)** IP-16 |

`active < raw` and `active ≤ chrome focus` hold. Tab row count still present (159 today) — **no historical delete**.

Sticky **IP-16** unchanged. `notes.pacaUsesAppFocusOnly: true`.

---

## 7. Database evidence

- No `UPDATE`/`DELETE` on `tab_sessions` / `app_sessions` / idle for this step.  
- Active browsing is a **derived** analytics field only.  
- PACA reports still use app-focus measured intervals only.

---

## 8. Remaining limitations

1. **Raw tab sessions may still stay open** after Chrome loses focus (missing `tabSessionEnded` / stale orphans). They inflate **diagnostic** raw tab time, not active browsing. Extension: end tab sessions on Chrome blur / discard (future).  
2. Website donut still apportions **raw** tab domains (diagnostic share), not active-browsing-weighted domains.  
3. Safari/other browsers included in “browser foreground” via bundle list; tab evidence today is Chrome-extension based.  
4. Small clock drift in before/after absolute seconds as the day continues — ratios are the success signal.

---

## 9. Safety checklist

- [x] Backup before edits  
- [x] No artificial working time  
- [x] No historical PG rewrite/delete  
- [x] No process kills  
- [x] No external deploy  
- [x] PACA sticky / classification / app measured rules protected  

---

## Verdict rationale

**SUCCESSFUL** — primary browser KPI is active browsing (~2.5 h today) instead of inflated raw tabs (~7.5 h); raw retained for diagnosis; app/PACA clocks unchanged; tests and live API confirm separation.
