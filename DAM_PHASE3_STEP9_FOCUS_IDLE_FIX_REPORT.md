# DAM Phase 3 – Step 9: Safe Focus, Idle and Device Identity Fixes

**Date:** 2026-11-30 (IST ~16:25–16:50)  
**Mode:** Implement + automated tests + live verification — no PG deletes, no historical rewrite, sticky/PACA attribution untouched, legacy PID 1236 not killed, no external deploy  

**Prior:** Step 8 SUCCESSFUL (investigation) — dual device ID (`8bb3…` disk vs `5c89…` config), orphan open idle wiping measured time, zero-duration Cursor sessions from churn / activation≠HID.

---

## Final verdict: **PARTIAL**

Device identity is aligned to authoritative `5c893388…`, idle orphans close and are capped so they cannot wipe future focus, wake/recovery paths end idle without treating app activation as HID, and live Cursor+HID produced real measured seconds under the correct device with daily/weekly reconciliation green.

Not full SUCCESSFUL: live verification still shows Testing phase **0** (measured time classified as Development under sticky IP-16 — not invented Testing), and the 2–3 minute Cursor window was fragmented by activate-loop Chrome interleaving (same churn class as Step 8, not a single continuous session). Residual `8bb3…` events exist only at the pre-reconcile restart boundary.

---
ing
## 1. wot causes addressed

| Issue (Step 8) | Fix |
|----------------|------|
| Disk credentials preferred `8bb3…` while `/api/local/device-config` is `5c89…` | Startup `reconcileWithAuthoritativeLocalConfig()` + host creds rewritten from device-config; both IDs were valid so 401-refresh never auto-aligned |
| Open idle (`10:46:17Z`) extended for hours and subtracted later focus | Cap `OPEN_IDLE_EXTEND_MAX_MS` **12h → 30m**; close older open idles when a new `idleStarted` arrives; close open idle on `wake` |
| App activation treated as activity in ops mental model | `IdleMonitor.noteFrontmostChanged()` records change only — **does not** clear idle; only CG HID or explicit recovery ends idle |
| Wake left local idle stuck | `SessionManager.noteWake` emits `idleEnded`; `AgentController` calls `endIdleForRecovery()` |
| Zero-duration / local–PG desync on same session id | `upsertOpenAppSession` reopens only spurious zero-duration / same-instant closed rows; never reopens legitimate closes |

**Unchanged (by design):** 60s HID idle threshold; PACA sticky attribution; hooks/AI never invent working seconds; historical rows not deleted or backfilled.

---

## 2. Device identity alignment

**Authoritative identity:** `GET /api/local/device-config` → `5c893388-20bc-41b6-a592-313760aae903` (matches `/api/health` postgres.device_id).

**Flow:**
1. Backup disk credentials (pre-align `8bb3c75d…`).
2. Persist device-config secret/id to `~/Library/Application Support/MacActivityTracker/device-credentials.json` (+ `pg-local-identity.json`).
3. Agent startup calls `DeviceCredentialStore.reconcileWithAuthoritativeLocalConfig()` (validate via check-in, then persist).
4. Auth-failure refresh still tries disk first, then device-config — reconcile makes disk match config so future posts stay on `5c89…`.

**Evidence (post-restart ~11:00Z):** events `sessionStarted`/`idle*`/`appActivated` overwhelmingly `device_id=5c893388…`. All live-window `app_sessions` rows use `5c893388…`. One `8bb3…` idle/context burst at `10:59–11:00` is the pre-reconcile tail — not continuing dual-write.

Historical `8bb3…` rows left intact.

---

## 3. Idle-period handling

| Component | Change |
|-----------|--------|
| `IdleMonitor` | `noteFrontmostChanged` (no idle clear); `endIdleForRecovery` for wake; HID tick path unchanged (60s) |
| `SessionManager.noteWake` | Ends open idle via `noteIdleEnded` before wake/frontmost |
| `AgentController` | Wires frontmost → `noteFrontmostChanged`; wake → `endIdleForRecovery` + `noteWake` |
| `events.js` `openIdle` | Closes other still-open idle rows at new idle start |
| `events.js` `wake` | Projects `closeIdle` (same as `idleEnded`) |
| `analytics.js` | `OPEN_IDLE_EXTEND_MAX_MS = 30 * 60 * 1000` |

**PG evidence:** Step 8 orphan `56B74770…` (`10:46:17Z`) now **closed** at `10:55:22Z` (545s). Later idles (`11:06`, `11:07`) closed on HID. **Zero** open idle rows at verification time. Live HID window (`11:15–11:18Z`) produced **no** new idle (genuine keystrokes kept HID fresh).

---

## 4. Focus-session handling

- Session boundaries still `app_switch` with `ended_at - started_at` durations (no artificial duration from hooks).
- Live window Cursor sum ≈ **146s** across 17 sessions (Chrome interleaved ~65s) — all `duration_seconds > 0`; **0** zero-duration rows in `≥11:00Z` sample.
- Spurious same-id zero-duration reopen path added for desync repair only.
- Classification/PACA sticky unchanged: measured time attributed to IP-16 as **Development**, not invented Testing.

---

## 5. Legacy process PID 1236

| Field | Value |
|-------|--------|
| PID | **1236** (still running; **not killed**) |
| Binary | `/Users/chaithra/Desktop/MacActivityTracker/src/ActivityTracker` |
| Started | 2026-10-14 (~47 days uptime); PPID 1 |
| Role | Standalone Cocoa sample that logs app switches into a **local SQLite** (`activityTracker.sqlite` under Documents) and HTML report — **no HTTP `/api/events`**, no tracker device auth |
| LaunchAgent | Only `com.macactivitytracker.agent` → current `MacActivityAgent` |
| Risk to PG | **Low** for double-counting in PostgreSQL (does not upload). Residual risk: Accessibility/Screen Recording noise and operator confusion if mistaken for the production agent |
| Recommendation | Leave running until explicit approval to stop/uninstall; do not change its startup config in this step |

---

## 6. Files changed & backups

**Backup root:** `backups/focus-idle-before-phase3-step9-2026-11-30T10-57-45Z/`

| Path | Role |
|------|------|
| `creds/device-credentials.json` | Pre-align `8bb3c75d…` |
| `creds/pg-local-identity.json` | Pre-align identity |
| `mac-agent/*.swift` | Pre-edit copies |
| `server/analytics.js`, `server/events.js` | Pre-edit copies of live `src/services/*` |

**Modified:**
- `mac-agent/Sources/MacActivityAgent/IdleMonitor.swift`
- `mac-agent/Sources/MacActivityAgent/AgentController.swift`
- `mac-agent/Sources/MacActivityAgent/EventSink.swift`
- `mac-agent/Sources/MacActivityAgent/main.swift`
- `mac-agent/Sources/ActivityCore/SessionManager.swift`
- `mac-agent/Sources/ActivityCoreTestRunner/main.swift`
- `src/services/analytics.js`
- `src/services/events.js`

**Added:**
- `test/focusIdleMeasurement.test.js`

**Ops:** rebuilt `tracker-server` (`--no-deps`), restarted LaunchAgent `com.macactivitytracker.agent` (PID **75966** release binary). Legacy 1236 untouched.

---

## 7. Automated tests

| Suite | Result |
|-------|--------|
| `node --test test/focusIdleMeasurement.test.js` (+ classification/tab suites) | **23/23 pass** (idle cap, orphan ignore, closed idle span, zero-duration, activation≠phase invent, OPEN_IDLE ≤30m; classification/PACA-neutral intact) |
| `swift run ActivityCoreTestRunner` | **16/16 pass** including `wakeClosesOpenIdleWithoutInventingFocus`, `appSwitchCreatesSessionBoundaries` |
| Live re-run during Cursor HID | **20/20** classification + focusIdle tests pass |

Covers: genuine idle windows; orphan open idle cannot wipe future time; app-activation-only Cursor stays uncertain (no invented phase); session boundaries; zero-duration contributes 0s; device-config parser validation (Swift). Full HID-vs-activation CG harness is not automated on CI (requires macOS input APIs); contract is encoded in `IdleMonitor` comments + AgentController wiring + Swift wake/switch tests.

---

## 8. Live verification

| Check | Result |
|-------|--------|
| Window | `2026-11-30T11:15:45Z` → `11:18:31Z` (~2.7 min) |
| Cursor frontmost | Yes (with brief Chrome flips from activate loop) |
| HID | System Events keystrokes every ~2s (not activate-only) |
| Test suite during window | Pass (see §7) |
| Cursor measured secs in window | **~146s** (17 sessions); Chrome ~65s interleaved |
| Device ID on sessions/events | **`5c893388…`** |
| Open idle rows | **0** |
| Zero-duration sessions (≥11:00Z) | **0** |
| Card-wise today | `measuredActiveSeconds` ~685–714; phases: **development** only; recon `cardsTotalEqualsOverall` / `measuredMinusExcludedApproxCards` **true** |
| Weekly `/api/paca/weekly-report` | `measuredActiveSeconds` **714**; dayMeasuredMatchesExclusive **true**; allocationMatches **true**; sticky IP-16 Development |
| Testing phase seconds | **0** — measured time exists but classified Development (hooks/suite did not produce Testing-attributed slices above sticky Dev evidence). Did **not** invent Testing seconds. |

---

## 9. Safety checklist

- [x] Backups before modify  
- [x] Audit-informed changes only  
- [x] No PostgreSQL deletes / historical rewrite  
- [x] No PACA sticky mutation  
- [x] Legacy PID 1236 not killed / startup unchanged  
- [x] No invented activity duration  
- [x] No external deploy  

---

## 10. Remaining limitations

1. **Testing still 0 in reports** for this live window — measurement works; phase routing followed sticky Development evidence. A dedicated Testing-evidence window (shell test runners attributed under measured Cursor focus without competing Dev file evidence) is still needed to see Testing/QA seconds.
2. **Activate-loop focus churn** still fragments sessions when scripts repeatedly `activate` Cursor while Chrome also wakes — production human focus is cleaner; automation should prefer HID-only without aggressive re-activate storms.
3. **Pre-reconcile `8bb3…` history** remains on disk/PG; only new posts use `5c89…`.
4. **Legacy ActivityTracker (1236)** still consumes Accessibility context; stop only with approval.
5. **30m open-idle cap** is a measurement safety net, not a DB rewrite — a missed `idleEnded` older than 30m is ignored for subtraction until closed by a later idle/wake/HID path.

---

## Verdict rationale

**PARTIAL** — core Step 9 fixes are live-verified (device `5c89…`, idle orphans closed/capped, positive Cursor durations under HID, report reconciliation intact) but Testing phase appearance and a single continuous 2–3 minute Cursor session were not fully demonstrated without inventing phase time or ignoring activate-loop churn.
