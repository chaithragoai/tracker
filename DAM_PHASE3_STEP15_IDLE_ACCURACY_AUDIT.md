# DAM Phase 3 – Step 15: Idle Accuracy and False Working-Time Audit

**Date:** 2026-11-30 (IST ~17:52–18:05)  
**Mode:** **Audit only** — no code changes, no PG updates/deletes, sticky/classification untouched, processes not killed, no deploy  

**Prior:** Step 12 capped idle contribution at 30 minutes (orphan wipe fix). Step 14 active browsing uses idle-excluded Chrome focus.

---

## Final verdict: **SUCCESSFUL** (audit)

The idle lifecycle from HID → agent → PostgreSQL → reports is mapped. **App activation alone does not clear idle.** Sleep ends app sessions; lock (`loginwindow`) is excluded from tracked app time. Active browsing correctly rides idle-excluded Chrome focus.

**Critical finding:** The unified **30-minute idle contribution / write clamp is not a safe policy for genuine long inactivity.** It prevents historical orphans from wiping the day, but **systematically under-subtracts real idle longer than 30 minutes**, which **accumulates false working time** while an app stays frontmost. A still-**open** idle older than 30 minutes is **ignored entirely** in measurement — worst case while the user is still away.

The 30-minute figure must not be treated as “correct because tests pass.” It is a **blunt orphan defense**, not a faithful model of HID idle.

---

## 1. Exact idle lifecycle

```
HID silence (CGEventSource.secondsSinceLastEventType)
        │
        ▼  IdleMonitor tick every 5s; threshold default 60s
idleStarted  ──► SessionManager.noteIdleStarted
        │         (marks current session was_idle; emits event)
        ▼
HTTP/JSONL ──► events.js openIdle
        │         INSERT idle_periods; may close other open orphans (capped)
        ▼
… user still idle; app may remain frontmost (session stays open) …
        │
        ├─ HID resumes (idleFor < 60s) ──► noteIdleEnded ──► closeIdle
        ├─ system wake ──► endIdleForRecovery + noteWake (idleEnded then wake)
        └─ agent stop ──► noteIdleEnded
        │
        ▼
closeIdle UPDATE idle_periods.ended_at
        │  **Step 12:** ended_at clamped to started_at + 30m if longer
        ▼
Reports: idleWindowsFromRows → clamp each row to 30m from start
        → subtract from app focus / Chrome focus (active browsing)
```

| Stage | Behavior |
|-------|----------|
| Detection | CoreGraphics last input; **not** Accessibility |
| Threshold | **60 seconds** uninterrupted HID silence |
| App activation | `noteFrontmostChanged` — **does not** end idle |
| Sleep | `noteSleep` **ends current app session** (`system_sleep`); does not by itself invent work |
| Wake | Clears local idle + emits `idleEnded` if needed; may start new frontmost session |
| Lock | `loginwindow` sessions exist; **excluded** from tracked app / measured PACA time |
| Measurement | Exclusive app focus **minus** capped idle windows |
| Active browsing (Step 14) | Tabs ∩ **idle-excluded** browser foreground |

---

## 2. What happens at 30 minutes / 1 hour / 2 hours untouched

Assume Cursor (or Chrome) stays frontmost; no sleep/lock; HID silent after t=0; idle starts at t≈60s.

| Wall idle | Stored / measured idle contribution (current design) | Focus still open | Measured “work” leftover | **False work?** |
|-----------|------------------------------------------------------|------------------|--------------------------|-----------------|
| **30 min** | Full ~30m subtracted | yes | ~ focus − 30m | **No** (aligned) |
| **1 hour** | Cap **30m** only | yes | ~ focus − 30m | **Yes ~30m** |
| **2 hours** | Cap **30m** only | yes | ~ focus − 30m | **Yes ~90m** |
| **2 hours, idle still open** (no `idleEnded` yet) | Open row **ignored** (age &gt; 30m) | yes | **~entire focus** | **Yes ~2h** |

Simulation (measurement helpers, Step 12 constants):

| Scenario | Measured min | False-work min |
|----------|-------------:|---------------:|
| 35m focus / 30m idle | 5 | 0 |
| 65m focus / 60m idle | 35 | **30** |
| 125m focus / 120m idle | 95 | **90** |
| 120m focus / 90m lunch idle | 90 | **60** |
| 120m focus / open idle started 2h ago | **120** | **120** |

---

## 3. Is the 30-minute cap safe?

| Intent (Step 11–12) | Result |
|---------------------|--------|
| Stop multi-week **orphan** closed idles from wiping a day | **Works** (mega rows still in PG; contribution capped) |
| Faithfully exclude genuine HID idle of any length | **Fails** for idle &gt; 30m |
| Distinguish orphan vs genuine inactivity | **Cannot** with a single global cap on every row |

**Conclusion:** The cap is a **measurement/write safety valve against toxic orphans**, not a correct idle model. Treating it as “idle accuracy” **creates false working-time accumulation**.

Two Step 12 mechanisms both bias toward false work on long genuine idle:

1. **`idleWindowsFromRows`** — every closed/open contribution clamped to 30m from `started_at`.  
2. **`closeIdle` write clamp** — even agent `idleEnded` with true 2h duration may store `ended_at = start+30m`, losing ground truth in `idle_periods` (events may still carry longer `duration_seconds`).

Open-idle rule (`OPEN_IDLE_EXTEND_MAX_MS`): after 30m still open, the row is **dropped** from subtraction → live away-from-keyboard sessions over-count until something closes idle.

---

## 4. Mac sleep / lock / wake verification

| Signal | PG evidence (today IST day) | Effect on working time |
|--------|----------------------------|-------------------------|
| `sleep` | **4** events | App session closed (`end_reason=system_sleep` on some loginwindow rows) — **no** multi-hour sleep focus accrual |
| `wake` | **5** events | Can close idle; may start new frontmost session |
| `loginwindow` | **13** sessions, ~**555 s** | **Excluded** from Overview/PACA measured app time |
| Long sleep with app still “open” | Not observed as hours-long Cursor sleep sessions in sample | Sleep path closes session — **good** |

**Gap:** Screen lock without sleep may switch to `loginwindow` (excluded) or leave prior app frontmost until lock UI takes over — depends on macOS timing. Idle HID path should still fire if no input; **cap** still truncates long lock-idle if the previous app session remained open.

**App activation ≠ active:** Confirmed in `IdleMonitor` + `AgentController` (Step 9 contract). Swift tests cover wake closing idle without inventing focus.

---

## 5. idleStarted / idleEnded / orphans

| Check | Today’s evidence |
|-------|------------------|
| `idleStarted` / `idleEnded` | 65 / 66 events |
| Open `idle_periods` | **0** at audit time |
| Today-started idles with wall &gt; 30m | **0** (none stored with span &gt; 1800s) |
| Max today-started stored duration | ~**1430 s (~24m)** |
| Pre-November mega closed orphans | **8** rows still in PG (max ~**1105 h**) — untouched; measurement caps them |

No duplicate idle ID analysis needed for false-work thesis; merge avoids double subtract overlapping windows.

One `idleEnded` at wake `04:32Z` shows `duration_seconds` ~**247 409** (~69 h) tied to Nov 27 open orphan — historical, not a same-day lunch.

---

## 6. Raw app vs idle vs measured (today)

| Metric | Approx |
|--------|--------|
| Overview `totalTrackedAppSeconds` | ~**11 869 s (~3.3 h)** |
| Weekly measured / eligible | ~**11 911** / ~**8 963** |
| Active browsing | ~**9 087 s** (≤ Chrome focus ~**9 226 s**) |
| Raw browser tabs | ~**27 916 s** (diagnostic; Step 14) |

Active browsing **does** follow idle-excluded Chrome focus, so it **inherits the same 30m under-subtraction** whenever Chrome stays frontmost through a long idle.

PACA still uses **app-focus measured** only (not raw tabs). Sticky/classification not re-audited beyond “idle feeds the same measured clock.”

---

## 7. Remaining capture gaps

1. **False work for genuine idle &gt; 30m** (primary).  
2. **Open idle &gt; 30m ignored** while session continues.  
3. **Write-path clamp** destroys long genuine `idle_periods` spans (harder to audit later).  
4. Morning Cursor gaps / agent restarts (Step 11) — orthogonal.  
5. Background tabs — mitigated for **active browsing** (Step 14); not an idle bug.  
6. Historical mega orphans remain in DB (by design).

---

## 8. Safer design (recommended — do not implement in this step)

Priority order:

1. **Split orphan vs same-range idle (measurement)**  
   - Apply contribution cap **only** when idle is an orphan heuristic, e.g.  
     - `started_at < reportFromMs − ε`, or  
     - `(ended_at − started_at) > cap` **and** `started_at` before local day / before last agent `trackerStarted`, or  
     - explicit `closed_reason = orphan_superseded`.  
   - **Same-day / in-range** closed idles: subtract **full** `started_at→ended_at` (still merge overlaps).

2. **Stop clamping genuine `closeIdle` writes**  
   - Store true `idleEnded` timestamp/duration from the agent.  
   - Keep capped close **only** for `openIdle` “close other open orphans” (and optionally tag `end_reason`).

3. **Open idle policy**  
   - Latest open idle should extend to `now` for subtraction **without** dropping after 30m, **or** extend with a large ceiling while `idleStarted` is live in agent state; reserve the 30m drop only for **stale opens with no live agent heartbeat**.

4. **Optional product cap**  
   If product wants a max idle subtract per bout, document it as **“idle over X counts as away but we only strip X”** — honest false-work tradeoff — not as “accurate idle.”

5. **Do not** “fix” false work by inventing negative time or rewriting historical mega rows in this phase without an approved migration.

---

## 9. Safety

- [x] Audit only  
- [x] No PG updates/deletes  
- [x] No artificial hours added  
- [x] No classification / sticky changes  
- [x] No process kills / deploy  

---

## Verdict rationale

**SUCCESSFUL** — idle path verified end-to-end; sleep/lock/wake and activation≠HID behave as designed; Step 14 browsing follows idle-excluded Chrome focus. The audit **rejects** the assumption that the 30-minute cap equals idle accuracy: it **does cause false working time** for genuine inactivity beyond 30 minutes and can ignore long **open** idles completely. Safer fix = **orphan-only capping** + **full subtraction for in-range genuine idles** + **honest open-idle extension**.
