# Activity Capture and Card Attribution Audit

**Date:** 2026-11-20 (local Asia/Kolkata)  
**Scope:** Read-only. No code, database, credential, or settings changes.  
**Cards under discussion:** ACS-42 (Schedule Management) and IP-16 (Activity Tracker)  
**Audit clock:** ~2026-11-20T05:20Z–05:24Z (≈10:50–10:54 IST)

---

## Executive verdict

**D. Multiple problems are occurring.**

| Layer | Status | One-line finding |
|-------|--------|------------------|
| Mac capture pipeline | Mostly healthy today | Agent running; fresh Mac events and `app_sessions` land in PostgreSQL |
| Card attribution | Broken for dual-card work | Sticky has been **ACS-42 only** since 2026-11-18T07:22:15Z; **IP-16 gets 0 this week** |
| Phase classification | Partially wrong / incomplete | Eligible classified time is almost all **Planning**; large **Uncertain**; almost no **Development** |
| Reports | Internally consistent | Weekly, daily slice, card-wise, and sticky attribution all use the same sticky ∩ session model |

The UI showing roughly **~0.35h Planning on ACS-42** matches today’s measured eligible Planning (~**1087 s ≈ 0.30 h**, growing as you work). That is **not** “missing capture of the whole day” by itself — it is today’s classified slice on the **wrong single sticky card**, with most dual-card / IDE work either attributed to ACS-42, classified as Planning/Uncertain, or under-represented in Cursor/Terminal sessions.

---

## 1. Is the Mac agent running and continuously capturing?

**Yes (at audit time).**

| Check | Result |
|-------|--------|
| LaunchAgent | `com.macactivitytracker.agent` **running**, PID **4546** |
| Binary | `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet` |
| CPU | **0.0%** (not the prior stdin spin) |
| Auth errors | **0** recent `401` lines in `/tmp/macactivitytracker-agent.err` |
| Health API | `status=running`, `last_mac_event_at=2026-11-20T05:20:16.596Z` (age ~50s at first poll); later PG `MAX(timestamp)=2026-11-20T05:23:39.790Z` |
| Chrome extension | Connected; `last_chrome_event_at` within ~1 min of Mac |

Agent stderr shows live frontmost switches (Cursor, Chrome, Finder) and idle start/end — consistent with continuous local sensing.

**Do not equate “process running” with “all work is in reports.”** Fresh events are required (verified below). Overnight and locked-screen periods still produce gaps.

---

## 2. Are fresh Mac events reaching PostgreSQL?

**Yes for today’s working window; almost none overnight.**

Local day window used: **2026-11-19T18:30:00Z → 2026-11-20T18:30:00Z** (IST midnight bounds).

| Metric (local today) | Value |
|----------------------|-------|
| Mac `events` | **59** (first poll); still advancing |
| Chrome `events` | **316** (mostly `extensionHeartbeat`) |
| `app_sessions` started today | **13+** (advancing while auditing) |
| `tab_sessions` started today | **9** |
| Last Mac event | **2026-11-20T05:23:39.790Z** |
| Overnight gap events (≈13:50Z Nov 19 → 04:56Z Nov 20) | **1** |

Today’s Mac activity is concentrated in **local hour 10** (IST) after resume. That matches a machine that was locked/idle overnight (`loginwindow` dominated late Nov 19), not a silent agent failure this morning.

---

## 3. Are `app_sessions` created with correct start/end/duration?

**Yes for sessions that exist.** Open sessions have `ended_at` null and `duration_seconds` 0 until closed; closed sessions have coherent `started_at` / `ended_at` / `duration_seconds`.

### Concrete examples (today, UTC)

| App | `started_at` | `ended_at` | Duration | Notes |
|-----|--------------|------------|----------|-------|
| Google Chrome | 2026-11-20T04:59:51.575Z | 2026-11-20T05:20:07.111Z | **1215.5 s** (~20.3 min) | Longest today focus block |
| Google Chrome | 2026-11-20T04:56:31.276Z | 2026-11-20T04:59:32.926Z | **181.7 s** | |
| Cursor | 2026-11-20T05:21:47.101Z | 2026-11-20T05:22:59.398Z | **72.3 s** | Longer Cursor burst during audit |
| Cursor | 2026-11-20T05:20:07.111Z | 2026-11-20T05:20:15.367Z | **8.3 s** | Typical short hop |
| Finder / System Settings | many ~1–10 s | closed | short | Noise around app switches |

**Capture quality caveats (not “missing rows,” but weak signal):**

- **`window_title` is empty on every recent session** (100% empty titles in sampled Nov 19–20 Cursor/Chrome rows).
- **`project_hint` is empty** for all 137 sessions since Nov 18 local start (`nonempty = 0`).
- **Terminal / iTerm:** **0** `app_sessions` since 2026-11-18 — if you used Terminal for tracker work, that app focus was **not captured as Terminal**.

So durations look correct for what the agent saw as frontmost; IDE project identity is not available in PG for attribution.

---

## 4. Are Cursor, Chrome, Terminal, and other apps captured?

| App | Today (local) | Nov 19 (local) | Assessment |
|-----|---------------|----------------|------------|
| Google Chrome | Dominant (~23+ min in early sessions; more while auditing) | **6163 s** across 39 sessions | Captured |
| Cursor | Small at first (~12 s), later +72 s burst | **773 s** across 31 sessions (avg ~26 s) | Captured but **fragmented / short** |
| Finder / System Settings | Brief | Brief | Captured |
| loginwindow | — | **5214 s** | Captured (lock screen — not productive work) |
| WhatsApp / QuickTime / notifications | — | small | Captured |
| **Terminal** | **None** | **None** | **Not present in data** |

Chrome tabs **are** reaching PG (`tab_sessions`). Examples today:

| Title / domain | Start (UTC) | Duration |
|----------------|-------------|----------|
| Teams standup chat | 2026-11-20T05:20:18Z | open / ~73 s+ |
| ChatGPT “Schedule app context (10)” | 2026-11-20T05:17:58Z | **140.3 s** |
| **Mac Activity Tracker** `127.0.0.1` | 2026-11-20T05:17:43Z | **14.4 s** |
| Teams PDM Vendor chat | 2026-11-20T05:00:23Z | **901.6 s** |

---

## 5. Is Activity Tracker time attributed to IP-16?

**No — not for this week / today.**

| Source | IP-16 |
|--------|-------|
| Sticky state | **Not active** |
| Open `paca_attribution_intervals` | **None** (last interval closed **2026-10-28T05:33:58Z**, reason `clear`) |
| Weekly report `attributedSeconds` | **0** |
| Weekly `dailyCategorySeconds` Nov 19 & 20 | **all zeros** |
| Card-wise today | **No IP-16 card row** (only ACS-42) |

`/api/paca/attribution/<IP-16>` still shows **historical** measured time (**~2h 33m**) from the **October** sticky window — that is **not** current dual-card work and must not be read as “IP-16 is getting today’s tracker time.”

**Content that looks like Activity Tracker is still sticky-tagged ACS-42**, e.g.:

- Tab “Mac Activity Tracker” on `127.0.0.1` (today 14.4 s; Nov 19 multiple visits including **736.4 s** and **19.0 s**)
- Cursor focus sessions (any project — titles empty)
- ChatGPT tabs titled around Mac Device Auth Recovery (Nov 19)

Those seconds feed ACS-42’s sticky intersection, not IP-16.

---

## 6. Is Schedule Management activity attributed to ACS-42?

**Yes — by sticky assignment, including Schedule-looking tabs.**

Sticky:

```text
cardKey: ACS-42
pacaTaskId: 2eaeba7e-5169-4508-88ca-d651c1b52b0a
title: Create Designs for AI Scehdule Management Application
selectedAt: 2026-11-18T07:22:15.255Z
activeIntervalId: e2ba138f-af80-4a29-8bd5-24f6e7b5870e
ended_at: NULL (still open; ~46 hours sticky at audit)
```

Schedule-related tab evidence under that same sticky window (examples):

| Evidence | When | Duration |
|----------|------|----------|
| ChatGPT “Schedule app context (10)” | today | 140.3 s |
| ChatGPT “Schedule app context (9)/(10)” | Nov 19 | up to **12230.6 s** wall on one tab row |
| `127.0.0.1` “Schedule Management” | Nov 19 | e.g. **6031.0 s**, **648.8 s**, **477.5 s** |
| Local HTML under `schedule%20mgmt/` | listed in ACS-42 attribution tools | present |

ACS-42 attribution (lifetime of current sticky intersection at audit):

- Measured active ≈ **2h 36m** (`measuredSeconds` ~9414)
- Selection wall-clock ≈ **46h** (sticky open time ≠ measured focus time)

So Schedule work **is** landing on ACS-42. The problem is the inverse: **non-Schedule / tracker work also lands on ACS-42** while sticky stays there.

---

## 7. Is the sticky card remaining on ACS-42 when working on IP-16?

**Yes. Explicitly.**

`paca_attribution_intervals`:

| card_key | started_at | ended_at | closed_reason |
|----------|------------|----------|---------------|
| IP-16 | 2026-10-19T11:15:56Z | 2026-10-28T05:33:58Z | clear |
| **ACS-42** | **2026-11-18T07:22:15Z** | **NULL** | — |

Both ACS-42 and IP-16 are **In Progress** and allocatable in `/api/paca/my-tasks`, but sticky policy keeps **one** active card and **does not auto-switch** when multiple In Progress cards exist. ACS-42 was never cleared/reselected to IP-16 during this dual-work period.

**This is the primary reason IP-16 shows no current time.**

---

## 8. Are Planning / Development / Testing phases classified correctly?

**Partially. Classified eligible time is almost all Planning; Development is negligible; large Uncertain.**

### ACS-42 sticky phase breakdown (attribution API)

| Phase | Seconds | Label |
|-------|---------|-------|
| Planning | ~2736 | **45 min** |
| Development | ~35 | **35 sec** |
| Uncertain | ~6642 | **1 hr 50 min** |
| Testing / Debugging / etc. | 0 | — |

`reliable: false`, overall phase **Uncertain** (low confidence). Note text: app open alone is not enough; low-confidence → Uncertain.

### Weekly original measured (Mon–Sun 2026-11-16…22) at audit

| Bucket | Seconds | Hours (approx) |
|--------|---------|----------------|
| measuredActiveSeconds | ~9357 | ~2.60 |
| eligibleSeconds (classified categories) | ~3709–3722 | ~1.03 |
| uncertainSeconds (review) | ~4994 | ~1.39 |
| statusChangeUncertainSeconds | 655 | ~0.18 |
| category planning | ~3709 | ~1.03 |
| development / testing / … | **0** in weekly eligible categories | |

### Local day slices

| Day | measured | eligible | uncertain | planning |
|-----|----------|----------|-----------|----------|
| 2026-11-19 | 7627 | 2636 | 4991 | 2636 |
| 2026-11-20 | ~1092 | ~1087 | ~5 | ~1087 |

**Why so much Uncertain (especially Nov 19)?**  
Nov 19 app totals include **~5214 s loginwindow** plus Chrome/Cursor without always-strong classifiable evidence. Weekly treats Uncertain as **review-required**, not as Planning/Development.

**Why almost no Development?**  
Cursor focus is short/fragmented; titles/hints empty; Chrome evidence titles are Schedule/ChatGPT/Teams/tracker **UI** — classifier maps much of the eligible remainder to **Planning**, not coding/Development. Testing is unused.

**So:** even when ACS-42 correctly receives sticky time, **phase mix does not reflect “coding the Activity Tracker.”** Tracker UI/ChatGPT/docs → Planning; lock screen / weak evidence → Uncertain; IDE coding barely registers as Development.

---

## 9. Do weekly, daily, attribution, and card-wise reports use the same underlying activity?

**Yes for measured card assignment; presentation layers differ.**

| Report | Today ACS-42 | Today IP-16 | Notes |
|--------|--------------|-------------|-------|
| Card-wise `from=to=2026-11-20` | ~1112 s planning (+ tiny unclassified while live) | absent / 0 | Same sticky ∩ sessions |
| Weekly day 2026-11-20 | planning **1087** | **0** | Same model; slight live skew vs card-wise |
| Sticky attribution ACS-42 | includes today inside multi-day sticky | — | Broader window than “today only” |
| Sticky attribution IP-16 | — | historical Oct only | Not this week |
| Weekly **story-point allocation** | ACS-42 sticky measured ≠ SP pool | IP-16 0 | Allocation `planning.byCard` sent **all ~3722 s to SM-1** (only card treated as SP-allocatable in that pool); ACS-42 flagged `needsAttention` / `story_points_missing` in `cards[]` even though editable UI may show SP=3 |

**Invariant:** if sticky says ACS-42, weekly/card-wise **will not** invent IP-16 hours from the same `app_sessions`. Reports agree that **IP-16 attributedSeconds = 0** this week.

Unassigned excluded today: **0** (everything measured intersects the open ACS-42 sticky).

---

## 10. Uncertain / Unclassified / wrong card / excluded?

| Issue | Evidence |
|-------|----------|
| **Wrong card** | Tracker-looking activity (`Mac Activity Tracker` tabs, Cursor) attributed to **ACS-42**, not IP-16 |
| **Uncertain** | ~1.4 h this week in weekly review; ~1.8 h on ACS sticky phase row; Nov 19 alone ~4991 s |
| **Unclassified** | Card-wise showed a few seconds unclassified on live open slices (timing); not the main loss |
| **Excluded unassigned** | **0** today — sticky never cleared |
| **Excluded / non-allocatable SP path** | ACS-42 sticky time visible in dailyCategorySeconds, but SP **allocation** estimate went to **SM-1**; ACS-42 `allocatable=false` / needs attention in weekly cards array |
| **Not invented** | No fabricated Development/Testing rows; zeros are real zeros in the APIs |

---

## Separating the three failure modes

### A. Missing activity capture?

**Partially, not the main dual-card symptom.**

- Pipeline **is** posting Mac + Chrome data now.
- Gaps: overnight lock, **no Terminal**, **empty window titles / project hints**, Cursor sessions often very short so long “I’m in Cursor on tracker” periods may be under-counted as Cursor if Chrome stayed frontmost (Teams/ChatGPT).
- Do **not** conclude “nothing captured” — Chrome + sessions prove otherwise.

### B. Captured but wrong card?

**Yes — primary for IP-16.**

- Sticky ACS-42 continuously since **2026-11-18T07:22:15Z**.
- IP-16 has **no open attribution interval** this week → weekly/card-wise **0**.
- Schedule **and** tracker content both roll into ACS-42.

### C. Captured + correct card but wrong phase?

**Yes for ACS-42’s own work mix.**

- Eligible classified seconds ≈ **Planning only**.
- Sticky phase view: Planning 45 min vs Development **35 sec** vs Uncertain **~1h50m**.
- Coding the Activity Tracker is **not** showing as Development on IP-16 (wrong card) **or** as Development on ACS-42 (wrong/insufficient phase evidence).

---

## Concrete “what you did vs what the system recorded” (today)

| What evidence shows you did | What system recorded | Card | Phase |
|----------------------------|----------------------|------|-------|
| Long Chrome focus ~20 min (Teams / browser) | Chrome `app_session` 1215.5 s | **ACS-42** (sticky) | Mostly Planning if tabs classify; else Uncertain |
| Opened Mac Activity Tracker UI | `tab_session` 14.4 s title “Mac Activity Tracker” | **ACS-42** | Planning-leaning / weak |
| ChatGPT “Schedule app context” | `tab_session` 140.3 s | **ACS-42** | Planning |
| Brief Cursor focus | Cursor sessions 2–72 s, **empty title** | **ACS-42** | Tiny Development if classified at all |
| Work intended for IP-16 | Same sessions as above | **Not IP-16** | N/A |

Approx UI “**0.35 Planning on ACS-42**”: today’s weekly/card Planning **~0.30 h (1087 s)** and climbing — same order of magnitude as observed; week total eligible Planning ~**1.03 h**, much of Nov 19 measured parked in **Uncertain** (~1.39 h).

---

## Root cause summary (ordered)

1. **Sticky single-card model + ACS-42 never switched** → all current measured focus attributed to ACS-42; IP-16 stays at 0 despite being In Progress.  
2. **Phase classifier + evidence shape** → Planning and Uncertain dominate; Development ≈ 0 for real coding intent.  
3. **Capture completeness for IDE/Terminal** → agent healthy, but Terminal absent, Cursor fragmented, titles/hints empty → harder to prove “Activity Tracker development” even if sticky were correct.  
4. **Weekly SP allocation vs sticky display** → allocation estimate can highlight SM-1 while sticky daily categories show ACS-42; ACS-42 also flagged for story-point / allocatable attention — easy to misread as “only 0.35 Planning” without seeing Uncertain review time.

---

## Final classification

### **D. Multiple problems are occurring.**

- **B (wrong card)** is the decisive explanation for “Activity Tracker work not on IP-16.”  
- **C (wrong / weak phase)** explains “only Planning (~0.35h) and no Development/Testing” on ACS-42.  
- **A (incomplete capture)** is a **secondary** contributor (Terminal missing, Cursor short/untitled, overnight idle), **not** a total failure of the Mac→PostgreSQL pipeline today.

No remediation was applied in this audit (read-only as requested).
