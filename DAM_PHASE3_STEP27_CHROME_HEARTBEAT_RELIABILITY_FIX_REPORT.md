# DAM Phase 3 – Step 27: Chrome Heartbeat Reliability Fix

**Date:** 2026-12-01  
**Mode:** Implement → unit test → report  
**Prior:** Root-cause audit — MV3 `chrome.alarms` silence; tab wakes SW but did not call `postHeartbeat()`.

---

## Verdict: **PARTIAL (code + unit tests only)**

Minimal fix landed and **42/42** related extension tests pass.  
**Do not claim live reliability** until a **≥4-hour Chrome-open soak** shows no heartbeat gaps >3 minutes while Chrome remains running.

---

## Root cause addressed

Tab/activity SW wakes now request a **throttled** heartbeat (≤1/min), while alarm registration/recovery is unchanged. Heartbeat POSTs include **loaded extension version**. Outbox-only flush still does **not** emit heartbeats. Overlapping calls share one in-flight POST.

---

## Files changed

| File | Change |
|------|--------|
| `extension/lib/extensionHeartbeat.js` | `createHeartbeatGate`, `isHeartbeatEligibleWakeSource`, `HEARTBEAT_MIN_INTERVAL_MS`; `postExtensionHeartbeat` metadata `extensionVersion` + `wakeSource` |
| `extension/background.js` | Gate-wrapped `postHeartbeat`; `heartbeatFromActivityWake` on `tabs.onActivated` / `onUpdated` / `onRemoved`; alarm/install/startup sources; keep `ensureHeartbeatAlarm` |
| `extension/manifest.json` | Version **0.3.7 → 0.3.8** |
| `extension/test/extensionHeartbeat.test.js` | Step 27 unit coverage (throttle, overlap, outbox block, version metadata) |

**Backup:** `backups/chrome-heartbeat-before-phase3-step27-2026-12-01T11-26-15Z/`

**Not changed:** Mac Agent, idle, PACA sticky/attribution, reporting, PostgreSQL history, outbox retry semantics, no offscreen keep-alive, agents not restarted, no push/commit.

---

## Behaviour summary

1. **Activity wake → HB:** `tab_activated` / `tab_updated` / `tab_removed` call `heartbeatFromActivityWake`.  
2. **Throttle:** `createHeartbeatGate` enforces **60s** minimum between attempts (`force` only for install/startup).  
3. **Alarms kept:** `ensureHeartbeatAlarm` still runs on every `postHeartbeat` attempt (including throttled returns’ pre-gate ensure) and on SW module load.  
4. **Version metadata:** `chrome.runtime.getManifest().version` → `metadata.extensionVersion` (disk build **0.3.8**).  
5. **Outbox excluded:** `isHeartbeatEligibleWakeSource('outbox*') === false`; outbox alarm still only `flush()`.  
6. **No overlapping POSTs:** in-flight promise shared; second caller gets `reason: 'in_flight'`.

---

## Tests and results

```text
node --test extension/test/*.js test/extensionHeartbeatLog.test.js
# tests 42
# pass 42
# fail 0
```

Includes:

- Activity wake → heartbeat (gate allows first run)  
- One-minute throttling  
- Outbox-only does not trigger heartbeat  
- Alarm `ensureHeartbeatAlarm` still functional  
- `extensionVersion` in heartbeat metadata  
- Prior Step 25 success/401/network/diag + full outbox/privacy/deviceCredentials suites

---

## Live soak (required before SUCCESSFUL)

| Check | Status |
|-------|--------|
| Operator Reload unpacked extension → UI shows **0.3.8** | **NOT DONE** this step (not forced) |
| ≥4h Chrome open, quiet + browsing | **NOT RUN** |
| PG `extensionHeartbeat` gaps all ≤3m while Chrome up | **NOT CLAIMED** |
| Heartbeat rows show `metadata.extensionVersion=0.3.8` | Pending after Reload |

---

## Remaining risks

1. Quiet Chrome with **no** tab events and **delayed** alarms can still gap until an alarm or activity fires — activity path only helps when the SW wakes for tabs.  
2. Until Reload, Chrome may still run the previous SW bundle.  
3. Throttle uses SW memory (`createHeartbeatGate`); full SW process kill resets the gate (acceptable; may allow one extra HB after cold start).  
4. No offscreen keep-alive yet (by design).

---

## Safety checklist

- [x] No Mac Agent / idle / PACA / reporting changes  
- [x] No PostgreSQL historical writes  
- [x] No offscreen document  
- [x] Agents not restarted/killed  
- [x] No push/commit  
- [x] Outbox upload/retry behaviour preserved  

---

## Honest final line

**PARTIAL** — fix implemented and unit-proven; **live reliability not claimed** pending Reload of **0.3.8** and a passing **4-hour** Chrome soak.
