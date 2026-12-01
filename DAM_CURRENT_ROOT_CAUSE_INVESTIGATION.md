# DAM – Complete Activity Tracking Root Cause Investigation

**Investigation date:** 2026-11-30 (IST)  
**Mode:** READ-ONLY — no code, config, database, credential, tracking-setting, or service changes; no event replay/delete  
**Live stack inspected:** Docker `mac-activity-tracker-server` (`127.0.0.1:8787`), Postgres `mac_activity_tracker`, Mac agent(s), Chrome extension health, local `events.jsonl`  
**Employee / device (from `/api/health`):** employee `72ae977e-…`, device `5c893388-…`

---

## Executive verdict

| Question | Answer | Label |
|----------|--------|-------|
| Is DAM capturing activity at all right now? | **Yes.** Mac + Chrome events are landing in Postgres; `/api/tracking/health` shows fresh Mac and Chrome timestamps. | **CONFIRMED** |
| Are Cursor / ChatGPT **AI evidence** streams current? | **No.** Consents are on, but last Cursor AI session is **2026-10-23** and last ChatGPT live session is **2026-11-11**. No `ai_messages` / `ai_tool_events` in the last 14–21 days. | **CONFIRMED** |
| Why is ~all classified time Planning? | **Primarily Teams-in-Chrome → `meeting` → phase `planning`**, after the Nov-19 tab-evidence fix made weekly/card-wise use the same tabs as attribution. Development signals that could override this (Cursor window titles, recent file-edit hooks) are **missing**. | **CONFIRMED** |
| Why are Development / Testing / Documentation near zero? | Live week **2026-11-23–29**: Development/Testing/Documentation = **0 seconds** in day categories. Cursor `window_title` is **empty for 654/654 Cursor rows**; Cursor hooks have not recorded edits since late October. | **CONFIRMED** |
| Why do Saturday / Sunday appear? | Weekly UI is **always Mon–Sun**. Recent Sat/Sun columns are **0 measured minutes** (not fabricated work). One historical Sunday (**2026-10-25**) had ~8 minutes of real short sessions (mostly idle `loginwindow`). | **CONFIRMED** |
| Is PACA card sticky assignment working? | Sticky **IP-16** is active since **2026-11-23T11:08Z**; week attribution goes mostly to IP-16 (and some ACS-42). Chrome Paca **session sync is stale** (needs login). | **CONFIRMED** (assignment) / **CONFIRMED** (stale Chrome session) |

**Most important root cause for the manager-visible phase skew:**  
Classification is doing what the code says on the evidence it actually has: long engaged **Microsoft Teams** tab sessions map to **Planning**, while **Development** cannot win because Cursor titles are blank and Cursor/ChatGPT AI tool evidence is stale. This is not “missing capture of Chrome/Cursor frontmost apps” for the current week — it is **mis-phase from available evidence + missing development signals**.

---

## 1. Overall application health

| Component | Status | Evidence | Label |
|-----------|--------|----------|-------|
| Tracker API `:8787` | Healthy | `GET /api/health` → `ok: true`, Postgres `schema_version: 100` | **CONFIRMED** |
| Postgres | Healthy | Container up; 41 app tables present | **CONFIRMED** |
| Mac agent (LaunchAgent) | Running | `com.macactivitytracker.agent` → `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet` (PID 4546) | **CONFIRMED** |
| Extra/old ActivityTracker process | Also running | `/Users/chaithra/Desktop/MacActivityTracker/src/ActivityTracker` (PID 1236, since Oct 14) | **CONFIRMED** |
| Mac → server ingest | Working today | `/api/tracking/health`: `last_mac_event_at` within seconds; `current_app_name: Cursor` | **CONFIRMED** |
| Chrome extension | Connected | `extension_connected: true`; fresh `last_chrome_event_at` | **CONFIRMED** |
| Local event log | Writing | `~/Library/Application Support/MacActivityTracker/events.jsonl` (~5.8 MB), `agent-state.json` status `running` | **CONFIRMED** |
| AI consents | Enabled | Local `settings.json`: `cursorCaptureConsent`, `chatgptLiveCaptureConsent`, `aiConsent` all `true`; `pauseAiCapture: false` | **CONFIRMED** |
| AI ingest freshness | Stale | No AI rows in last 14 days; see §3 | **CONFIRMED** |
| PACA API (server key) | Connected | `/api/paca/status` `connected: true`; status poll OK | **CONFIRMED** |
| PACA Chrome session | Broken/stale | `needsLogin: true`, `stale: true`, last success **2026-11-25** | **CONFIRMED** |
| Docker image vs desktop tree | Partially behind | `workClassification.js` checksum matches; `workUnderstanding.js` and `cardEvidenceAttribution.js` **differ** from desktop copies | **CONFIRMED** |
| Container timezone | UTC | `date` / Node `Intl` → `UTC`. `weekBoundsLocal` builds “local” days in **container TZ**, not `Asia/Kolkata` | **CONFIRMED** |

### Dual agent note

LaunchAgent points at the project `MacActivityAgent`, which is running. An older `ActivityTracker` binary from `Desktop/MacActivityTracker` is **also** alive. Health shows Mac events flowing; risk of duplicate/conflicting writers is **PARTIALLY CONFIRMED** (two processes observed; no definitive double-count proof in this pass).

---

## 2. Is actual activity being captured?

### 2.1 App sessions (Mac)

Last 14 days (Asia/Kolkata day buckets) show continuous weekday `app_sessions` (examples):

| Local day (IST) | Sessions | Gross hours | Idle-flagged hours |
|-----------------|----------|-------------|--------------------|
| 2026-11-23 Mon | 91 | 4.19 | 3.24 |
| 2026-11-24 Tue | 51 | 3.26 | 2.81 |
| 2026-11-26 Thu | 111 | 4.62 | 3.23 |
| 2026-11-27 Fri | 62 | 2.46 | 1.87 |
| 2026-11-30 Mon | 11 | 2.24 | 2.17 |

Non-idle frontmost apps (14d): **Chrome ~2.78 h**, **loginwindow ~2.07 h**, **Cursor ~0.69 h**, Finder/DBeaver small.

**CONFIRMED:** Capture of frontmost app switches and idle is working and uploading.

### 2.2 Chrome tabs

Week of 2026-11-23+ tab domain totals (hours are tab-session durations, not exclusive focus):

| Domain | Hours | Avg engagement_score |
|--------|-------|----------------------|
| `teams.cloud.microsoft` | 26.80 | **1.298** |
| `127.0.0.1` (tracker UI) | 26.74 | 0.651 |
| `chatgpt.com` | 4.61 | **0.000** |
| `people.zoho.in` | 4.48 | 0.446 |
| `paca.goai.solutions` | 3.63 | 0.216 |
| `github.com` | 0.92 | 0.389 |

**CONFIRMED:** Chrome extension is writing `tab_sessions`. Teams dominates engaged browser evidence.

### 2.3 Idle

Agent stderr shows frequent `[IDLE] started/ended`. Postgres `was_idle` on app sessions is set; weekly report uses exclusive active − idle (`measuredActiveIntervals` in `weeklyTimeReport.js`).

**CONFIRMED:** Idle detection exists and is applied in reports. High idle share on Cursor/Chrome days means **gross app session hours ≫ measured active hours**.

### 2.4 Local backlog vs upload

Earlier Nov-18 report found Mac→PG broken. **Today that regression is not present** (`last_mac_event_at` live). Local `events.jsonl` continues to append.

**CONFIRMED (today):** Local capture and upload are both active.  
**CONFIRMED (historical):** The Nov-11–18 upload stall documented in `ACTIVITY_TRACKING_ROOT_CAUSE_REPORT.md` was a real prior outage.

---

## 3. Cursor and ChatGPT capture — what is actually used

### 3.1 Permissions / consents vs implementation

| Permission / consent | User state | Used by implementation? | Label |
|----------------------|------------|-------------------------|-------|
| Accessibility | Often granted by users for “tracking” | **Not used** by mac-agent (no `AXUIElement` / trust APIs). Frontmost app uses `NSWorkspace`, not Accessibility. | **CONFIRMED** |
| Screen Recording (window titles) | Claimed enabled | Only implied path: `CGWindowList` + `kCGWindowName` (`WindowTitleSampler.swift`). No ScreenCaptureKit. **Titles still never land** in live DB/JSONL. | **CONFIRMED gap** |
| `cursorCaptureConsent` | `true` | Required for Cursor hook ingest (`/api/ai-capture/cursor-hook`) — separate from Mac agent | **CONFIRMED** |
| `chatgptLiveCaptureConsent` | `true` | Gates **server** `/api/ai-capture/chatgpt-live`, but the **current Chrome extension never calls that API** (zero matches under `extension/`) | **CONFIRMED** |

**Do not equate “permission granted” with “signal present.”** Titles, Cursor hooks, and ChatGPT live messages are separate pipelines from frontmost-app capture.

**ChatGPT live wiring gap (CONFIRMED from code + extension tree):** Server ingest exists (`src/http.js` ~698–718, `src/services/chatgptLive.js`). Historical DB still has `chatgpt_live` sessions (last **2026-11-11**), so an older client or manual path once wrote them. The **checked-in extension** only sends generic tab/URL/title/`pageOperation` via `POST /api/events` — it does **not** post conversation DOM to `chatgpt-live`. UI copy that implies “open chatgpt.com with the Tracker extension” overstates what the extension implements today.

### 3.2 What the Mac agent captures from Cursor

From live data + source:

- **Captured:** app name `Cursor`, bundle `com.todesktop.230313mzl4w4u92`, session start/end, idle overlap.  
- **Not captured in practice:** `window_title`, `project_hint`.

Evidence:

- Postgres: **654/654** Cursor `app_sessions` have empty `window_title` and empty `project_hint`.  
- Local `events.jsonl` sample: `sessionStarted` metadata is `{}`; last 2000 events → **0** window titles.  
- Code intends titles: `AgentController.swift` ~179–181; `WindowTitleSampler.swift` notes Screen Recording may be required.

**CONFIRMED:** Cursor is visible as an app. **CONFIRMED:** File/path context from the Cursor window title is **not** available to the classifier.

Without titles, `parseIdeContext` / `hasCodeFile` / `hasTestFile` / `hasDocFile` in `workUnderstanding.js` **cannot** mark Development / Testing / Documentation from the IDE alone.

### 3.3 What Chrome captures from ChatGPT

- Tab rows for `chatgpt.com` with titles (e.g. “GitHub setup guidance”) — **CONFIRMED** (`extension/background.js` tab sessions; all `http(s)` hosts, no ChatGPT-specific adapter).  
- Generic page ops (click / submit heuristics) via `content.js` — **CONFIRMED**; search text is length-only, not content.  
- Live DOM AI messages (`ai_sessions.channel = chatgpt_live`): **70 sessions** historically, last **2026-11-11** — **CONFIRMED stale**.  
- **Current extension does not call** `/api/ai-capture/chatgpt-live` — **CONFIRMED** (repo `extension/` has no references). New message-level ChatGPT evidence cannot resume until the client is wired (or another ingest path is used).  
- Tracking health can show current Chrome tab on ChatGPT while Mac frontmost is Cursor — **CONFIRMED** (tabs ≠ AI message ingest).  
- On upload failure, Chrome `postEvent` drops the event (empty `catch`) — **CONFIRMED**; no durable Chrome outbox.

### 3.4 Cursor hooks (file edit / shell / tools)

| Signal | DB count | Last seen |
|--------|----------|-----------|
| `ai_sessions` channel `cursor` | 3 | max **2026-10-23** |
| `ai_tool_events` `file_edit` | 126 | days **2026-10-22 / 10-23 only** |
| Tool names historically | Write, Shell, Grep, Read, … | none in last 21 days |

**CONFIRMED:** Cursor coding tools **were** ingested in late October (enough that Development *could* have been detected then). **CONFIRMED:** For the weeks the manager is likely reviewing now, **Cursor hook evidence is absent**, so Development override paths that depend on `file_edit` / Write **cannot fire**.

### 3.5 Can coding vs planning be distinguished?

| Distinguisher | In code? | Live availability now |
|---------------|----------|------------------------|
| `file_edit` / Write / StrReplace → Development (weight 7–8) | Yes (`workClassification.js` 140–208, 344–355, 514–524) | **No recent events** |
| Code file in window title → coding | Yes (`workUnderstanding.js` 151–172, 253–255) | **Titles empty** |
| Cursor AI session alone | +1 Development (weak) | **No recent Cursor AI sessions** |
| Read/Grep tools | → Research (weak) | Stale |
| ChatGPT / Teams tabs | Research / Meeting | **Present** |

**CONFIRMED:** Distinction is implemented, but the strong Development channels are **dark** in current data.

---

## 4. Classification — why Planning receives most time

### 4.1 Live report numbers (authoritative)

`GET /api/paca/weekly-report?weekStart=2026-11-24` resolved to week **2026-11-23 → 2026-11-29**:

| Day | Measured active (min) | Planning | Development | Testing | Docs | Research | Uncertain |
|-----|----------------------:|---------:|------------:|--------:|-----:|---------:|----------:|
| Mon 23 | 129.6 | 47.9 | **0** | **0** | **0** | 0 | 72.8 |
| Tue 24 | 112.6 | 72.3 | **0** | **0** | **0** | 0 | 40.3 |
| Wed 25 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Thu 26 | 202.4 | **131.4** | **0** | **0** | **0** | 15.2 | 55.9 |
| Fri 27 | 117.2 | **111.1** | **0** | **0** | **0** | 0 | 6.1 |
| Sat 28 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Sun 29 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Allocation categories for the week: Planning **21760 s**, Research **910 s**, Development/Testing/Documentation **0**.

Prior week **2026-11-16–22** same pattern: Planning-only on days with activity; Dev/Test/Docs **0**.

Persisted `work_classifications` (2026-11-19 sample reasons): **`Primary kind: Meetings or communication`** → phase Planning — **CONFIRMED**.

### 4.2 Exact decision flow (reports)

```
app_sessions − idle_periods     weeklyTimeReport.js measuredActiveIntervals
        ↓
sticky / status slice           + cardEvidenceAttribution.resolveSliceCardAttribution
        ↓
classifySegment                 weeklyTimeReport.js:367–392
  → queryAiEvidenceForWindow
  → loadTabEvidenceForWindow    (fix from PHASE_REPORTING_AND_PACA_FIX_REPORT.md — present)
  → classifyWorkKind            workUnderstanding.js:210+
        ↓
mapPhaseToCategory(phase)       weeklyTimeReport.js:151–154
        ↓
day/card Planning|Development|…
```

### 4.3 Rules that produce Planning

**Path A — Meetings (dominant now):**

1. Engaged tab on `teams.cloud.microsoft` / `teams.microsoft.com` (`MEETING_DOMAINS`, `workUnderstanding.js` ~81–82, 324–326) → score `meeting` +5.  
2. Or comm app name match (`COMM_APP_RE`, line 62).  
3. `categoryToPhase('meeting')` → **`planning`** (`workClassification.js` 36–38).

**Path B — AI keyword override (when AI messages exist in-window / 2h sticky lookback):**

- `PHASE_PATTERNS` Planning regex weight **5** (`workClassification.js` 81–85):  
  `plan(ning)?|architecture|design (doc|approach)|roadmap|spec(ification)?|requirements|break … down|approach (for|to)|strategy`
- If `bestPhaseScore >= 5` and no strong file-edit lock, AI phase may replace `research` or `development` (`workUnderstanding.js` 525–528).
- Lookback **prefers** messages that already match phase keywords (`workUnderstanding.js` 626–678) — amplifies plan/requirements language when ChatGPT live was active.

**Path C — ChatGPT tab without AI messages:**

- AI assist domain → `research` +3 (and +2 coding if Cursor also open) (`workUnderstanding.js` 288–294).  
- Titles of AI chats are **intentionally ignored** for kind keywords (same lines) — blocks false “Testing” from prompt text, but also blocks useful coding words in titles.

### 4.4 Why Development / Testing / Documentation lose

| Phase | Needed signals | Why missing now | Label |
|-------|----------------|-----------------|-------|
| Development | Code window title; `file_edit`/Write; strong AI “implement/fix/…” without Planning override | Titles empty; hooks stale; Cursor alone is weak (+1) | **CONFIRMED** |
| Testing | Test file title; shell/test tools; test keywords; testing score must beat development by ≥5 when edits exist | No test titles; no recent test tool events; Teams≠testing | **CONFIRMED** |
| Documentation | Doc file title; docs domains; docs keywords | Almost no doc-app time; docs domains scarce | **CONFIRMED** |
| Research | ChatGPT/GitHub/research sites | Present in small amounts (e.g. Thu 26 ~15 min) | **CONFIRMED** |

**Bias summary (CONFIRMED):** Classifier is biased toward **browser meeting evidence** and (when available) **planning vocabulary in AI text**. It is **not** biased toward Cursor file editing today because that evidence channel is dark.

---

## 5. Saturday and Sunday

### 5.1 What the UI shows

Weekly mode always emits seven days Monday–Sunday (`weekBoundsLocal`, `weeklyTimeReport.js` 77–96; UI daily grid in `public/app.js`).  
**CONFIRMED:** Sat/Sun columns appear by design even when empty.

### 5.2 Current weeks

For **2026-11-21/22** and **2026-11-28/29**: `measuredActiveSeconds = 0` for all categories.  
**CONFIRMED:** Recent weekends are **empty day shells**, not invented multi-hour workdays.

### 5.3 Historical genuine weekend row

Only Asia/Kolkata weekend `app_sessions` found in DB scan: **2026-10-25 Sunday** (5 rows, ~0.13 h gross):

| UTC time | App | Seconds | Idle |
|----------|-----|--------:|------|
| 06:26 | Google Chrome | ~6 | 0 |
| 06:26 | WhatsApp | ~46 | 0 |
| 06:27 | Finder | ~2 | 0 |
| 06:27 | WhatsApp | ~9 | 0 |
| 06:27 | loginwindow | ~407 | **1** |

Weekly report for week containing that Sunday showed **0.0 measured active minutes** after idle exclusion.  
**CONFIRMED:** That Sunday was **real short device activity**, mostly idle lock screen — not a classification hallucination.

### 5.4 Timezone / UTC vs Asia/Kolkata

- Timestamps stored as UTC ISO strings.  
- Server container TZ = **UTC**.  
- `parseLocalDate` + `Date(y,m,d)` therefore treat report “local” dates as **UTC midnights**, not IST (`weeklyTimeReport.js` 49+, 77–96; container Node confirms `2026-11-23` → `2026-11-23T00:00:00.000Z`).  
- For IST (UTC+5:30), early-morning IST can fall in the **previous UTC calendar day**.

**CONFIRMED:** Week bounds are **not** Asia/Kolkata-correct.  
**NOT VERIFIED for current complaint:** No app_session in the last 21 days fell on Sat/Sun in either UTC or IST, so timezone skew is a **real defect** but **not** the explanation for non-zero weekend work in the latest two weeks.

### 5.5 Delayed upload / historical replay

No evidence in this pass that delayed uploads created weekend rows for the current week. Prior Nov-18 backlog issue is separate and was about missing weekdays, not weekend fabrication.

**Label:** Weekend **visibility** = **CONFIRMED** (Mon–Sun grid). Weekend **activity content** recently = **CONFIRMED empty**. Historical Sunday scraps = **CONFIRMED genuine**.

---

## 6. Database and reporting data flow — where things go wrong

```
Mac Agent (frontmost + idle) ──┐
                               ├─→ API ingest → PostgreSQL app_sessions / idle_periods / events
Chrome extension (tabs) ───────┘              tab_sessions
Cursor hooks / ChatGPT live ─(stale)──→ ai_sessions / ai_messages / ai_tool_events
                                      ↓
                    sticky intervals (paca_attribution_*)
                                      ↓
                    classifySegment (tabs + AI + app)
                                      ↓
                    weekly / card-wise category seconds
                                      ↓
                    Dashboard (Mon–Sun grid, phase rows)
```

| Stage | Working? | Loss / distortion | Label |
|-------|----------|-------------------|-------|
| Mac frontmost upload | Yes (today) | Window titles never stored | **CONFIRMED** |
| Chrome tabs | Yes | Long background-ish Teams/tracker tab durations; exclusive focus still from apps | **CONFIRMED** |
| Cursor hooks | Stale | Development evidence missing | **CONFIRMED** |
| ChatGPT live messages | Stale since Nov 11 | Planning-keyword path inactive recently; tabs remain | **CONFIRMED** |
| Sticky attribution | Yes | IP-16 open since Nov 23; ACS-42 earlier same day | **CONFIRMED** |
| Phase classification | Runs | Maps Teams → Planning; cannot see coding files | **CONFIRMED** |
| Compare raw vs dashboard | Done | Gross Cursor time small; measured Planning tracks Teams-overlap classification, not “Cursor coding hours” | **CONFIRMED** |

### PACA card assignment

- Active sticky: **IP-16** (`paca_attribution_state`).  
- Week attributedSeconds: IP-16 ≈ **27835 s**, ACS-42 ≈ **5338 s**.  
- Chrome session sync **needs login** — card list/status from Chrome cookie path is stale; server API poll still succeeds.

**CONFIRMED:** Cards receive time; **phase inside those cards is wrong** (Planning), which is a classifier/evidence issue, not a sticky-ID miss for the open interval.

---

## 7. Previous fixes — still working or regressing?

| Report / fix | Claim | Status today | Label |
|--------------|-------|--------------|-------|
| `ACTIVITY_TRACKING_ROOT_CAUSE_REPORT.md` (Nov 18) | Mac agent not flushing to PG | **Recovered** — Mac events fresh | **CONFIRMED fixed vs that outage** |
| `PHASE_REPORTING_AND_PACA_FIX_REPORT.md` | Weekly omitted tabs → all Uncertain; add `loadTabEvidenceForWindow` | **Working** — weekly now shows Planning from Teams (same as attribution intent) | **CONFIRMED working** (and exposes Planning bias) |
| Same report | Null `window_title` | **Still true** — 100% empty on Cursor | **CONFIRMED still failing** |
| Same report | PACA Chrome session / key issues | API key path OK; **Chrome session still needs login** | **PARTIALLY CONFIRMED** |
| `ACTIVITY_TRACKER_PERMANENT_FIX_REPORT.md` / auth recovery | Device auth / agent binary | LaunchAgent binary present; dual old process remains | **PARTIALLY CONFIRMED** |
| Sticky Mode B fallback (`cardEvidenceAttribution` / Nov verification) | Weak evidence + sticky → card | Present in **running container** (`mode_b_sticky_fallback_weak_evidence`); desktop file hash still differs | **CONFIRMED in container** / **PARTIALLY CONFIRMED** desktop parity |
| Cursor/ChatGPT capture “enabled” | Consents on | Consents on but **ingest quiet for weeks** | **CONFIRMED regression/stale pipeline** |
| Development protection via file-edit outweighing planning text | Implemented in `workClassification` / `workUnderstanding` | Code present; **no recent file_edit fuel** | **CONFIRMED code alive, data dead** |

---

## 8. Root causes catalog (every identified issue)

| # | Issue | Exact root cause | Evidence | Files / lines | Label |
|---|-------|------------------|----------|---------------|-------|
| R1 | ~90% Planning | Engaged Teams tabs → `meeting` → `planning`; weekly now includes tabs | Live week categories; Nov-19 classification reasons; Teams tab rows | `workUnderstanding.js` 324–326; `workClassification.js` 36–38; `weeklyTimeReport.js` 367–392 | **CONFIRMED** |
| R2 | Development ≈ 0 | No Cursor window titles + no recent file_edit/Write hooks | 654 empty titles; tool events only Oct 22–23 | `WindowTitleSampler.swift`; `workUnderstanding.js` 253–255; `workClassification.js` 140–208 | **CONFIRMED** |
| R3 | Testing ≈ 0 | No test-file titles; no recent test tool/shell evidence; AI titles ignored | Live categories 0; tool inventory | `workUnderstanding.js` 288–290; `workClassification.js` 64–67, 176–183 | **CONFIRMED** |
| R4 | Documentation ≈ 0 | No doc-file titles / negligible docs-app evidence | App breakdown; categories 0 | `workUnderstanding.js` 265–267, 319–322 | **CONFIRMED** |
| R5 | Research some days | ChatGPT/GitHub engaged tabs → research | Thu 26 research 15.2 min; chatgpt.com tabs | `workUnderstanding.js` 288–311 | **CONFIRMED** |
| R6 | AI consents ineffective | Cursor hooks quiet since ~Oct 23; ChatGPT **live API unwired in current extension** + historical `chatgpt_live` quiet since Nov 11; consents alone cannot produce messages | `ai_sessions` max dates; `extension/` has no `chatgpt-live`; settings.json | `http.js` chatgpt-live route; `chatgptLive.js`; `extension/background.js` | **CONFIRMED** |
| R6b | Mac JSONL ≠ upload queue | Local `events.jsonl` is an **archive**, not a drainable outbox; HTTP sink keeps ≤200 in-memory retries and does not replay JSONL | Prior auth/outage reports; `EventSink.swift` comments | `mac-agent/.../EventSink.swift`; `ACTIVITY_TRACKER_REGRESSION_ANALYSIS.md` | **CONFIRMED** (code + prior reports) |
| R7 | Sat/Sun columns | Hard-coded Mon–Sun week UI/API | Week payload always 7 days | `weeklyTimeReport.js` 77–96; `public/app.js` daily grid | **CONFIRMED** |
| R8 | Historical Sunday scraps | Real short unlock/WhatsApp/Chrome + idle lock | Oct 25 `app_sessions` | DB rows cited §5.3 | **CONFIRMED** |
| R9 | “Local” week ≠ IST | Server TZ UTC; `Date(y,m,d)` local = UTC | Container `date`; `fromIso` `…T00:00:00.000Z` | `weeklyTimeReport.js` 49–96 | **CONFIRMED** |
| R10 | Chrome Paca session stale | Extension reports needs login | `/api/paca/status` | Extension session sync | **CONFIRMED** |
| R11 | Dual Mac agents | LaunchAgent agent + old ActivityTracker both running | `ps` / launchctl | LaunchAgent plist; `/Desktop/MacActivityTracker/...` | **CONFIRMED** process dual; impact **PARTIALLY CONFIRMED** |
| R12 | Idle-heavy measured time | Long idle while apps remain frontmost | Idle hours vs active in §2.1 | Agent idle + `measuredActiveIntervals` | **CONFIRMED** |
| R13 | Desktop vs running image drift | `workUnderstanding.js` / `cardEvidenceAttribution.js` checksums differ | sha256 local vs `/app` | Docker image created ~2026-11-20 | **CONFIRMED** |

---

## 9. What is *not* the root cause (based on evidence)

- **Not** “Postgres down” or “API down.”  
- **Not** “Mac agent completely dead” *today* (contrast Nov-18 outage).  
- **Not** “sticky never assigns IP-16/ACS-42” for the open intervals inspected.  
- **Not** fabricated multi-hour Saturday/Sunday work in the last two weekly payloads.  
- **Not** verified as “permissions never granted” — consents are on; title/AI pipelines still fail or are stale.

---

## 10. Prioritised permanent fix plan

> No fixes were applied in this investigation. Order is priority for after your review.

### P0 — Restore Development evidence (otherwise Planning will keep winning)

1. **Fix window title capture end-to-end**  
   - Verify Screen Recording for the **actual** `MacActivityAgent` binary path.  
   - Confirm `metadata.windowTitle` / `projectHint` in `events.jsonl` and non-null `app_sessions.window_title`.  
   - Success criterion: Cursor sessions show file/project strings; `hasCodeFile` becomes true in classification tests on live rows.

2. **Repair Cursor hooks pipeline**  
   - Confirm hooks installed against this machine’s Cursor; POSTs to `/api/ai-capture/cursor-hook` succeed with device auth.  
   - Success criterion: new `ai_tool_events` (`file_edit` / Write / Shell) appear on an active coding day.

3. **Wire or explicitly retire ChatGPT live message ingest**  
   - **Fact:** current `extension/` never POSTs `/api/ai-capture/chatgpt-live` (server route is orphaned from the client).  
   - Either implement consent-gated live capture in the extension, or remove/relabel UI that claims ChatGPT conversations are captured.  
   - Success criterion: new `chatgpt_live` messages with recent `occurred_at`, **or** product copy matches tab-only behaviour.

### P1 — Correct phase policy for meetings vs coding

4. **Stop treating all Teams time as Planning by default** when the measured exclusive focus app is Cursor/Terminal (or split meeting vs coding more strictly).  
5. **Narrow Planning AI keywords** or forbid Planning from overriding Development unless meeting-dominant; keep file-edit lock.  
6. **Revisit `meeting → planning` mapping** (`workClassification.js` 36–38) — product decision: meetings may belong in a separate “Communication” bucket.

### P2 — Timezone and weekend clarity

7. **Run report “local” calendar in `Asia/Kolkata`** (or employee TZ), not container UTC.  
8. **UI copy:** empty Sat/Sun = “no measured activity”, not implied work; optional hide-zero weekends only after product sign-off.

### P3 — Operational hygiene

9. **Remove/stop the old `MacActivityTracker/src/ActivityTracker` process**; single LaunchAgent binary only.  
10. **Re-login Paca in Chrome** and sync extension session.  
11. **Rebuild/redeploy** server image from current desktop tree so `workUnderstanding` / attribution parity is exact.  
12. Add a **health panel** for: last Cursor hook at, last ChatGPT live at, % app_sessions with non-empty window_title.

### Verification gates (do not claim fixed until)

| Gate | Test |
|------|------|
| G1 | After 1 hour coding in Cursor with titles working: Development > 0 on weekly day |
| G2 | After Cursor Write/file_edit hooks: Development increases on same sticky card |
| G3 | Teams-only block still classifies as Planning/Communication; Cursor-only coding does not |
| G4 | Week bounds: Monday 00:00 IST ↔ correct UTC instant |
| G5 | Sat/Sun show 0 when machine unused; non-zero only with real sessions |

---

## 11. Answers to the six manager-facing problems

1. **Sat/Sun on dashboard** — Week grid always includes them; recent ones are **zero**; one old Sunday had real brief activity. **CONFIRMED.**  
2. **~90% Planning** — Teams engaged tabs → Planning; Development evidence dark. **CONFIRMED.**  
3. **Some Research** — ChatGPT/GitHub tabs. **CONFIRMED.**  
4. **Dev/Test/Docs missing** — No titles, no recent coding/test/doc tool evidence. **CONFIRMED.**  
5. **Reality vs reports** — You may spend time developing, but DAM currently **measures little exclusive Cursor active time** and **classifies overlapping browser meeting evidence as Planning**. **CONFIRMED** for measurement+classification mechanics; **NOT VERIFIED** as a minute-by-minute diary of your intent.  
6. **Permissions enabled** — Consents true; title + AI ingest still failing/stale. **CONFIRMED.**

---

## 12. Investigation constraints checklist

- [x] No code modifications  
- [x] No configuration / credential changes  
- [x] No DB writes/deletes/replays  
- [x] No service restarts  
- [x] Live API + Postgres + local agent artifacts inspected  
- [x] Prior reports reviewed against current behaviour  

**Next step for you:** Review this report. Approve which P0–P3 items to implement; I will not change the system until then.
