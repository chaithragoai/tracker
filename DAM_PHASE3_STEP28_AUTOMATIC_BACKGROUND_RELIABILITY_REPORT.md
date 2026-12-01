# DAM Phase 3 – Step 28: Fully Automatic Background Reliability

**Date:** 2026-12-01  
**Mode:** Inspect Step 27 → implement recovery architecture → unit test → report  
**Honest constraint:** Chrome MV3 does **not** guarantee an exact 1-minute background timer. This step builds the strongest *supported* self-recovery design around that limit.

---

## Verdict: **PARTIAL (implemented + unit-proven; live not claimed)**

Self-recovering heartbeat architecture is implemented on disk as extension **0.3.9**. Automated tests **49/49** pass.  
**Not SUCCESSFUL for production reliability** until a one-time Reload to **0.3.9** and a live multi-hour soak pass.

---

## Root cause addressed

Step 27 only heartbeated on tab wakes + in-memory throttle. Failures remained when:

1. `chrome.alarms` delayed while Chrome stayed open  
2. Service worker restarted and lost in-memory throttle/last-success awareness  
3. Quiet browsing with open http(s) pages did not periodically re-check overdue liveness  

Step 28 adds **persisted state**, **overdue recovery on every supported wake**, **content-script visibility pings**, **catch-up alarm**, and **webNavigation wake** — without depending on alarms alone.

---

## Architecture (supported MV3)

| Layer | Role |
|-------|------|
| `chrome.alarms` period 1m + catch-up one-shot | Best-effort schedule (may delay) |
| Tab / webNavigation wakes | Recover when user browses |
| Content `damHeartbeatCheck` every 60s while page **visible** | Wake SW during normal http(s) work without DOM content |
| `chrome.storage.local` `heartbeatState` | Survive SW suspension/restart |
| `createHeartbeatGate` ≤1/min + in-flight share | No storms / duplicate POSTs |
| Outbox flush paths | Unchanged; still **ineligible** for heartbeat |

Metadata on each HB: `extensionVersion`, `wakeSource`, `recovered`, `overdueMs`.

---

## Files changed

| File | Change |
|------|--------|
| `extension/lib/extensionHeartbeat.js` | Persisted state, `evaluateHeartbeatRecovery`, catch-up alarm helper, recovery diagnostics |
| `extension/background.js` | `initHeartbeatController`, `maybeRecoverHeartbeat`, content ping handler, webNavigation wake, SW-start recovery |
| `extension/content.js` | Visible-page heartbeat watchdog (`damHeartbeatCheck`) |
| `extension/manifest.json` | **0.3.8 → 0.3.9** |
| `extension/test/extensionHeartbeat.test.js` | SW restart, quiet/delayed alarm, tab recovery, throttle, duplicates |

**Backup:** `backups/chrome-heartbeat-before-phase3-step28-2026-12-01T11-38-30Z/`

**Unchanged:** Mac Agent, idle, PACA, reports, PostgreSQL history, outbox retry semantics, no offscreen document, agents not killed, no push/commit.

---

## Automated test results

```text
node --test extension/test/*.js test/extensionHeartbeatLog.test.js
# tests 49
# pass 49
# fail 0
```

Covered: SW restart persistence, quiet/delayed alarms, tab activity recovery, duplicate/in-flight prevention, outbox exclusion, version/recovery metadata, prior Step 25/27 suites.

---

## Behaviour answers

### Chrome stays open but idle
- If a **visible http(s)** tab is open: content ping wakes SW ~each minute → overdue check → throttled HB.  
- If only `chrome://` / NTP / no content-script pages: **no content ping**; recovery depends on `chrome.alarms` (which Chrome may delay). Catch-up alarm is scheduled when overdue is observed but still not exact.  
- **Limitation:** fully idle browser with no eligible pages can still show multi-minute HB gaps until Chrome delivers an alarm or the user navigates.

### After service-worker suspension/restart
- On SW start: load `heartbeatState`, hydrate gate, ensure alarms, `maybeRecoverHeartbeat('sw_start')`.  
- If last success is overdue and last attempt ≥60s ago → one recovery POST (`recovered: true`).  
- Throttle persists via storage → no immediate retry storm.

### Is manual reload still required?
- **Once** to load **0.3.9** after this code change (unpacked extensions do not hot-swap SW bundles).  
- **Not required daily** for normal operation after 0.3.9 is loaded — recovery is automatic on supported wakes.  
- Reload still needed after future code edits, or if the user disables/removes the extension.

---

## Remaining limitations

1. MV3 cannot promise exact 60s cadence while Chrome is deeply idle.  
2. Content pings do not run on `chrome://` / Web Store / PDF viewer without content scripts.  
3. OS sleep / laptop lid closed pauses timers entirely (expected).  
4. Offscreen keep-alive **not** added (battery/complexity); revisit only if soaks still fail with open http(s) tabs.  
5. Unit tests ≠ live reliability.

---

## Live verification required (before SUCCESSFUL)

1. **One-time** Reload unpacked Tracker → UI / SW registration shows **0.3.9**.  
2. Work normally ≥**4 hours** with Chrome open (mix of browsing + idle).  
3. Confirm PG `extensionHeartbeat` gaps **≤3 minutes** whenever at least one normal http(s) tab was open; note any gaps during chrome://-only idle.  
4. Confirm metadata includes `extensionVersion=0.3.9` and occasional `recovered=true` after artificial quiet periods.  
5. Confirm Capture Health stays connected without daily Reload.

---

## Safety checklist

- [x] No Mac Agent / idle / PACA / reporting changes  
- [x] No historical PG writes  
- [x] No agent kill/restart  
- [x] No push/commit  
- [x] Outbox behaviour preserved  
- [x] ≤1 HB/min + in-flight dedupe  
- [x] No infinite retry loops (throttle + shared in-flight + no fail-spin)

---

## Honest final line

**PARTIAL** — strongest supported auto-recovery is implemented and unit-tested; **do not call daily tracking “set and forget” until Reload to 0.3.9 and a live soak pass**. Chrome may still delay heartbeats when no eligible page wakes the SW.
