# DAM Phase 3 – Step 11: Full Working Hours Capture Investigation

**Date:** 2026-11-30 (IST ~17:07–17:20)  
**Mode:** **Audit only** — no code changes, no PG rewrites/deletes, sticky untouched, processes not killed, no deploy  

**Prior:** Step 10 SUCCESSFUL — Testing **513→560s** verified once measured Cursor focus existed. Classification rules **not** modified.

---

## Final verdict: **SUCCESSFUL** (investigation)

PostgreSQL and live report measurement explain the “all-day work / small Weekly Time Report” gap. The dominant root cause is **not** missing Cursor classification and **not** sticky loss. It is **multi-week idle_periods spans** (orphans closed today onto a single end timestamp) that **subtract essentially all app-focus time until ~16:36 IST**, plus secondary capture gaps (no Cursor sessions before ~12:26 IST; agent identity/restart churn).

---

## 1. Headline numbers (local day 2026-11-30, IST)

| Metric | Seconds | Hours (approx) |
|--------|--------:|---------------:|
| **Raw Cursor `app_sessions` duration sum** (both devices) | **~4 186** | **~1.16 h** |
| Raw Cursor **before** mega-idle end (`started_at < 11:06:30Z`) | **~3 434** | **~0.95 h** |
| Raw Cursor **after** mega-idle end | **~751** | **~0.21 h** |
| Raw Google Chrome duration sum | **~12 400** | **~3.4 h** |
| **Weekly / card-wise `measuredActiveSeconds`** | **~1 898** | **~0.53 h** |
| Analytics `totalTrackedAppSeconds` (same local day) | **~1 793–1 900** | **~0.5 h** |
| Exclusive measured Cursor (after idle subtract, server calc) | **~560–626** | **~0.15–0.17 h** |

Reports and analytics **agree** with each other (~0.5 h measured). They **disagree** with raw session sums because measurement = exclusive foreground ∪ then **minus idle windows**.

Sticky **IP-16** unchanged; card-wise `excluded.totalSeconds = 0` (nothing parked as unassigned/ambiguous for this day). Phase split on the measured remainder: Development / Testing / Documentation — **not** “lost to another card.”

---

## 2. Mac agent health

| Check | Evidence |
|-------|----------|
| Current agent | PID **75966**, LaunchAgent `com.macactivitytracker.agent`, **running** |
| Uptime of current process | Started **2026-11-30 16:30:30 IST** (~Step 9 restart) — **not** continuous since morning |
| LaunchAgent `runs` | **4** (multiple starts today) |
| Device (disk / config / health) | **`5c893388…`** aligned |
| Legacy ActivityTracker | PID **1236** still present — local SQLite only; **not** killed |
| PG ingest | Live `session*` / heartbeats on `5c893388…` |
| Lifecycle events today | `gapDetected`+`trackerStarted` **`8bb3…` @ 07:50:07Z (13:20 IST)**; again **`5c893388…` @ 11:00:34Z (16:30 IST)**; sleep/wake pairs earlier on both IDs |

**Conclusion:** Capture process was **intermittent** (restarts + device switch `8bb3` ↔ `5c89`), but sessions **were** written for afternoon Cursor/Chrome. Continuity alone does not explain wiping **already-stored** noon Cursor rows out of the report — idle subtraction does.

---

## 3. Cursor foreground sessions today

| IST hour | Cursor sessions | Closed duration sum (s) | Zero-dur | `was_idle=1` |
|----------|----------------:|------------------------:|---------:|-------------:|
| 12 | 8 | 1823.5 | 0 | 4 |
| 13 | 12 | 789.5 | 3 | 3 |
| 14 | 19 | 528.7 | 1 | 2 |
| 15 | 16 | 241.9 | 7 | 3 |
| 16 | 54 | 671.2 | 4 | 2 |
| 17 | 3+ | growing | 0 | 0 |

- **First Cursor session:** `2026-11-30T06:56:53.639Z` = **12:26:53 IST** (`C1ADF1EC-…`, 677.9s, `was_idle=1`, device `5c893388…`).
- **No Cursor `app_sessions` before 12:26 IST** despite user work-since-morning claim.
- Morning PG apps (10:02–12:19 IST): **loginwindow** + **Google Chrome** only (one Chrome row **6363s**, `was_idle=1`, `04:58:49Z`→`06:44:52Z`).
- Cursor AI hooks (`ai_tool_events`): first **`08:07:52Z` = 13:37 IST** — no morning Cursor-hook trail either.

Dual-device split: `8bb3…` dominated sessionStarts ~13–15 IST; `5c893388…` after ~16:30 IST. Both devices’ sessions sit in the same `app_sessions` table used by reports.

---

## 4. Idle: incorrectly destructive closed spans (root cause)

### 4.1 `was_idle` on sessions

| Cursor `was_idle` | Rows | Duration sum (s) |
|-------------------|-----:|-----------------:|
| 0 | 98 | ~1 118 |
| 1 | 14 | ~2 951 |

`was_idle` is a **marker only** (analytics comments). It does **not** by itself discard the session; **`idle_periods` windows** do the subtraction.

Genuine short HID idles today (minutes) are expected. They are **not** the primary wipe.

### 4.2 Mega idle windows overlapping today

Query: idle rows with `started_at` **before** local day start and `ended_at` **during** today:

| id (prefix) | started_at (UTC) | ended_at (UTC) | Span |
|-------------|------------------|----------------|------|
| `86E5526D` | **2026-10-15** 09:46:38Z | **2026-11-30 11:06:29.995Z** | **~1105 h** |
| `CA214B9C` | 2026-10-16 11:01:47Z | same end | ~1080 h |
| `2BCB346B` | 2026-10-27 … | same end | ~814 h |
| `5B463BFC` | 2026-11-06 … | same end | ~577 h |
| `7425ADEC` / `0A7BC91E` | 2026-11-19 … | same end | ~269 h |
| `0B24C4E8` | 2026-11-27 07:49:28Z | 2026-11-30 **04:32:57Z** (wake) | ~69 h |

Server-side `idleWindowsFromRows` merges these into a single subtraction window roughly:

**`2026-10-15T09:46:38Z` → `2026-11-30T11:06:49Z`** (~**3 979 211 s**),

which **covers the entire local morning and afternoon until ~16:36 IST**.

Effect on measurement (`measuredActiveIntervals` / analytics):

- Almost all focus intervals with midpoint **before ~11:06Z** are subtracted to **empty**.
- Surviving measured time is concentrated **after** mega-idle end ≈ Step 9/10 live windows.
- In-process check: `measuredActiveIntervals` total **~1793 s** with byApp Chrome~1233 + Cursor~560 — aligned with Weekly ~0.5 h.

### 4.3 How the mega spans were created (Step 9 side effect)

Step 9 `openIdle` closes **other still-open** idle rows when a new `idleStarted` arrives, setting `ended_at = new idle start`.

Ancient **orphan open** idles (never got `idleEnded`) were therefore closed in bulk at **`2026-11-30T11:06:29.995Z`**, turning “open orphan ignored after 30m cap” into **closed multi-week intervals that fully subtract**.

`OPEN_IDLE_EXTEND_MAX_MS = 30m` only constrains **still-open** rows. It does **not** cap **closed** spans. Closing orphans without a duration/sanity cap converted a safety net into a day-wipe.

---

## 5. Gaps (active work, weak/no sessions)

| Gap | Evidence | Interpretation |
|-----|----------|----------------|
| Before **12:26 IST** | No Cursor sessions; no AI hooks until 13:37 IST | Cursor foreground either absent or not captured; morning trail is Chrome/loginwindow |
| **10:02–12:14 IST** | Long Chrome + loginwindow; large idle slices | Lock/idle-heavy; not countable active DAM coding time |
| **12:26–16:36 IST** | Cursor raw **exists** (~3.4 ks) | **Captured but zeroed in reports** by mega-idle overlap |
| Agent restart **16:30 IST** | `gapDetected` + new `trackerStarted` on `5c89…` | Brief gap; not the multi-hour wipe |

---

## 6. Raw sessions vs daily/weekly reports

| Layer | What it shows | Role in “missing hours” |
|-------|---------------|-------------------------|
| Raw `sum(duration_seconds)` | Cursor ~1.2 h, Chrome ~3.4 h | Inflates perception (no idle subtract; wall segments) |
| Exclusive focus ∪ | ≈ raw (little multi-app overlap today) | Still large before idle |
| **Minus idle windows** | Collapses to **~0.5 h** | **Primary loss** — mega closed idles |
| Attribution / sticky | All measured → **IP-16**; excluded **0** | **Not** reassigned away |
| Classification | Phases on remaining ~0.5 h (incl. Testing) | Working as designed; **do not retune** without new evidence |
| Upload | Sessions present in PG for noon Cursor | **Not** an upload hole for those rows |

**Missing time (report vs lived expectation):**  
Lived expectation (many hours) − report (**~0.53 h**) ≈ **several hours**.

**Exact reasons (ordered):**

1. **~All measured focus before ~16:36 IST subtracted** by closed idle spans from Oct/Nov orphans ended at `11:06:29Z` (and the Nov 27→wake span).  
2. **No Cursor capture before 12:26 IST** (and no hooks before 13:37 IST) — morning “DAM work” not present as Cursor focus.  
3. **Legitimate HID idle** within afternoon sessions (minutes-scale) — secondary.  
4. **Agent not continuously the same process all day** — secondary vs (1).

---

## 7. Where the bug sits

| Layer | Status |
|-------|--------|
| Mac capture (afternoon Cursor) | **Working** — rows exist |
| Mac capture (morning Cursor) | **Gap / no sessions** |
| Idle detection (60s HID) | Threshold OK; **orphan lifecycle** broken |
| Event upload | OK for stored sessions |
| Attribution / PACA sticky | OK — IP-16; no exclusion sink |
| Report calculation | **Faithfully applying bad idle windows** — correct math, toxic inputs |

**Root cause:** Historical **open idle orphans** closed onto **today’s timestamp** created **closed idle intervals spanning weeks/months**. Report idle subtraction then removes nearly all of today’s real focus until that end time. Step 9’s “close other open idles on new idleStarted” fixed orphan *extension* but introduced **catastrophic closed spans** without a max-duration guard.

---

## 8. Recommended fix (do not implement in this step)

1. **Measurement guard (preferred, no historical rewrite):** When building idle windows for reports, **ignore or clamp** closed idle rows whose `(ended_at - started_at)` exceeds a sane cap (e.g. 2–4 hours), or clamp contribution overlapping the query range to that cap.  
2. **Write-path guard:** When closing foreign open idles on `idleStarted`/`wake`, set `ended_at = min(newTs, started_at + cap)` (or close at last session activity) — **never** emit week-long closed spans.  
3. **Ops (optional, careful):** Identify the six mega rows (`86E5526D…` etc.) for a **future approved** correction; this audit does **not** rewrite them.  
4. **Do not** change Testing/classification rules or sticky assignment to “recover” hours.  
5. Keep agent on authoritative `5c893388…`; avoid dual-credential drift so ops/debug stay clear.

---

## 9. Safety checklist

- [x] Audit only  
- [x] No artificial hours  
- [x] No historical delete/rewrite  
- [x] Sticky unchanged  
- [x] No process kills  
- [x] No deploy  

---

## Verdict rationale

**SUCCESSFUL** — missing working hours are explained with PostgreSQL timestamps: raw Cursor ~1.2 h today exists, but Weekly/card-wise ~0.5 h matches idle-subtracted measurement dominated by **multi-week closed idle orphans ended at 2026-11-30T11:06:29.995Z**, which zero out focus before ~16:36 IST; morning Cursor was never sessionized. Fix belongs in idle close/measurement caps, not classification.
