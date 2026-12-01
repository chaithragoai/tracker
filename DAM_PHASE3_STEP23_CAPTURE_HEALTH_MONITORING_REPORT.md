# DAM Phase 3 – Step 23: Capture Health Monitoring and Visibility

**Date:** 2026-12-01  
**Mode:** Inspect → implement observability → test → live verification  

**Prior:** Steps 20–21 IST reporting; Step 22 confirmed Nov 30 morning Cursor gap was **Chrome/loginwindow frontmost** + **hooks not installed until ~13:36 IST**, not a silent pipeline drop.

---

## Final verdict: **SUCCESSFUL**

A **Capture Health** monitor is live (`GET /api/capture/health` + Overview dashboard panel). It distinguishes **agent online vs quiet**, **hooks installed vs delivering**, **extension connected vs stale**, and **server/PG ingestion**, with **Asia/Kolkata** timestamps. Live evidence does **not** mark components Healthy merely because a config file exists. Agents were not killed; capture/idle/classification/PACA untouched.

---

## 1. Root cause addressed

Step 22 showed operators could not see early that:

1. Mac agent was fine while Cursor simply was not frontmost.  
2. Cursor hooks were missing until mid-afternoon.

Step 23 makes those situations **visible** as explicit statuses (`no_activity_observed`, `not_installed`, `stale`, `disconnected`, `healthy`, `unknown`) instead of implying “tracking is broken” whenever Cursor is quiet.

---

## 2. Backup

`backups/capture-health-before-phase3-step23-2026-12-01T05-17-22Z/`  
(Contains pre-change `http.js`, `app.js`, `index.html`, `styles.css`.)

---

## 3. Files changed

| File | Change |
|------|--------|
| `src/services/captureHealth.js` | **Added** — classifiers + `getCaptureHealth` |
| `src/http.js` | `GET /api/capture/health` |
| `public/index.html` | Capture Health card on Overview |
| `public/app.js` | Render/load health; refresh wiring |
| `public/styles.css` | Health panel styles |
| `docker-compose.yml` | Read-only host mounts for hooks.json / hooks dir / cursor-hooks.log + env paths |
| `test/captureHealth.test.js` | **Added** — 24 unit tests |

---

## 4. Health signals and sources

| Component | Signals | Sources |
|-----------|---------|---------|
| **Mac Agent** | running (from fresh check-in), device id, last check-in, last app-focus, ages, status | `devices.last_check_in_at`, `devices`/`tracker_status` last Mac event |
| **Cursor Hooks** | hooks.json exists, config parseable, forwarder present, last success / failure, never produced | Host `~/.cursor/hooks.json` (Docker: `/host-cursor/…`), forwarder path or `~/.cursor/hooks/dam-forward.py`, `cursor-hooks.log`, plus PG `ai_tool_events` max for success |
| **Chrome Extension** | last seen, last Chrome event, pending outbox, last upload error | `tracker_status.extension_last_seen_at`, device Chrome timestamps; **outbox count not reported by heartbeat** → shown as “not reported” |
| **Server & PG** | reachable, PG connected, last ingest, report TZ | Process self + `getPostgresHealth()` + `MAX(events.timestamp)` |

**Status rules (summary):**

- **Healthy** requires live evidence (recent check-in + recent focus; recent hook success; recent extension heartbeat; PG ok + recent ingest).  
- **No activity observed** = component online/installed but quiet (not a failure).  
- **Stale** = check-in or extension seen recently but outside “fresh” window; or connected with pending outbox.  
- **Disconnected** / **Not installed** = offline check-in, missing hooks, broken config, recent hook delivery failure, or extension gone.  
- **Unknown** = missing check-in history, or host hooks paths unreadable (e.g. container without mounts).

Timestamps displayed as **`YYYY-MM-DD HH:mm:ss IST`** via `Asia/Kolkata`.

---

## 5. Automated tests

`node --test test/captureHealth.test.js` → **24/24 pass**, including:

- Agent online / offline / stale check-in / quiet ≠ disconnected  
- Hooks missing / installed-no-events / success / recent failure  
- No false Healthy from config alone  
- Chrome connected / stale / disconnected / pending outbox  
- PostgreSQL unavailable  
- Missing data → unknown/disconnected  
- IST timestamp formatting  

---

## 6. Live verification (Docker rebuilt)

`GET /api/capture/health` (2026-12-01 ~10:51 IST):

| Component | Live status | Evidence |
|-----------|-------------|----------|
| Mac Agent | **no_activity_observed** | Check-in ~12s old; last focus ~17m old; `running: true` |
| Cursor Hooks | **healthy** | Config + forwarder present; last success ~10:51 IST |
| Chrome Extension | **stale** | Last seen ~10:37 IST (>3m connected window) — **not** falsely Healthy |
| Server & PG | **healthy** | PG ok schema 100; report TZ Asia/Kolkata; recent ingest |

Agents left running: MacActivityAgent **75966**, legacy ActivityTracker **1236**.

---

## 7. Dashboard UI verification

Overview **Capture Health** panel (browser, not API-only):

- Mac Agent → badge **No activity observed**  
- Cursor Hooks → **Healthy**  
- Chrome Extension → **Stale**  
- Server & PostgreSQL → **Healthy**  
- IST lines for check-in / focus / hook success / ingest  

Screenshot captured during verification (`page-2026-12-01T05-22-31-726Z.png` in Cursor screenshots).

---

## 8. Known limitations

1. **Pending outbox / last upload error** are not in the current extension heartbeat payload → UI shows “not reported” (not invented).  
2. Docker needs the Step 23 **read-only host mounts** to classify hooks install vs unknown.  
3. Forwarder path in hooks.json may point at Desktop `scripts/…`; health also accepts `~/.cursor/hooks/dam-forward.py`.  
4. “Running” for Mac agent is inferred from **fresh authenticated check-in**, not `ps` inside the container.  
5. Does not auto-install hooks or change permissions (by design).

---

## 9. Safety checklist

- [x] No activity capture logic changes  
- [x] No idle/orphan / classification / PACA changes  
- [x] No historical PG rewrite  
- [x] Agents not killed/restarted  
- [x] No macOS permission changes  
- [x] Hooks not auto-(re)installed  
- [x] No credentials / prompt bodies in API or UI  
- [x] Timestamped backup created  

---

## Honest final verdict

**SUCCESSFUL.** Capture Health is implemented, tested, and live-verified with honest statuses (including quiet agent and stale extension). It directly addresses the Step 22 visibility gap without claiming health beyond evidence.
