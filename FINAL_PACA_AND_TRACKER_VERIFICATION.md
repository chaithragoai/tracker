# Final PACA and Tracker Verification

**Date:** 2026-11-19T06:55Z (approx.)  
**Mode:** Read-only — no code changes, no restarts, no data reset, no JSONL replay  

**Overall:** **Not fully verified.** PACA API + Chrome session + ACS-42 sticky linkage are healthy. **Mac→PostgreSQL uploads are currently failing** with repeated device **401** / credential-refresh validation failures, so live Mac continuity and end-to-end phase freshness are blocked until Mac device credentials are repaired (out of scope for this read-only pass).

---

## Passed checks

### 1. PACA API status connected
- `/api/paca/status`: `configured: true`, **`connected: true`**, `error: null`
- No `API_KEY_REVOKED`

### 2. Chrome session connected and syncing
- `chromeSession.connected: true`, `needsLogin: false`, `stale: false`, `lastError: null`
- `lastSuccessAt` / `lastAttemptAt`: **2026-11-19T06:51:15Z**
- `taskCount: 10`

### 3. Latest PACA card list and status updates
- `/api/paca/my-tasks`: **10 tasks**, `live` path available
- Status sync: `lastRunStatus: ok`, `stale: false`, `taskCount: 10`, `lastSuccessAt: 2026-11-19T06:51:26Z`
- ACS-42 present with `status: In Progress`, `statusCategory: inprogress`, `allocatable: true`

### 4. ACS-42 In Progress and linked to activity
- Sticky state: **`active: true`**, `cardKey: ACS-42`, `statusLabel: In Progress`, `stickyEligible: true`
- Open interval since `2026-11-18T07:22:15Z` (`ended_at` null)
- Attribution measured ≈ **57m** under ACS-42 (Planning / Development / Uncertain breakdown present)
- Card-wise (2026-11-19): **ACS-42 only** card; unassigned/ambiguous excluded = 0

### 6. `app_sessions` created correctly (for period when uploads succeeded)
- Sessions present with coherent durations (e.g. Chrome ~118s, Cursor ~142s)
- Duplicate `app_sessions.id` last 24h: **0**
- Duplicate `events.id` (mac-agent) last 24h: **0**
- Last session timestamp matches last successful Mac event (`2026-11-19T06:11:17.849Z`)

### 8b. No duplicate sessions
- Passed (see above). Auth error half of check 8 failed separately.

### Partial — phase reports (directional, scoped)
For **2026-11-19** ACS-42 sticky path after the tab-evidence fix:
- Weekly + card-wise: **planning = 1275s**, development = 0, unclassified/uncertain remainder
- Attribution (full sticky window): Planning **1025s**, Development **30s**, Uncertain **2418s**
- Planning is **non-zero** on attribution / weekly / card-wise (no longer all zeros)

Differences in absolute seconds are expected from **different windows** (full sticky vs local day vs work-report day scope). See Failed/Pending for consistency gaps.

---

## Failed checks

### 5. Mac activity continues reaching PostgreSQL — **FAILED (live continuity)**
| Metric | Value |
|--------|--------|
| Last Mac event | **2026-11-19T06:11:17.849Z** |
| Mac event age at check | **~44 minutes** |
| Agent process | PID **19417** still running, logging `[RUNNING] frontmost=Cursor` |
| Chrome events | Fresh (`last_chrome_event_at` ~1 minute age, `extension_connected: true`) |

**Root cause (exact):** Mac agent Device auth is failing **right now**. Stderr shows repeated:

- `http sink status: 401`
- `check-in status: 401`
- `device-config response differs from disk — keeping disk credentials`
- `credential refresh: validation failed`

So activity is captured locally / in-process, but **HTTP upload to the server is rejected**, therefore PostgreSQL is not receiving new Mac rows. This is **device credential mismatch / failed refresh validation**, not a PACA API issue.

**Evidence detail:** On-disk `device-credentials.json` secret fingerprint **differs** from `/api/local/device-config` secret fingerprint (disk keeps one secret; device-config returns another). Refresh prefers disk, then check-in validation fails → stuck 401 loop.

### 8a. No repeated authentication errors — **FAILED (Mac device auth)**
- `/tmp/macactivitytracker-agent.err`: **221** lines matching `http sink status: 401` (cumulative in current log), ongoing through latest lines
- PACA API auth: **not** failing (connected)
- Failure domain: **Mac `Authorization: Device …`**, not PACA key

### 7. Phase-wise reports consistent across attribution / card-wise / daily / weekly — **FAILED (strict consistency)**
| Surface | Planning | Development | Notes |
|---------|----------|-------------|--------|
| Attribution ACS-42 | **1025s** | **30s** | Full sticky window; `reliable: false` |
| Card-wise 2026-11-19 | **1275s** | **0** | Day scope; unclassified 1541s |
| Weekly ACS-42 / day 19 | **1275s** | **0** | Matches card-wise for that day |
| Work/daily report 2026-11-19 | **3822s** | **20s** | Different aggregation (all-day work understanding, not sticky-only) |

**Root causes of inconsistency (not invented phases):**
1. **Different scopes** — sticky-lifetime vs calendar day vs work-report “identified work” day.
2. **Development** appears on attribution (~30s) but **0** on weekly/card-wise for today (segment classification / exclusive timeline vs per-app pieces).
3. Live Mac stall (check 5) means phase totals are **not updating** with current frontmost activity.

Weekly/card-wise **agree with each other** on 2026-11-19 planning=1275; they do **not** fully match attribution or daily work report.

---

## Pending checks

| Item | Why pending |
|------|-------------|
| Mac upload recovery after device-cred repair | Not performed (read-only; would need credential fix / possible agent refresh) |
| Phase totals “catch up” after Mac 401s clear | Depends on restoring Device auth uploads |
| Nov 18 weekly `statusChangeUncertainSeconds ≈ 655` | Historical status-gap bucket; may shrink with continued healthy status polls but not re-litigated here |
| Long-term soak with zero Mac 401s | Needs post-fix observation window |

---

## Check matrix

| # | Check | Result |
|---|--------|--------|
| 1 | PACA API connected | **Pass** |
| 2 | Chrome session connected / syncing | **Pass** |
| 3 | Card list + status updates | **Pass** |
| 4 | ACS-42 In Progress + activity linked | **Pass** |
| 5 | Mac activity → PostgreSQL (continuous) | **Fail** |
| 6 | `app_sessions` correct (when uploaded) | **Pass** (stale since 06:11Z) |
| 7 | Phase reports consistent across APIs | **Fail** (strict) / partial directional |
| 8 | No repeated auth errors / no duplicate sessions | **Fail** (Mac 401s) / **Pass** (duplicates) |

---

## Root-cause summary

1. **PACA restore succeeded** — API key + Chrome session are healthy; cards and status sync work; ACS-42 sticky remains correct.
2. **Mac pipeline is separately broken right now** — Device secret on disk ≠ device-config secret; agent refresh validates disk and fails; uploads 401. Last PG Mac event **~06:11Z** while agent still runs.
3. **Phase APIs** are no longer “all zeros” for Planning on weekly/card-wise, but **absolute consistency across all four report surfaces is not achieved** due to scope/classifier differences and stalled Mac ingest.

---

## Recommended next action (not done in this pass)

Repair Mac **device** credentials so disk secret matches a server-valid secret (or align device-config with disk), confirm check-in **200**, confirm new `mac-agent` rows in Postgres, then re-check phase APIs. Ask before any restart or credential rewrite.

---

## Testing-framework repair pass (2026-11-23)

**Scope:** Fix automated test harness / execution only. No PACA write changes. No DB reset. No credential rotation. Running `tracker-server` container left in place (healthy).

**Overall for this pass:** Host regression tooling repaired and **green**. Docker *image rebuild* still blocked by an unrelated `better-sqlite3` native compile failure during `npm ci`; PG smoke tests were verified in Docker via volume mount against the existing image.

### Root causes (were tooling, not live-capture failures)

| Reported issue | Actual root cause | Fix |
|----------------|-------------------|-----|
| Missing `test/pgBootstrap.test.js`, `phase3Smoke.test.js` | Files lost in server→root move; `package.json` still referenced them | Restored from prior agent transcript + `pgTestHelper.js` |
| Host `better-sqlite3` ABI | `better_sqlite3.node` was Linux ELF (from Docker) on macOS | `npm rebuild better-sqlite3` → Mach-O arm64 |
| Phase-summary assertion failures | (1) `aggregateWorkPhases` is async but tests did not `await`; (2) DB tests still used sync SQLite while app requires PG `getLocalContext()`; (3) synthetic 2026-10 dates overlapped live multi-day `idle_periods` → measured=0 | Await + PG harness + shift synthetic dates to 2020-06; align domain assert with `websiteDisplayName` (`ChatGPT`) |
| Swift XCTest unavailable | Command Line Tools only; no XCTest module | Use existing `ActivityCoreTestRunner` via `npm run test:swift` |
| Docker image missing `test/*.js` | `.dockerignore` excluded `test/`; Dockerfile did not `COPY test` | Updated `.dockerignore` + Dockerfile; rebuild currently fails at `npm ci` (gyp) before COPY layers |

### Additional harness safety (credentials / sticky)

- `pgTestHelper.seedSupportCredentials()` copies live `/data` identity+credentials into a **temp** support dir before `initPostgres()` so tests never rotate live device secrets (`credentials=ok` confirmed).
- PG-backed suites run with `--test-concurrency=1`.
- Sticky save/restore added to `pacaAutoActivation.regression.test.js` (suite had been clearing sticky without restore). ACS-42 sticky re-confirmed **active** after suite.
- One-line Phase-3 async fix in `workUnderstanding.js`: `(await db…all()).map(...)` so AI lookback evidence loads under PgDatabase (prior `.all().map` ran `.map` on a Promise and was swallowed by try/catch).

### Tests executed (this pass)

| Suite | Result |
|-------|--------|
| `npm test` (pgBootstrap + phase3Smoke + extension) with `DATABASE_URL` | **22/22 pass** |
| `npm run test:attribution` | **60/60 pass** |
| `npm run test:swift` (`ActivityCoreTestRunner`) | **14/14 pass** |
| Docker one-off (existing image + mounted `test/` + `TRACKER_TEST_SUPPORT_SEED`) | **7/7 pass** (pgBootstrap + phase3Smoke) |
| `docker compose build tracker-server` | **FAIL** — `npm ci` / `better-sqlite3` node-gyp in build env (image not replaced; live server untouched) |

### Application vs environment

| Class | Status |
|-------|--------|
| Test framework / host ABI / missing files / Swift runner path | **Resolved** |
| Docker production image bake of `test/` | **Pending** — Dockerfile ready; rebuild blocked by native module compile in this build environment |
| Prior live checks (Mac 401 history, phase cross-API absolute equality, PACA writes) | **Out of scope** for this pass — not re-litigated here |
| Live Mac → PG (spot check after harness work) | `last_mac_event_at` fresh; sticky **ACS-42** active |

### Remaining blockers

1. **Docker image rebuild** — `npm ci --omit=dev` fails compiling `better-sqlite3` (node-gyp). Until a successful rebuild, in-image `COPY test` is not live; use volume-mount + `TRACKER_TEST_SUPPORT_SEED` for containerized PG tests.
2. Prior report items outside this pass (strict phase consistency across all APIs; historical Mac auth narrative) remain as previously recorded unless re-verified in a later pass.


---

## Live end-to-end tracker verification (2026-11-23)

**Window:** ~2026-11-23T06:41Z → ~06:49Z UTC (~8 minutes of scripted real app switches + sticky changes)  
**Mode:** Live observation only. No fake DB rows. No credential rotation. No agent/server restart. No PACA writes (local sticky select only for ACS-42 ↔ IP-16).  
**Artifacts:** `/tmp/tracker-live-e2e-20261123/` (health samples, attribution snapshots, weekly/card-wise JSON)

**Verdict for normal daily use:** **Yes — safe for normal daily capture → PostgreSQL → sticky attribution → reports**, with the caveats below (idle can suppress measured sticky totals; IP-16 did not appear on today’s card-wise because nearly all of its sticky window was idle-excluded).

---

### Passed checks

| # | Check | Evidence |
|---|--------|----------|
| 1 | Mac agent continuously captures | PIDs `4546` `MacActivityAgent`, `1236` ActivityTracker; stderr shows continuous `[RUNNING] frontmost=Cursor/Chrome` and idle start/end through the window |
| 2 | New Mac events upload to PostgreSQL | `mac_events_obs=55` with `timestamp >= 06:41Z`; `last_mac=2026-11-23T06:48:25.894Z`; health `mac_event_age_seconds` typically ~2–30s after switches (e.g. A1 age **5.98s**) |
| 3 | `app_sessions` / `events` created correctly | Sample chain: Chrome↔Cursor produces paired `sessionEnded`/`sessionStarted`/`appActivated` at same timestamps (e.g. `06:42:19.909Z`, `06:42:45.174Z`); open session closed on switch; **dup_events_obs=0**, **dup_sessions_24h=0** |
| 4 | ACS-42 / IP-16 detected & attributed on switch | Both cards **In Progress** on `/api/paca/my-tasks`. Local select → sticky `IP-16` at `06:44:34.325Z`; reselect → sticky `ACS-42` at `06:47:18.328Z`. Intervals: ACS-42 `57d48f95…` ended `06:44:34.325Z` reason `switch`; IP-16 `9cb660c1…` `06:44:34.325Z`→`06:47:18.328Z` reason `switch`; new ACS-42 open `ef465d64…` from `06:47:18.328Z` |
| 5 | Time not assigned to previous sticky | During IP-16 sticky, **ACS-42 measured delta = 0.0**. After return to ACS-42, **IP-16 measured delta = 0.0**. Prior card open intervals empty while the other is sticky |
| 6 | Ambiguous / unassigned not silently wrong-card | `/api/paca/attribution/unassigned`: `measuredSeconds≈235`, note *“Not silently linked to a task”*, **no `cardKey`**. Card-wise ACS-42 keeps **unclassified=145s** (not forced onto another card) |
| 8 | No repeated 401s / dups / upload gaps (obs window) | Agent err log: **0** matches for `http sink status: 401` / `check-in status: 401` (full log + last 500 lines). Gaps **>90s** among mac-agent events since `06:40Z`: **0**. Duplicate event/session ids: **0** |
| 9 | PACA status sync healthy | `/api/paca/status`: `connected: true`, Chrome session `connected: true`, `stale: false`, `needsLogin: false`. Status sync `lastRun.status: ok`, `stale: false`, `lastSuccessAt: 2026-11-23T06:47:37.021Z`, `taskCount: 10`, `readOnly: true` |

---

### Failed checks

*None that break the live capture → upload → sticky boundary path.*

---

### Partial / caveat checks

| # | Check | Result | Evidence / root cause |
|---|--------|--------|------------------------|
| 7 | Weekly + card-wise reflect latest activity | **Partial pass** | **ACS-42:** weekly `attributedSeconds≈454.7` aligns with card-wise today `totalSeconds=455` (planning 310 + unclassified 145). **IP-16:** weekly `attributedSeconds=0`; **absent** from today’s card-wise card list. **Root cause (not silent mis-attribution):** during IP-16 sticky (`06:44:34`–`06:47:18`), idle `691A8FB3…` ran `06:44:53`→`06:47:18`, so almost the entire sticky window was idle-excluded; IP-16 measured only rose **~17.5s** while ACS-42 gained **0**. Sessions for Chrome/Cursor still landed in PG; reports correctly omit near-zero attributable IP-16 time for today |

---

### Blocked checks

| Item | Why blocked |
|------|-------------|
| PACA card create / status write choreography | Client is **read-only** (`sentToPaca: false`); out of scope by design |
| Long soak (hours) with zero idle interaction | Not performed; this pass used ~8 minutes of real switches |
| Docker image rebuild with baked-in tests | Still blocked by prior `better-sqlite3` gyp failure (unrelated to live capture) |

---

### Observation timeline (UTC)

| Time | Event |
|------|--------|
| 06:41:03 | T0 baseline: sticky ACS-42, PACA connected, mac age ~22s |
| 06:41:54–06:44:15 | Phase A: real Chrome/Cursor switches under ACS-42; mac uploads refresh |
| 06:44:34 | Local sticky → **IP-16** (not a PACA write) |
| 06:44:53–06:47:18 | Open idle covers almost all IP-16 sticky window |
| 06:45:16–06:46:32+ | Real Chrome/Cursor `app_sessions` still written under IP-16 sticky |
| 06:47:18 | Local sticky → **ACS-42**; IP-16 interval closed `switch` |
| 06:47:18–06:49 | Phase C dwell under ACS-42; ACS measured rose (~58s in sampled delta) |
| 06:47:37 | Status sync success `ok` |
| 06:48:25 | Last mac event in PG at close of checks |

---

### Root-cause summary (this live pass)

1. **Capture + upload path is healthy** — agent running, events and sessions continuous, no 401 loop, no duplicate ids, no >90s gaps in the observation window.  
2. **Sticky card switching is boundary-correct** — previous card’s open interval closes; measured totals do not accrue on the previous sticky while another is selected.  
3. **Reports track measured (idle-excluded) attribution**, not raw session wall clocks — IP-16’s short sticky window was dominated by an open idle, so weekly/card-wise rightly show little/no IP-16 for today while ACS-42 today’s totals match across weekly vs card-wise (~455s).  
4. **PACA read/sync remains healthy** — Chrome session + status poll OK; no PACA writes attempted.

---

### Safe for normal daily use?

**Yes**, for day-to-day Mac/Chrome tracking under an In Progress sticky card, PostgreSQL persistence, local sticky switching, and read-only PACA sync.

**Operator notes:** Prefer ending idle (move mouse / use the Mac) when validating measured sticky minutes; otherwise idle exclusion will zero apparent card time even though sessions uploaded. Do not treat unclassified/unassigned buckets as bugs if they carry the “not silently linked” semantics above.


---

## Focused ACS-42 ↔ IP-16 attribution verification (2026-11-23)

**Window:** ~2026-11-23T07:02Z → ~07:12Z UTC (~10 minutes)  
**Goal:** Prove both cards get **genuine non-idle measured sticky time**, with hard stop on the previous card after each switch.  
**Method:** Real Chrome/Cursor focus via `open -a`, plus System Events key nudges every ~12s to stay under the agent’s **60s idle threshold**. Local sticky select only (not PACA writes). No fake DB rows, no restarts, no credential changes.  
**Artifacts:** `/tmp/tracker-attr-focus-20261123/`

### Measured sticky results (authoritative for checks 3–7)

| Phase | Sticky | Duration (approx) | ACS-42 Δ measured | IP-16 Δ measured | Idle rows in window |
|-------|--------|-------------------|-------------------|------------------|---------------------|
| P1 | ACS-42 | ~2.5 min (`07:02`–`07:05`) | **+172.5s** | **0.0s** | **0** |
| P2 | IP-16 | ~3 min (`07:05:33`–`07:08:27` dwell; interval to `07:09:16`) | **0.0s** | **+197.0s** (API end-of-dwell; full closed interval **223.0s** selection) | **0** |
| P3 | ACS-42 | ~2.5 min (`07:09:16`–`07:11:46`) | **+172.6s** | **0.0s** | **0** |
| **Run total** | | | **ACS ≈ +370s** | **IP ≈ +223s** | **0** |

**Interval evidence (PostgreSQL `paca_attribution_intervals`):**
- ACS-42 `ef465d64…` `06:47:18.328Z` → `07:05:33.630Z` closed `switch`
- IP-16 `6d8e2f91…` `07:05:33.630Z` → `07:09:16.582Z` closed `switch`
- ACS-42 `85ff963b…` `07:09:16.582Z` → OPEN

**Cross-card freeze:** During P2, ACS measured delta **0**. During P3, IP measured delta **0**. Previous open interval always empty after switch.

### PostgreSQL / upload / auth (checks 8, 10)

| Metric | Value |
|--------|--------|
| `app_sessions` since `07:02Z` | **24** contiguous Chrome/Cursor rows (no overlaps; open session on last Chrome) |
| mac-agent `events` since `07:02Z` | **96** |
| Duplicate event / session ids | **0** / **0** |
| Gaps >90s in mac events | **0** |
| `idle_periods` started in run | **0** |
| `http sink status: 401` (recent agent log) | **0** |
| Health at end | fresh `last_mac_event_at` ~`07:11:46Z`, agent still running |

### Weekly + Card-wise reports (check 9)

| Surface | ACS-42 | IP-16 |
|---------|--------|-------|
| Sticky attribution API measured (lifetime) | rose by ~370s in-run | rose by ~223s in-run (**genuine working time**) |
| Weekly `attributedSeconds` (week of 2026-11-23) | **454.7** (unchanged vs pre-run) | **0** |
| Card-wise today `totalSeconds` | **455** (only card listed) | **not listed** |
| Card-wise `excluded.uncertainSeconds` | | **3210** (multi-IP evidence-uncertain bucket) |
| Card-wise `measuredActiveSeconds` | | **~3836–3887** |

**Root cause (reports ≠ sticky measured):** Weekly / card-wise use **evidence Mode B** slice attribution. With **two In Progress cards** (ACS-42 + IP-16), weak/conflict slices are sent to **evidence-uncertain / review**, not dumped onto the active sticky. That is why IP-16 sticky measured time is real on `/api/paca/attribution/{id}` but **weekly attributedSeconds stay 0** and **card-wise omits IP-16**. Unassigned remains separate (`235s`); nothing was silently assigned to the wrong card.

### Check matrix (this focused pass)

| # | Check | Result |
|---|--------|--------|
| 1 | Agent + server kept running | **Pass** |
| 2 | Real Chrome/Cursor activity | **Pass** (24 sessions) |
| 3 | ACS-42 active sticky work | **Pass** (+172.5s then +172.6s, idle=0) |
| 4 | Switch to IP-16 + active work | **Pass** (sticky `07:05:33Z`, +197s dwell / **223s** closed interval) |
| 5 | Switch back to ACS-42 + work | **Pass** (`07:09:16Z`, +172.6s) |
| 6 | Both cards receive own measured time | **Pass on sticky attribution API** (ACS~+370s, IP~+223s). **Not pass on weekly/card-wise card totals** for IP-16 (see #9) |
| 7 | Previous card stops immediately | **Pass** (Δ previous = 0 each phase) |
| 8 | PG events + app_sessions | **Pass** |
| 9 | Weekly + card-wise show correct totals | **Fail for IP-16 card totals** (0 / absent). **Partial for ACS-42** (455s present but did not increase with this sticky run). Sticky API totals are correct; report cards use Mode B exclusion |
| 10 | Idle / dups / gaps / 401s | **Pass** (idle 0 in-run, dups 0, gaps 0, 401s 0) |

### IP-16 pass criteria (explicit)

| Criterion | Met? |
|-----------|------|
| Genuine measured working time under IP-16 sticky (non-idle) | **Yes** — **+197s** observed mid-dwell; **223s** selection window `07:05:33`–`07:09:16` with real sessions |
| Weekly / card-wise **reflect IP-16 on the card** | **No** — weekly `attributedSeconds=0`, card-wise card list has no IP-16 |

**Therefore IP-16 is Pass for sticky capture/attribution, and Not passed for report-card reflection.**

### Safe for daily use? (updated)

- **Sticky tracking + PG upload + switch boundaries:** still **yes**.  
- **Weekly / card-wise as a mirror of sticky minutes when multiple cards are In Progress:** **not reliable** — expect large **evidence-uncertain** exclusion; do not assume sticky dwell appears as that card’s weekly/card-wise total without Mode B–clear evidence.


---

## Report attribution fix — Mode B sticky fallback (2026-11-23)

### Root cause

Weekly / Card-wise call `resolveSliceCardAttribution` for each idle-excluded measured slice.

With **≥2 In Progress** cards (Mode B), weak evidence returned `decision: 'uncertain'` **even when exactly one eligible sticky covered the slice**. Reports then parked those seconds in **evidence-uncertain** instead of on the sticky card.

That is why sticky attribution API showed ACS-42 ≈+370s and IP-16 ≈+223s while weekly kept IP-16 at **0** and card-wise omitted IP-16.

### Rule implemented (safe)

In `resolveSliceCardAttribution` (Mode B, post-cutoff):

| Situation | Decision |
|-----------|----------|
| Clear evidence winner | `attribute` → that card (may differ from sticky) |
| Conflicting strong evidence | `ambiguous` → no card |
| Weak/unclear evidence **+** exactly one covering sticky | **`sticky` fallback** → covering card |
| No covering sticky | `unassigned` / `uncertain` (never invent a card) |

No schema change. No PACA writes. Sticky switching unchanged. Idle exclusion unchanged. Double-count partition preserved (exclusive measured slices).

### Code touched

- `src/services/cardEvidenceAttribution.js` — sticky fallback after weak Mode B evidence
- `src/services/weeklyTimeReport.js` / `cardWiseTimeReport.js` — optional `evidenceCutoffMs` for tests; comment clarity
- `test/stickyReportAttribution.regression.test.js` — new PG regressions
- `test/cardEvidenceAttribution.test.js` — unclear slice now expects sticky fallback
- `package.json` — `test:attribution` includes new file

### Tests

| Suite | Result |
|-------|--------|
| `test/stickyReportAttribution.regression.test.js` | **5/5 pass** |
| `test/cardEvidenceAttribution.test.js` + sticky report (combined) | **13/13 pass** |
| `npm run test:attribution` (full) | **65/65 pass** |

Covered: ACS sticky time, IP sticky time, switch + previous-card freeze, strong contrary evidence, ambiguous exclusion, idle exclusion, no duplicate seconds, weekly≈card-wise, zero-hour card hidden on card-wise.

### Live data verification (fixed builders / side HTTP)

Against current PostgreSQL for local day **2026-11-23** (host builders + ephemeral container on `:8788` with mounted fixed `src`):

| Surface | ACS-42 | IP-16 |
|---------|--------|-------|
| Weekly `attributedSeconds` (fixed) | **3811** | **242** |
| Card-wise `totalSeconds` (fixed) | **3811** | **242** |
| Card-wise lists both cards | yes | yes |
| Card-wise `excluded.uncertainSeconds` | **0** (was ~3210) | |
| Live `:8787` HTTP (old image, not restarted) | still **455** | still **0** |

IP-16 **242s** matches the focused non-idle sticky window (~223s closed interval + related measured). ACS-42 rose from **455** → **3811** as sticky-covered weak-evidence slices moved onto the card.

### Remaining limitation / deploy note

**Production `mac-activity-tracker-server` on `:8787` still serves the pre-fix image** (no restart performed — per safety rule). Fixed logic is verified via host report builders and a temporary `:8788` container with `src` bind-mount.

To serve the fix on `:8787` without a full image rebuild:

```bash
docker compose up -d --no-deps --force-recreate tracker-server \
  # after adding a bind mount for ./src:/app/src in compose, OR
docker cp src/services/cardEvidenceAttribution.js mac-activity-tracker-server:/app/src/services/ \
  && docker cp src/services/weeklyTimeReport.js mac-activity-tracker-server:/app/src/services/ \
  && docker cp src/services/cardWiseTimeReport.js mac-activity-tracker-server:/app/src/services/ \
  && docker restart mac-activity-tracker-server
```

Ask before recreating/restarting the live server.

Weekly `originalMeasured.uncertainSeconds` may still be non-zero when a slice is attributed to a card but **phase classification** is uncertain (review bucket) — those seconds remain on the card’s `attributedSeconds` / card-wise `unclassified`, not lost to evidence-uncertain.

