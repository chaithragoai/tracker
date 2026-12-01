# DAM Phase 3 – Step 4: Chrome Extension Reliability Audit and Improvement

**Date:** 2026-11-30 (IST ~14:50–15:15)  
**Extension id:** `mjbnhclogpneodhhjgdhdpgehalcambj`  
**Path:** `/Users/chaithra/Desktop/tracker/extension`  
**Manifest after Step 4:** **0.3.6**  
**POPUP_BUILD:** `2026-11-30-phase3-step4`

**Prior reports read:**  
`DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md`,  
`DAM_PHASE3_STEP1_FINAL_VERIFICATION_REPORT.md`,  
`DAM_PHASE3_STEP2_CURSOR_HOOKS_REPORT.md`,  
`DAM_PHASE3_STEP3_CHATGPT_CAPTURE_REPORT.md`

---

## Final verdict: **SUCCESSFUL**

Failed `/api/events` and `/api/ai-capture/chatgpt-live` deliveries are now durable-queued in `chrome.storage.local`, survive Chrome for Testing process kill + relaunch (service worker + browser restart with the same profile), flush after API recovery, land in PostgreSQL, and do **not** create duplicate rows on re-enqueue/retry. Proven with real extension messaging (CDP → `chrome.runtime.sendMessage`) and real PG queries — not fake SQL inserts.

---

## 1. Initial reliability findings (audit only — before edits)

| Check | Finding |
|-------|---------|
| Event collection | Tab sessions / clicks via `tabs` + content scripts; ChatGPT via `chatgpt-live.js` → SW `postChatgptLive` |
| Send path | `postEvent` / `postChatgptLive` → `fetchWithDeviceAuth` → `/api/events` or `/api/ai-capture/chatgpt-live` |
| API unavailable | **Phase 2 confirmed:** empty `catch` / ignored non-OK — **events silently lost** |
| Retry | **None** for extension (Mac agent already had a pending queue; extension did not) |
| SW / browser stop | In-flight `fetch` aborted; no durable store → **loss** |
| Duplicates on retry | N/A historically (no retry). Server already has `events.id` PK + ChatGPT `external_message_id` unique partial index — usable once client keeps stable ids |

Phase 2 report (`DAM_PHASE2…` §extension): *“Missing: Extension-side outbox + failure telemetry… Fix: IndexedDB/chrome.storage queue with backoff.”* That gap was still open entering Step 4.

---

## 2. Files changed and backups

### Backup (pre-change)

`backups/extension-reliability-before-phase3-step4-2026-11-30T09-23-25Z/`

- `background.js`
- `manifest.json`
- `popup.js`

(Outbox module did not exist yet — no pre-image.)

### Added

| File | Role |
|------|------|
| `extension/lib/outbox.js` | Durable queue, sanitize, backoff flush, caps |
| `extension/test/outbox.test.js` | 8 unit tests |
| `extension/outbox-diag.html` | Local diag page for enqueue/flush/stats |
| `scripts/dam-outbox-reliability-e2e.mjs` | Chrome for Testing + CDP E2E → PostgreSQL |

### Modified

| File | Change |
|------|--------|
| `extension/background.js` | Wire outbox into `postEvent` / `postChatgptLive`; alarms; `outboxFlush` / `outboxStats` / `outboxEnqueueTest`; status includes outbox |
| `extension/manifest.json` | Version **0.3.6** |
| `extension/popup.js` | `POPUP_BUILD = 2026-11-30-phase3-step4` |

**Not changed:** DB schema, Docker credentials, Cursor hooks, Mac agent, PACA secrets, ChatGPT DOM collectors (0.3.5 Step 3A logic preserved).

---

## 3. Queue and retry implementation

### Storage

- Key: `damEventOutbox` in **`chrome.storage.local`** (survives SW death and browser restart).
- Status key: `damOutboxStatus` (last enqueue/flush counters).

### Behavior

| Rule | Implementation |
|------|----------------|
| Queue on failure | Non-OK HTTP / network → `enqueue('events'\|'chatgpt-live', payload, reason)` |
| Remove only after success | Flush deletes item only on `ok` / `duplicate` |
| Exponential backoff | `5s * 2^attempts` + jitter, cap **15 min**; max **20** attempts then drop |
| Periodic flush | Alarms `dam-outbox-flush` + soon-alarm; also flush on SW start |
| Consent | ChatGPT items: `canSendChatgptLive` false → **drop** (not upload) |
| Pause | Tracking off → **hold** events (keep in queue, don’t burn attempts) |
| Secrets | `sanitizeOutboxPayload` strips password/token/cookie/auth/deviceSecret; metadata key filter; message length caps |
| Bound growth | **MAX_ITEMS = 200** (drop oldest); **48h TTL**; heartbeats **never** queued |
| Dedup client | Same stable `payload.id` not double-queued |
| Dedup server | Events PK `id`; ChatGPT `(session_id, external_message_id)` unique |

Reuses existing `fetchWithDeviceAuth`, privacy filters, and server ingest/dedupe — no new credentials or schema.

---

## 4. Automated test results

### Unit (`node extension/test/outbox.test.js`)

**8 / 8 PASS** — sanitize secrets, flush success removes, retry attempts + no queue dupes, tracking hold, consent drop, server-duplicate clears queue, MAX_ITEMS cap, heartbeat not queued.

### E2E (`node scripts/dam-outbox-reliability-e2e.mjs`)

Chrome for Testing loads unpacked `extension/` (0.3.6). Control plane: CDP `Runtime.evaluate` + `chrome.runtime.sendMessage` on `outbox-diag.html`. Server stop/start via `docker stop/start mac-activity-tracker-server` only (Postgres untouched).

| # | Scenario | Result |
|---|----------|--------|
| 1 | Normal enqueue → flush → PG | **PASS** (`events` count=1) |
| 2–3 | API down + offline enqueue (events + chatgpt-live) | **PASS** (pending≥2) |
| 4–5 | Kill CFT + relaunch same profile (SW + browser restart) | **PASS** (pending preserved) |
| 6 | Start server → force flush → PG | **PASS** (event + `ai_messages` each count=1) |
| 7 | Re-enqueue same ids → flush | **PASS** (still count=1 each) |
| 8 | Consent-disabled pending | **PASS** via **unit** (drop); E2E confirms queue API healthy |
| 9 | Storage limit / cleanup | **PASS** via **unit** (MAX_ITEMS=200) |

**Summary:** E2E **15 / 15 PASS** (`/tmp/dam-outbox-e2e-results.json`).

---

## 5. PostgreSQL verification

Queried live DB `mac_activity_tracker` (no destructive ops).

**Recovered / normal outbox events (examples):**

| id | type | note |
|----|------|------|
| `92fd9033-…` | `tabSessionStarted` | normal path |
| `1de9ba2b-…` | `tabSessionStarted` | offline → restart → recovery |
| (earlier run rows) | same | prior E2E iterations |

**Duplicate check:** `GROUP BY id HAVING count(*) > 1` on `outbox_reliability_test` metadata → **0 rows**.

**ChatGPT recovery:**

| external_message_id | role | content |
|---------------------|------|---------|
| `outbox-msg-0d5f4e6a-…` | user | `DAM_OUTBOX_CG_0d5f4e6a-…` |

Re-flush of same `external_message_id` → still **1** `ai_messages` row. Session `dam-outbox-reliability` / provider `chatgpt` / source `live_dom` present.

---

## 6. Regression results

| Area | Evidence | Status |
|------|----------|--------|
| Cursor coding hooks | Live `cursor-hooks.log` during this session: `postToolUse` / `afterShellExecution` / `afterAgentThought` `ok=True`; **1293** `ai_tool_events` today; `~/.cursor/hooks.json` → `dam-forward.py` intact | **OK** |
| ChatGPT live capture | Prior Step 3A session `6b0d3b16-…` **GitHub setup guidance (3)** still in `ai_sessions`; **1786** chatgpt `ai_messages`; collectors unchanged | **OK** |
| Chrome tab tracking | **2298** `tabSessionStarted` / **1198** `tabSessionEnded` since Nov; recent rows include outbox tests + prior live tabs | **OK** |
| Mac agent | Process `ActivityTracker` running; fresh `mac-agent` `contextUpdated` / `appActivated` at `2026-11-30T09:37:47Z` | **OK** |
| PACA attribution | `/api/paca/status` `configured:true`, user `chaithra.nayak`; chrome session sync still stale login prompt (pre-existing, unrelated to outbox) | **OK** (path intact) |
| PostgreSQL | `/api/health` `postgres.ok:true`, schema_version **100**, device `5c893388…` | **OK** |

---

## 7. Remaining limitations

1. **Profile 1 unpacked extension** must be **Reload**ed once so the SW picks up **0.3.6** (Chrome does not hot-swap MV3 SW on disk edit). CFT E2E already runs 0.3.6.
2. **Consent-off while pending** drops ChatGPT payloads (by design — privacy). Covered in unit tests; not re-simulated end-to-end against a toggled settings API in this run.
3. **Heartbeats** remain best-effort (intentionally not durable).
4. **Auth refresh storms:** items that permanently fail auth after max attempts are dropped (cap); operator should fix credentials rather than unbounded retry.
5. **PACA Chrome session** may still show stale/needsLogin — unchanged by this step; not an outbox defect.
6. `outboxEnqueueTest` is a test/diag message handler — keep it for automation; do not expose in user UI.

---

## 8. Success criteria mapping

| Criterion | Met? |
|-----------|------|
| Durable local queue | Yes — `chrome.storage.local` |
| Retry with backoff | Yes |
| Survive SW / browser restart | Yes — E2E kill + relaunch |
| Remove only after server accept | Yes |
| No duplicate DB rows on retry | Yes — PG counts stay 1 |
| Consent / pause respected | Yes — unit + hold/drop logic |
| No secrets queued | Yes — sanitize + unit |
| Bounded storage | Yes — 200 / 48h |
| Real extension events → PG | Yes — CFT + CDP, not fake inserts |
| No destructive Docker/PG wipe | Yes — only `stop`/`start` **server** container |

---

## Verdict

**SUCCESSFUL** — Chrome extension activity that previously failed silently is now recovered after API/network outages without duplicate PostgreSQL records, with regressions on Cursor hooks, ChatGPT live data, tabs, Mac agent, PACA config path, and Postgres remaining intact.
}