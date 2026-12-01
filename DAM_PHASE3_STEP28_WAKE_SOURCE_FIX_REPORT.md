# DAM Phase 3 – Step 28 Wake-Source Attribution Fix

**Date:** 2026-12-01  
**Mode:** Smallest safe fix → unit tests → report (no live claim)

## Problem

Module load ran `maybeRecoverHeartbeat('sw_start')` immediately, racing ahead of `onAlarm` / tab / `onMessage` handlers and labeling heartbeats as `sw_start`.

## Before → After

| Before | After |
|--------|--------|
| `initHeartbeatController().then(() => maybeRecoverHeartbeat('sw_start'))` immediate | Init + alarms only; **deferred 500ms** `sw_start` fallback |
| Alarm/tab/content often lost `wakeSource` attribution | Event wakes call `noteEventWake(source)` first → fallback skipped |
| Reliability tied to immediate sw_start | Reliability preserved: fallback still runs if no event claims |

## Files changed

- `extension/lib/extensionHeartbeat.js` — `SW_START_FALLBACK_DELAY_MS`, `shouldRunDeferredSwStartFallback`, `createSwStartFallbackPlanner`
- `extension/background.js` — planner wiring; deferred fallback; `noteEventWake` in `maybeRecoverHeartbeat`
- `extension/manifest.json` — **0.3.9 → 0.3.10**
- `extension/test/extensionHeartbeat.test.js` — wake-source / fallback tests

**Backup:** `backups/chrome-heartbeat-before-phase3-step28-wake-fix-2026-12-01T12-04-54Z/`

## Tests

```text
node --test extension/test/*.js test/extensionHeartbeatLog.test.js
# tests 54
# pass 54
# fail 0
```

## Remaining limitations

- Chrome may still delay 1-minute alarms (~2 min observed); this fix does not change MV3 timer guarantees.
- Content pings still need injected `content.js` (refresh tabs after Reload).
- Live wakeSource distribution **not verified** here (unit tests only).

## Reload required later?

**Yes — one-time** Reload of the unpacked extension is required later to load **0.3.10**. Not done in this step.

## Live verification

**Not claimed.** After Reload to 0.3.10, confirm PG `wakeSource` includes `alarm` / `tab_*` / `content_ping` when those wakes occur, with `sw_start` only as rare fallback.
