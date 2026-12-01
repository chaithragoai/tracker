# DAM Phase 3 – Step 22: November 30 Morning Cursor Capture Gap Investigation

**Date:** 2026-12-01  
**Mode:** **STRICT AUDIT ONLY** — no code changes, no PostgreSQL writes, agents not restarted/killed, hooks/permissions untouched  

**Prior:** Step 19 flagged first Cursor app session ~12:26 IST on 2026-11-30; morning ~10:02–12:19 IST showed loginwindow + Chrome only. Steps 20–21 fixed IST report bounds; this audit re-examines the gap with Asia/Kolkata windows.

---

## Final verdict: **ROOT CAUSE CONFIRMED**

Cursor was **not recorded as frontmost** during the November 30 morning window because the Mac agent continuously observed **Google Chrome** and **loginwindow** instead — and those observations successfully reached PostgreSQL. Separately, **Cursor hooks did not exist on this machine until ~13:36 IST** (Phase 3 Step 2 install), so there was also **no hook path** that could have recorded IDE/AI evidence for that morning.

This is **not** a silent drop of Cursor focus events in the HTTP→PG pipeline, and **not** recoverable by inventing sessions.

---

## Exact IST investigation window

| Label | IST | UTC |
|-------|-----|-----|
| Pre-window | 2026-11-30 **09:30–10:00** | `04:00–04:30Z` |
| Primary gap | 2026-11-30 **10:00–12:30** | `04:30–07:00Z` |
| Post-gap | 2026-11-30 **12:30–13:00** | `07:00–07:30Z` |
| First Cursor focus | **12:26:53 IST** | `2026-11-30T06:56:53.639Z` |
| Hooks first appear | **~13:36 IST** | `2026-11-30T08:06:51Z` log / install mtime |

Report calendar: **Asia/Kolkata** (Step 21). DB timestamps remain UTC instants.

---

## 1. Mac agent availability

### Confirmed

| Check | Evidence |
|-------|----------|
| LaunchAgent present | `~/Library/LaunchAgents/com.macactivitytracker.agent.plist` → `MacActivityAgent --quiet`, `RunAtLoad` + `KeepAlive` |
| Process live now | PID **75966** (not killed this step); legacy ActivityTracker PID **1236** untouched |
| Agent active in morning | Local `events.jsonl` + PG show continuous `wake` / `sleep` / `sessionStarted` / `idle*` from **10:02 IST** onward |
| Sleep/wake morning | Wake **10:02:54**, sleep **10:09:01**, wake **10:11:33**, sleep **10:21:47**, wake **10:28:49** IST |
| App-focus monitoring | Frontmost transitions recorded for loginwindow, Chrome, then Cursor at 12:26 |
| Pipeline to PG | Morning `app_sessions` for Chrome/loginwindow match JSONL timing on device `5c893388…` |

### Approximate focus mix (10:00–12:30 IST)

Derived from local `events.jsonl` `sessionStarted` transitions (same story in PG):

| App | ~Seconds in window |
|-----|-------------------|
| Google Chrome | ~7797 (~2h 10m) |
| loginwindow | ~842 (~14m) |
| Cursor | ~186 (~3m) — **only after 12:26:53** |

Longest Chrome span: **10:28:49–12:14:52 IST** (~106 minutes), PG duration **6363.2 s**.

### Screen Recording / window titles

| Check | Result |
|-------|--------|
| TCC.db read | **Authorization denied** (expected; not modified) |
| Session metadata titles in morning JSONL | Empty on focus events (agent often stores `{}`) |
| Inference | App **name/bundle** capture worked (Chrome, loginwindow, later Cursor). Window-title sampling cannot be proven from TCC; **not required** to explain missing Cursor **sessions** — if Cursor had been frontmost, `appActivated`/`sessionStarted` would still fire via NSWorkspace without titles. |

### Unknown

- Exact KeepAlive crash/restart count overnight→morning (`/tmp/macactivitytracker-agent.err` has **no timestamps**; stdout log empty since Nov 30 13:20).
- Whether the Cursor **process** was running in the background while Chrome was frontmost.

---

## 2. Cursor hooks

### Confirmed

| Check | Evidence |
|-------|----------|
| Prior install state | Step 2 backup `PRIOR_STATE.txt` @ `2026-11-30T08:06:10Z`: **`hooks_json_existed=false`**, hooks dir missing |
| Install mtime | `~/.cursor/hooks.json` and `~/.cursor/hooks/dam-forward.py` → **Nov 30 13:36 IST** |
| Local hook log morning | **`cursor-hooks.log`: 0 lines** in 10:00–12:30 IST |
| First log lines | `2026-11-30T08:06:51Z` — `post failed: HTTP 403` `consent_disabled` (after install) |
| First success | `2026-11-30T08:07:52Z` `ok=True` (Docker settings seed / consent fix in Step 2) |
| PG AI evidence | First `ai_tool_events` **08:07:52Z** (~13:37 IST); first cursor `ai_sessions` **08:08:02Z** — **none in morning** |

### Conclusion (hooks)

Hooks **could not** have generated morning Cursor AI evidence: they were **not installed**. Missing PG AI rows for the morning therefore do **not** imply “hooks ran but failed to forward” for 10:00–12:30 — there was **nothing to forward**. Afternoon failures (`consent_disabled`) are a **separate, later** episode and were cleared within ~1 minute of first posts.

---

## 3. Data pipeline — where evidence stops

```
Cursor IDE frontmost? ──► Mac agent focus events ──► events.jsonl ──► HTTP API ──► PostgreSQL ──► reports
Cursor hooks installed? ──► dam-forward.py ──► /api/ai-capture/cursor-hook ──► ai_* tables
Chrome frontmost ──► agent + extension ──► app_sessions + tab_sessions ──► PG  ✓ morning
```

| Stage | Morning Cursor focus | Morning hooks | Morning Chrome |
|-------|----------------------|---------------|----------------|
| Source activity | **Not frontmost** | **Not installed** | Frontmost + tabs |
| Local queue / JSONL | No Cursor sessions before 12:26 | No hook log lines | Present |
| HTTP forward | N/A (nothing generated) | N/A until 13:36 | Succeeded (PG rows) |
| PostgreSQL | **0** Cursor `app_sessions` before `06:56:53.639Z` | **0** `ai_tool_events` before 08:07Z | Chrome sessions + tab domains present |
| Reports | Correctly omit Cursor for that span | N/A | Include Chrome |

**Exact failure point (for “missing Cursor”):**  
**Stage 1 — source observation**, not stage 3–5 drop.

1. **Focus path:** Mac agent never classified Cursor as frontmost until 12:26:53 IST.  
2. **Hooks path:** No hooks configuration until ~13:36 IST.

Device identity: morning rows are overwhelmingly **`5c893388…`**. Device **`8bb3c75d…`** appears from ~**13:20 IST** (`07:50Z`) with a `tracker_restart` gap — **after** the morning gap; it does not explain 10:00–12:26.

---

## 4. What *was* happening in the morning (evidence-based)

Do **not** assume the user was in Cursor without evidence. Available evidence shows **browser-centric** activity:

| Source | Morning signal |
|--------|----------------|
| Tab domains (PG `tab_sessions`) | **teams.cloud.microsoft** (14), **127.0.0.1** (6), **chatgpt.com** (4), **github.com** (4), people.zoho.in, login.microsoftonline.com, **paca.goai.solutions** (1) |
| UI operation | `2026-11-30T05:47:20Z` (~11:17 IST) `operation` on tracker page field **`consent-cursor`** (dashboard in Chrome) |
| Idle | Many idle intervals during the long Chrome span (user not continuously active) |

So the morning looks like: wake → lock/unlock cycles → long Chrome (Teams / local tracker / ChatGPT / GitHub / PACA) → first Cursor focus **12:26 IST**.

---

## 5. Surrounding periods

| Window (IST) | Finding |
|--------------|---------|
| **09:30–10:00** | No focus events in JSONL (pre-wake). First wake **10:02:54**. |
| **10:00–12:30** | Chrome + loginwindow; Cursor starts **12:26:53** only. Agent + extension active. |
| **12:30–13:00** | Cursor becomes majority frontmost (~23m Cursor vs ~7m Chrome in that half-hour). |
| **Dec 1 morning (comparison)** | Wake ~09:59–10:00; **first Cursor ~10:00:58 IST** — focus capture works when Cursor is frontmost. Not proof of Nov 30 “missed” Cursor; shows pipeline can record Cursor after wake. |

---

## 6. Confirmed vs unknown

### Confirmed

- Mac agent was capturing through the morning (Chrome/loginwindow/idle/wake in JSONL **and** PG).  
- First Cursor **app session** = **12:26:53 IST** (`06:56:53.639Z`), both local and PG.  
- **Zero** Cursor `app_sessions` before that instant.  
- Cursor hooks **absent** until Step 2 install ~13:36 IST; morning hook log empty.  
- Morning work evidence that **does** exist is primarily **Chrome** (Teams etc.), not Cursor IDE.  
- Timezone/report math (Steps 20–21) did **not** create this gap and does **not** hide morning Cursor rows that never existed.

### Unknown

- Whether Cursor.app was open in the background before 12:26.  
- Screen Recording permission state for the LaunchAgent binary (TCC unreadable here).  
- Precise agent stderr timeline (no timestamps in `/tmp/macactivitytracker-agent.err`).  
- User intent (“I was coding in Cursor”) vs observed frontmost app — **cannot be proven from data**.

---

## 7. Recoverability

| Data | Recoverable? |
|------|----------------|
| Invented Cursor focus for 10:00–12:26 | **No** — no local or PG source events; safety rules forbid reconstruction inserts |
| Hook AI evidence for morning | **No** — hooks were not installed; no local forwarder log |
| Chrome / Teams / ChatGPT morning | **Already present** in PG |
| Re-attribute morning as Cursor | **No** — would falsify frontmost measurement |

---

## 8. Recommended next safe fix (do **not** implement in this step)

1. **Observability only:** dashboard/health “last Cursor frontmost age” + “hooks installed / last hook ok age” so a morning without Cursor focus is visible as **Chrome-only work**, not a mysterious hole.  
2. **Hooks install gate:** ensure `~/.cursor/hooks.json` is present after login (Step 2 already installed; add a read-only health check).  
3. **Do not** backfill Nov 30 morning Cursor sessions.  
4. Optional product clarification: measured “Cursor time” = frontmost Cursor only; background IDE or browser ChatGPT ≠ Cursor app sessions.

---

## Safety checklist

- [x] No code changes  
- [x] No PostgreSQL inserts/updates/deletes  
- [x] No historical reconstruction  
- [x] Agents not restarted or killed  
- [x] Screen Recording permissions unchanged  
- [x] Cursor hooks unmodified  
- [x] PACA sticky / classification untouched  
- [x] No credentials/tokens in this report  

---

## Honest final verdict

**ROOT CAUSE CONFIRMED.**

Missing November 30 morning Cursor rows are explained by: (1) **Cursor was not frontmost** while the agent correctly recorded Chrome/loginwindow into local JSONL and PostgreSQL; (2) **Cursor hooks were not installed until ~13:36 IST**, so no parallel AI-evidence channel existed for that morning. The capture gap is at the **source observation / install** layer, not a mid-pipeline loss of Cursor events.
