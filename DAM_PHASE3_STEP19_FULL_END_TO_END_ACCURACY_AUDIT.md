# DAM Phase 3 – Step 19: Full End-to-End Accuracy Audit

**Date:** 2026-12-01 (IST ~10:15–10:25)  
**Mode:** **Audit and controlled verification only** — no code changes, no PG deletes/rewrites, sticky/classification untouched, agents not killed, no deploy  

**Scope:** Capture → idle/sessions → classification → PACA → reports/dashboard, with cross-checks against Steps 1–18. Prior SUCCESSFUL verdicts are **not** treated as proof the whole system is correct.

---

## Final verdict: **PARTIAL**

The stack can measure a **partial** real working day with reconciling daily/weekly totals, sticky **IP-16**, idle exclusion, and (as of Step 18) genuine overnight idle + check-in freshness. It is **not** yet accurate end-to-end for a full lived day because:

1. **Morning Cursor capture gap (Nov 30) is still present** — not resolved.  
2. **Docker server runs in UTC**, so “local day” report bounds differ from host IST by **5.5 h** — silent skew vs user calendar.  
3. **Card-wise vs Work Report phases disagree** for the same morning (different pipelines).  
4. Several paths remain **simulation-only** or early-day limited (Dec 1 audit started ~10:00 IST).

**Next safest action (no implement in this step):** Pin report day bounds to an explicit timezone (**Asia/Kolkata**) or set container `TZ`, then re-verify Nov 30 / Dec 1 totals against IST midnight — before further classification or capture work. Parallel investigation: why Cursor/hooks were absent before ~12:26 IST on Nov 30.

---

## Overall system health (snapshot)

| Layer | Status | Notes |
|-------|--------|-------|
| Mac agent | Live OK | PID **75966**, device **`5c893388…`** |
| Legacy ActivityTracker | Live (untouched) | PID **1236** |
| Server / PG | Live OK | health `ok`, schema **100** |
| Check-in freshness | Live OK | check-in age ≪ Mac age when idle/quiet |
| Sticky PACA | Live OK | **IP-16** active since 2026-11-23 |
| Daily/weekly recon | Live OK | `dayMeasuredMatchesExclusive` / allocation green |
| Idle lifecycle (Step 16–18) | Live + tests | Overnight row **99212E13** (~12.8 h) treated as **genuine** on both days |
| Full-day capture fidelity | **Gap** | Nov 30 morning Cursor missing |
| Report timezone | **Bug/risk** | Container **UTC** vs host **IST** |
| Classification consistency | **Conflict** | Card-wise ≠ Work Report phases (Dec 1) |

**Automated tests (this audit):** overnight/idle/browser/classification **46/46** pass (host).

---

## 1. Mac activity capture

### Live evidence

**2026-12-01 (IST so far, ~10:00–10:15)**  
- First events after overnight wake ~**10:00 IST** (`wake`/`idleEnded` @ `04:29Z`, sessions from `04:30Z`).  
- Apps: Cursor, Chrome, System Settings, Finder, loginwindow.  
- Cursor sessions present from first work block (no pre-10:00 activity while Mac slept — consistent with overnight idle).  
- Cursor hooks: **25** `ai_tool_events` from ~10:11 IST; **0** new `ai_sessions` channel=`cursor` today so far.  
- ChatGPT: tab domain history strong historically; **chatgpt_live** sessions exist in DB (**73** total) but **no new `ai_sessions` row** in today’s IST window yet — browser tab time for chatgpt.com still accrues.

**2026-11-30 (full local day — still the main capture-gap day)**  
- First Cursor app session: **12:26 IST**.  
- Morning 10:02–12:19 IST: **loginwindow + Google Chrome only** (incl. one Chrome span ~6363 s).  
- First AI hooks: **13:37 IST**.  
- Dual device history: `5c893388` and `8bb3c75d` both have sessions (churn from earlier steps).

### Morning Cursor gap — resolved?

| Question | Answer |
|----------|--------|
| Was Step 11 gap fixed by later steps? | **No.** Idle fixes restored *measured* afternoon time; they did **not** create missing morning Cursor rows. |
| Still present in PG? | **Yes** — no Cursor `app_sessions` before **12:26 IST** on 2026-11-30. |
| Dec 1 morning? | Work begins ~**10:00 IST** after wake; gap pattern of “worked-but-untracked Cursor” **NOT VERIFIED** for Dec 1 (user may simply have started then). |

### Duplicates / flashes

- Cursor closed sessions Nov 29 evening–Dec 1: **43** with duration **&lt;2 s**, **75** **&lt;5 s** of **146** — flash/churn still present (known Step 7–9 theme). Does not invent hours after exclusive merge, but fragments evidence.

### Missing capture periods

1. Nov 30 **~10:00–12:26 IST** — no Cursor focus / no hooks despite claimed DAM work (Step 11; **still open**).  
2. Agent restart / device identity churn historically (`8bb3` vs `5c89`).  
3. Cursor hook → `ai_sessions` linkage sparse on Dec 1 morning (**hooks without sessions**).

---

## 2. Idle and session accuracy

### Live overnight (Step 18 field evidence)

| Row | Span | Wall |
|-----|------|------|
| `99212E13` | `2026-11-30T15:43:01Z` → `2026-12-01T04:29:23Z` | **~12.77 h** |

- Closed by **`idleEnded` then `wake`** (~04:29Z) — genuine sleep overnight.  
- `isHistoricalOrphanIdle` → **false** on both Nov 30 and Dec 1 (`wall &lt; 24 h`).  
- Intersection: Nov 30 ≈ **10018 s**, Dec 1 ≈ **35964 s** (measurement simulation of live row).  
- **This upgrades Step 18’s “overnight NOT VERIFIED” for this specific closed overnight interval** — still not a controlled 1 h/2 h/8 h lab soak, but a real multi-hour overnight close.

### Other idle checks

| Item | Evidence | Result |
|------|----------|--------|
| Short same-day idles Dec 1 | Several 35–100 s closes | Present |
| Check-in vs Mac | check-in ~0–5 s vs Mac tens of seconds | Independent (Step 18) |
| Mega orphan `86E5526D` | Still Oct→Nov in PG | Orphan protection intact |
| Sleep/wake | 4 sleep + 4 wake since Nov 30 12:00Z | Wired |
| Lock (`loginwindow`) | Present; excluded from tracked app | Consistent with prior audits |
| False work from overnight orphan misclass | Live overnight not orphan | Step 18 fix holding |
| Open idle &gt;15 m Mac-stale isolation | Step 18 | Still **partial** live; sim strong |

### False / missing working time

- **Missing:** Nov 30 morning Cursor never sessionized → cannot appear in measured time.  
- **False (historical):** Steps 11–15 mega-idle / 30 m cap issues — mitigated by Steps 12/16/18 for stored focus.  
- **Residual risk:** 24 h orphan wall; Docker UTC day cut can move evening/morning seconds across “days.”

---

## 3. Work classification

### Automated

`workClassificationAccuracy.test.js` — **13/13** (Development / Testing / Documentation / Debugging / Research / Planning / uncertain paths).

### Live Dec 1 — **pipeline conflict**

| Source | Development | Debugging | Uncertain / other |
|--------|------------:|----------:|-------------------:|
| Card-wise (today) | **87 s** | **563 s** | 0 unclassified on card |
| Work report `byPhase` | **~252 s** | **~74 s** | **~550 s** uncertain |

Same morning, same sticky card, **different phase mixes**. Card-wise heavily “Debugging”; Work report mostly Uncertain + Development.  
**Cannot claim classifications match actual evidence uniquely** until one source of truth is defined.

Nov 30 card-wise (explicit `from`/`to`): Planning 2335, Development 3988, Testing 560, Documentation 3389, Research 249, unclassified 2948 — plausible vs Step 10/14 history, but not re-spot-checked moment-by-moment in this audit (**PARTIAL**).

---

## 4. PACA attribution

| Check | Result |
|-------|--------|
| Active sticky | **IP-16** (`aa77e86b-…`), active **true** |
| Card-wise attribution | Nearly all measured → IP-16; excluded **0** (Dec 1) |
| Switching cards | **NOT VERIFIED** this morning (no switch observed) |
| Uncertain handling | Weekly: Nov 30 **2948 s** review/uncertain; Dec 1 **0** in weekly day row |
| Duplicate attribution | No multi-card double-count in card-wise recon |
| Zero-hour other cards | Weekly UI dominated by sticky/assigned set; multi-card zero-hour grid **NOT deeply verified** |

Sticky unchanged throughout audit (safety).

---

## 5. Reports and dashboard

### Live totals

| Report | Value | Notes |
|--------|------:|-------|
| Dec 1 card-wise measured | **~649–650 s** | Early morning only |
| Nov 30 card-wise (`from`/`to`) | **13473 s** | Explicit custom range |
| Weekly measured (Mon–Sun) | **14123 s** | Nov 30 **13473** + Dec 1 **649** |
| Weekly recon | green | day sum matches exclusive (±1 s) |
| Analytics Dec 1 (IST ISO range) | tracked **~649 s**; raw browser **~9.3 ks**; active browsing **~290 s** | Step 13/14 pattern holds |

### Active browsing vs raw tabs

- Raw tab wall ≫ active browsing (foreground ∩ idle-excluded).  
- Dec 1 ratio active/raw ≈ **0.03** — expected if long background ChatGPT/other tabs.

### API / UX footguns

1. **`/api/reports/card-wise?day=YYYY-MM-DD` is ignored** — only `preset` / `from`+`to` apply. Calling `?day=2026-11-30` returned **today’s** ~649 s (misleading).  
2. **Server TZ = UTC** while host is IST:  
   - Host Nov 30 bounds: `2026-11-29T18:30:00Z` → `2026-11-30T18:30:00Z`  
   - Container Nov 30 bounds: `2026-11-30T00:00:00Z` → `2026-12-01T00:00:00Z`  
   Reports labeled “local day” are **UTC calendar days** in Docker — **confirmed bug/risk** for IST users.

### Weekend / historical

- Weekend accuracy **NOT VERIFIED** in this pass.  
- Historical mega-idle rows remain in PG (by design); measurement caps them.

---

## 6. Cross-check vs Steps 1–18

| Theme | Earlier claim | Step 19 |
|-------|---------------|---------|
| Idle orphan wipe | Fixed 12/16 | Still protected |
| Genuine long idle / overnight | Fixed 16/18; overnight mostly sim | **Live overnight ~12.8 h** closes correctly under 24 h rule |
| Check-in freshness | Fixed 18 | Live check-in ≠ Mac age |
| Browser vs card hours | Step 13/14 | Still true (raw ≫ active ≫ card) |
| Testing classification | Step 10 | Unit OK; live Dec 1 Testing **0** so far |
| Morning Cursor gap | Step 11 open | **Still open** |
| Dual device | Steps 8–9 | Residual history; primary now `5c89` |
| Dashboard math | Step 13 SUCCESSFUL | Math recon OK **within server TZ**; TZ mismatch undermines “IST day” meaning |

Regressions between fixes: no return of mega-idle wipe observed. Main **new** systemic issue for E2E accuracy: **UTC day bounds in container**.

---

## 7. Confirmed bugs and risks

| # | Severity | Finding |
|---|----------|---------|
| 1 | **High** | Morning Cursor gap Nov 30 **unresolved** — reports incomplete for that morning |
| 2 | **High** | Docker **UTC** “local” day/week bounds ≠ IST |
| 3 | **Medium** | Card-wise **`day` query param ignored** → wrong-day reads |
| 4 | **Medium** | Card-wise phases **≠** Work Report phases (Dec 1) |
| 5 | **Medium** | Cursor flash sessions (&lt;2 s) still common |
| 6 | **Low–Med** | Hooks without `ai_sessions` rows (Dec 1 morning) |
| 7 | **Low** | 24 h orphan wall edge; Mac-stale open-idle live isolation incomplete |

---

## 8. Test evidence vs live vs simulation

| Kind | What |
|------|------|
| **Automated** | 46/46 idle/overnight/browser/classification |
| **Live** | Agents, sticky, recon, freshness, overnight row `99212E13`, Dec 1 capture, Nov 30 Cursor timeline, analytics browsing split |
| **Simulation** | Overnight intersection seconds for `99212E13`; Step 18 open-idle Mac-stale cases |
| **NOT VERIFIED** | Dec 1 full-day completeness; card switch; weekend reports; moment-level Nov 30 phase audit; ChatGPT live conversation depth today |

---

## 9. Remaining limitations

- Capture cannot invent morning Cursor that was never sessionized.  
- AI evidence still **adds no working seconds** (by design) — phases depend on focus ∩ evidence.  
- Allocation / story points remain estimates (`limitations.allocationIsEstimate`).  
- Historical PACA status polling partial (weekly limitations note).  
- Dual agents (legacy + MacActivityAgent) still concurrent — identity/source ambiguity risk.

---

## 10. Prioritized recommendations (do not implement here)

1. **Timezone:** Force `Asia/Kolkata` (or pass explicit TZ into `parseLocalDate` / day bounds) for Docker reports; re-baseline Nov 30 / Dec 1.  
2. **API:** Honor `day=` on card-wise **or** document/remove it; prefer `from`/`to`.  
3. **Capture:** Root-cause Nov 30 morning Cursor absence (agent down, wrong device, permission, focus never Cursor).  
4. **Classification SoT:** Align card-wise allocator phases with Work Report / `groupWorkActivity` or label UI clearly.  
5. **Hygiene:** Reduce flash sessions; link hooks → `ai_sessions` reliably.  
6. Only then: fuller live overnight/open-idle soaks and weekend audits.

---

## 11. Safety checklist

- [x] Audit only  
- [x] No PG rewrite/delete  
- [x] Sticky/classification unchanged  
- [x] Agents not killed  
- [x] No external deploy  
- [x] Live vs sim vs NOT VERIFIED labeled  

---

## Verdict rationale

**PARTIAL** — measurement, idle (including a real overnight close), sticky attribution, browsing split, and reconciliation are largely healthy under Steps 12–18, but the product still **misses morning Cursor capture**, **mislabels calendar days under UTC Docker**, and **shows conflicting phase breakdowns**. It does not yet fully “accurately capture a real working day” end-to-end.
