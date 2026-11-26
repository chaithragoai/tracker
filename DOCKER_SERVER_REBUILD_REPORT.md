# Docker Server Rebuild Report (Card Attribution Permanence)

**Date:** 2026-11-20  
**Goal:** Replace `docker cp` deploy with a rebuilt `mac-activity-tracker-server:local` image containing evidence-based PACA attribution.

---

## What was done

Docker compose/Dockerfile were missing from the working tree (compose labels still pointed at `/Users/chaithra/Desktop/tracker/docker-compose.yml`). Recreated for the **current** root layout (`src/`, not legacy `server/`):

| File | Role |
|------|------|
| `Dockerfile` | Node 20 image; copies `src`, `public`, `card_evidence_lexicon.json`, `/extension/lib` |
| `docker-compose.yml` | `tracker-server` + `postgres`; **external** volumes |
| `.dockerignore` | Excludes secrets, `node_modules`, mac-agent, reports |

Commands (postgres untouched):

```bash
docker compose -p tracker build tracker-server
docker compose -p tracker up -d --no-deps --force-recreate tracker-server
```

---

## Verification — image permanently includes new code

| Check | Result |
|-------|--------|
| Old image | `sha256:b26a44d553ca…` |
| New image (running) | `sha256:d0d18239ae6a…` |
| Container replaced | Yes (`3a361d2a…` → `311951bc…`) |
| `/app/src/services/cardEvidenceAttribution.js` in running container | Present |
| `/app/card_evidence_lexicon.json` | Present |
| `/api/paca/attribution/evidence-align` | Live (`cutoffIso=2026-11-20T05:35:00.000Z`) |
| Fresh `docker run --rm` from image (no volume/cp) | `IMAGE_BAKE_OK` |

---

## Verification — data / auth preserved

| Check | Result |
|-------|--------|
| Postgres container | **Up 13 days** (not recreated) |
| Volume `mac-activity-tracker-pg-data` | External, retained |
| Volume `mac-activity-tracker-data` | External, retained |
| Events before → after | `27152` → `27156` (live growth only; no wipe) |
| Attribution intervals | Preserved (+ verify switches) |
| Open sticky intervals | Exactly **1** |
| IP-16 Oct history `0627b3c7…` | Unchanged (`clear`) |
| PACA API key | Host `.env` mounted read-only; fingerprint unchanged |
| Device / Chrome auth | Not modified |
| `paca_connected` | `true` |

---

## Verification — ACS-42 / IP-16 evidence attribution after redeploy

| Step | Result |
|------|--------|
| Sticky start | ACS-42 |
| Tracker evidence (`Mac Activity Tracker` / `:8787`) + align | **Switched → IP-16** (`evidence_switch`) |
| Schedule evidence (`Schedule Management` / `:5173`) + align | **Switched → ACS-42** (`evidence_switch`) |
| Open interval count | **1** throughout |

---

## Success

Permanent image rebuild/redeploy succeeded. New container runs baked-in card attribution code (not `docker cp`). PostgreSQL data and volumes preserved; credentials/auth unchanged; ACS-42 ↔ IP-16 evidence sticky switching confirmed after deployment.
