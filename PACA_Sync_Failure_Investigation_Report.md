# PACA / PR Pilot Card Synchronization — Investigation Report

**Date:** 2026-11-18T06:31:26Z (UTC)  
**Mode:** Investigation only — no code, extension, or configuration changes  
**Runtime:** Docker `mac-activity-tracker-server` → `http://127.0.0.1:8787` + Postgres `mac_activity_tracker`

---

## Executive answers (Q1–Q9)

### 1. How did PACA cards successfully appear previously?

Two mechanisms existed. Evidence shows **both** worked at different times:

| Period | Mechanism | Evidence |
|---|---|---|
| Through **2026-11-04T09:25:41Z** | Server **API-key poll** (`source=poll`, `status=ok`, up to 9 tasks) | `paca_status_sync_runs`: 996 historical poll OK rows; last OK `2026-11-04T09:25:41.130Z` |
| **2026-11-06** (peak) | **Chrome-session ingest** (`source=paca_session`, `authMode: chrome_session`, 9 tasks / 6 projects) | Last healthy multi-card session: `2026-11-06T10:22:29.001Z`, `task_count=9`, `stickyAutoSelectReason: already_active` |
| After **2026-11-04 ~09:30Z** | API-key path died | Continuous `API_KEY_REVOKED` on poll (686 errors logged) |

Cards such as **ACS-1** / **ACS-35** entered `paca_task_latest_status` via those successful syncs (`ACS-35` first_seen `2026-11-06T07:05:23.851Z`; ACS-1 last healthy `last_seen_at` `2026-11-06T10:22:29.000Z`).

### 2. Which exact component was responsible?

| Component | Role in PACA card sync | Verdict |
|---|---|---|
| **Chrome extension** (MV3 service worker) | Collects assigned cards with browser cookies; POSTs to `/api/paca/session-sync` | **Primary intended path after API key revoked** |
| **Chrome session authentication** | HttpOnly cookies on `paca.goai.solutions` via `fetchAssignedViaChromeSession` | Required by extension path; not a separate daemon |
| **Server status polling** | `startPacaStatusPolling` → `fetchMyAssignedPacaTasks` with `PACA_API_KEY` every 5 minutes | **Previously worked; currently dead** (`API_KEY_REVOKED`) |
| **Mac agent (Swift)** | App-focus / idle events only | **Not involved** in discovering PACA cards (no PACA references under `Desktop/MacActivityTracker`) |
| **Dashboard / manual Sync** | `POST /api/paca/status-sync` still uses API-key fetch | Same revoked-key failure as poll |

**Previously successful appearance of real assigned cards on 2026-11-06 was the Chrome-session path** (`meta_json` contains `"authMode":"chrome_session"`).

### 3. Is extension v0.3.1 required, or is there another working path?

| Path | Working now? | Notes |
|---|---|---|
| Chrome extension → `POST /api/paca/session-sync` | **No (not running)** | Code for v0.3.1 exists on disk at `/Users/chaithra/Desktop/tracker/extension`; **not loaded in any Chrome profile** |
| Server API-key poll | **No** | Live `/api/paca/status`: `error: API_KEY_REVOKED`, `connected: false` |
| Stale DB cache via `/api/paca/my-tasks` | Shows old rows only | `source: paca_cache`, `live: false`, `stale: true` — **not live sync** |

**Conclusion:** For live discovery after the API key was revoked, a Chrome extension that implements session sync (the 0.3.x design: `syncPacaSessionToTracker` + host `https://paca.goai.solutions/*`) is **required**. There is **no currently working alternate live path**. v0.3.1 is the on-disk package that implements that path; it is not “magic” — any equivalent extension that POSTs non-empty assigned-card snapshots with Device auth would work. The older tab-only 0.1.0 extension **cannot** sync PACA cards.

### 4. Why doesn’t Chrome’s extensions page show “PACA Activity Tracker”?

Evidence from Chrome profile storage (read-only):

- **Last used profile:** `Profile 1` (`Person 1` / `chaithraa432@gmail.com`)
- **`Secure Preferences` → `extensions.settings` for Profile 1** lists: Gemini, Web Store, Docs Offline, Quillbot, OpenClaw (disabled), PDF, Hangouts, Payments — **no “Mac Activity Tracker” / PACA extension**
- **`Preferences` → `extensions.settings` count = 0** in Profiles 1, 3, and 5 (settings live in Secure Preferences)
- Extension **directory** under Profile 1 contains only Chrome Web Store / component IDs — **no unpacked tracker folder**

So Chrome is not hiding it: **it is not installed/registered in the active profile**.

### 5. Is it installed in another profile or location?

| Location | Result |
|---|---|
| Chrome Profile 1, 3, 5 Secure Preferences | **No** Mac Activity Tracker entry |
| Profile 5 orphan id `eogpedgkejfmehnklhahflpmhiceal` | Empty name/path, `disabled=[1]` — remnant, **not** a working tracker |
| On-disk package | `/Users/chaithra/Desktop/tracker/extension/manifest.json` **v0.3.1** exists (filesystem only) |
| Docker image | Historically shipped **`/extension/lib` only** (collect/session client libs), not a full loaded MV3 install |
| Brave / Arc / Edge data dirs | Not present as alternate installs for this investigation |

**Confirmed:** The extension is **not installed in any Chrome profile**. It only exists as source files on disk.

### 6. Trace: To Do → In Progress (intended complete flow)

```
PR Pilot / Paca UI (user sets card To Do → In Progress)
        │
        ▼
[A] Chrome extension alarm `paca-session-sync` (~5 min) or popup “Sync Paca cards”
        │  fetchAssignedViaChromeSession()
        │  → refreshPacaSession / pacaSessionGetJson (cookies on paca.goai.solutions)
        │  → collectAssignedPacaTasks()
        │
        ▼
[B] POST http://127.0.0.1:8787/api/paca/session-sync
        │  Authorization: Device <id> <secret>
        │  body: { tasks: [...], user, projectCount, errors }  (no cookies/tokens)
        │
        ▼
[C] applyPacaSessionSync → applyStatusSnapshot
        │  upserts paca_task_latest_status
        │  writes paca_status_history (baseline | transition | missing)
        │
        ▼
[D] applyStickyAttributionAfterStatusSync
        │  reconcileStickyAttributionWithStatuses (close if leave-IP / terminal / missing)
        │  maybeAutoSelectStickyFromStatusSync (exactly one newly IP → selectPacaTask)
        │  maybeRecoverOrphanBaselineInProgressSticky (idle + single orphan baseline IP)
        │
        ▼
[E] paca_attribution_state + paca_attribution_intervals
        │  active card selected; activity measured later via app_sessions ∩ sticky windows
        ▼
Mac agent / tab events (separate) supply focus time — they do NOT discover the card
```

**Parallel path (broken):** `startPacaStatusPolling` → `fetchMyAssignedPacaTasks` (API key) → same [C]–[E].

### 7. Where does synchronization stop for the newly assigned card?

**Stop point: Stage [A] — no live collector is running.**

Evidence:

| Check | Result |
|---|---|
| `GET /api/status` | `extension_connected: 0`, `extension_last_seen_at: null`, `last_chrome_event_at: null` |
| `GET /api/paca/status` | `connectedViaChromeSession: false`, `chromeSession.stale: true`, `lastSuccessAgeMs: 793718` (~13 min after last **test** sync; no continuous extension) |
| New manager card in DB | **Absent.** Only post–Nov-6 `first_seen` cards are `ACS-35` (Nov 6) and investigation `DBG*` rows (Nov 18 tests). No new real assigned card row |
| Compare ACS-1 (old) | Exists in `paca_task_latest_status` with `last_seen_at=2026-11-06T10:22:29Z`, `missing_since=2026-11-10T18:08:32.775Z` |
| API-key poll | Still `API_KEY_REVOKED` — cannot substitute |

Because the card never reaches `applyStatusSnapshot`, there is no history transition and no auto-select opportunity.

### 8. Why did previous fixes work temporarily, then fail again?

| Fix era | What temporarily worked | Why it relapsed (evidence) |
|---|---|---|
| Cache fallback when API key revoked | UI still showed old cards | Empty Chrome snapshot `2026-11-10T18:08:32.888Z` (`task_count=0`, `missing_count=9`) marked all live cards missing |
| Chrome-session auth | 9-card syncs on **2026-11-06** | Extension later posted empty OK syncs (Nov 10–11), then **stopped entirely**; not present in Chrome profiles now |
| Sticky / auto-select logic | Worked when ingest delivered transitions | Cannot run without ingest events; also historical sticky `already_active` (SM-1/ACS-1) blocked replacement while sticky was live |
| “Connected via Chrome session” UX | Looked healthy | Hydrated from old `paca_session` OK rows even when extension was gone (addressed later with freshness — current status correctly shows `stale: true`) |

**Pattern:** Fixes treated symptoms (cache, sticky rules, dual auth) while the **live ingest dependency (extension + non-revoked API key)** remained fragile. When the extension disappeared from Chrome and the API key stayed revoked, the system silently fell back to stale/missing DB rows.

### 9. Competing mechanisms, stale config, session expiry, service-worker failures?

| Hypothesis | Evidence | Status |
|---|---|---|
| **Two competing sync mechanisms** | Poll (API key) + Chrome session POST | **Confirmed** — dual path; poll failing; session path idle |
| **Stale configuration / false health** | Week-old / test `lastSuccessAt` previously shown as connected; now `stale: true`, `connected: false` | **Confirmed** (currently correctly stale) |
| **Extension not installed (service worker cannot run)** | No profile registration; `extension_connected: 0` | **Confirmed** — primary current blocker |
| **Paca Chrome session expiry** | Would surface as `needsLogin: true` on session sync | **Not observed now** (no extension attempts); possible on Nov 10–11 empty syncs — **unverified** |
| **Empty snapshot treated as success** | `2026-11-10T18:08:32Z` missing_count=9 | **Confirmed** historical defect |
| **Sticky SQL bind bug (close failed)** | Prior investigation reproduced `08P01` on Done | **Confirmed** historical defect (fixed in server code earlier; not re-changed in this investigation) |
| **Mac agent failure** | Last mac event `2026-11-10`; Phase3Smoke | Irrelevant to card discovery |
| **Wrong Chrome profile** | Last used = Profile 1; none have tracker | **Confirmed** not a “other profile has it” issue |

---

## Previous working architecture vs current actual architecture

### Previous (working on 2026-11-06)

```
Chrome (extension loaded, Paca logged in)
  → session collect (9 tasks)
  → POST /api/paca/session-sync (Device auth)
  → paca_task_latest_status updated
  → sticky already_active (ACS-1 / SM-1 lineage)
API-key poll: already failing / unused
```

### Current (2026-11-18 investigation)

```
Chrome profiles: NO tracker extension registered
API-key poll: API_KEY_REVOKED (enabled but failing)
Session path: idle (stale lastSuccess from regression tests only)
DB: old cards present but missing_since set; no new manager card
UI: /api/paca/my-tasks serves paca_cache (stale), attribution inactive
Mac agent: not feeding PACA cards
On-disk extension v0.3.1: present but unloaded
```

---

## Exact failure point

**Live synchronization stops before the tracker server:** no Chrome extension is installed/running to call `POST /api/paca/session-sync`, and the only server-side fallback (`PACA_API_KEY` poll) is revoked.

Therefore a newly assigned card’s To Do → In Progress change in PR Pilot **never enters** `paca_task_latest_status` / `paca_status_history`, so active-card detection never runs for it.

---

## Confirmed root cause vs unverified

### Confirmed

1. **No Chrome extension registered** in Profile 1/3/5 — cannot perform Chrome-session sync.  
2. **API-key poll non-functional** — `API_KEY_REVOKED` (686 poll errors).  
3. **Newly assigned card not in DB** — sync never reached snapshot stage for that card.  
4. **Historical empty session sync** wiped cache (`2026-11-10T18:08:32Z`).  
5. **Dual-path architecture** without a healthy primary after key revocation.  
6. **Mac agent is not the PACA sync component.**

### Unverified / out of scope without live Paca UI access

- Exact card key/title of the manager’s newest assignment (not present in DB to compare field-by-field).  
- Whether Nov 10–11 empty syncs were due to logged-out Paca session vs collector bug vs wrong account.  
- Whether an older unpacked extension was removed when `Desktop/tracker` was deleted (plausible; not directly logged in Chrome prefs).

---

## Permanent fix recommendation (do not implement in this investigation)

1. **Make one primary live path explicit and monitored**  
   - Prefer Chrome-session sync when API key is revoked/absent.  
   - Fail loudly in UI when `extension_connected=0` and Chrome session is stale.

2. **Require extension presence for Chrome path**  
   - Load/maintain MV3 package with session sync (0.3.x behavior).  
   - Heartbeat must update `extension_last_seen_at`.

3. **Never treat empty assigned lists as complete successful snapshots** (already partially guarded in current server code — keep as hard invariant).

4. **API-key path**  
   - Either provision a valid key **or** disable poll when revoked (backoff) so it cannot look like a live system.

5. **Sticky**  
   - Keep obsolete-sticky replacement + correct close SQL; do not rely on sticky alone to “find” cards.

6. **Ops**  
   - Persist extension install instructions; avoid deleting the host tree that Chrome unpacked-extensions point at.

---

## Regression tests required to prevent recurrence

(Already partly covered by `test/pacaAutoActivation.regression.test.js`; keep and extend.)

1. To Do → In Progress with idle sticky → auto-select.  
2. Newly assigned baseline already IP → select/recover.  
3. Multiple new IP → no auto-guess.  
4. New IP while obsolete sticky → replace.  
5. `needsLogin` → cache preserved.  
6. Session returns after failure → sync applies.  
7. Network fail then recover.  
8. Unchanged repeated poll → no duplicate intervals.  
9. Orphan open interval heal.  
10. Cache after missing wipe → stale rows, not blank.  
11. Leave IP / terminal → sticky closes.  
12. Two close updates → final card, one open interval.  
13. **New:** Assert empty `tasks:[]` session sync does **not** mark missing / does **not** refresh “connected”.  
14. **New:** Assert `/api/paca/status` reports `chromeSession.stale` when `lastSuccessAt` older than freshness TTL.  
15. **New (integration):** When `extension_connected=0` and API key revoked, status API advertises **ingest unavailable** (not healthy).  
16. **New (extension):** Service worker posts heartbeat + non-empty session sync when mocked Paca assign list has N>0.

---

## Comparison: previously synced card vs unsynced new card

| Field | ACS-1 (previously synced) | Manager’s new card (reported unsynced) |
|---|---|---|
| Present in `paca_task_latest_status` | **Yes** | **No** (not found; only ACS-35 + DBG* are post–Nov-6 first_seen) |
| `last_seen_at` | `2026-11-06T10:22:29.000Z` | n/a |
| `missing_since` | `2026-11-10T18:08:32.775Z` | n/a |
| Status history after assignment | Baseline/transitions through Nov 6; then `missing` | **None** |
| Implication | Was ingested, then wiped by empty snapshot | **Never ingested** |

---

## Sources inspected (read-only)

- Chrome `Local State`, Profiles 1/3/5 `Preferences` + `Secure Preferences` + `Extensions/`  
- `/Users/chaithra/Desktop/tracker/extension/manifest.json` (v0.3.1) + `background.js`  
- Server: `pacaSessionSync.js`, `pacaStatusSync.js`, `pacaTasks.js`, `pacaAttribution.js`, `http.js`, `index.js`  
- Live APIs: `/api/paca/status`, `/api/paca/my-tasks`, `/api/status`, `/api/local/device-config`  
- Postgres: `paca_status_sync_runs`, `paca_task_latest_status`, `paca_status_history`, `paca_attribution_*`  
- Mac agent tree: no PACA sync code  
- Container env: `PACA_STATUS_POLL_ENABLED=true`, `PACA_API_KEY` set but revoked at Paca  

**No code was modified during this investigation.**
