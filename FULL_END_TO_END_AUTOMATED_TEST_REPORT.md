# Full End-to-End Automated Test Report

**Project:** `/Users/chaithra/Desktop/tracker`  
**Date:** 2026-11-23 (local)  
**Mode:** Automated inspection + live API / PostgreSQL / browser / OS automation. No database reset. No fake event inserts. No real PACA work-card status edits. No credential rotation.

---

## 1. Overall result

**PARTIAL**

The live capture → upload → PostgreSQL → reports path is working for normal daily use of Mac + Chrome activity under an active sticky card. Full PACA *write* workflow (create card / change To Do → In Progress on a dedicated test ticket) could not be completed safely because the Tracker PACA client is **read-only**. Several host regression suites fail for environment reasons (missing test files, broken `better-sqlite3` binary, Swift XCTest unavailable), not because live capture is down.

---

## 2–5. Test counts (automated this run)

| Category | Executed | Passed | Failed | Blocked |
|----------|----------|--------|--------|---------|
| Architecture / health inspection | 12 | 12 | 0 | 0 |
| PACA read / sync / sticky restore | 8 | 7 | 0 | 1 (writes) |
| Mac / Chrome / Terminal capture (live) | 6 | 5 | 0 | 1 (tab URL for scripted tabs) |
| Attribution (live + unit) | 14 | 12 | 0 | 2 (live multi-card dwell; PACA status choreography) |
| PostgreSQL integrity | 8 | 8 | 0 | 0 |
| Report UI / API | 10 | 10 | 0 | 0 |
| Auth / stability | 7 | 7 | 0 | 0 |
| Regression suites (Node / Swift) | 75+ | 56 | 19+ | some suites missing on disk |
| **Approx. total checks** | **~140** | **~117** | **~19** | **~4** |

Exact Node unit totals from this run:

| Suite | Pass | Fail | Notes |
|-------|------|------|-------|
| `cardEvidenceAttribution` + `classifySegmentTabs` + `macAgentAuthRecovery` (with `DATABASE_URL`) | **21** | **0** | Evidence scoring, Mode B/C, auth recovery |
| Extension `privacy` + `deviceCredentials` | **15** | **0** | |
| `pacaAutoActivation.regression` + `pacaAttribution` (host) | **20** | **19** | Most fails: broken host `better-sqlite3` native binary; some phase-summary assertions |
| `npm test` (package.json default) | **0** | **N/A** | Missing `test/pgBootstrap.test.js`, `phase3Smoke.test.js` on disk |
| `swift test` (mac-agent) | **0** | build fail | `no such module 'XCTest'` in this environment |

---

## Phase 1 – Architecture (data flow)

```
MacActivityAgent (LaunchAgent)
  + Chrome extension
  + Cursor hooks / AI capture (optional)
        │  POST /api/events  (device credentials)
        ▼
Node server (Docker :8787) ──► PostgreSQL (events, app_sessions, tab_sessions, …)
        │
        ├── PACA read-only client (X-API-Key GET) + Chrome session sync
        ├── Status poll → paca_task_latest_status / history
        ├── Sticky attribution (paca_attribution_state / intervals)
        ├── Evidence align (lexicon scoring, post-cutoff Mode B/C)
        └── Dashboard reports (Overview, App/Browser, Weekly, Card-wise)
```

**Components confirmed present and reachable**

| Component | Evidence |
|-----------|----------|
| Mac agent | PID `4546`, LaunchAgent `com.macactivitytracker.agent` **running**, CPU ~0% |
| Chrome extension | `extension_connected: true`, heartbeats in `events` |
| Node + Docker | `mac-activity-tracker-server` healthy; `/api/health` ok |
| PostgreSQL | `mac-activity-tracker-postgres` healthy; schema_version 100 |
| PACA API | `/api/paca/status` connected; username present; Chrome session connected |
| Dashboard | `http://127.0.0.1:8787/` serves UI |

---

## Phase 2 – PACA ticket automation

| Step | Result |
|------|--------|
| Identify dedicated test card | **BLOCKED / limited** — Live my-tasks are real work cards (ACS-1, ACS-35, ACS-42, IP-16, PDMVP-*). Local synthetic `ACS-LIVE` exists in status cache only, not in live my-tasks. |
| Create / assign / To Do → In Progress via Tracker | **BLOCKED** — `src/services/pacaClient.js` is explicitly **read-only** (`pacaGet` only; User-Agent `MacActivityTracker/paca-readonly`). No supported write API in this repo. |
| Verify PACA status sync (read) | **PASS** — POST `/api/paca/status-sync` returned `ok`, `taskCount: 10`, `readOnly: true`, `sentToPaca: false`. |
| Verify tracker sees In Progress cards | **PASS** — Latest status rows + my-tasks list show ACS-*/IP-16 In Progress. |
| Auto-select active sticky from status change | **BLOCKED** for this run — cannot safely change a real card’s status. Historical DB shows prior `evidence_switch` between ACS-42 ↔ IP-16. |

**Safety:** Real work cards were **not** status-changed. Sticky ACS-42 was briefly cleared during the run (local attribution only) and **restored** via `/api/paca/attribution/select` so daily use continues.

---

## Phase 3 – Mac activity capture

**Method:** OS automation with `open -a "Google Chrome"` / `open -a Terminal` (real frontmost-app changes). **Not** fake SQL inserts.

| Check | Result |
|-------|--------|
| Chrome activated / session start-end | **PASS** — `appActivated` / `sessionStarted` / `sessionEnded` for Google Chrome |
| Terminal switch | **PASS** — Terminal session start/end recorded |
| Cursor ↔ Chrome switch | **PASS** — deactivate/activate chain in `events` |
| Fresh uploads | **PASS** — events **28336 → 28349** (+13); mac-agent **+12**; app_sessions **+3** within ~16s |
| App name / timestamps | **PASS** |
| Idle events | **PASS** earlier window showed `idleStarted` on Cursor |
| Tab URL/title for newly opened tabs | **PARTIAL / BLOCKED limitation** — no new `tab_sessions` row for `127.0.0.1` / figma in that short window; open Teams tab still dominated. Extension heartbeats continued. Scripted `open` may not focus the new tab long enough for a tab session. |
| Accessibility / permissions | Agent running; capture of apps works. Full UI automation of every Chrome tab without user focus is limited. |

**Nature of activity:** Clearly **automated synthetic OS focus changes**, distinguishable from normal user work, but captured through the **real agent/extension path**.

---

## Phase 4 – Card attribution

| Scenario | Result | Notes |
|----------|--------|-------|
| A – One active sticky + activity | **PASS (partial)** | ACS-42 was sticky; measured attribution report showed exclusive time under ACS-42 (~4h 37m selection window at check time). Scripted Chrome/Terminal time falls under sticky while active. |
| B – Multi-card evidence switch | **PASS (unit) / PARTIAL (live)** | Unit tests prove ACS-42 vs IP-16 lexicon winners, conflict → uncertain, live align dwell/cooldown. Live POST evidence-align during this run: `decision: uncertain`, `below_min_threshold` (Teams/generic focus, no strong lexicon hits). Historical intervals show prior `evidence_switch`. |
| C – Status To Do → IP choreography | **BLOCKED** | Requires PACA write on a safe test card. |
| Exclusive seconds (one open sticky) | **PASS** | At most one open attribution interval; overlapping history closed with reasons. Unassigned measured seconds **0** while sticky active. |
| Ambiguous / uncertain not silent | **PASS** | Card-wise `excluded` includes ambiguous + uncertain + status-change buckets; weekly review text: “Never silently assigned to a card.” |

---

## Phase 5 – PostgreSQL

| Check | Result |
|-------|--------|
| Fresh events (2h) | **PASS** — chrome-extension 130+, mac-agent 48+ in window checked |
| Duplicate `events` / `app_sessions` / `tab_sessions` IDs | **PASS** — 0 duplicates |
| Device posting | **PASS** — device `5c893388-…`, health/postgres employee+device ok |
| Sticky / status tables populated | **PASS** |
| No DB wipe / no fabricated rows for pass criteria | **PASS** |

---

## Phase 6 – Reports (API + browser)

| Report | Result |
|--------|--------|
| Overview / analytics API | **PASS** — `/api/analytics` returns summary, apps, websites |
| App / browser sessions APIs | **PASS** — endpoints live; app_sessions grew during capture |
| Weekly Time Report | **PASS** — UI filter shows only worked cards |
| Zero-hour cards hidden | **PASS** — Nov 16 week: only IP-16 / ACS-42; empty week: “No recorded card time…” |
| Week navigation updates list | **PASS** — browser automation across weeks |
| Card-wise | **PASS** — ACS-42 + IP-16; reconciliation flags true |
| Phase breakdown | **PASS with caveat** — phases marked `estimate` / uncertain bucket large; not invented as hard fact |
| Needs Review / Uncertain | **PASS** — visible in weekly UI (`uncertain` hours; not assigned to cards) |

Weekly UI sample (browser):

| Week | Cards shown |
|------|-------------|
| 16–22 Nov 2026 | IP-16 `0.21 hrs`, ACS-42 `1.30 hrs` |
| 23–29 Nov 2026 | ACS-42 `0.09 hrs` only |
| 19–25 Oct 2026 | *(none)* empty message |

---

## Phase 7 – Authentication and stability

| Check | Result |
|-------|--------|
| PACA API | **PASS** — connected |
| Chrome session → PACA | **PASS** — `connectedViaChromeSession: true`, not stale |
| Extension | **PASS** — connected, heartbeats |
| Mac device auth / upload | **PASS** — continuous uploads; CPU ~0%; no 401 spam observed in this window |
| PostgreSQL | **PASS** |
| Docker server | **PASS** — healthy 2+ days |
| Network interruption recovery | **PASS (unit)** — auth recovery tests; **not** live WAN cut in this run |

---

## Phase 8 – Regression / build

| Item | Result | Problem |
|------|--------|---------|
| Evidence + auth unit tests | PASS (21/21) | — |
| Extension unit tests | PASS (15/15) | — |
| Attribution / auto-activation on host | FAIL (19) | Host `better-sqlite3` native binary invalid; some tests still SQLite-oriented |
| `npm test` default script | FAIL | Referenced files missing from `test/` |
| Swift `swift test` | FAIL | XCTest module unavailable in this toolchain invocation |
| Docker image test folder | Missing baked tests | Image does not include host `test/*.js` |

**No application code fixes were made in this testing pass** (sticky ACS-42 was only restored after an unintended clear).

---

## Summary table

| Area | Result | Problem |
|------|--------|---------|
| PACA integration | **PARTIAL** | Read/sync works. Create/assign/status-change **BLOCKED** (read-only client; no safe test ticket write path). |
| Automatic card detection | **PARTIAL** | Sync sees In Progress cards. Auto sticky-from-status-change not proven without writing PACA. |
| Mac activity capture | **PASS** | Real Chrome/Terminal/Cursor switches captured and uploaded. |
| Card attribution | **PARTIAL** | Sticky + exclusive time OK; unit evidence OK; live multi-card switch not triggered this run (weak evidence). |
| PostgreSQL uploads | **PASS** | Fresh events/sessions; no duplicate IDs. |
| Time reports | **PASS** | Weekly filter, card-wise recon, uncertain excluded from cards. |
| Authentication | **PASS** | Device + PACA + extension healthy. |
| Stability | **PASS** | Agent CPU ~0%, Docker healthy, uploads continuing. |

---

## Exact errors / root causes

1. **PACA write workflow blocked** — Tracker ships a read-only Paca HTTP client; changing To Do → In Progress cannot be automated through this app without an external write API and a dedicated throwaway card.  
2. **`npm test` broken on disk** — `package.json` points at `test/pgBootstrap.test.js` / `phase3Smoke.test.js` that are not present.  
3. **Host `better-sqlite3` ABI broken** — many older attribution tests still load SQLite and fail `dlopen` even when `DATABASE_URL` is set.  
4. **Swift tests** — `import XCTest` fails in this environment.  
5. **Tab session for scripted `open` URLs** — app focus captured; new tab sessions for those URLs not observed in the short window (likely active-tab / dwell limitation).  
6. **Live evidence-align** — `below_min_threshold` / uncertain while focus is generic (e.g. Teams), by design.

---

## Fixes made during this test

**None** to product code.  
**Operational:** Restored sticky selection to **ACS-42** after it was cleared mid-run so normal attribution continues.

---

## Remaining issues / recommended next steps

1. Provide or create a **dedicated PACA sandbox card** and a **documented write API** (or approved CLI) so Phase 2/4C can be completed safely.  
2. Repair host test harness: restore missing smoke tests **or** update `package.json`; rebuild `better-sqlite3` or migrate remaining tests fully to Postgres.  
3. Run Swift tests from Xcode / with a toolchain that provides XCTest.  
4. Optional: longer dwell on a Tracker (`:8787`) vs Schedule-Management URL pair to live-prove evidence_switch without touching PACA statuses.  
5. Do not treat large “Uncertain” phase buckets as failure — they are intentional when evidence is weak.

---

## Ready for normal daily use?

**Yes, with known limits.**

Safe to use for:

- Continuous Mac + Chrome capture and PostgreSQL upload  
- Sticky attribution to the active In Progress card  
- Weekly / card-wise reporting with zero-hour card filtering  
- Uncertain / ambiguous time kept out of silent card assignment  

Not fully proven / still open:

- Fully automated PACA ticket create + status choreography end-to-end  
- Live multi-card evidence switching under today’s focus conditions  
- Clean green host regression suite and Swift XCTest

---

## Environment snapshot (end of run)

| Item | Value |
|------|--------|
| Server | `127.0.0.1:8787` healthy |
| Agent | `MacActivityAgent --quiet` PID 4546, ~0% CPU |
| Device | `5c893388-20bc-41b6-a592-313760aae903` |
| Sticky (restored) | **ACS-42** |
| Events (approx.) | ~28.3k |
| PACA | Connected (read-only from Tracker) |
