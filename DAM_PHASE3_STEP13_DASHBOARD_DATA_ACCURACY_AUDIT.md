# DAM Phase 3 – Step 13: Complete Dashboard Data Accuracy Audit

**Date:** 2026-11-30 (IST ~17:34–17:45)  
**Mode:** **Audit only** — no code changes, no PG writes/deletes, sticky/classification untouched, processes not killed, no deploy  

**Context:** After Step 12 idle-contribution cap, Overview and card-wise measured app time re-aligned upward. User still sees large **browser** hours vs smaller **card** hours and suspects duplication/misses.

---

## Final verdict: **SUCCESSFUL** (audit)

Every major dashboard number for **30 Nov 2026 (IST)** was traced to an API field and PostgreSQL-backed calculation. Overview **tracked app time ≈ card-wise IP-16 total ≈ Weekly measured** (~**3.1 h**). **Browser time (~7.4 h) is a separate metric** (tab sessions, exclusive merge, **no Mac idle subtract**, and ~**half** of it occurs **while Chrome is not frontmost**). That is the main “why does the dashboard look bigger than my PACA card?” confusion — not duplicate app/card double-counting.

---

## 0. Snapshot (live APIs at audit time)

User-reported ≈ live values (clock skew of a few minutes as the day continues):

| UI claim | Live `/api/analytics` (local day) | Match |
|----------|-----------------------------------|-------|
| Tracked app time **3h 3m** | **`totalTrackedAppSeconds` ≈ 11 288–11 330 s (~3h 8m)** | Yes |
| Browser time **7h 22m** | **`totalBrowserSeconds` ≈ 26 800–26 849 s (~7h 26m)** | Yes |
| Google Chrome **2h 24m** | Top app Chrome **≈ 8 922 s (~2h 28m)** | Yes |
| Apps used **9** | `summary.appCount` **9** | Yes |
| Websites **11** | `summary.websiteCount` **11** | Yes |

Local day bounds used by “today”: **`2026-11-29T18:30:00.000Z` → `2026-11-30T18:30:00.000Z`** (IST midnight).

---

## 1. Application usage — source of ~3h tracked app time

### 1.1 Exact source

| Layer | Detail |
|-------|--------|
| Frontend | `public/app.js` `applyAnalytics` → `#metric-total-app` = `summary.totalTrackedAppSeconds` |
| API | `GET /api/analytics?from=&to=` |
| Server | `getAnalytics` → `buildAnalytics` in `src/services/analytics.js` |
| Formula | For each `app_sessions` row overlapping range: clip → **subtract capped idle windows** → collect intervals → **`unionIntervalSeconds` (exclusive merge)**; exclude `loginwindow` / screensaver |

### 1.2 Raw DB vs displayed

| Metric | Seconds | Hours |
|--------|--------:|------:|
| Raw sum of clipped non-loginwindow app intervals (both devices) | ~**19 477** | ~5.4 h |
| Exclusive union (before idle) | ~**19 474** | ~5.4 h |
| **After idle subtract (measured / Overview)** | ~**11 288–11 332** | **~3.1 h** |
| Idle contribution windows (capped, Step 12) | ~**12 958** wall overlap budget | — |
| Cursor raw / measured | ~4 419 / ~**2 030** | |
| Chrome raw / measured | ~13 753 / ~**8 922** | |

Overlap inflation before idle is **negligible** (~3 s). Dual device (`5c893388…` + `8bb3c75d…`) does **not** double-count wall clock after exclusive merge.

### 1.3 Duplicates / concurrent apps

| Check | Result |
|-------|--------|
| Duplicate `app_sessions.id` today | **0** |
| Concurrent app-interval pairs (overlap) | **3** (tiny; exclusive merge handles) |
| `loginwindow` raw | ~**555 s** — **excluded** from tracked app time |

### 1.4 Idle / lock

Idle is excluded from app totals (Step 12 **30m contribution cap**). Lock screen apps excluded by name/bundle. This is correct for “working focus,” not a bug.

---

## 2. Browser usage — source of ~7h 22m

### 2.1 Exact source

| Layer | Detail |
|-------|--------|
| Frontend | `#metric-browser` = `summary.totalBrowserSeconds` |
| Formula | Clip `tab_sessions` to range (+ Chrome activity ceiling for open tabs) → **exclusive merge of all tab intervals** |
| **Not applied** | Mac `idle_periods` subtraction; requirement that Chrome be Mac-frontmost |

API note (`browserTimeRule`): overlapping tabs merged; attributed **per-domain sum is diagnostic only**.

### 2.2 Raw vs exclusive

| Metric | Seconds | Hours |
|--------|--------:|------:|
| Raw sum of clipped tab intervals | ~**31 766–31 792** | ~8.8 h |
| **Exclusive browser (`totalBrowserSeconds`)** | ~**26 800–26 849** | **~7.4 h** |
| Per-domain exclusive then summed (UI donut list) | ~**27 587** | ~7.7 h (can exceed overall exclusive) |
| Open tabs now | **1** (`chatgpt.com`) | |

No duplicate tab IDs (158 rows / 158 distinct). No closed tab with `duration_seconds > 3600` in today’s closed set (long ChatGPT time is many sessions + one open).

### 2.3 Background / non-frontmost accumulation (primary browser finding)

| Slice | Seconds | Hours |
|-------|--------:|------:|
| Exclusive tab time **while Chrome is Mac-frontmost** | ~**13 610** | ~3.8 h |
| Exclusive tab time **outside Chrome frontmost** | ~**13 239** | ~**3.7 h** |

So roughly **half of “Browser time” is tab-session wall clock while another app (e.g. Cursor) was frontmost**, or while tab rows stayed open without an active Chrome focus session. That is **not** the same as “I was actively browsing for 7.4 hours,” and it is **not** added into PACA card measured time.

Inactive/discarded tabs: not separately flagged in PG; open/orphan tab sessions continue until `tabSessionEnded` or stale ceiling — risk of **over-count vs true engagement**.

### 2.4 Chrome app 2h 24m vs browser 7h 22m

| Metric | Meaning |
|--------|---------|
| Chrome **app** time | Mac **foreground** Chrome after idle |
| Browser time | Extension **tab_sessions** exclusive wall clock |

They are **intentionally separate** (`notes.appWebsiteSeparate: true`). **Do not add them** for “total work.”

---

## 3. PACA card-wise time

### 3.1 Live attribution (today)

| Field | Value |
|-------|------:|
| Sticky card | **IP-16** / `aa77e86b-…` (unchanged) |
| Card-wise `overall.totalSeconds` / IP-16 `totalSeconds` | ~**11 330 s (~3h 8m)** |
| Card-wise `excluded.totalSeconds` | **0** |
| Weekly `originalMeasured.measuredActiveSeconds` | ~**11 330 s** |
| Weekly **eligible** | ~**8 382 s (~2h 19m)** |
| Weekly **review/uncertain** | ~**2 948 s (~0h 49m)** |
| Weekly `display.measuredActiveHours` | **3.15** |
| Weekly `display.allocatedHours` | **2.33** (eligible only; `addsWorkingTime: false`) |

**All measured app-focus time today is attributed to IP-16** (no unassigned/ambiguous sink). Uncertain **phase** seconds (~2948) sit **on the card** as Unclassified in card-wise, and as **review** in Weekly (not forced into Dev/Testing/etc.).

### 3.2 Why card-wise can *feel* “much smaller”

| Perception | Actual |
|------------|--------|
| Compare card to **Browser 7h** | Wrong baseline — browser ≠ PACA measured |
| Compare to Weekly **allocated 2.33 h** | Allocation is **eligible-only estimate**, not full measured |
| Compare to **Testing 9m** alone | Phase subset, not card total |
| Memory of **pre–Step 12** (~0.5 h) | Mega-idle wipe; fixed in measurement, not “missing capture” of those rows |

**Live card-wise total matches Overview tracked app time** (~3.1 h). No evidence that today’s measured focus is attributed to another card.

### 3.3 Captured but not “eligible working”

~**2 948 s** measured focus is **review/uncertain** (weak evidence). Still counted in card-wise total / measured; excluded from story-point **allocation** inputs. Correct under current rules — **do not force**.

---

## 4. Dashboard consistency (screens vs rules)

| Screen / metric | API | Rule |
|-----------------|-----|------|
| Overview tracked app | `/api/analytics` `totalTrackedAppSeconds` | Exclusive app − idle |
| Overview browser | same `totalBrowserSeconds` | Exclusive tabs (**no** idle) |
| Top application / app chart | `applications.items` | Per-app exclusive after idle |
| Website chart | `websites.items` | Per-domain exclusive (sum may &gt; overall browser) |
| Activity categories (Overview) | `categories` | Bundle heuristic (Browsing/Dev/…) on **app** intervals — **not** PACA phases |
| Card-wise | `/api/reports/card-wise` | Same measured app focus as weekly pieces → sticky IP-16 + phase classify |
| Weekly Time Report | `/api/paca/weekly-report` | Same measured; splits eligible vs review; allocation **estimate** |

**Different rules by design:** Overview categories ≠ Weekly phases; Browser ≠ App; Allocated hours ≠ Measured hours.

Frontend wiring: Overview from `loadAnalytics` only; card-wise from `loadCardWiseReport`; weekly from `loadWeeklyReport` — no client-side re-sum that invents hours.

---

## 5. Data accuracy checklist

| Check | Finding |
|-------|---------|
| Overlapping app sessions | Rare; exclusive merge OK |
| Duplicate app/tab IDs | **None** today |
| Impossible closed tab durations (&gt;1h single row) | **None** in sample |
| Idle/lock counted as app work | **No** (idle subtract + loginwindow exclude) |
| UTC vs IST | Today = IST calendar via `18:30Z` bounds — consistent across analytics/card-wise/weekly |
| App + browser as “actual working hours” | **Misleading if added**; only **tracked app (idle-excluded)** feeds PACA measured |
| Dual device inflation of Overview | **No** after exclusive union |
| Background tab inflation of Browser | **Yes (~3.7 h outside Chrome focus)** |

### Actual measured working time (PACA-relevant)

**≈ 3.1 h** exclusive Mac app focus after idle (= Overview tracked app ≈ card-wise IP-16 ≈ Weekly measured).

Of that: **≈ 2.3 h eligible** classified phases + **≈ 0.8 h review/uncertain**.

### Inflated / not working hours

**≈ 7.4 h browser** (and especially **≈ 3.7 h** of it outside Chrome frontmost) — engagement/orphan risk; **not** PACA measured.

### Missing

Morning **Cursor** gap (Step 11: no Cursor sessions before ~12:26 IST) still means some lived coding may never have been sessionized — outside this dashboard-math audit’s “displayed vs PG” scope, but still a capture limitation.

---

## 6. Exact root causes (ordered)

1. **Metric confusion:** Browser time and app time are separate; browser ≫ Chrome focus because tabs accrue without frontmost Chrome / without idle subtract.  
2. **Weekly “allocated” / eligible &lt; measured:** Uncertain slices and story-point allocation use **eligible** (~2.3 h), not full measured (~3.1 h).  
3. **Not duplicate PACA attribution:** IP-16 owns today’s measured app focus; excluded = 0.  
4. **Historical mega-idle** (Steps 11–12) previously collapsed measured time; **fixed in measurement** — residual PG mega rows remain but capped.  
5. **Per-domain website sum &gt; exclusive browser** — known diagnostic inflation; overall browser metric uses exclusive merge.

---

## 7. Recommended fixes (do **not** implement here)

1. **UI copy:** Label Browser as “Tab time (not idle-excluded; may include background)” and show “App + browser are not additive.”  
2. **Browser quality:** End tab sessions when Chrome loses OS focus / on discard; optionally subtract Mac idle from tab totals or clip tabs to Chrome app-focus intersection for a “Active browsing” metric.  
3. **Card-wise / Weekly clarity:** Show measured vs eligible vs allocated side-by-side so 3.15 h vs 2.33 h is explicit.  
4. **Optional “Active browsing” KPI:** `exclusive(tab ∩ Chrome_focus − idle)` (~3.8 h today) for apples-to-apples vs work.  
5. **Do not** merge browser seconds into PACA measured without a product decision — would invent sticky working time relative to today’s rules.

---

## 8. Safety

- [x] Audit only  
- [x] No PG modify/delete  
- [x] No artificial hours  
- [x] Sticky / classification unchanged  
- [x] No process kills / deploy  

---

## Verdict rationale

**SUCCESSFUL** — dashboard numbers are explained end-to-end. Tracked app ≈ PACA measured ≈ IP-16 card-wise (~3.1 h). The large browser total is a **different, more permissive clock**, roughly half outside Chrome foreground — the main accuracy *perception* issue, not card double-counting.
