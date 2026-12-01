# DAM Phase 3 – Step 31 Diagnostic Queue Fix

**Date:** 2026-12-01  
**Mode:** Instrumentation only (serialize wake-diag writes)  
**Manifest version:** unchanged **0.3.11** (no new extension version)

## Problem

`recordWakeDiag()` performed unsynchronized async `chrome.storage.local` read-modify-write. Concurrent appends (especially `fallback_result` + `note_event_wake` + `recover_decision` in one tick) could overwrite each other, dropping diagnostic rows.

## Fix — how concurrent writes are serialized

In `extension/lib/wakeDiagnostics.js`:

- Per-storage **promise chain** (`WeakMap`) wraps every append.
- Each `recordWakeDiag` call enqueues synchronously onto that chain, then runs `get → push → set` only after the previous write settles.
- Chain continuation uses `.catch(() => {})` so a failed write **does not permanently stall** later entries.
- Ring max remains **80**; `sanitizeWakeDiagEntry` unchanged in privacy rules.

Fallback path (`createSwStartFallbackPlanner`): still **`SW_START_FALLBACK_DELAY_MS = 500`**. The timer callback **awaits** `fallback_result` diag enqueue/persist before `runFallback()`, without adding delay to the 500ms schedule itself. `noteEventWake` still only fire-and-forgets diag (claim path stays non-blocking); the shared queue preserves order relative to later `recover_decision` appends.

`contentScriptReady`: on `chrome.runtime.lastError` (or throw), content reports a privacy-safe `content_ready` failure via `damWakeDiag` (`sent:false`, messaging token only). Background accepts `content_ready` on `damWakeDiag`. **No claim of injection success** without evidence.

## Files changed

| File | Change |
|------|--------|
| `extension/lib/wakeDiagnostics.js` | Serialized write queue; `buildContentScriptReadyDiag`; token idempotency |
| `extension/lib/extensionHeartbeat.js` | Await `fallback_result` diag before `runFallback` (delayMs unchanged) |
| `extension/background.js` | `logWakeDiag` returns promise; `damWakeDiag` accepts `content_ready` |
| `extension/content.js` | Capture `lastError` / throw for `contentScriptReady` |
| `extension/test/wakeDiagnostics.test.js` | Concurrent write, failure recovery, retention, messaging privacy tests |
| `DAM_PHASE3_STEP31_DIAGNOSTIC_QUEUE_FIX_REPORT.md` | This report |

**Not changed:** heartbeat cadence/POST, alarms, throttle/recovery, permissions, PACA, agents, PostgreSQL, manifest version, `SW_START_FALLBACK_DELAY_MS`.

## Tests

```text
node --test extension/test/*.js test/extensionHeartbeatLog.test.js
# tests 67
# pass 67
# fail 0
```

Includes:

- **Simultaneous-write test** (`slowMemoryStorage` + `Promise.all`) — all 5 kinds retained in order  
- **Write failure + queue recovery** — next append succeeds after simulated `set` throw  
- **Fallback sequence retention** — `fallback_schedule` / `fallback_result` / `note_event_wake` / `recover_decision` present  
- **Content messaging failure helper** — tokens only, no URLs/secrets  
- **Delay assertion** — `SW_START_FALLBACK_DELAY_MS === 500`

## Verification claims

| Claim | Status |
|-------|--------|
| All diagnostic entries preserved under concurrent writes | **Yes (unit-tested)** |
| Heartbeat behaviour / 500ms fallback unchanged | **Yes (code + delay test)** |
| Live Chrome verification | **Not claimed** |
| Content-script injection status | **Still uncertain until loaded build shows `content_ready` / pings** |

## Remaining uncertainty

Until this build is running in Chrome, live absence of `content_ready` / `content_ping` may still mean non-injection **or** prior RMW loss. After load, look for `content_ready` (success via background handler, or `send_failed` via content fallback) before concluding injection state.
