# DAM Phase 3 – Step 8: App Focus Duration and Dual-Agent Investigation

**Date:** 2026-11-30 (IST ~16:15–16:30)  
**Mode:** Audit + controlled verification — **no code changes**, no process kills, no PG rewrites, sticky untouched  

**Prior:** Step 7 PARTIAL — hooks captured Testing/Doc/Dev but report phase seconds stayed flat; Cursor sessions often 0s.

---

## Final verdict: **SUCCESSFUL** (investigation)

Root causes of “hooks yes / report duration no” are identified with PostgreSQL and agent evidence. Dual-agent **process** conflict is not the primary writer race; dual **device identity** and **focus/idle measurement** are. A sustained-focus attempt confirmed the failure mode. Recommended fixes are specified; implementation was intentionally deferred (audit-first).

---

## 1. How Mac app-focus sessions work

| Stage | Mechanism |
|-------|-----------|
| Detect frontmost | `WorkspaceMonitor`: `NSWorkspace.didActivateApplication` / `didDeactivateApplication` + **2s poll** fallback |
| Session start | `SessionManager.noteFrontmost` → end prior (`app_switch`) → `sessionStarted` + `appActivated` |
| Session end | Next frontmost change, terminate, sleep → `sessionEnded` + `appDeactivated` with `durationSeconds` |
| Window title | Separate 20s sampler → `contextUpdated` (does not create focus time) |
| Idle | `IdleMonitor` — CoreGraphics **seconds since last HID input**, default threshold **60s**, check every **5s** |
| Upload | JSONL + HTTP sink with device auth → `/api/events` → `app_sessions` / `idle_periods` |
| Reports | `measuredActiveIntervals`: exclusive union of app-focus intervals **minus** idle windows; AI/hooks never add seconds |

Duration is always `ended_at - started_at`. Instant switch ⇒ **0s**. Hooks only classify slices that already have measured seconds.

---

## 2. Root cause of zero / near-zero Cursor sessions

### A. Rapid frontmost churn (confirmed)

Step 7 window (`10:10–10:15Z`): Cursor rows on device `8bb3c75d…` with durations **0–2s**, often `started_at == ended_at`. Cause: AppleScript/`open` flipping Cursor ↔ Chrome → activate/deactivate storms. Session model is correct; the focus simply did not last.

### B. Programmatic focus ≠ HID activity → idle engulfs the session (confirmed in Step 8)

Controlled “sustained” run (`10:46:18–10:47:33Z`), Cursor activated once then left alone:

| Evidence | Value |
|----------|-------|
| Hooks in window | **9** tool events (incl. `node --test`, outbox/doc edits) |
| Cursor `app_sessions` | **1** row: `1ED7F6C7-…`, `started_at=ended_at=10:46:15.911Z`, **duration 0**, **`was_idle=1`** |
| `idle_periods` | `56B74770-…` started `10:46:17.196Z`, **`ended_at` still NULL** (open) |
| Agent local state | Still believed Cursor session open (local/PG desync) |
| Card-wise Testing | Still **0**; measured stuck **7645** |

`IdleMonitor` uses **last keyboard/mouse input**, not “app is frontmost.” AppleScript `activate` does **not** reset that timer. If the operator has been idle ≥60s, idle fires ~1s after synthetic focus, marks `was_idle`, and opens an idle period.

Open idles: only the **latest** open idle extends to `now` (cap **12h**) via `idleWindowsFromRows`. The `10:46:17Z` open idle therefore **subtracts essentially all subsequent focus** from measured time — so even a healthy later Cursor session would not allocate Testing/Documentation seconds until idle ends.

Older open orphans (Oct/Nov) exist but are ignored when not the latest / beyond 12h — by design.

### C. Hooks vs focus timestamps (confirmed)

Same sustained window: hooks span `10:46:13–10:47:49Z`; Cursor session collapsed to a single **0s** instant at `10:46:15Z`. Tool activity is **not associated** with a positive measured interval → report phases stay unchanged.

---

## 3. Dual agents

| Process | PID | Role |
|---------|-----|------|
| `MacActivityAgent` | **74031** | LaunchAgent `com.macactivitytracker.agent` — **active** PG `source=mac-agent` writer |
| Legacy `ActivityTracker` | **1236** | Started **2026-10-14**, PPID 1, path `MacActivityTracker/src/ActivityTracker`; **no evidence of current TCP/PG competition** in this audit |

**Do not kill** without ops approval; legacy appears dormant for uploads today but purpose not fully proven from binary alone.

### Dual device identity (more important than dual process)

| Device | Display | Today’s role |
|--------|---------|----------------|
| `5c893388-…` | MacBook-Air-**9** (device-config / health / Chrome ext) | `app_sessions` **04:32–07:50Z** only (41 rows; Cursor sum ~2145s, **0 zeroish**) |
| `8bb3c75d-…` | MacBook-Air-**2** (host `device-credentials.json`) | Dominant since **07:50Z** (165 sessions); all Step 7/8 flash/idle issues |

Stderr shows HTTP sink used **both** device IDs over the agent’s life. Disk credentials currently **8bb3…** while `/api/local/device-config` returns **5c89…**. No same-second cross-device duplicate sessions found — not a double-count of the same switch — but **credential drift** splits history and complicates ops.

Weekly measurement query does **not** filter by device (all employees’ local `app_sessions` in range) — exclusive merge prevents double-counting overlapping intervals.

---

## 4. Why Testing hooks don’t create Testing report seconds

1. Classification correctly maps `node --test` shells → **Testing** (Step 6/7).  
2. Reports assign phases only to **measured active focus slices**.  
3. During test runs, Cursor focus was **0s** and/or covered by an **open idle** window.  
4. Therefore Testing duration remains **0** — **focus/idle measurement**, not classifier failure, and **not** inventing seconds from hook counts (correct).

---

## 5. Controlled verification summary

| Step | Result |
|------|--------|
| Avoid rapid switching | Attempted (single Cursor activate) |
| Real edits + `node --test` loop ~75s | Hooks stored (test/doc/dev markers) |
| Non-zero Cursor duration in PG | **FAILED** — 0s + `was_idle=1` |
| Phase seconds rise (Testing/Doc) | **FAILED** — unchanged |
| Recon / AI-no-time / sticky | Unchanged / preserved |

---

## 6. Recommended fixes (not implemented this step)

1. **Credential align:** Persist `/api/local/device-config` (`5c893388…`) to host credentials; confirm agent HTTP sink uses that device after refresh.  
2. **Idle on focus change:** Reset or suppress `IdleMonitor` when `didActivateApplication` fires; require HID-idle threshold **after** last frontmost change.  
3. **Close orphan open idles:** On `idleEnded`, wake, or new `sessionStarted`, close stale open `idle_periods` (especially when interrupted session already ended).  
4. **Legacy agent:** After confirming no uploads, stop Launch-less PID 1236 under ops change control.  
5. **Verification protocol:** Human HID activity (mouse/keyboard) with Cursor frontmost ≥2–3 minutes while running tests — then re-check `app_sessions.duration_seconds` and Testing phase.

---

## 7. What remains unverified

- Live report **Testing > 0** after a true HID-backed sustained Cursor focus (blocked by idle/open-idle behavior above).  
- Whether legacy `ActivityTracker` ever writes if woken (currently silent).  
- Full history of why agent fell back from `5c89` → `8bb3` at ~07:50Z (likely disk reload / auth path).

---

## 8. Files changed / backups

**None** (investigation only).

---

## Verdict rationale

**SUCCESSFUL** as an investigation: PostgreSQL + agent traces show zero-duration sessions come from **instant app switches** and **idle detection that does not treat programmatic focus as activity**, with an **open idle** able to nullify later measured time; hooks correctly do not invent duration. Dual **processes** are not dual writers today; dual **device IDs** are a separate ops defect. Fix implementation and HID-backed re-verification remain follow-ups.
`}