# DAM Phase 3 – Step 29 Wake-Source Diagnostic Instrumentation

**Date:** 2026-12-01  
**Mode:** Instrumentation only (no heartbeat behaviour / timing / fallback changes)  
**Disk version:** `0.3.11` (manifest bumped for load identification)

## Goal

Identify whether Chrome wake events are **missing**, **delayed**, **throttled**, or **losing the race** against deferred `sw_start` — without changing recovery logic.

## What was added

Bounded local ring buffer in `chrome.storage.local` under key `wakeDiagnostics` (max **80** entries).

| Kind | Meaning |
|------|---------|
| `recover_decision` | Every `maybeRecoverHeartbeat(source)` outcome: source, claimed, overdue/overdueMs, throttled, shouldAttempt, skipped, reason, posted |
| `note_event_wake` | Every `noteEventWake` attempt (claimed true/false) even when no HB POST |
| `fallback_schedule` | Deferred sw_start scheduled (`delayMs`, `already`) |
| `fallback_result` | Fallback ran or skipped (`event_wake_claimed` / `fallback_already_ran`) |
| `content_ready` | `content.js` loaded (`visibilityState` only) |
| `content_ping` | Ping attempt: visibility, sent, messagingError token |

### Privacy

- Fixed allowlist schema via `sanitizeWakeDiagEntry`
- No URLs, titles, DOM text, credentials, or raw messaging strings
- `safeMessagingError` maps Chrome errors to stable tokens only

### Read-only inspection

- `chrome.runtime.sendMessage({ type: 'getWakeDiagnostics' })`
- Also included on `getStatus` as `wakeDiagnostics` (+ `extensionVersion`)

## Intentionally unchanged

- `SW_START_FALLBACK_DELAY_MS` still **500**
- Heartbeat throttle / overdue / alarms / outbox / recovery paths unchanged
- PACA attribution, Mac Agent, idle, historical PostgreSQL untouched
- No Chrome reload, agent restart, deploy, or DB mutations in this step

## Files changed

| File | Change |
|------|--------|
| `extension/lib/wakeDiagnostics.js` | **New** — ring buffer, sanitize, load/record helpers |
| `extension/lib/extensionHeartbeat.js` | Optional `onDiag` on planner only (timing unchanged) |
| `extension/background.js` | Wire diag logging + `contentScriptReady` / `damWakeDiag` / `getWakeDiagnostics` |
| `extension/content.js` | `contentScriptReady` + ping attempt diagnostics |
| `extension/manifest.json` | **0.3.10 → 0.3.11** |
| `extension/test/wakeDiagnostics.test.js` | **New** — recording + privacy + planner diag tests |
| `DAM_PHASE3_STEP29_WAKE_DIAGNOSTICS_REPORT.md` | This report |

## Tests

```text
node --test extension/test/*.js test/extensionHeartbeatLog.test.js
# tests 62
# pass 62
# fail 0
```

## How to use after load (future)

1. One-time **Reload** unpacked extension (loads **0.3.11**).
2. Refresh at least one HTTPS tab so `content.js` reinjects (`content_ready` should appear).
3. Inspect:

```js
chrome.runtime.sendMessage({ type: 'getWakeDiagnostics' }, console.log)
```

4. Interpret:
   - `content_ready` absent → injection missing
   - `content_ping` with `messagingError` → message path broken
   - `note_event_wake` claimed + `recover_decision` throttled → event present but no POST
   - `fallback_result` skipped=`event_wake_claimed` → real wake beat sw_start
   - `fallback_result` skipped=false + later event → race loss / delayed claim

## Reload required later?

**Yes — one-time** Reload of the unpacked extension is required later to load **0.3.11** diagnostics. **Not done in this step.** After Reload, refresh open HTTPS tabs for content-script instrumentation.

## Live verification

**Not claimed.** Instrumentation is unit-tested only; Chrome was not reloaded here.
