# DAM Phase 1 – Server Alignment Report

**Date:** 2026-11-30 (UTC window ~07:21–07:23; IST ~12:51–12:53)  
**Scope:** Backup + rebuild/recreate **tracker-server only** from desktop tree `/Users/chaithra/Desktop/tracker`  
**Not in scope:** Classification changes, capture fixes, Mac agent/extension code, ActivityTracker retirement, credential file edits, Postgres recreate, volume deletes  

**Outcome: SUCCESS** — new server healthy; Postgres untouched; five previously drifting files **ALIGNED**; sticky-fallback + AI await fix **present** in container. **Rollback not required.**

---

## 1. Backup

| Field | Value |
|-------|-------|
| Path | `/Users/chaithra/Library/Application Support/MacActivityTracker/backups/tracker-backup-phase1-server-align-2026-11-30T07-21-45Z.sql` |
| Size | **28 001 348** bytes (~26.7 MiB) |
| Method | `docker exec … pg_dump -U tracker -d mac_activity_tracker --no-owner --acl` (same logical approach as `pgBackup.js` / `pg_dump`) |
| Overwrite older backups? | **No** — new dated filename |
| `pg_dump` exit | **0** |
| Verification | File exists, non-empty; **41** `CREATE TABLE` statements; includes `public.app_sessions`, `public.events`, `public.employees` |

**Label:** Backup **CONFIRMED** verified. Deployment proceeded only after this check.

---

## 2. Rollback preparation (before rebuild)

| Item | Recorded value |
|------|----------------|
| Old server container ID | `e2574d74867f56d0b6726508336a55cb93d6e0263d7a42a0ee5a56a9a9a64f05` |
| Old image ID | `sha256:5740045441de8a0ce046127de0fa06e9ffdf5142567eb0eca9772d1b82993732` |
| Old image name | `mac-activity-tracker-server:local` |
| Rollback tag | **`mac-activity-tracker-server:2026-11-20-phase1`** → same ID `5740045441de…` |
| Postgres container ID | `5d49c2301cb8e19a9ab07b2259265a11c42b1467d1fc8b43f6e4e4f56d68f50e` |
| Postgres image | `sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777` (`postgres:16-alpine`) |
| External volumes | `mac-activity-tracker-pg-data`, `mac-activity-tracker-data` (`external: true`) |

**Compose safety check (CONFIRMED):**

- Services: `postgres`, `tracker-server`
- Planned command used:  
  `docker compose build tracker-server`  
  `docker compose up -d --no-deps --force-recreate tracker-server`
- `--no-deps` ensures Postgres is **not** recreated
- Volumes remain external

Rollback tag ID matched old running image ID before rebuild. **CONFIRMED.**

---

## 3. Deployment actions performed

| Step | Action | Result |
|------|--------|--------|
| 1 | Fresh PG dump to dated `.sql` | OK |
| 2 | Tag `local` → `2026-11-20-phase1` | OK |
| 3 | `docker compose build tracker-server` from desktop tree | Image **Built** |
| 4 | `docker compose up -d --no-deps --force-recreate tracker-server` | Container Recreated + Started |
| 5 | Not run | `docker compose down`, volume rm, postgres recreate, schema migrate, credential edits, agent/extension/classification changes |

**Deploy window (UTC):** `2026-11-30T07:22:18Z` → `2026-11-30T07:22:44Z` (~26 s build/recreate cycle after dump).

**Postgres container ID after deploy:** unchanged  
`5d49c2301cb8e19a9ab07b2259265a11c42b1467d1fc8b43f6e4e4f56d68f50e` — **CONFIRMED**.

---

## 4. New runtime identity

| Item | Value |
|------|-------|
| New container ID | `6b8897859b6fbd87d0f0eb807ab8a59283302fb6f7fb44fde6fdd6db0e6af48e` (short `6b8897859b6f`) |
| New image ID | `sha256:c0e643537883eac8f977f0cfc08ac3138e6aad51713960bb5b1cc8232626b48c` |
| Image name | `mac-activity-tracker-server:local` |
| Status | Up, **healthy** |
| Preserved rollback image | `mac-activity-tracker-server:2026-11-20-phase1` → `5740045441de…` still present |

---

## 5. File checksum comparison (five former DIFF files)

| File | Host SHA-256 | Container SHA-256 | Result |
|------|--------------|-------------------|--------|
| `src/services/cardEvidenceAttribution.js` | `d2714cc96946…723cd3` | identical | **ALIGNED** |
| `src/services/weeklyTimeReport.js` | `e68584126026…161a8c6525` | identical | **ALIGNED** |
| `src/services/cardWiseTimeReport.js` | `baa2e1b08019…768f73c1db` | identical | **ALIGNED** |
| `src/services/workUnderstanding.js` | `5959d1b8c948…f490f47b4fcf24d` | identical | **ALIGNED** |
| `package.json` | `1c8db6e544dc…78529b503` | identical | **ALIGNED** |

**CHECKSUM_ALL_ALIGNED — CONFIRMED.**

### Fix presence in running container

| Check | Result | Label |
|-------|--------|-------|
| `grep -c mode_b_sticky_fallback` in container `cardEvidenceAttribution.js` | **1** | **CONFIRMED** |
| AI await fix in `workUnderstanding.js` | Comment at **717**; ``)).map(mapAiMessageRow)`` at **726** | **CONFIRMED** |

---

## 6. Health verification

### Containers / volumes

| Check | Result | Label |
|-------|--------|-------|
| tracker-server running + healthy | Yes (`Up … (healthy)`) | **CONFIRMED** |
| postgres running + healthy | Yes (`Up 3 weeks (healthy)`), same container ID | **CONFIRMED** |
| PG volume attached | `mac-activity-tracker-pg-data` → `/var/lib/postgresql/data` | **CONFIRMED** |
| App data volume on server | `mac-activity-tracker-data` → `/data` | **CONFIRMED** |
| `.env` bind | Host `.env` → `/app/.env` (ro) | **CONFIRMED** |

### HTTP

| Endpoint | HTTP | Body highlights | Label |
|----------|------|-----------------|-------|
| `/api/health` | **200** | `ok: true`, Postgres ok, `schema_version: 100`, device `5c893388-…` | **CONFIRMED** |
| `/api/tracking/health` | **200** | `status: running`, `extension_connected: true`, Mac + Chrome last events present | **CONFIRMED** |

### Connectivity

| Client | Evidence | Label |
|--------|----------|-------|
| Chrome extension | `extension_connected: true`, fresh `last_chrome_event_at` | **CONFIRMED** |
| Mac agent | `last_mac_event_at` present; health `current_app_name` populated (Cursor at recheck) | **CONFIRMED** |

Brief API unavailability during recreate (~seconds) is expected; health returned **healthy** on first post-deploy poll (~19 s after start).

---

## 7. Data integrity during deployment

| Metric | Before | After | Interpretation |
|--------|-------:|------:|----------------|
| `events` count | 32869 | 32870 | +1 (live ingest continued) |
| `app_sessions` count | 2516 | 2516 | Unchanged |
| Duplicate event id groups | 0 | 0 | **No new duplicates** |
| Events in last 1h | — | 141 | Recent history present |
| App sessions in last 1h | — | 13 | Recent history present |
| `MAX(events.timestamp)` | — | 2026-11-30T07:22:19.643Z | Present |

**CONFIRMED:** Historical rows retained; no duplicate-id regression introduced by deploy.

---

## 8. Rollback

**Not executed** — all health and alignment checks passed.

Rollback remains available if needed later:

```bash
docker tag mac-activity-tracker-server:2026-11-20-phase1 mac-activity-tracker-server:local
# or: docker compose up -d --no-deps --force-recreate tracker-server
# after ensuring :local points at 5740045441de…
```

Keep Postgres and external volumes untouched.

---

## 9. Failed / unverified checks

| Check | Status |
|-------|--------|
| Backup verification | Passed |
| Rollback tag preservation | Passed |
| Postgres ID stability | Passed |
| Health endpoints | Passed |
| Five-file checksum alignment | Passed |
| sticky-fallback / await presence | Passed |
| Duplicate events | Passed (still 0) |
| Exact downtime duration to the second for every client | **NOT VERIFIED** beyond deploy window ~07:22:18–07:22:44Z and healthy within ~19 s of new container start |
| Host `device-credentials.json` vs live device id sync | **Not changed** (still out of scope; known drift from Phase 1 stabilisation report) |
| Old ActivityTracker process | **Left running** per instructions |

---

## 10. Summary

Phase 1 server alignment completed successfully:

1. Fresh verified PG backup (~28 MB, 41 tables).  
2. Old image tagged `mac-activity-tracker-server:2026-11-20-phase1`.  
3. `tracker-server` rebuilt from desktop source and recreated with `--no-deps`.  
4. Postgres container and external volumes unchanged.  
5. Desktop and running `/app` now match for all five previously differing files; sticky-fallback and AI await fixes are live on `:8787`.

**Next phases (not started):** capture (titles / Cursor hooks / ChatGPT live) and classification policy fixes.
