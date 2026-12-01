# DAM Phase 3 – Step 17: Overnight Idle and Collector Freshness Audit

**Date:** 2026-11-30 (IST ~18:21–18:55)  
**Mode:** **Audit and controlled verification only** — no code changes, no PostgreSQL writes/deletes, sticky/classification untouched, agents not killed, no deploy  

**Prior:** Step 16 SUCCESSFUL — orphan-aware idle lifecycle (`isHistoricalOrphanIdle`, full genuine closed subtract, open idle extends while “agent fresh”).

---

## Final verdict: **PARTIAL** (audit)

Both investigated risks are **real defects** in the Step 16 measurement design, proven by code inspection and deterministic local simulations. Historical mega-orphan protection and same-day closed genuine idle still behave as intended. Live overnight and live open-idle &gt;15 m soaks were **not** available in today’s data and are marked **NOT VERIFIED**.

| Risk | Status |
|------|--------|
| Genuine overnight idle misclassified as historical orphan | **CONFIRMED** (simulation) |
| Healthy agent appears stale during genuine idle; open idle under-subtracted | **CONFIRMED** (code + live SQL divergence + simulation) |
| Mega orphan cannot wipe the day | **CONFIRMED** (live row + measurement) |
| Live HID overnight spanning local midnight | **NOT VERIFIED** |
| Live open idle lasting &gt;15 m with only check-ins | **NOT VERIFIED** |

---

## 1. Findings — overnight genuine idle

### 1.1 Orphan rule (Step 16)

```169:179:src/services/analytics.js
export function isHistoricalOrphanIdle(row, {
  fromMs = null,
  contributionMaxMs = IDLE_CONTRIBUTION_MAX_MS,
} = {}) {
  const a0 = Date.parse(row?.started_at);
  if (!Number.isFinite(a0) || !Number.isFinite(fromMs)) return false;
  if (a0 >= fromMs) return false;
  if (!row.ended_at) return true;
  const a1 = Date.parse(row.ended_at);
  if (!Number.isFinite(a1) || a1 <= a0) return false;
  return (a1 - a0) > contributionMaxMs;
}
```

Any idle that **started before the reporting day’s `fromMs`** and lasted **&gt;30 m** is treated as a historical orphan for that day. Contribution is then `clampIdleEndMs(started_at, ended_at)` → only the first 30 m from start — then clipped to `[fromMs, toMs]`.

Local day bounds (IST): e.g. **2026-11-30** = `2026-11-29T18:30:00.000Z` → `2026-11-30T18:30:00.000Z`.

### 1.2 Scenario results (deterministic; no DB mutation)

| Scenario | Prev-day idle contrib | Cur-day idle contrib | Orphan on cur? | Expected cur | Result |
|----------|----------------------:|---------------------:|:--------------:|-------------:|--------|
| 1 h overnight (30 m / 30 m) | 1800 s | **0 s** | **true** | ~1800 s | **FAIL** — lost post-midnight idle |
| 2 h overnight (1 h / 1 h) | 3600 s | **0 s** | **true** | ~3600 s | **FAIL** |
| 8 h (1 h pre / 7 h post) | 3600 s | **0 s** | **true** | ~25200 s | **FAIL** |
| 8 h (2 h pre / 6 h post) | 7200 s | **0 s** | **true** | ~21600 s | **FAIL** — clamp ends **before** midnight |
| Short 20 m spanning midnight | — | 600 s | false | 600 s | **PASS** (span ≤30 m) |
| Mega orphan Oct→Nov | — | 0 s (no wipe) | true | capped / no wipe | **PASS** (orphan defense) |

**False-working-time demo (cur day):** 8 h morning focus overlapping 6 h post-midnight idle → measured **28800 s** instead of **7200 s** → **+21600 s (~6 h) false work** on the current day.

**Previous day:** overnight starts that fall **inside** the previous local day are **not** orphans there; the prev-day clip receives the correct pre-midnight portion. The failure is asymmetric: **next day loses the genuine post-midnight idle**.

### 1.3 Interpretation

Step 16 correctly said “do not assume orphan from duration alone,” but used **`started_at < fromMs` + long span** as orphan evidence. That signal is **necessary for mega orphans** overlapping the day, yet it is **also true of every genuine overnight idle** that began the evening before. Duration alone is not the classifier — but **start-before-range alone (with span &gt;30 m) is still too blunt**.

Existing Step 16 tests only cover **same-day** starts (`started_at >= DAY_FROM`). **No automated test covers overnight spanning local midnight.**

---

## 2. Findings — collector freshness during genuine idle

### 2.1 What updates `last_mac_event_at`?

`touchStatus` in `events.js` sets `tracker_status.last_mac_event_at` on Mac activity types including **`idleStarted` / `idleEnded` / `sleep` / `wake` / sessions** — not on a periodic tick:

```684:686:src/services/events.js
  if (src === 'mac-agent' || String(type).startsWith('app') || type === 'sessionStarted' || type === 'sessionEnded' || type === 'idleStarted' || type === 'idleEnded' || type === 'gapDetected' || type === 'sleep' || type === 'wake' || statusMap[type]) {
    patch.last_mac_event_at = timestamp;
  }
```

**IdleMonitor** (`IdleMonitor.swift`) polls HID every 5 s locally but emits **only** `onIdleStarted` / `onIdleEnded`. No idle-progress or “still idle” events.

### 2.2 Separate heartbeat (check-in)

Mac agent `DeviceCheckInClient` POSTs `/api/devices/check-in` every ~60 s. Server comment and code:

```323:325:src/http.js
    // Heartbeat only — does not invent app/site activity timestamps.
    const body = await readJson(req).catch(() => ({}));
    await touchDeviceCheckIn(db, auth.deviceId, { source: null });
```

With `source: null`, check-in updates **`devices.last_check_in_at` only** — **not** `last_mac_event_at` (devices or `tracker_status`). Swift documents the same: *“updates last_check_in_at only (not activity).”*

Manager status already distinguishes this:

> `activity_stale`: Reachable (recent check-in) but no Mac/Chrome activity… **Idle user is NOT offline.**

Idle measurement in Step 16 **does not use** `last_check_in_at`. It uses only `tracker_status.last_mac_event_at` vs `COLLECTOR_STALE_MS` (15 m).

### 2.3 Answers to the audit questions

| Question | Answer |
|----------|--------|
| Does `last_mac_event_at` update while agent alive but user idle? | **Only at `idleStarted` (and later `idleEnded`/`wake`).** Not during the idle interval. |
| Separate heartbeat? | **Yes** — check-in → `last_check_in_at` only. |
| Can a healthy agent appear stale with no Mac activity? | **Yes.** After 15 m of HID silence post-`idleStarted`, `now - last_mac_event_at > COLLECTOR_STALE_MS`. |
| Open idle &gt;15 m? | Treated as **stale** unless some other Mac event refreshed `last_mac_event_at`. |
| Freeze at `macLastEventAtMs` → false work? | **Yes**, when focus intervals continue past the freeze / skip. |

### 2.4 Open-idle freshness simulation

| Case | Idle subtracted | Notes |
|------|----------------:|-------|
| Open 45 m; `macLast` = idleStarted | **0 s** | Stale; `macLast > a0` fails → window **skipped** |
| Open 45 m; `macLast` = start+10 m | **600 s** | Freeze at last Mac event |
| Open 45 m; `macLast` = now−5 m | **2700 s** | Full (unrealistic during pure HID idle) |
| Focus 2 h + open idle from +30 m; mac frozen at idle start | idle **0**; measured **7200** | **+5400 s false work** vs expected 1800 s work |

Step 16’s passing test *“active open idle over 30 minutes still subtracts while agent is fresh”* passes **`macLastEventAtMs: now - 60_000`**, which assumes Mac activity continues during idle — **not** what IdleMonitor + check-in actually produce.

### 2.5 Live SQL evidence (device `5c893388…`, audit time)

| Field | Value (example) | Age |
|-------|-----------------|-----|
| `devices.last_check_in_at` | ~`2026-11-30T12:53:30Z` | ~**11 s** (agent reachable) |
| `tracker_status.last_mac_event_at` | ~`2026-11-30T12:51:06Z` | ~**156 s** (last session event) |

Check-in stays fresh while Mac activity age grows — proves **running agent ≠ fresh `last_mac_event_at`**. Agents left running: MacActivityAgent **PID 75966**, legacy ActivityTracker **PID 1236**.

Today’s stored same-day idles were mostly **&lt;15 m**, so a live multi-hour open-idle false-work soak was **NOT VERIFIED** in production data.

---

## 3. End-to-end flow trace

```
HID silence (CGEventSource)
  → IdleMonitor tick (5s) / threshold 60s
  → idleStarted event
  → events.openIdle → idle_periods INSERT
  → touchStatus → last_mac_event_at = idleStarted time
  → [while idle] check-in every ~60s → last_check_in_at only; NO mac refresh
  → after 15m: idleWindowsFromRows treats agent as stale
  → HID resume → idleEnded → closeIdle (full ended_at, Step 16)
  → queryOverlappingIdlePeriods → idleWindowsFromRows
  → measuredActiveIntervals / buildAnalytics / weekly / active browsing
```

| Check | Result |
|-------|--------|
| Genuine **same-day closed** idle fully excluded | **PASS** (code + Step 16 tests; closed 2 h → 7200 s) |
| Historical orphan cannot wipe day | **PASS** (mega `86E5526D` Oct→Nov still in PG; contribution clipped to 0 on today) |
| Genuine **overnight** idle correctly subtracted on **both** days | **FAIL** (cur day under-subtracts when start &lt; fromMs and span &gt;30 m) |
| Healthy agent distinguishable from disconnected | **PARTIAL** — manager uses check-in; **idle measurement does not** |
| Daily / weekly recon | **PASS** live: card-wise recon true; weekly `dayMeasuredMatchesExclusive` / `allocationMatches` true (~12342 s) |
| PACA sticky / classification | **UNCHANGED** — sticky **IP-16** (`aa77e86b-…`); phases present; excluded **0** |

Active browsing continues to use idle-excluded Chrome focus; overnight/freshness defects in `idleWindowsFromRows` therefore also under-exclude browser active time for the same windows.

---

## 4. False-working-time / lost-idle risk summary

| Risk | Mechanism | Severity |
|------|-----------|----------|
| Overnight &gt;30 m starting before local midnight | Classified orphan → clamp to start+30 m → often **zero** overlap with next day | **High** — up to full post-midnight idle counted as work |
| Open idle &gt;15 m with only check-ins | Agent “stale”; freeze/skip open idle | **High** for **live** reports while idle still open; mitigated once `idleEnded` closes a **same-day** start |
| Same-day closed long idle | Full subtract | **OK** |
| Mega multi-week orphan | Cap from ancient start → no day wipe | **OK** (defense must be preserved) |

---

## 5. Recommended fixes (do **not** implement in this step)

1. **Overnight / cross-boundary idle:** Cap orphan contribution relative to the **reporting window**, not only from absolute `started_at`. E.g. treat as orphan only with stronger evidence (multi-day span, superseded open, no matching `idleEnded`/`wake`, or start far before range **and** no agent continuity). For genuine closed idles overlapping the range, subtract **`intersection(idle, [fromMs,toMs])`** in full.
2. **Freshness:** Drive open-idle liveness from **`last_check_in_at` (or a dedicated idle/agent heartbeat)**, not `last_mac_event_at` alone. Keep `last_mac_event_at` for open **session** ceilings. Align with manager’s “idle user is NOT offline” rule.
3. **Tests to add:** overnight 1 h / 2 h / 8 h across IST midnight (prev + cur); open idle &gt;15 m with fresh check-in + stale mac; stale check-in (true disconnect).
4. Optional: persist `end_reason` / orphan flags without rewriting historical mega rows.

---

## 6. Relevant code paths and SQL evidence

| Path | Role |
|------|------|
| `IdleMonitor.swift` | HID start/end only |
| `EventSink.swift` / `DeviceCheckInClient` | Check-in heartbeat |
| `events.js` `touchStatus` / `closeIdle` / check-in HTTP | Mac vs check-in timestamps |
| `analytics.js` `isHistoricalOrphanIdle` / `idleWindowsFromRows` | Measurement rules under audit |
| `weeklyTimeReport.js` `localDayBounds` / `measuredActiveIntervals` | Day clip + idle |
| `manager.js` | Documents activity_stale ≠ offline |

**SQL (read-only):** mega orphan `86E5526D` still `2026-10-15` → `2026-11-30T11:06:29.995Z` (~46 d); additional long closed overlaps from Nov 6/19/27 exist; device check-in fresher than `tracker_status.last_mac_event_at` at audit time.

---

## 7. Safety checklist

- [x] Audit only — no code or schema changes  
- [x] No historical delete/rewrite  
- [x] No sticky / classification changes  
- [x] Agents not killed (75966 / 1236 still running)  
- [x] No deploy  
- [x] No invented working hours — simulations labeled; live overnight soak **NOT VERIFIED**  

---

## Verdict rationale

**PARTIAL** — the audit fully mapped both risks. Step 16’s orphan defense and same-day closed idle remain correct, and live daily/weekly recon + sticky IP-16 are healthy today. However, **genuine overnight idle is incorrectly orphan-capped on the following local day**, and **open-idle freshness keyed to Mac activity (not check-in) can drop genuine idle subtraction after 15 minutes** while the agent is still alive. Those are false-working-time defects requiring a follow-up fix step.
