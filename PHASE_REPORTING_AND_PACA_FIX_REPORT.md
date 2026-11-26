# Phase Reporting and PACA Fix Report

**Date:** 2026-11-19  
**Scope:** Inconsistent ACS-42 phase totals (attribution vs weekly/card-wise); PACA `API_KEY_REVOKED` / stale Chrome session  
**Constraints honored:** No Mac-agent auth/CPU changes; no data delete/reset; no JSONL replay; no invented phases  

---

## Executive summary

**Root cause of phase zeros:** Weekly and card-wise reports classified each measured slice with `classifySegment()`, which called `classifyWorkKind` with **`tabEvidence: []`**. Attribution’s `aggregateWorkPhases()` already passes **overlapping `tab_sessions`**. With `window_title` null on Mac `app_sessions`, app-only classification correctly stays **uncertain** — so weekly/card-wise showed **Unclassified / categorySeconds = 0** while attribution could still show **Planning** (e.g. engaged Teams tabs → meeting → planning).

**Fix:** Load overlapping tabs in `classifySegment` / `loadTabEvidenceForWindow` (same evidence surface as attribution). Deployed to `mac-activity-tracker-server`.

**PACA auth:** Separate operational issue. Server `.env` still holds a **revoked** `PACA_API_KEY`. Chrome session sync is **stale**. Restoring them improves status history / card sync; it does **not** by itself explain today’s unclassified bucket (`statusChangeUncertainSeconds = 0` for 2026-11-19).

---

## 1. Why attribution showed Planning/Development while weekly/card-wise showed zero

| Path | Classifier input | Result before fix |
|------|------------------|-------------------|
| `/api/paca/attribution/:id` | `aggregateWorkPhases` → app + **overlapping tabs** + AI evidence | Planning ~16–17m, Development ~30s, rest Uncertain |
| `/api/reports/card-wise` | `classifySegment` → app + **empty tabs** + AI | Almost all **unclassified** |
| `/api/paca/weekly-report` | same `classifySegment` | **eligibleSeconds = 0**, `categorySeconds` all 0; time in `uncertainSeconds` |

`mapPhaseToCategory('uncertain')` returns `null` → weekly counts **uncertain** (not planning); card-wise maps null → **`unclassified`**.

Additional contributors (not bugs in the zeroing itself):

- Recent `app_sessions.window_title` values are **null**, so IDE file/title signals are unavailable.
- `categoryToPhase` only emits Planning/Development when confidence is medium/high (`reliable`); weak ChatGPT-only research stays Uncertain by design (no invention).

---

## 2. Exact reason measured time was uncertain / unclassified

For **2026-11-19** (post-fix verification):

- Card-wise `excluded.statusChangeUncertainSeconds = **0**`
- Weekly day `uncertainSeconds` ≈ full measured time that failed classification
- Therefore today’s zeros were **phase-classifier uncertain**, **not** PACA status-change exclusion

Classifier rule (unchanged): Chrome/Cursor **alone**, no engaged tabs / notes / AI support → **uncertain** (intentional).

Weekly **2026-11-18** still has `statusChangeUncertainSeconds ≈ 655` from `deriveStatusCoverage` (inter-poll status gaps). That bucket is separate and tied to incomplete PACA status history.

---

## 3. PACA `API_KEY_REVOKED` and stale Chrome session

### API key path
- Config: Docker `/app/.env` → `PACA_API_URL` / `PACA_API_KEY` (loaded via `src/services/pacaClient.js`).
- `/api/paca/status` returns `error: API_KEY_REVOKED`, `connected: false`.
- Server already **reloads** `.env` on status/sync (`reloadPacaCredentialsFromEnv`); a revoked key in the file cannot be healed by restart alone.

**Correct restore (API key):**
1. Obtain a valid Paca API key from Paca / admin.
2. Update `PACA_API_KEY` in the server env file used by the container (`/app/.env` or rebuild/redeploy with the new secret).
3. Hit `/api/paca/status` or trigger status sync (reload reads the file; no secret logging).
4. Confirm `connected: true` and no `API_KEY_REVOKED`.

### Chrome session path
- Extension (`syncPacaSession` / alarm) POSTs `/api/paca/session-sync` with Device auth.
- Status showed `chromeSession.stale: true`, last success ~2026-11-18T19:27Z, error previously “Log in to Paca in Chrome, then sync again.”

**Correct restore (Chrome session):**
1. In Chrome, log in to `https://paca.goai.solutions` as the tracker user.
2. Open the Tracker extension popup → **Sync Paca** (or wait for the 5‑minute alarm).
3. Confirm `/api/paca/status` → `chromeSession.connected` / fresh `lastSuccessAt`, `needsLogin: false`.

Device-auth for the extension was fixed earlier (v0.3.2); this restore is **login + sync**, not Mac-agent credentials.

---

## 4. Will restoring PACA auth make phase-wise reporting accurate?

| Effect | After valid API key + Chrome sync |
|--------|-----------------------------------|
| Live card list / status sync | Yes — reduces `API_KEY_REVOKED` / stale session |
| Future `statusChangeUncertain` gaps | Partially — denser status history reduces review-required inter-poll slices |
| **2026-11-19 unclassified / weekly zeros** | **No** — those were from missing tab evidence in `classifySegment` (fixed below) |
| Invented phases | Still none — low-evidence slices remain Uncertain |

---

## 5. Code change (minimal)

**File:** `src/services/weeklyTimeReport.js`

- Added `loadTabEvidenceForWindow(db, startMs, endMs)` — loads overlapping `tab_sessions`, clips overlap seconds, passes `engagement_score`.
- Updated `classifySegment` to pass that `tabEvidence` into `classifyWorkKind` (alongside existing AI evidence).

**Tests:** `test/classifySegmentTabs.test.js` (3 passing) — app-only stays uncertain; Teams tab → planning; overlap seconds shaped correctly.

**Deploy:** Copied file into `mac-activity-tracker-server` and restarted container.

**Not changed:** Mac agent credential recovery / CPU / stdin logic; phase rules / `categoryToPhase`; historical data; JSONL.

---

## 6. API test results (after deploy)

### ACS-42 sticky attribution — **still correct**
- `active: true`, `cardKey: ACS-42`, sticky eligible
- Attribution measured ≈ **57m**; Planning ≈ **17m**, Development ≈ **30s**, remainder Uncertain (`reliable: false` — expected while much evidence stays low-confidence)

### Card-wise `from=to=2026-11-19` — **Planning now non-zero**
| Field | Before | After |
|-------|--------|-------|
| ACS-42 `phases.planning` | **0** | **1275** |
| ACS-42 `phases.unclassified` | ~1825 (all) | **1541** |
| `phases.development` | 0 | 0 |
| Excluded status-change | 0 | 0 |
| Card attribution | ACS-42 only | ACS-42 only |

### Weekly report
| Field | Before (2026-11-19) | After |
|-------|---------------------|-------|
| `eligibleSeconds` | 0 | **1275** |
| `categorySeconds.planning` | 0 | **1275** |
| `uncertainSeconds` | ~1825 | **1541** |
| ACS-42 `dailyCategorySeconds['2026-11-19'].planning` | 0 | **1275** |

### Consistency notes
- Attribution Planning (~1025s full sticky) vs card-wise/weekly Planning (1275s on **2026-11-19 only**) differ in **scope/timeline construction** (attribution clips per app piece across the whole sticky interval; weekly/card-wise use exclusive day pieces). Both now surface **Planning > 0** for ACS-42 instead of all zeros.
- Residual **Uncertain/Unclassified** remains for low-evidence Cursor/Chrome slices (no window title, weak/no engaged tab) — **correct**, not invented.
- **2026-11-18** weekly still mostly `statusChangeUncertain` until PACA status history is healthier.

### Daily / work report
- `POST /api/work/report` `{ day: 2026-11-19 }` returns phase summary with Planning/Development estimates (tabs+apps path).
- HTML daily report endpoint still 200.

---

## 7. Remaining limitations

1. **PACA API key still revoked** in container `.env` — must be updated by operator; not fixable in app code without a valid secret.
2. **Chrome Paca session still stale** until user logs in and syncs.
3. **`app_sessions.window_title` often null** — reduces IDE-based Development classification; separate from this tab-evidence fix (Mac context capture, out of auth/CPU scope).
4. Attribution vs weekly totals will not match second-for-second (different aggregation windows); they should agree on **direction** and sticky card.
5. Historical JSONL gap (Nov 11–18 natural Mac uploads) still not in PG — unchanged; no replay performed.

---

## Verdict

| Question | Answer |
|----------|--------|
| Root cause of phase inconsistency | Weekly/card-wise omitted tab evidence in `classifySegment` |
| Fix applied | Pass overlapping tabs into classifier |
| ACS-42 still attributed | Yes |
| Reports consistent on Planning for 2026-11-19 | Yes (non-zero planning on attribution, weekly, card-wise) |
| PACA auth restored | **No** — operator must update API key + Chrome login/sync |
| Fully green E2E including PACA live sync | **Not yet** — pending credential/session restore |
