# PACA Live Sync Diagnostic Report

**Date:** 2026-11-18T06:50:00Z (investigation window ~06:38–06:50Z)  
**Mode:** Investigation only — no application code changes, no DB deletes, no cookie/localStorage clears, no new sync mechanism  
**Runtime:** Docker `mac-activity-tracker-server` on `127.0.0.1:8787` + Postgres `mac_activity_tracker`  
**Chrome:** Profile 1 (`Person 1` / `chaithraa432@gmail.com`), unpacked extension id `mjbnhclogpneodhhjgdhdpgehalcambj`

---

## Executive verdict

**Exact first failing stage:** Device authentication on `POST /api/paca/session-sync` returns **HTTP 401 `invalid_device_credentials`**.

Paca Chrome-session **card collection succeeds** (10 assigned cards, user `chaithra.nayak`). Ingestion never starts. Sticky auto-selection is **not** the failure point.

**Confirmed root cause:** The loaded extension v0.3.1 keeps **stale Device credentials** in `chrome.storage.local` (device `8bb3c75d-…`). The server’s current valid secret for that device was rotated (latest active credential created `2026-11-18T06:16:30.584Z`). `ensureDeviceCredentials()` treats any stored id+secret as enrolled and **never re-fetches** `/api/local/device-config`, so every alarm/manual sync collects cards then fails auth. Tracker DB therefore still has no live ingest of the newly assigned card.

---

## Stage checklist (requested items 1–12)

| # | Check | Result |
|---|---|---|
| 1 | Extension v0.3.1 manifest / SW / content scripts | On disk + loaded; SW module `background.js`; content script is tab ops only |
| 2 | Service worker running / errors | **Running** (`has_started_service_worker: true`); sync attempts every ~5 min writing `pacaSessionStatus` |
| 3 | PR Pilot URL vs extension patterns | Host permission `https://paca.goai.solutions/*` present; **card sync does not depend on content-script URL match** |
| 4 | Content script injected into PR Pilot | Not required for card sync; content.js only reports page operations |
| 5 | Chrome session can collect PACA cards | **Yes** — `taskCount: 10`, `needsLogin: false`, `username: chaithra.nayak` |
| 6–8 | Session-sync HTTP / auth | Live attempts fail with **401 Invalid device credentials** (extension storage + curl replay) |
| 9 | Request contains new card | Collection reports **10** tasks (historically healthy syncs had **9**). Exact card keys of the live payload were **not** persisted server-side because auth failed before apply |
| 10 | Server ingestion / DB | **No successful live ingest** after user reload; real cards still `last_seen_at` `2026-11-06T10:22:29.000Z` |
| 11 | Sticky / active-card | Attribution empty; sticky never runs because snapshot never applies |
| 12 | Empty snapshot / cache / identity / pagination / filter | Empty-snapshot reject is **not** this failure (collection is non-empty). Stale cache only. Identity on Paca side OK |

---

## 1. Extension runtime status

**Installed:** Profile 1 Secure Preferences entry:

- **Path:** `/Users/chaithra/Desktop/tracker/extension`
- **Extension id:** `mjbnhclogpneodhhjgdhdpgehalcambj`
- **disable_reasons:** `[]` (enabled)
- **Permissions granted:** `alarms`, `storage`, `tabs`, `webNavigation`, `downloads`
- **Host permissions:** `http://127.0.0.1:8787/*`, `http://localhost:8787/*`, `https://paca.goai.solutions/*`
- **Service worker events registered:** `alarms.onAlarm`, `runtime.onInstalled`, `runtime.onStartup`, tabs/*, storage.onChanged
- **has_started_service_worker:** `true`
- **first_install_time (Chrome internal → UTC):** `2026-11-18T06:38:07Z` (matches user “now loaded”)

**Manifest version:** `0.3.1` (`extension/manifest.json`) — MV3 service worker `background.js` (module), popup, content script on `http://*/*` + `https://*/*`.

**Server view of extension presence:**

```json
"extension_connected": false,
"extension_last_seen_at": null,
"last_chrome_event_at": null
```

Heartbeats also fail with the same 401 (curl replay of `/api/events` with extension-stored Device auth).

**Missing evidence:** Chrome DevTools → Service Worker console stack traces were not opened in this investigation. Runtime failure mode is still evidenced by LevelDB `pacaSessionStatus` writes from the SW.

---

## 2. PR Pilot detection status

Card synchronization path:

```
alarm `paca-session-sync` / popup “Sync Paca cards”
  → fetchAssignedViaChromeSession()
  → collectAssignedPacaTasks() via credentialed fetch to https://paca.goai.solutions/api/v1/...
  → POST http://127.0.0.1:8787/api/paca/session-sync
```

This path **does not** use the content script and **does not** scrape the PR Pilot DOM. Opening/refreshing PR Pilot only matters insofar as it establishes/refreshes **HttpOnly cookies** on `paca.goai.solutions`.

**Cookie store (Profile 1, names/hosts only — values not read):**  
`access_token`, `refresh_token`, `annotation_*`, `paca_port`, `paca_scheme` present for host `paca.goai.solutions` (HttpOnly on auth tokens).

**Verdict:** PR Pilot / Paca session detection for API collection is **healthy**.

---

## 3. Session authentication status (Paca vs Tracker)

| Auth plane | Status | Evidence |
|---|---|---|
| **Paca Chrome session** | **OK** | Extension status: `needsLogin: false`, `username: "chaithra.nayak"`, `taskCount: 10` |
| **Tracker Device auth** | **FAILING** | Status message: `"Invalid device credentials"`; curl replay → HTTP **401** `{"error":"invalid_device_credentials",...}` |
| **Tracker API key poll** | Dead (pre-existing) | `/api/paca/status` → `API_KEY_REVOKED` |

Stored extension credentials (redacted):

| Field | Value |
|---|---|
| `deviceId` | `8bb3c75d-798f-4b95-ae60-b81caaf3e201` |
| `deviceSecret` | present in LevelDB (stale; fails verify) |
| `serverUrl` | `http://127.0.0.1:8787` |

Server bootstrap device from `GET /api/local/device-config`:

| Field | Value |
|---|---|
| `device_id` | `5c893388-20bc-41b6-a592-313760aae903` |
| `display_name` | `Chaithras-MacBook-Air-9.local` |

Device `8bb3c75d-…` **exists** and is `enrollment_status=active`, but its **active credential row was recreated at `2026-11-18T06:16:30.584Z`** (prior rows revoked). Extension LevelDB still holds a secret that no longer verifies (`authenticateDevice` → `invalid_device_credentials`).

**Critical code behavior** (`extension/background.js` `ensureDeviceCredentials`):

1. If in-memory or `chrome.storage.local` already has `deviceId` + `deviceSecret` → **return true**.
2. Only if missing → `GET /api/local/device-config`.

Popup **“Sync credentials”** sets `deviceAuth = null` then calls the same helper, which **reloads the stale storage values** and still skips the server. So the UI control does **not** heal this failure mode.

---

## 4. Card collection result

Live extension `pacaSessionStatus` entries **today** (from Profile 1 LevelDB `000003.log`):

| at (UTC) | ok | needsLogin | taskCount | username | message |
|---|---|---|---|---|---|
| 2026-11-18T06:38:16.646Z | false | false | **10** | chaithra.nayak | Invalid device credentials |
| 2026-11-18T06:43:11.134Z | false | false | **10** | chaithra.nayak | Invalid device credentials |
| 2026-11-18T06:48:11.460Z | false | false | **10** | chaithra.nayak | Invalid device credentials |

Interpretation:

- Service worker **is awake** and alarm/sync loop **is firing** (~5 minutes).
- Paca `/api/v1/users/me` + assigned-task walk **succeeds**.
- Tracker ingest **rejects** before `applyPacaSessionSync` mutates card tables.

Compare prior healthy Chrome-session era: last multi-card success with **9** tasks at `2026-11-06T10:22:29Z` (`username` same). Today’s collection reports **10** → consistent with one newly assigned card present in Paca but not yet in Tracker.

**Missing evidence:** Exact `cardKey` list inside the rejected POST body (not stored by server on 401; SW does not persist task arrays to `chrome.storage`).

---

## 5. Session-sync HTTP request and response

### Live path (extension → server)

Inferred from SW code + storage status + identical curl replay:

- **URL:** `POST http://127.0.0.1:8787/api/paca/session-sync`
- **Auth header:** `Authorization: Device 8bb3c75d-798f-4b95-ae60-b81caaf3e201 <stale-secret>`
- **Body shape:** `{ ok, needsLogin, user, projectCount, errors, tasks[…], source: "paca_session", readOnly: true }` (cookies/tokens stripped client-side)

**Response (replay with exact stored credentials):**

```http
HTTP/1.1 401
{"error":"invalid_device_credentials","message":"Invalid device credentials","readOnly":true,"sentToPaca":false}
```

Matches extension-stored `pacaSessionStatus.message`.

Server access logs are minimal (container stdout only shows boot/poll lines) — **no per-request access log**. Auth failure is evidenced by HTTP response + extension status, not a verbose server stack trace.

### Control: valid local-config credentials

`POST /api/paca/session-sync` with `Device 5c893388-…` + current local-config secret and **empty** `tasks: []` returned:

```http
HTTP/1.1 400
{"ok":false,"reason":"empty_snapshot", ... "applied":false ...}
```

Proves: server route works; empty snapshots are rejected by design; **device auth for the Mac-local device succeeds**. Investigator artifact only — did **not** apply cards (`applied: false`, cache preserved). Sync-run row `psr_676f16d9-…` at `2026-11-18T06:47:39.080Z` is this probe, **not** a user extension success.

---

## 6. Server ingestion result

`applyPacaSessionSync` is only reached **after** `authenticateDevice` succeeds (`src/http.js` ~909–941).

Because live extension requests fail at auth:

- No new `paca_session` **ok** runs from the extension after reload (`06:38Z+`).
- Earlier `2026-11-18T06:17:58Z` burst of `paca_session` ok rows (`task_count` 1–2, DBG sticky meta) are **test pollution** into the live DB (dozens of runs in the same second), **not** evidence of the user’s live extension succeeding post-reload.

`/api/paca/status` chromeSession block (during investigation):

- `connected: false`, `stale: true`
- `lastSuccessAt: 2026-11-18T06:17:58.659Z` (test burst)
- `taskCount: 2` (DBG fixtures), **not** the extension’s live 10-card collection

---

## 7. Database verification

### Real assigned cards (examples)

| card_key | status_name | last_seen_at | missing_since | Notes |
|---|---|---|---|---|
| ACS-1 | In Progress | 2026-11-06T10:22:29.000Z | 2026-11-10T18:08:32.775Z | Last **healthy live** Chrome-session snapshot |
| ACS-35 | In Progress | 2026-11-06T10:22:29.000Z | 2026-11-10T18:08:32.775Z | Same |
| IP-16 / PDMVP-* | (stale) | 2026-11-06T10:22:29.000Z | 2026-11-10T18:08:32.775Z | Same missing wave |

### Newly assigned card (user test case)

- **Not present** as a new `first_seen_at` / `last_seen_at` row after `2026-11-18T06:38Z`.
- No matching `paca_status_history` transition from the live extension.
- Therefore Tracker cannot show it, and sticky cannot select it.

### Attribution / active card

`paca_attribution_state` for employee `72ae977e-…`: **no** `paca_task_id` / `card_key` (idle). Updated `2026-11-18T06:17:58.662Z` during test burst — then left empty.

**Conclusion:** Ingestion fails **before** sticky; active-card logic is downstream and innocent in this incident.

---

## 8. Active-card selection result

Not reached for the new card.

Sticky auto-select (`applyStickyAttributionAfterStatusSync`) only runs inside a successful status snapshot apply. No apply ⇒ no auto-select.

---

## 9. Exact first failing stage

```
[OK]  Extension loaded & SW running (Profile 1, v0.3.1)
[OK]  Paca HttpOnly session cookies present
[OK]  collectAssignedPacaTasks → 10 cards (chaithra.nayak)
[FAIL] POST /api/paca/session-sync → 401 invalid_device_credentials
[—]   applyPacaSessionSync / DB upsert
[—]   sticky auto-select / active card
[—]   dashboard live card list
```

**First failing stage:** Tracker **Device authentication** for the Chrome extension’s session-sync POST.

---

## 10. Confirmed root cause vs unverified possibilities

### Confirmed (evidence-backed)

1. **Stale Device secret in extension storage** for `8bb3c75d-…` → 401 on session-sync and heartbeats.
2. **Credential rotation on server** for that device at `2026-11-18T06:16:30.584Z` without extension storage update.
3. **`ensureDeviceCredentials` / `syncCreds` do not refresh** when storage is non-empty but invalid.
4. **LevelDB reuse** across today’s reinstall (`Reusing old log #3` in extension Local Extension Settings LOG) preserved the stale secret even though `first_install_time` is today.
5. **Paca session collection works**; API-key poll remains revoked; dual-path outage previously reported is now narrowed to **auth on the working collection path**.
6. **Sticky/UI are not the blocker** for this recurrence.

### Unverified / out of scope for confirmation

- Exact `cardKey` string of the newly assigned card (not named by user; not in DB; payload discarded on 401).
- Whether any project pagination edge case would drop that card **if** ingest succeeded (collection already reports 10; no server-side filter ran).
- Chrome SW DevTools console error text beyond stored status message.
- Whether content script injection into the visible PR Pilot tab succeeded (irrelevant to this failure path).

### Investigator artifacts (not user activity)

- `POST` empty snapshot with valid `5c893388-…` credentials at `2026-11-18T06:47:39Z` → `empty_snapshot` error run, **cache preserved**.
- No card rows deleted or modified intentionally beyond what that rejected call records in `paca_status_sync_runs`.

---

## 11. Why previous fixes worked temporarily but the issue returned

| Mechanism | What healed temporarily | Why it relapsed |
|---|---|---|
| Reload/load unpacked extension | Restarts SW; can sync if credentials match | Chrome **reuses** extension id + LevelDB; stale Device secret survives “reload” |
| Server-side session-sync / empty-snapshot guards | Protect cache from wipe | Do not help when POSTs never authenticate |
| API key / poll fixes historically | Alternate ingest path | Key still **revoked** — cannot backstop Chrome path |
| Manual “Sync credentials” | Appears to re-enroll | **Bug:** re-reads same stale storage; does not force `/api/local/device-config` |
| Test runs writing `paca_session` ok at 06:17Z | Made `/api/paca/status` look recently successful | Used fixture cards (DBG*), not the user’s live 10-card snapshot; left chromeSession “stale success” misleading |

Recurrence pattern: **any Device secret rotation or identity bootstrap that does not rewrite extension storage** silently breaks live PACA sync while the extension UI still shows “enrolled” and Paca login still works.

---

## 12. Permanent fix recommendation (do not implement in this task)

1. **Heal on 401 `invalid_device_credentials` / `unknown_device`:** clear stored Device auth and re-fetch `GET /api/local/device-config`, then retry session-sync once.
2. **Fix `syncCreds`:** force server bootstrap even when storage is populated (ignore/overwrite stale id+secret).
3. **Surface failure distinctly** in popup + `/api/paca/status` (e.g. `extensionAuth: invalid_device_credentials`, lastAttemptAt, taskCountCollected vs taskCountApplied).
4. **Stop treating test Device rotations as silent production breakage** — isolate regression tests from live `device_credentials` for the Chrome extension device, or re-push credentials to extension storage after rotation.
5. Keep API-key poll as optional backup only after a **non-revoked** key exists; do not create a third sync mechanism.
6. Ops immediate workaround (when changes allowed): clear extension `deviceId`/`deviceSecret` **or** click a fixed Sync-credentials control, then Sync Paca cards — without wiping Paca cookies or Tracker card history.

---

## 13. Regression tests required

No existing test covers stale Device auth vs session-sync (`test/` has no `invalid_device` / `syncCreds` / `ensureDeviceCredentials` cases).

Add permanent regressions:

1. **Stale secret:** storage has device id with wrong secret → session-sync gets 401 → helper refreshes from local-config → retry succeeds (mock).
2. **`syncCreds` force refresh:** non-empty storage must call `/api/local/device-config` and overwrite.
3. **401 during successful Paca collect:** status records `taskCount` collected + auth error; server cache unchanged.
4. **Unknown device id** in storage → bootstrap to local-config device.
5. **Valid auth + N tasks including one new In Progress** → row appears in `paca_task_latest_status` + history transition.
6. **Valid auth + empty tasks** → `empty_snapshot`, cache preserved (already partially covered — keep).
7. **API_KEY_REVOKED** does not block Chrome-session ingest when Device auth is valid.
8. **Sticky only after successful apply** — 401 must not clear/select attribution.
9. **Heartbeat 401** does not mark extension “connected”.
10. **Credential rotation on server** invalidates old secret and documents required extension refresh path.
11. **Live E2E (manual/CI with fixtures):** To Do → In Progress on assigned card appears in Tracker within one sync interval after auth heal.
12. **No hardcoded production card IDs** in tests (continue using fixtures like DBG*).

---

## 14. Compare: previously synchronized card vs new card

| Aspect | ACS-1 (previous) | Newly assigned card |
|---|---|---|
| In `paca_task_latest_status` | Yes | **No** (not ingested) |
| Last live `last_seen_at` | 2026-11-06T10:22:29Z | n/a |
| `missing_since` | 2026-11-10T18:08:32.775Z | n/a |
| Seen in today’s extension collect | Likely among the 10 | Likely the +1 vs historical 9 |
| Blocker | Stale cache only | **Same auth failure prevents first insert** |

---

## 15. Evidence index

| Artifact | Location / command result |
|---|---|
| Extension Secure Preferences | Profile 1 id `mjbnhclogpneodhhjgdhdpgehalcambj`, path Desktop/tracker/extension, SW started |
| Extension LevelDB statuses | `…/Local Extension Settings/mjbnhclogpneodhhjgdhdpgehalcambj/000003.log` |
| Paca cookies present | Profile 1 Cookies host `paca.goai.solutions` |
| Device credential rotation | `device_credentials` for `8bb3c75d-…` created `2026-11-18T06:16:30.584Z` |
| Curl 401 replay | POST session-sync + events with extension-stored Device auth |
| Server health | `extension_connected: false`; `API_KEY_REVOKED`; chromeSession stale |
| Code | `extension/background.js` `ensureDeviceCredentials` / `syncPacaSessionToTracker`; `src/http.js` session-sync auth gate; `src/services/devices.js` `authenticateDevice` |

---

## Bottom line

The extension **is** loaded, Paca **is** logged in, and the SW **is** collecting **10** assigned cards on a schedule. Synchronization stops at **Tracker Device auth (401 invalid_device_credentials)** because Chrome storage keeps a **rotated-out secret**, and the enrollment helper **never self-heals**. Until Device credentials are refreshed successfully, **no** new card—including the To Do → In Progress assignment—can enter `paca_task_latest_status` or become the active card.

**No application code was modified to implement a fix in this investigation.**
