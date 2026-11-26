# Mac Device Auth Recovery Report

**Date:** 2026-11-19  
**Scope:** Mac agent Device-auth 401 stall (uploads stopped after 06:11Z)  
**Constraints honored:** No PACA key changes; no PG reset; no JSONL replay; no blind secret rotation  

---

## Verdict

**Live Mac→PostgreSQL uploads restored.**

- Same-PID recovery proven on PID **19417** after aligning host disk to validated device-config (events from **2026-11-19T07:02:38Z**).
- Permanent agent fix installed (PID **4546**): no 401s in fresh log; new events + `app_sessions`; CPU **0.0%**.

---

## What caused the mismatch

| Store | Path | Role | Status at failure |
|-------|------|------|-------------------|
| Host disk (Mac agent) | `~/Library/Application Support/MacActivityTracker/device-credentials.json` | Agent startup + “prefer disk” refresh | **Stale** secret (`fp=91a113…`, note: “Live rotation for recovery verification”, `created_at=05:48:00Z`) — **check-in 401** |
| Server support dir (Docker) | `/data/device-credentials.json` (`TRACKER_SUPPORT_DIR=/data`) | Served by `GET /api/local/device-config` | **Valid** secret (`fp=e261a8…`, written **06:11:22Z**) — **check-in 200** |
| PostgreSQL | `device_credentials` for `5c893388-…` | Auth source of truth (hash) | Active row from **06:11:22Z** matches device-config plaintext |

**Timeline:**
1. Earlier live rotation tests left a revoked/stale secret on the **host** file.
2. At **06:11:22Z** the server rewrote **`/data/device-credentials.json`** (new active PG credential). Last successful Mac upload was **06:11:17Z** (in-memory secret still valid momentarily).
3. Host disk was **not** updated to that new secret.
4. Agent refresh logic, on 401, preferred host disk when it **differed** from device-config **without validating**, then failed check-in → repeated `401` / `validation failed` / `keeping disk credentials`.

**Authoritative credential source for recovery:**  
Plaintext that **validates against the server** — here, `/api/local/device-config` (backed by container `/data/device-credentials.json` + active PG hash). Host disk is only authoritative after it matches a validated secret.

**Device ID / registration:** Unchanged. Same device `5c893388-20bc-41b6-a592-313760aae903`. No re-enrollment, no PG secret rotation performed for this fix.

---

## Recovery procedure used (not blind overwrite)

1. Confirm disk check-in **401**, device-config check-in **200** (same device id).
2. Confirm active PG credential exists for that device (no new rotation).
3. Backup host file → `device-credentials.json.bak-full-20261119`.
4. Write host disk from **validated** device-config payload only.
5. Re-check host check-in **200**.
6. Let the **same running agent** reload from disk on next 401 → uploads resume.

---

## Code changes (permanent)

**File:** `mac-agent/Sources/MacActivityAgent/EventSink.swift`

1. **Stop preferring unvalidated disk over device-config**  
   Removed “device-config differs from disk → keep disk” path that applied invalid secrets and claimed success.

2. **Recovery order**  
   - Try disk if changed → **validate**  
   - Else fetch device-config → apply → **validate** → persist to host disk only after success  

3. **401 storm prevention**  
   - 30s cooldown after failed refresh  
   - Auth failures are **not** pushed into the network pending buffer  

Mac agent auth/CPU stdin gate and PACA integration were not otherwise changed.

---

## Live verification

### A. Same process (PID 19417) after disk align
| Check | Result |
|-------|--------|
| PID unchanged | **19417** |
| Disk aligned to device-config | `fp=e261a8…` match |
| Log | `401` → `device credentials reloaded from disk` |
| PG events | **2026-11-19T07:02:38Z+** Finder/Cursor |
| CPU | **0.0%** |

### B. After installing fixed binary (PID 4546)
| Check | Result |
|-------|--------|
| Fresh err | Startup + frontmost only; **`401_count=0`** |
| PG | Continuous events through **07:05:00Z** |
| `app_sessions` | New Cursor/Finder/loginwindow rows with durations |
| CPU | **0.0%** |
| JSONL / history | Preserved (not replayed, not truncated) |
| PACA | Untouched |

---

## Remaining notes / limitations

1. Host vs Docker credential files can diverge again if the server rotates `/data/…` without updating the host file — the **fixed agent** now recovers via device-config + validation + persist.
2. Compose/`docker-compose.yml` is still missing on disk from earlier project restore; server `/data` volume remains the runtime server support dir.
3. Stale host backup kept for rollback: `device-credentials.json.bak-full-20261119` (mode 600).

---

## Summary

| Question | Answer |
|----------|--------|
| Cause | Host disk secret stale vs server `/data` device-config; agent preferred invalid disk |
| Authoritative source | Validated device-config / active PG credential (not stale host file) |
| Changed | Host file aligned to validated config; agent refresh + cooldown fix |
| Uploads restored | **Yes** (same PID first, then fixed binary) |
| Blind rotation / re-enroll | **No** |
