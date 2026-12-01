# DAM Phase 3 – Step 24: Chrome Extension Stale Status Investigation

**Date:** 2026-12-01  
**Mode:** **STRICT AUDIT ONLY** — no code changes, no database writes, no process restarts, no extension reload/reinstall  

**Prior:** Step 23 Capture Health showed Chrome Extension **Stale** (last seen ~10:37 IST).

---

## Final verdict: **PARTIAL**

**Confirmed:** Capture Health is correct. The extension stopped delivering heartbeats to the server at **10:37:53 IST**; PostgreSQL and `extension_last_seen_at` match. Chrome was **open** during the stale/disconnected period, so this is **not** “Chrome closed on purpose,” and **not** a false stale from Mac app-focus.

**Not fully proven:** Why the MV3 service worker / `chrome.alarms` path stopped waking (live SW DevTools not opened; `postHeartbeat` swallows errors).  

Investigation completed without implementation. Not **BLOCKED**. Not fully **SUCCESSFUL** because the deep SW failure mode remains instrumented only by inference.

---

## Exact investigation window (IST)

| Marker | IST | UTC |
|--------|-----|-----|
| First heartbeat today | **09:39:14** | `2026-12-01T04:09:14Z` |
| Last successful heartbeat | **10:37:53** | `2026-12-01T05:07:53.775Z` |
| Step 23 Stale observation | ~**10:37–10:52** | age crossed 3-minute connected window |
| First audit pass | ~**10:55** | age ~17–18 min → **Disconnected** (>15m) |
| Re-check | **11:04:07** | age **~1578 s (~26 min)**; status still **disconnected**; last-seen unchanged |
| Chrome during silence | **Open** | Profile 1; re-check: main process up, **2 windows** |

Report timezone: **Asia/Kolkata**. Agents left running (PIDs **75966**, **1236**).

---

## 1. Was Chrome open or closed?

| Evidence | Result |
|----------|--------|
| Main process | `Google Chrome --profile-directory=Profile 1` running throughout |
| AppleScript (10:55 pass) | **1 window**, **6 tabs** |
| AppleScript (11:04 re-check) | **2 windows** (still open) |
| Intentional close? | **No** |

**Note:** If Chrome *were* closed, Stale → Disconnected would be **legitimate**. That is a valid product rule — but it does **not** explain today’s case.

---

## 2. Extension and service-worker status

| Field | Evidence |
|-------|----------|
| Manifest version | **0.3.6** (MV3 `background.service_worker`) |
| Install | Unpacked `/Users/chaithra/Desktop/tracker/extension` on **Profile 1** |
| Extension id | `mjbnhclogpneodhhjgdhdpgehalcambj` |
| `has_started_service_worker` | **true** |
| Registered SW version | **0.3.6** |
| Alarm listener registered | `alarms.onAlarm` present in Secure Preferences `serviceworkerevents` |
| Disable reasons | **null** (not disabled) |
| Host permission | includes `http://127.0.0.1:8787/*` |

Live chrome://extensions SW inspector **not** opened (would risk operator reload; forbidden this step).

---

## 3. How / when heartbeats are generated

From `extension/background.js` (read-only):

| Trigger | Behavior |
|---------|----------|
| `chrome.alarms` `mac-activity-heartbeat` | **`periodInMinutes: 1`** — **periodic**, not activity-only |
| `runtime.onInstalled` / `onStartup` | One-shot heartbeat |
| User browsing activity | Separate tab/click events; **not** required for heartbeat |

So: heartbeats are **periodic while the service worker/alarms run**. Quiet browsing should **not** stop heartbeats if the SW is alive.

---

## 4. Heartbeat delivery evidence

### PostgreSQL

- **37** `extensionHeartbeat` rows from **09:39–10:37 IST**.
- Cadence ~**60s** when healthy.
- Same-morning **gaps >90s** (e.g. 934s, 274s, 217s, 242s) — MV3 alarm jitter already visible.
- **Last** row: `2026-12-01T05:07:53.775Z` / **10:37:53 IST**, `outcome=success`, `source=chrome-extension`.
- Events with `source=chrome-extension` **after** that timestamp: **0** (re-checked 11:04).

### `extension_last_seen_at`

Updated in `touchStatus` when chrome-extension traffic / `extensionHeartbeat` arrives (`events.js`). Tracker status row still shows:

- `extension_last_seen_at` = `2026-12-01T05:07:53.775Z`
- `last_chrome_event_at` = same (heartbeat also stamps chrome last-event)

Capture Health Chrome status uses **`extension_last_seen_at`**, not Mac Chrome focus.

### Local vs server

| Local | Server |
|-------|--------|
| Extension still installed; storage log touched **10:54:53 IST** (after last heartbeat) | No new heartbeats after **10:37:53 IST** |
| Storage write ≠ successful upload | Silence is authoritative for “last seen” |

---

## 5. Outbox and upload status

| Check | Result |
|-------|--------|
| Pending outbox count | **Not available** without messaging the extension (forbidden reload; heartbeat payload does not report it) |
| Heartbeats in outbox | **Never queued** by design (`heartbeat_not_queued`) |
| Failed upload / HTTP / auth stream | **No** PG trail of rejected heartbeats after success—hard stop after clean successes |
| `postHeartbeat` error handling | Empty `catch`; **does not check `response.ok`** — failures can be silent |
| Last tab activity | `tabSessionStarted` chatgpt.com **10:03:36 IST**; open tab later healed with `stale_orphan_clipped_to_last_chrome_activity` ending at last heartbeat |

Missing heartbeats ≠ proof that earlier morning uploads failed. After 10:37 there is simply **no** extension traffic.

---

## 6. Is the 3-minute stale threshold appropriate?

| Age since last seen | Capture Health | Assessment |
|---------------------|----------------|------------|
| ≤3 min | Healthy / connected | Fits 1-minute alarm (allows a couple of misses) |
| 3–15 min | **Stale** | Correct early warning (Step 23 state) |
| >15 min | **Disconnected** | Current state at 11:04 (~26 min) — appropriate |

Chrome closed → heartbeats stop → Stale/Disconnected is **expected and correct**.  
Chrome open + heartbeat overdue → also Stale/Disconnected — means **collector silence**, not “user idle.”

Widening the 3-minute window much further would hide real SW death.

---

## 7. Confirmed root cause (status) vs unknowns

### Confirmed

1. Stale/Disconnected because **no heartbeat (or any extension event) since 10:37:53 IST**.  
2. Chrome **remained open**.  
3. Not inferred from Mac app-focus (heartbeats continued ~4 minutes after last Chrome frontmost while Cursor was focused).  
4. Server/PG healthy; they cannot invent extension liveness.

### Best explanation (high confidence, not fully instrumented)

MV3 **service worker / `chrome.alarms` stopped producing successful heartbeats**, possibly with **swallowed POST failures**. Same-day multi-minute gaps support flaky background wake behavior.

### Unknowns / limitations

- Exact live SW state in chrome://extensions.  
- Whether 10:54 storage write was outbox-only vs a failed heartbeat attempt.  
- No host-visible extension error log analogous to `cursor-hooks.log`.

---

## 8. Safest recommended fix (**do not implement in this step**)

1. Make `postHeartbeat` check `response.ok` and append a **host-visible** health log (no secrets).  
2. Optionally include `pendingOutboxCount` / last attempt time on heartbeat for Capture Health.  
3. Keep ~3-minute connected threshold; UI copy: “Chrome may be open but extension heartbeat overdue.”  
4. Operator recovery (outside this step): reload Tracker extension once — **not done here**.

Do **not** invent heartbeats or rewrite history.

---

## Safety checklist

- [x] No application code changes  
- [x] No PostgreSQL writes/deletes/rewrites  
- [x] No process kill/restart  
- [x] Extension not reloaded/reinstalled/modified  
- [x] Credentials/permissions unchanged  
- [x] Idle / classification / PACA untouched  
- [x] No passwords, tokens, or private browsing content  

---

## Honest final verdict

**PARTIAL**

The audit **successfully** explains the Stale badge: heartbeats stopped at **10:37:53 IST** while Chrome stayed open, and Capture Health behaved correctly. The **underlying service-worker silence** is strongly indicated but not proven in chrome://extensions DevTools, so the step is not marked fully SUCCESSFUL and is not BLOCKED.
