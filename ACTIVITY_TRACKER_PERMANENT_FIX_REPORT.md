# Activity Tracker Permanent Fix Report

**Date:** 2026-11-19 (verification); implementation started 2026-11-18  
**Project:** `/Users/chaithra/Desktop/tracker`  
**Status:** Live auth recovery + CPU fix **verified**. Historical JSONL replay **planned only — awaiting approval**.

---

## Verdict

The Mac agent now recovers from server-side device credential rotation without a manual restart, and the LaunchAgent `/dev/null` stdin busy-loop is fixed. Fresh `mac-agent` events and `app_sessions` are flowing into PostgreSQL again.

Historical `events.jsonl` backlog (post–2026-11-11) is **preserved** and **not** replayed yet.

---

## Root cause (confirmed)

1. Device secret revoked **2026-11-11T07:43:55.532Z** immediately after last natural Mac→PG event **2026-11-11T07:43:55.068Z**.
2. Agent kept the revoked secret in memory → continuous HTTP **401**.
3. `events.jsonl` kept growing (capture OK) but is **not** an upload retry queue.
4. LaunchAgent stdin `/dev/null` + `FileHandle.readabilityHandler` → **~99% CPU** (`NSFileHandle.fd_monitoring` busy-loop).

---

## Changes

| File | Change |
|------|--------|
| `mac-agent/Sources/ActivityCore/DeviceAuth.swift` | **New** — `DeviceAuthHTTP`, `LocalDeviceConfigParser`, `StdinCommandGate` |
| `mac-agent/Sources/MacActivityAgent/EventSink.swift` | `DeviceCredentialStore` (disk reload + device-config, single-flight, check-in validation, no secret logs); `HTTPEventSink` 401→refresh→one retry + bounded pending (200); `DeviceCheckInClient` uses store |
| `mac-agent/Sources/MacActivityAgent/main.swift` | Shared store wiring; stdin handler only when `isatty(STDIN_FILENO)` |
| `mac-agent/Sources/ActivityCoreTestRunner/main.swift` | +4 auth/stdin unit tests |
| `test/macAgentAuthRecovery.test.js` | **New** — 10 Node regression tests (policy contracts) |
| `scripts/plan-jsonl-historical-recovery.mjs` | **New** — Phase 3 plan-only analyzer (no writes) |
| `scripts/install-launchagents.sh` | `SWIFT_DISABLE_SANDBOX=1` + `--disable-sandbox` for nested SwiftPM builds |

Unrelated tracking / phase-classification rules: **unchanged**. PostgreSQL: **not reset**. `events.jsonl`: **not deleted/truncated**.

---

## Phase 1 — Authentication recovery

**Mechanism (existing server surface):**

1. On HTTP **401/403**, single-flight `refreshAfterAuthFailure()`.
2. Reload `~/Library/Application Support/MacActivityTracker/device-credentials.json` if it differs.
3. Else GET `/api/local/device-config` (local-only credential read). Prefer disk if it changed during the fetch (avoids stale overwrite races).
4. **Validate** via `POST /api/devices/check-in` before declaring success.
5. Retry the failed event **once** (`allowAuthRefresh: false`).
6. Transient network failures: bounded in-memory pending buffer (max **200**, flush every **15s**) — **not** JSONL drain.
7. Secrets are never logged (device id prefix only).

**Live verification (no manual restart):**

| Check | Result |
|-------|--------|
| Agent PID during rotation | **19417** unchanged |
| Log | `http sink status: 401` → `device credentials reloaded from disk` |
| PG after rotation `2026-11-19T05:48:00Z` | Fresh `sessionStarted` / `appActivated` / … for device `5c893388-…` |
| `app_sessions` | New rows (Finder/Cursor/Chrome) after recovery |
| Server auth | Still requires valid Device credentials; rotation still revokes old hashes |

Earlier mid-run recovery (PID **89060**, 2026-11-18T12:56Z) also switched attribution from `8bb3…` → `5c893388…` via device-config without restart.

---

## Phase 2 — CPU busy-loop

| Metric | Before (PID 92969) | After (PID 19417) |
|--------|--------------------|-------------------|
| CPU | **~99.8%** sustained | **0.0–0.1%** idle; brief ~0.7% during app switches |
| Cause | `readabilityHandler` on `/dev/null` | Handler installed **only** when stdin is a TTY |
| LaunchAgent | `MacActivityAgent --quiet` (stdin null) | Same plist; gate skips handler; logs `stdin is not a TTY — interactive commands disabled` when applicable |

Regression coverage: `StdinCommandGate.shouldInstallHandler(isTTY:)` + Node tests 8–9.

---

## Phase 3 — Historical recovery (PLAN ONLY)

**Source preserved:**  
`~/Library/Application Support/MacActivityTracker/events.jsonl` (~4.8 MB, **15 747** lines at plan time; still appending).

| Field | Value |
|-------|--------|
| Coverage | 2026-10-15 → present |
| Cutoff (exclusive) | `2026-11-11T07:43:55.068Z` |
| Lines after cutoff | **~5 415** |
| `sessionStarted` after cutoff | **~1 080** (upper bound on new `app_sessions`) |
| Dedup | `INSERT … ON CONFLICT DO NOTHING` on event `id`; duplicates skip projection |
| Attribution | `device_id` from authenticated Device header only |

**Supported method:** chronological `POST /api/events` of original JSONL objects with valid Device auth (dry-run id∩Postgres first).

**Do not:** treat JSONL as outbox; blind bulk replay; delete/truncate source.

```bash
node scripts/plan-jsonl-historical-recovery.mjs
```

**Approval required before any replay.** Ask before executing.

---

## Phase 4 — Continuous tracking (verified)

| Requirement | Status |
|-------------|--------|
| New Mac activity captured | Yes (JSONL + frontmost logs) |
| Uploaded to PostgreSQL | Yes (`source=mac-agent`, latest samples 2026-11-19T05:51Z) |
| HTTP 401 → credential recovery | Yes (disk reload + validation) |
| Resume uploads after recovery | Yes (same PID) |
| Temp network loss | Bounded pending buffer (≤200); JSONL archive remains |
| Duplicate insert protection | Server `ON CONFLICT DO NOTHING` |
| PACA sticky / phases | Unchanged code; needs `app_sessions` ∩ sticky — live sessions restoring |
| Phase reporting | Will reflect new `app_sessions`; backlog until historical replay approved |

---

## Phase 5 — Tests

**Swift** (`ActivityCoreTestRunner`): **14/14 passed** including auth failure codes, device-config parse, stdin gate.

**Node** (`node --test test/macAgentAuthRecovery.test.js`): **10/10 passed**

1. Valid device credentials  
2. Server-side credential rotation → device-config refresh  
3. Recovery after HTTP 401  
4. Auth recovery without restart (in-memory update)  
5. Bounded upload retries (one auth retry)  
6. Concurrent credential refresh single-flight  
7. Server unavailable → pending; later recovery  
8. LaunchAgent stdin=`/dev/null` skips handler  
9. No high-CPU busy-loop contract  
10. Historical recovery duplicate protection (`ON CONFLICT` id)

---

## PostgreSQL verification (samples)

- Gap closed for **new** activity: Mac events after 2026-11-11 now include live rows from the fixed agent (e.g. 2026-11-18T11:19Z, 2026-11-18T12:56Z, 2026-11-19T05:48Z…).
- `app_sessions` created for recovered session stream (Cursor/Chrome/Finder).
- Devices `8bb3c75d-…` and `5c893388-…` both belong to the local employee; post-recovery traffic commonly uses bootstrap device `5c893388-…` when refreshed via device-config.

---

## Remaining limitations

1. **Historical gap 2026-11-11 → fix deploy** still missing from PG until approved JSONL replay.
2. Pending buffer is **memory-only** (cap 200); process kill can drop those in-flight failures (JSONL still has the archive).
3. Dual device IDs (`8bb3` enroll vs `5c893388` bootstrap) remain; recovery may switch identity to whatever `/api/local/device-config` / disk provides — does not weaken auth.
4. Concurrent in-flight requests may still log a few 401s during the refresh window; they share one refresh and retry once.
5. Interactive stdin commands unavailable under LaunchAgent (by design).

---

## Claim boundary

**Claimed fixed (verified):** credential-rotation recovery without manual restart + fresh Mac activity upload + CPU busy-loop eliminated.

**Not claimed:** full historical backfill of Nov 11–fix JSONL into Postgres (awaits explicit approval).
