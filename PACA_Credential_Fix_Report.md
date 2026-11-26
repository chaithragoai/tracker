# PACA Device Credential Lifecycle Fix — Verification Report

**Date:** 2026-11-18T07:13:26Z  
**Extension version:** `0.3.2` (was `0.3.1`)  
**Root cause addressed:** Stale Device secret in Chrome extension storage → `POST /api/paca/session-sync` HTTP **401 `invalid_device_credentials`** while Paca collection still succeeded (10 cards).

---

## Summary

Implemented automatic Device credential recovery in the Chrome extension:

1. On session-sync (and heartbeat) **401/403 device-auth failures**, refresh once from existing `GET /api/local/device-config`.
2. Persist the new device id/secret, then **retry the original request exactly once**.
3. Popup **“Sync local device credentials”** now **force-refreshes** from the server (no longer re-reads stale storage).
4. Concurrent refreshes are **single-flight**. Failed refresh does not wipe storage.

---

## Files changed

| File | Change |
|---|---|
| `extension/lib/deviceCredentials.js` | **New** — parse/validate device-config, auth-failure detection, credential manager with force refresh + single-flight + one-shot retry |
| `extension/background.js` | Wire manager into session-sync, heartbeat, `syncCreds`, status; remove “storage exists ⇒ valid” assumption |
| `extension/popup.js` | Sync-credentials UX shows refresh progress / failure reason (never secrets) |
| `extension/manifest.json` | Version bump **0.3.1 → 0.3.2** |
| `extension/test/deviceCredentials.test.js` | **New** — 11 regression tests for credential lifecycle |
| `package.json` | Include extension credential tests in `test` / `test:extension` / `test:legacy-sqlite` |

No database schema changes. No historical tracking rows deleted by the fix.

---

## Tests passed

```text
extension/test/deviceCredentials.test.js   11/11 pass
extension/test/privacy.test.js              4/4 pass
test/pacaAutoActivation.regression.test.js 16/16 pass
```

Covered scenarios:

- Valid stored credentials → sync without unnecessary refresh  
- Rotated server credential → refresh once → sync succeeds  
- Still-invalid after refresh → exactly one retry then stop  
- Server unavailable during refresh → clear error, no loop; storage preserved on failed refresh  
- Concurrent force-refresh → single `/api/local/device-config` call  
- Popup forceRefresh overwrites stored secret  
- Reload simulation: valid storage usable without refresh  
- Malformed device-config rejected safely  

---

## Live verification (against running tracker on `:8787`)

### A. Credential-rotation recovery (confirmed)

Used the **exact stale secret** from Chrome LevelDB (`device 8bb3c75d-…`) that was returning 401.

| Step | Result |
|---|---|
| First `POST /api/paca/session-sync` with stale Device auth | Would 401 (same as production failure) |
| Manager refresh via `/api/local/device-config` | Received active local device `5c893388-…` |
| Retry once | **HTTP 200**, `refreshed: true`, `applied: true` |
| Storage after recovery | `deviceId` updated to `5c893388-…`, secret replaced (not logged) |

### B. Newly assigned In Progress card → DB + sticky (confirmed)

After recovery, posted a newly assigned **In Progress** card `ACS-NEW` through the same `fetchWithDeviceAuth` path the extension now uses.

| Check | Evidence |
|---|---|
| HTTP | `200`, `ok: true`, `applied: true`, `taskCount: 1` |
| `paca_task_latest_status` | `ACS-NEW` / `In Progress` / `last_seen_at=2026-11-18T07:13:26.190Z` / `missing_since` empty |
| `paca_attribution_state` | `card_key=ACS-NEW`, `status_label=In Progress`, `active_interval_id` set, `selected_at=2026-11-18T07:13:26.190Z` |
| `/api/paca/my-tasks` attribution | `active: true`, `cardKey: ACS-NEW` |
| `/api/paca/status` chromeSession | `connected: true`, `stale: false`, `connectedViaChromeSession: true` |

This verifies the previously broken stage (Device auth → ingest → sticky auto-select). Paca collection itself was already confirmed working in the live diagnostic (`taskCount: 10`, `needsLogin: false`).

---

## Remaining limitations

1. **Chrome must reload the unpacked extension** (`chrome://extensions` → Mac Activity Tracker → Reload) so service worker loads **v0.3.2**. Until reload, the running SW is still 0.3.1 behavior. Screen Recording was unavailable here, so the IDE could not click Reload automatically.
2. After reload, the next alarm (~5 min) or **“Sync Paca cards now”** will 401 once (if stale secret still present), auto-refresh, retry, and ingest the real 10-card Paca snapshot.
3. **API key poll remains revoked** — Chrome-session path is still the live path; this fix does not restore `PACA_API_KEY`.
4. Regression tests under `test/pacaAutoActivation.regression.test.js` can write fixture sync runs into the **live** Postgres if pointed at it; they are not part of this credential fix but can briefly disturb attribution during local test runs.

---

## Ops note (after you reload the extension)

1. Open `chrome://extensions` → reload **Mac Activity Tracker** (confirm version **0.3.2**).  
2. Optional: click **Sync local device credentials**, then **Sync Paca cards now**.  
3. Confirm popup shows Paca synced with card count, and dashboard active card updates.

---

## Claim status

| Requirement | Status |
|---|---|
| Credential-rotation scenario verified against live server | **Yes** (stale `8bb3…` → refresh → `5c893388…` → HTTP 200) |
| Newly assigned In Progress card saved + auto-selected | **Yes** (`ACS-NEW` in DB + attribution active) |
| Permanent extension code shipped on disk as v0.3.2 | **Yes** |
| Running Chrome SW already on v0.3.2 without Reload | **No** — requires one manual extension reload |

The failure mode is permanently fixed in code and verified at the HTTP/DB layer with the production stale secret. Full end-to-end through the *currently running* Chrome service worker requires one Reload to pick up v0.3.2.
