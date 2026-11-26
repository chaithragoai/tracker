# PACA Auto-Activation Root Cause Report

**Date:** 2026-11-18 (UTC investigation window ~06:06–06:12Z)  
**Runtime:** Docker `mac-activity-tracker-server` on `127.0.0.1:8787` + Postgres `mac_activity_tracker`  
**Source:** Recovered from container `/app` → `/Users/chaithra/Desktop/tracker` (Desktop tree had been deleted)

---

## 1. Exact root cause (confirmed)

**The To Do → In Progress auto-activation pipeline is not receiving live assigned-card snapshots.**

Three independently confirmed defects combine into the user-visible failure:

| # | Defect | Role in failure |
|---|---|---|
| **A** | Chrome-session ingest has stopped; API-key status polling still runs and fails with `API_KEY_REVOKED` | No new status transitions are observed → auto-select never runs |
| **B** | Empty Chrome session snapshots are applied with `applyMissing: true` | On 2026-11-10 wiped all cached cards (`missing_count=9`) so UI/cache show nothing |
| **C** | `chromeSession.connected` is hydrated from any historical OK sync without freshness | Dashboard presents a week-old empty sync as a live connection |

**Break point:** between PR Pilot / Paca source-of-truth and local `paca_task_latest_status` / `paca_status_history`.  
After that break, sticky selection and activity intervals cannot activate a newly In Progress card because the card never arrives as a sync event.

This is **not** only sticky SM-1 blocking (that was a prior recurrence factor). Today attribution state is idle; the discovery path itself is dead.

---

## 2. Evidence proving the root cause

### 2.1 Live `/api/paca/status` (2026-11-18T06:12:17Z)

```text
error: API_KEY_REVOKED
connected: false                  # API-key path
chromeSession.connected: true     # misleading
chromeSession.lastSuccessAt: 2026-11-11T07:18:38.915Z
chromeSession.taskCount: 0
statusSync.lastRun.errorCode: API_KEY_REVOKED
statusSync.lastRun.finishedAt: 2026-11-18T06:11:31.168Z
statusSync.stale: true
statusSync.lastSuccessAt: 2026-11-11T07:18:38.915Z
```

### 2.2 Poll failures since Chrome path went silent

```sql
SELECT min(started_at), max(started_at), count(*)
FROM paca_status_sync_runs
WHERE error_code='API_KEY_REVOKED' AND started_at >= '2026-11-11';
-- 2026-11-11T07:23:46.909Z … 2026-11-18T06:11:30.259Z | 442
```

Since 2026-11-11: **442** poll errors `API_KEY_REVOKED`, **65** `NETWORK_ERROR`, **0** successful API-key polls.  
**21** `paca_session` OK rows on 2026-11-11 — **all with `task_count = 0`**.

### 2.3 Destructive empty snapshot (exact wipe)

```text
finished_at: 2026-11-10T18:08:32.888Z
source: paca_session
task_count: 0
missing_count: 9
```

All previously live cards (ACS-1, ACS-35, IP-16, …) received `missing_since = 2026-11-10T18:08:32.775Z`.  
`listLocalCachedPacaTasks` filters `WHERE missing_since IS NULL` → **cache length 0**.  
`/api/paca/my-tasks` now returns `tasks: []`, `stale: true`, `error: API_KEY_REVOKED`.

### 2.4 Extension not communicating

```text
/api/status → extension_connected: 0, extension_last_seen_at: null, last_chrome_event_at: null
Chrome Profile 1 / Profile 3 Preferences → 0 extensions registered
Last paca_session sync: 2026-11-11T07:18:38.915Z (7 days stale)
```

### 2.5 Attribution / sticky state (current)

- `paca_attribution_state`: **inactive** (cleared `2026-11-06T11:59:11.269Z`, Phase-3 window)
- Open orphan interval still exists for ACS-1/SM-1 (`ended_at` NULL since `2026-10-29T17:29:40.555Z`) — data inconsistency, not the current selection blocker
- Nov 6 session metas repeatedly show `stickyAutoSelectReason: "already_active"` while SM-1 was sticky — explains **earlier** recurrence when discovery still worked

### 2.6 Code points that enforce the failure

1. `pacaStatusSync.syncPacaStatuses` → always `fetchMyAssignedPacaTasks` (API key) → revoked key throws → no snapshot.
2. `pacaSessionSync.applyPacaSessionSync` → `applyMissing: true` even when `tasks.length === 0`.
3. `pacaSessionSync.getPacaSessionConnectionState` → if any historical OK exists, sets `connected: true` with no TTL.
4. `pacaAttribution.maybeAutoSelectStickyFromStatusSync` / `reconcileStickyAttributionWithStatuses` / `maybeRecoverOrphanBaselineInProgressSticky` call `getAttributionState(db)` **without `await`** (async function) — sticky state checks are unreliable.
5. Auto-select design explicitly **does not replace** an existing sticky (`already_active`) — obsolete sticky can block a newly eligible card when discovery works.

---

## 3. Exact workflow break

```text
PR Pilot / Paca (card To Do → In Progress)
        │
        ▼
Chrome extension session collect + POST /api/paca/session-sync
        │  ✗ STOPPED (extension not installed / not heartbeating since 2026-11-11)
        │
        ▼
Server 5‑minute API-key poll (syncPacaStatuses)
        │  ✗ FAILING (API_KEY_REVOKED ×442)
        │
        ▼
applyStatusSnapshot → paca_task_latest_status / paca_status_history
        │  ✗ No new rows since wipe / last real 9-card sync 2026-11-06T10:22:29Z
        │
        ▼
applyStickyAttributionAfterStatusSync (transition/baseline → auto-select)
        │  ✗ Never receives “newly In Progress” events
        │
        ▼
paca_attribution_intervals + activity attribution
        ✗ No new active card / no new intervals
```

**Break location:** ingest (extension + API-key poll), before selection logic.

---

## 4. Why previous fixes did not permanently solve it

| Prior fix | What it solved temporarily | Why it recurred |
|---|---|---|
| Cache fallback when API key fails | UI not blank while key broken | Empty session sync marked all cards `missing_since` → cache filter returns [] |
| Chrome-session auth path | Worked while extension posted non-empty snapshots (Nov 6) | Extension later posted empty OK syncs; then stopped entirely; poll still depends on revoked key |
| Sticky auto-select / orphan recovery | Selects when a single new IP event arrives | Never gets events if ingest is dead; also refuses to replace obsolete sticky (`already_active`) |
| UI “connected via Chrome session” | Looked healthy after session path shipped | Hydrates week-old success as `connected: true`, masking poll failure |

Previous work treated auth migration as complete while leaving a **dual path**: revoked API-key poll + fragile extension ingest, without guarding empty snapshots or connection freshness.

---

## 5. Affected files and functions

| File | Functions / areas |
|---|---|
| `src/services/pacaStatusSync.js` | `syncPacaStatuses`, poll timer |
| `src/services/pacaClient.js` | `getPacaConnectionStatus`, API-key transport |
| `src/services/pacaTasks.js` | `fetchMyAssignedPacaTasks`, `listLocalCachedPacaTasks` |
| `src/services/pacaSessionSync.js` | `applyPacaSessionSync`, `getPacaSessionConnectionState`, `validateSessionSyncPayload` |
| `src/services/pacaStatusHistory.js` | `applyStatusSnapshot` (`applyMissing`) |
| `src/services/pacaAttribution.js` | `maybeAutoSelectStickyFromStatusSync`, `reconcileStickyAttributionWithStatuses`, `maybeRecoverOrphanBaselineInProgressSticky`, `applyStickyAttributionAfterStatusSync`, `selectPacaTask` |
| `src/http.js` | `/api/paca/status`, `/session-sync`, `/status-sync`, `/my-tasks` |
| `public/app.js` | `renderPacaSyncLabel`, connection UX |
| `extension/background.js` | `syncPacaSessionToTracker`, `paca-session-sync` alarm (must be present on host) |
| `extension/lib/pacaSessionClient.js` | `fetchAssignedViaChromeSession` |

---

## 6. Multiple independent defects?

**Yes — confirmed multiple:**

1. **Ingest outage** (extension absent + API key revoked) — primary for this recurrence  
2. **Empty-snapshot mark-missing** — data destruction / cache blanking  
3. **Stale chromeSession.connected** — false healthy signal  
4. **Missing `await` on `getAttributionState`** — sticky reconcile/auto-select correctness bug  
5. **Sticky non-replacement policy** — explains prior “SM-1 blocks new card” incidents when ingest worked  
6. **Orphan open attribution interval vs cleared state** — historical inconsistency after Phase-3

Suspected (not required to explain current outage):

- Extension collect returning 0 tasks while still “logged in” (account/project filter) on Nov 10–11  
- Host `Desktop/tracker` deletion leaving only Docker image without reloadable extension package

---

## 7. Permanent fix required

1. **Never `applyMissing` on empty task arrays** (treat as incomplete / soft failure unless explicit `needsLogin` handling which already skips apply).  
2. **Chrome session freshness:** `connected` only if `lastSuccessAt` within configured TTL; otherwise `stale: true`, `connected: false`.  
3. **API-key poll:** on `API_KEY_REVOKED`, stop hammering every 5 minutes (backoff / disable until key changes); surface “use Chrome session” clearly; do not claim live sync.  
4. **Cache:** when live fails, return non-missing **or recently missing** cards as `stale: true` (never as live); never blank solely because of empty-snapshot wipe.  
5. **Fix all `await getAttributionState(db)`** call sites.  
6. **Obsolete sticky replacement:** when a single card newly transitions To Do→In Progress, close an obsolete auto sticky (missing from complete snapshot, or no longer IP) and select the new card; keep explicit **manual** sticky unless it becomes ineligible.  
7. **Reconcile orphan open intervals** when state is inactive.  
8. **Restore / ship extension v0.3+** with `paca-session-sync` alarm + Device auth; require it for live verification.  
9. **Dashboard:** show last successful sync time, connection mode, and error distinctly; never prefer stale chrome “connected” over current poll error.

---

## 8. How the fix will be tested

Automated (isolated DB / mocked transports — no live Paca writes):

1. Existing To Do → In Progress transition auto-selects when idle  
2. Newly assigned card first seen then → In Progress  
3. Multiple new IP → no auto-guess  
4. New IP while obsolete sticky active → replaces obsolete auto sticky  
5. Chrome session `needsLogin` → no wipe of cache  
6. Session available again → sync applies and can auto-select  
7. Network fail then recover  
8. Repeated unchanged poll → no duplicate intervals  
9. Restart while IP → orphan recovery / state hydrate  
10. DB newer than UI cache → API returns DB authority with stale flags  
11. Card leaves eligible IP → sticky closes  
12. Two close status updates → single interval, correct final card  

Live verification (required to claim permanent fix):

- Extension heartbeats (`extension_connected: 1`)  
- Non-empty `paca_session` sync with real assigned cards  
- `paca_task_latest_status` updates within one poll interval after To Do→IP  
- Active sticky becomes the new card without manual Set active  
- `/api/paca/status` shows fresh `lastSuccessAt` and does not report healthy on week-old empty sync  

---

## Confirmed vs suspected

| Claim | Status |
|---|---|
| API-key poll failing with `API_KEY_REVOKED` (442× since Nov 11) | **Confirmed** |
| Chrome session last success 2026-11-11 with 0 tasks; no sync since | **Confirmed** |
| Empty session sync marked 9 cards missing on 2026-11-10 | **Confirmed** |
| Cache empty because of `missing_since` filter | **Confirmed** |
| Extension not connected now | **Confirmed** |
| Auto-select cannot fire without ingest events | **Confirmed** |
| `chromeSession.connected` false-positive from stale hydrate | **Confirmed** |
| Missing `await getAttributionState` | **Confirmed** (code) |
| Sticky close SQL bind bug (5 params / 6 placeholders) — terminal/leave-IP close threw `08P01` | **Confirmed** (reproduced 2026-11-18; sticky stayed active after Done) |
| Why extension sent 0 tasks on Nov 10–11 | **Suspected** (session/project/filter) |
| SM-1 sticky as cause of *this* recurrence | **Not current** (state idle); **confirmed** as prior factor |

---

## Fix implementation status (2026-11-18)

### Files changed
- `src/services/pacaSessionSync.js` — empty-snapshot guard; freshness TTL; no false connected
- `src/services/pacaStatusSync.js` — API_KEY_REVOKED poll backoff
- `src/services/pacaTasks.js` — cache fallback to missing rows as stale
- `src/services/pacaAttribution.js` — await state; obsolete sticky replace; orphan interval heal; **fix missing `employeeId` binds on sticky close**
- `src/http.js` — `connectedViaChromeSession` respects freshness
- `public/app.js` — sync label never treats stale Chrome session as live
- `extension/*` — restored v0.3.1 session-sync alarm + Device auth
- `test/pacaAutoActivation.regression.test.js` — 16 automated scenarios
- Deployed into running Docker container `mac-activity-tracker-server`

### Tests
`node --test test/pacaAutoActivation.regression.test.js` → **16/16 pass** (PostgreSQL).

### Live verification (partial)
| Check | Result |
|---|---|
| `/api/paca/status` no longer reports week-old Chrome sync as live when stale | **Pass** (before redeploy of test data) |
| `/api/paca/my-tasks` returns stale cache instead of blank | **Pass** (`taskCount: 18`, `stale: true`) |
| Sticky close on Done no longer throws bind error | **Pass** (regression test 11) |
| Obsolete sticky replaced by new IP | **Pass** (regression test 4) |
| Real Chrome extension heartbeat + non-empty Paca session for manager's new card | **Pending user action** — load unpacked extension from `extension/`, open Paca logged-in, click **Sync Paca cards now** |

### Remaining limitation
Permanent code fix is in the server. End-to-end discovery still requires the Chrome extension running against a logged-in Paca session. Host `Desktop/tracker` had been deleted; extension package is restored at `/Users/chaithra/Desktop/tracker/extension` (v0.3.1). Until it is loaded in Chrome, API-key poll remains revoked (with backoff) and live card discovery waits on session sync.

---

## Investigation constraints noted

- Host project tree `/Users/chaithra/Desktop/tracker` was missing; source recovered from Docker image.  
- Full MV3 extension with session-sync was not in the image (only `/extension/lib`); History restored an older tab-only `background.js`. Session-sync logic exists in prior agent transcripts and must be restored as part of the fix.  
- No live Paca writes were performed during this investigation.
