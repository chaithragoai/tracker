# DAM Phase 2 – Capture Root Cause Report

**Date:** 2026-11-30 (IST ~12:55–13:10)  
**Mode:** READ-ONLY investigation — no source edits, permission changes, DB mutations, credential writes, or process restarts  
**Prior context:** `DAM_CURRENT_ROOT_CAUSE_INVESTIGATION.md`, `DAM_PHASE1_RUNTIME_STABILISATION_REPORT.md`, `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md`  
**Server state at inspect:** Phase 1–aligned Docker `tracker-server` healthy; Postgres OK; `/api/health` → device `5c893388…`, employee `72ae977e…`  
**Desktop git HEAD:** `3b94079`

**Phase 2 verdict:** App-focus and ChatGPT **tab** capture are live. **Coding evidence pipelines are dark.** Full activity capture is **not** supported by the current wired stack: Cursor window/project context never lands; Cursor hooks are **not installed**; ChatGPT conversation live ingest exists on the server but has **no client** in the checked-in extension.

---

## Executive summary

| Capture path | What works today | What is missing | Label |
|--------------|------------------|-----------------|-------|
| Mac → Cursor as app | Frontmost name/bundle, session start/end, idle | `window_title`, `project_hint`, `contextUpdated` | **CONFIRMED** gap |
| Cursor Hooks → AI evidence | Server ingest + consent gate + historical Oct 22–23 rows | User/project `hooks.json`; no POSTs since 2026-10-23 | **CONFIRMED** disconnected |
| Chrome → ChatGPT tabs | URL/title tab sessions; generic clicks | Conversation DOM → `/api/ai-capture/chatgpt-live` | **CONFIRMED** unwired |
| Mac agent upload | Live `POST /api/events` with recovered device `5c893388…` | Host disk still holds stale `8bb3c75d…` | **PARTIALLY CONFIRMED** |
| Accessibility | Often assumed for “tracking” | **Unused** by mac-agent | **CONFIRMED** |

This report does **not** claim that full Cursor/ChatGPT capture is possible until the missing client wiring and OS title permission path are fixed and verified.

---

## A. Cursor capture

### A1. Why all recorded Cursor sessions have empty window titles

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** |
| **DB evidence** | `app_sessions` where `app_name ILIKE '%cursor%'`: **661 empty / 0 titled / 661 total** (was 654 earlier today; still 100% empty). Global: **0 / 2520** app sessions have any non-empty `window_title`. |
| **Local evidence** | Last 50k lines of `~/Library/Application Support/MacActivityTracker/events.jsonl`: **0** `contextUpdated`; Cursor `sessionStarted` samples have `"metadata": {}`. |
| **Agent stderr** | `/tmp/macactivitytracker-agent.err` shows `[RUNNING] frontmost=Cursor bundle=com.todesktop.230313mzl4w4u92` with **zero** `title=` substrings in the whole log (`grep -c title=` → **0**). |

**Implementation (intended path):**

1. On frontmost change and every 20s, sample title via `CGWindowListCopyWindowInfo` / `kCGWindowName` — `WindowTitleSampler.swift` **L7–L61**, interesting bundles include Cursor `com.todesktop.230313mzl4w4u92` (**L11–L20**).
2. Attach only if non-empty — `AgentController.attachWindowContext` **L177–L184**; early return if title nil/empty.
3. Periodic emit requires a new non-empty title — `sampleWindowContext` **L158–L175** (`guard let title, title != lastWindowTitle`).
4. Server applies context on `contextUpdated` / session upsert — `src/services/events.js` `applyAppContext` **L246–L275**, `upsertOpenAppSession` **L322–L346**.

**Technical root cause:** Title sampling returns **nil** in practice. Empty `kCGWindowName` is the documented macOS behavior when the process lacks **Screen Recording** entitlement to read other apps’ window names via `CGWindowList`. The agent never uses Accessibility (`AXUIElement`) for titles. Because `attachWindowContext` and `sampleWindowContext` refuse empty titles, **no** `contextUpdated` events are emitted and session rows stay title-less.

**TCC.db:** **NOT VERIFIED** (authorization denied reading system/user TCC databases). Inference rests on code comments (**WindowTitleSampler.swift L7**, **AgentController.swift L108**) + universal empty titles + absent `title=` in live stderr — not on a direct TCC row dump.

**Missing functionality:** Reliable Cursor (and IDE) window title / project hint population in `app_sessions`.

**Permanent fix (recommended, not implemented):**

1. Grant **Screen Recording** to the LaunchAgent binary `MacActivityAgent` (System Settings → Privacy & Security), then restart the agent so `CGWindowList` can see names.
2. Add an explicit runtime health signal when interesting apps are frontmost but title is nil for N samples (stderr + optional `/api` diagnostic) so “permission claimed but titles empty” is visible.
3. Do **not** treat Accessibility alone as sufficient — current code does not call it.

**How to test:**

1. With Cursor focused on a known file/workspace, confirm agent stderr contains `title=…`.
2. Confirm a `contextUpdated` event in `events.jsonl` with `metadata.windowTitle` / `projectHint`.
3. Query: `SELECT window_title, project_hint FROM app_sessions WHERE app_name='Cursor' ORDER BY started_at DESC LIMIT 5;` → non-empty.
4. Negative: revoke Screen Recording → titles empty again within one sampling period.

---

### A2. Can the current Mac agent obtain useful Cursor window / project information?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** — **not in live operation**; **PARTIALLY CONFIRMED** — code *would* derive `projectHint` from titles if titles existed |
| **Code** | `WindowTitleSampler.projectHint(from:)` **L82–L99** parses `file — workspace — Cursor` patterns; `AgentController` **L179–L181** stores `projectHint`. |
| **Live** | No titles → no hints. Agent status line never shows title. |

**Missing:** End-to-end title permission + verification. Project hint extraction itself is implemented.

---

### A3. Are file edits captured?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** historically; **CONFIRMED** absent now |
| **Path** | Cursor Hooks `afterFileEdit` / `afterTabFileEdit` → `POST /api/ai-capture/cursor-hook` → `ingestCursorHook` (`cursorHooks.js` **L18–L34**, **L81–L83**, **L472+**) → `ai_tool_events.event_type = 'file_edit'`. |
| **DB** | `file_edit` count **126**; **max `occurred_at` = 2026-10-23T09:27:22Z**. No rows after that day. |
| **Mac agent** | Does **not** observe editor buffers; only frontmost app + optional window title. |

**Root cause of staleness:** Hooks pipeline disconnected (see A6), not a Postgres write bug.

---

### A4. Are terminal / shell activities captured?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** same pattern as file edits |
| **Hook path** | `afterShellExecution` → stored as `ai_tool_events.event_type = 'shell'` (`cursorHooks.js` CAPTURED set **L27**, mapping ~shell branch). |
| **DB** | `shell` **138** rows; last **2026-10-23T09:27:40Z**. |
| **Mac path** | Terminal/iTerm/Warp are “interesting” for **window titles only** (`WindowTitleSampler.swift` **L15–L25**). App-focus sessions for Terminal exist (9 historical) but titles empty like everything else. |

Shell **commands** are not captured by the Mac agent; only by Cursor hooks when installed.

---

### A5. Are Cursor tool events reaching the API / PostgreSQL?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** — not currently; historical store proves the API once worked |
| **API** | `src/http.js` **L645–L672** `POST /api/ai-capture/cursor-hook` (device auth → `ingestCursorHook` → check-in source `cursor-hooks`). |
| **DB tables** | `ai_sessions` channel `cursor`: **3** sessions, max start **2026-10-23**. `ai_tool_events`: **1422** total across types; all on **2026-10-22 / 10-23**. `ai_messages` for cursor: **42**, max **2026-10-23**. `ai_hook_dedupe`: **1464** rows, max **2026-10-23T09:27:45Z**. |
| **Consent** | Host settings: `cursorCaptureConsent: true`, `pauseAiCapture: false` — gate would **allow** ingest if POSTs arrived (`aiCapture.js` **L33–L63**). |

**Missing functionality:** Any live client POSTing hooks to the aligned server.

---

### A6. Why previous Cursor coding evidence became stale / missing integration

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** |

**Cursor IDE hooks configuration (live logs):**

From  
`~/Library/Application Support/Cursor/logs/…/cursor.hooks.workspaceId-974c9510b412d8115313f96f6e3e6551.log` (through **2026-11-30**):

- `No user hooks configuration found`
- `No project hooks configuration found` / `Failed to parse project hooks configuration`
- `No enterprise hooks` / `No active team hooks found for OS`

**Filesystem:**

- `~/.cursor/hooks.json` — **absent**
- `~/.cursor/hooks/` — **absent**
- No `hooks.json` under `/Users/chaithra/Desktop/tracker` or the Cursor project mirror for this repo
- Repo has **server** ingest (`src/services/cursorHooks.js`) but **no** installable forwarder script / checked-in hooks config under `scripts/` (grep: no matches)

**Root cause:** Cursor Hooks were once delivering events (Oct 22–23 evidence in PG + dedupe). They are **no longer configured** at user, project, team, or enterprise scope. Consent and server routes are ready; the **integration is disconnected at the Cursor IDE side**.

**Permanent fix:**

1. Install a Cursor user or project `hooks.json` that forwards documented hook payloads to `http://127.0.0.1:8787/api/ai-capture/cursor-hook` with `Authorization: Device <id> <secret>` (from `/api/local/device-config`, not the stale host file alone).
2. Cover at least: `afterFileEdit`, `afterTabFileEdit`, `afterShellExecution`, `postToolUse`, `afterAgentResponse`, `sessionStart`/`sessionEnd`.
3. Add a install/verify script in-repo and a dashboard/health check for “last cursor hook age”.

**How to test:** Trigger a file edit in Cursor → expect HTTP 200 → new `ai_tool_events` row with today's `occurred_at` and matching `ai_hook_dedupe`.

---

## B. ChatGPT capture

### B1. Current Chrome extension permissions

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** |
| **File** | `extension/manifest.json` **L1–L29** |

| Permission | Present? | Role |
|------------|----------|------|
| `tabs`, `storage`, `alarms`, `downloads`, `webNavigation` | Yes | Tab sessions, sync, downloads |
| Host `http://127.0.0.1:8787/*`, `localhost:8787`, `https://paca.goai.solutions/*` | Yes | Tracker + Paca |
| Content scripts `http://*/*`, `https://*/*` | Yes | Generic DOM ops on all sites including chatgpt.com |
| Optional `<all_urls>` | Yes | Optional broaden |
| ChatGPT-specific host or `scripting` / debugger | No | No dedicated conversation scraper permission model |

---

### B2. Content-script implementation

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** |
| **File** | `extension/content.js` **L1–L150** |

Captures only **semantic UI ops**: click / submit / change / search-enter heuristics. Explicitly avoids password fields and **does not send search query text** (length only) — **L17–L31**, **L99–L105**.  
Messages go as `pageOperation` to the service worker — **L138–L148**.  
**No** ChatGPT conversation DOM selectors, **no** message role/content extraction, **no** call to chatgpt-live.

Background (`extension/background.js` **L311–L331**) maps `pageOperation` → `POST /api/events` with types `click` / `operation` / `formSubmit` / `search`.

---

### B3. Is conversation data captured? Live vs tab metadata

| Signal | Live? | Evidence | Label |
|--------|-------|----------|-------|
| Tab URL/title for chatgpt.com | **Yes** | `tab_sessions`: **538** ChatGPT URLs; latest open/recent **2026-11-30T06:53:22Z** title “GitHub setup guidance (1)” | **CONFIRMED** |
| Tracking health current tab | **Yes** | `/api/tracking/health` showed ChatGPT URL/title while Mac frontmost was Cursor | **CONFIRMED** |
| `ai_sessions` / `ai_messages` chatgpt_live | **Stale** | 70 sessions, max start **2026-11-11T07:29:05Z**; 1771 messages, max **2026-11-11T07:43:10Z**; metadata `{"historical":false,"live":true}` | **CONFIRMED** |
| Current extension → chatgpt-live | **No** | `grep` under `extension/`: only generic `pageOperation`; **zero** `chatgpt-live` / `chatgptLive` references | **CONFIRMED** |

**Conclusion:** Live ChatGPT **conversation** capture is **implemented on the server** (`chatgptLive.js`, `http.js` **L698–L718**) but **not wired in the current extension**. Only tab metadata (+ generic clicks) is collected now. Historical Nov-11 live rows prove a **prior client or manual path** once worked; that client is **not** in today's checked-in extension tree.

**Stale comment:** `aiCapture.js` **L4** still says “Live ChatGPT capture is not implemented yet” — misleading relative to server code; accurate relative to the **extension client**.

---

### B4. Server endpoint exists but unused?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** (unused by current extension; historically used) |
| **Endpoint** | `POST /api/ai-capture/chatgpt-live` — `http.js` **L698–L718** |
| **Ingest** | `ingestChatgptLive` — consent via `canAcceptAiEvidence(..., CHATGPT_LIVE)` **chatgptLive.js L86–L90**; dedupe by `external_message_id` or content hash **L128–L146**; failures return `ingest_failed` **L174–L182** |

---

### B5. Consent settings respected?

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** on server; **N/A** for missing client |
| **Host settings** | `chatgptLiveCaptureConsent: true`, `aiConsent: true`, `pauseAiCapture: false` |
| **Gate** | `aiCapture.js` **L20–L25**, **L56–L62** — without consent API returns `consent_disabled` / 403 (`http.js` **L716**) |

Consent is **not** the reason live ChatGPT is dark today; missing client POSTs are.

---

### B6. Are capture failures logged?

| Field | Value |
|-------|-------|
| **Status** | **PARTIALLY CONFIRMED** |

- **Extension `postEvent`:** empty `catch` — `background.js` **L443–L445** (`/* offline */`) — **no** durable retry, **no** user-visible log for failed `/api/events`.
- **Server chatgpt-live:** returns structured `{ accepted:false, reason, detail }` on ingest failure — **chatgptLive.js L174–L182**; no separate audit log table verified.
- **Mac agent:** stderr `http sink error` / status codes — `EventSink.swift` **L294–L323**.

**Missing:** Extension-side outbox + failure telemetry for both `/api/events` and (when wired) chatgpt-live.

**Permanent fix:** Add a ChatGPT content script (or isolated world script) that extracts conversation id, title, role, redacted text → `POST /api/ai-capture/chatgpt-live` with device auth; respect consent via settings fetch; log/retry failures. Keep tab sessions as timing only.

**How to test:** Open chatgpt.com, send a message → new `ai_messages` row within seconds; disable `chatgptLiveCaptureConsent` → 403 and no new rows; kill server briefly → extension records/retries instead of silent drop.

---

## C. Mac agent capture

### C1. Frontmost application detection

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** working |
| **Code** | `WorkspaceMonitor.swift` — `NSWorkspace.didActivateApplicationNotification` **L31–L37**, deactivate re-read **L39–L46**, 2s poll fallback **L73–L78**, `frontmostApplication` **L93–L96**. |
| **Live** | `/api/tracking/health` `current_app_name: Cursor`; agent stderr alternates Cursor / Chrome; open Cursor `app_sessions` row present. |

Does **not** use Accessibility.

---

### C2. Window-title capture

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** implemented, **CONFIRMED** ineffective live |
| See | Section A1. Also attaches on frontmost (`AgentController.swift` **L46–L54**) when title non-nil. |

---

### C3. Accessibility API usage and limitations

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** unused |
| **Evidence** | No `AXUIElement` / `AXIsProcessTrusted` in mac-agent Sources (prior + this pass). Idle uses `CGEventSource.secondsSinceLastEventType` — `IdleMonitor.swift` **L5**, **L40–L45**. Titles use `CGWindowList` only. |

**Limitation:** Granting Accessibility alone **cannot** fix empty titles with the current binary.

---

### C4. Session creation and closing

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** working for app focus |
| **Flow** | Frontmost change → `SessionManager.noteFrontmost` → `sessionStarted` / `sessionEnded` → multiplex JSONL + HTTP → `events.js` upsert/close. |
| **DB** | Cursor **661** sessions; Chrome **919**; idle events live (`idleStarted` max today). Server closes other open app sessions on new frontmost (`events.js` `closeOtherOpenAppSessions` **L299–L319**). |

---

### C5. Idle detection

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** working |
| **Code** | `IdleMonitor` threshold **60s**, check **5s** — **L15–L17**, **L48–L56**. |
| **Live** | Frequent `[IDLE] started/ended` in agent stderr; PG `idleStarted` count **1129**, max **2026-11-30T07:22:14Z**. |

---

### C6. Upload retries and authentication

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** implemented; credential **disk drift** remains |

| Mechanism | Location | Behavior |
|-----------|----------|----------|
| HTTP POST `/api/events` | `EventSink.swift` `HTTPEventSink` **L231–L329** | 5s timeout |
| Network fail | **L294–L299** | Enqueue pending (cap **200**, drop oldest **L265–L270**); flush every **15s** |
| Auth 401/403 | **L306–L321** | `refreshAfterAuthFailure` once; retry once; **no** enqueue on failed refresh (anti-storm) |
| Credential refresh | **L79–L136** | Disk reload → else `GET /api/local/device-config` → validate check-in → persist |
| Check-in | `DeviceCheckInClient` **L372–L423** | Every 60s |

**Live identity:**

| Source | device_id |
|--------|-----------|
| `/api/health` / `/api/local/device-config` | `5c893388-20bc-41b6-a592-313760aae903` (check-in **2026-11-30** live) |
| Host `device-credentials.json` | `8bb3c75d-…` (stale; last check-in **2026-11-18**) |

Agent keeps uploading via in-memory / device-config recovery — **PARTIALLY CONFIRMED** that disk file can confuse operators and cold starts before refresh.

**LaunchAgent:** `~/Library/LaunchAgents/com.macactivitytracker.agent.plist` → `MacActivityAgent --quiet`, KeepAlive, logs `/tmp/macactivitytracker-agent.{log,err}`. Process PID **4546** running since Nov 19.

**Second process:** Old `ActivityTracker` PID **1236** (Oct 14) still running — local SQLite prototype, **not** the live HTTP writer (Phase 1 finding reused; not re-proven with `lsof` this pass → treat upload exclusivity as **PARTIALLY CONFIRMED** from prior Phase 1 + continued single live device check-ins).

---

### C7. Event loss and duplicate prevention

| Concern | Finding | Label |
|---------|---------|-------|
| Mac pending buffer overflow | Drops oldest when >200 unsent — `EventSink.swift` **L265–L270** | **CONFIRMED** risk under prolonged outage |
| Chrome upload failure | Silent drop — `background.js` **L443–L445** | **CONFIRMED** |
| App session supersede | Open sessions closed with `superseded_by_frontmost_app` | **CONFIRMED** design |
| Cursor hook dedupe | `ai_hook_dedupe` + `buildDedupeKey` — `cursorHooks.js` **L65–L99**, **L129–L135**, **L307–L308** | **CONFIRMED** (idle while hooks offline) |
| ChatGPT message dedupe | external id / content hash — `chatgptLive.js` **L128–L146** | **CONFIRMED** in server code |
| Dual-agent PG duplicates | No evidence of dual HTTP writers this week | **PARTIALLY CONFIRMED** (Phase 1) |

---

### C8. Recovery after application restart

| Field | Value |
|-------|-------|
| **Status** | **CONFIRMED** implemented |
| **Code** | `recoverFromRestart` — `AgentController.swift` **L196–L210**: if prior open session, emit `gapDetected` reason `tracker_restart`; else offline gap if >5s. State file `agent-state.json`. |
| **DB** | `gapDetected` **14** rows, last **2026-11-19** (agent start era). `trackerStarted` **18**. Sleep/wake **283/282** through today. |

Does **not** invent activity across the gap — **CONFIRMED** by design.

---

## D. End-to-end traces — where information is missing

### D1. Cursor coding (hooks)

```
User edits/runs tools in Cursor
  → Cursor Hooks runtime
      ✗ BREAK: no user/project/team hooks.json (Cursor logs 2026-11-27…11-30)
  → POST /api/ai-capture/cursor-hook
      ✓ EXISTS (http.js L645–672); would honor consent
  → ingestCursorHook → ai_sessions / ai_tool_events / ai_messages / ai_hook_dedupe
      ✓ Schema + historical Oct 22–23 rows
  → Dashboard / classification (file_edit → Development)
      ✗ No fresh inputs → Development override cannot fire from hooks
```

**Missing at:** Cursor IDE hooks installation / forwarder (first hop).

### D2. Cursor window / project context (Mac agent)

```
User focuses Cursor window with file — workspace title
  → NSWorkspace frontmost
      ✓ Works (Cursor sessions continuous)
  → WindowTitleSampler (CGWindowList kCGWindowName)
      ✗ BREAK: titles always nil → no metadata, no contextUpdated
  → POST /api/events (sessionStarted with empty metadata)
      ✓ Uploads
  → app_sessions.window_title / project_hint
      ✗ Always NULL/''
  → workUnderstanding.parseIdeContext / hasCodeFile
      ✗ Cannot classify Development from IDE title
```

**Missing at:** OS title readability (Screen Recording for this binary) **and/or** verification that `CGWindowList` returns names.

### D3. ChatGPT conversation

```
User chats on chatgpt.com
  → Extension content.js
      ✗ BREAK: only click/submit heuristics; no conversation extractor
  → (intended) POST /api/ai-capture/chatgpt-live
      ✓ Server ready; consent true; unused by current extension
  → ai_sessions(chatgpt_live) / ai_messages
      ✗ Stale since 2026-11-11
```

**Parallel path that works:**

```
chatgpt.com tab focus
  → background tabSessionStarted/Ended
      ✓ URL + title only
  → tab_sessions + tracking health
      ✓ Live 2026-11-30
```

**Missing at:** Extension → chatgpt-live client.

### D4. Generic Mac app time (baseline that works)

```
User switches apps
  → WorkspaceMonitor → SessionManager → JSONL + HTTPEventSink
      ✓
  → /api/events → app_sessions / events / idle_periods
      ✓
  → Dashboard time / sticky / weekly report
      ✓ (quality limited by empty titles + stale AI)
```

---

## E. Issue register (Phase 2)

### Issue 1 — Empty Cursor (and all-app) window titles

| | |
|--|--|
| **Status** | **CONFIRMED** |
| **Sources** | `WindowTitleSampler.swift` L7–L61; `AgentController.swift` L46–L54, L149–L184, L108; `events.js` L246–L275, L322–L346 |
| **DB** | Cursor 661/661 empty; global 0/2520 titled; 0 `contextUpdated` events |
| **Missing** | Non-empty `window_title` / `project_hint` |
| **Root cause** | `CGWindowList` names unavailable to agent in practice; sampler + attach refuse empty → no context events |
| **Fix** | Grant Screen Recording to `MacActivityAgent`; add title-health telemetry; verify before claiming coding-from-title |
| **Test** | See A1 |

### Issue 2 — Cursor Hooks disconnected

| | |
|--|--|
| **Status** | **CONFIRMED** |
| **Sources** | Cursor hooks logs (no user/project hooks); absent `~/.cursor/hooks.json`; `cursorHooks.js`; `http.js` L645–672 |
| **DB** | Last `ai_tool_events` / `ai_hook_dedupe` **2026-10-23**; consent enabled |
| **Missing** | Live hook forwarder configuration |
| **Root cause** | IDE hooks not installed; server/consent idle |
| **Fix** | Install hooks.json + device-auth forwarder; health “last hook age” |
| **Test** | See A6 |

### Issue 3 — ChatGPT live conversation unwired

| | |
|--|--|
| **Status** | **CONFIRMED** |
| **Sources** | `extension/manifest.json`, `content.js`, `background.js`; `chatgptLive.js`; `http.js` L698–718; extension grep = 0 chatgpt-live refs |
| **DB** | Tab sessions live; `chatgpt_live` AI last **2026-11-11** |
| **Missing** | Extension client for conversation DOM |
| **Root cause** | Server-only feature relative to current extension |
| **Fix** | Implement consent-gated live capturer + failure logging |
| **Test** | See B6 |

### Issue 4 — Extension event loss on upload failure

| | |
|--|--|
| **Status** | **CONFIRMED** |
| **Sources** | `background.js` L425–445 |
| **DB** | N/A (absence of failed attempts) |
| **Missing** | Durable outbox / retry / error surfacing |
| **Root cause** | Empty catch |
| **Fix** | IndexedDB/chrome.storage queue with backoff |
| **Test** | Stop server, generate clicks, restart → events appear |

### Issue 5 — Host device-credentials drift

| | |
|--|--|
| **Status** | **CONFIRMED** |
| **Sources** | Host JSON `8bb3c75d…`; device-config/`devices` live `5c893388…`; `EventSink.swift` refresh L79–136 |
| **DB** | Both device rows exist; only `5c893388` checks in today |
| **Missing** | Aligned on-disk identity for operators / cold start clarity |
| **Root cause** | Prior enroll/recovery left stale file; runtime recovers via device-config |
| **Fix** | Persist refreshed creds (agent already can) and document single source of truth; Phase 2+ ops only |
| **Test** | After intentional refresh, disk id matches `/api/health` |

### Issue 6 — Accessibility mistaken as title fix

| | |
|--|--|
| **Status** | **CONFIRMED** (misconception vs code) |
| **Sources** | No AX usage in mac-agent; IdleMonitor L5; WindowTitleSampler L7 |
| **Missing** | Docs/UI that distinguish Screen Recording vs Accessibility |
| **Root cause** | Product assumption ≠ implementation |
| **Fix** | Update operator docs / settings copy |
| **Test** | Accessibility on + Screen Recording off → titles still empty |

### Issue 7 — Dual local tracker processes

| | |
|--|--|
| **Status** | **PARTIALLY CONFIRMED** (still running; DAM uses MacActivityAgent) |
| **Sources** | PIDs 4546 + 1236; Phase 1 report; LaunchAgent plist |
| **Missing** | Retirement of unused `ActivityTracker` (ops, not capture logic) |
| **Root cause** | Legacy binary left running |
| **Fix** | Stop/unload old tracker after confirming no dependents |
| **Test** | Only one tracker process; Mac events continue |

### Issue 8 — Mac pending-buffer event drop under long outage

| | |
|--|--|
| **Status** | **CONFIRMED** in code; **NOT VERIFIED** as recent production loss |
| **Sources** | `EventSink.swift` L239, L265–270 |
| **Missing** | Larger durable queue or JSONL re-upload |
| **Root cause** | In-memory cap 200 |
| **Fix** | Persist pending or drain JSONL with offsets |
| **Test** | Block `:8787` >200 events → confirm drop vs durable recovery |

---

## What Phase 2 does **not** claim

- That Screen Recording is definitively off in TCC (**NOT VERIFIED** — DB unreadable).
- That full Cursor coding capture is available today (**it is not** — hooks absent, titles empty).
- That ChatGPT message capture resumes without a new extension client (**it will not**).
- That Phase 1 server alignment alone repaired capture (**it aligned reporting/server code; capture clients unchanged**).

---

## Recommended Phase 3 implementation order (investigation only)

1. **Verify / grant Screen Recording** for `MacActivityAgent` → prove titles in stderr + PG.  
2. **Install Cursor hooks** forwarder with live device credentials → prove `file_edit` / `shell` today.  
3. **Wire ChatGPT live** content script → prove `ai_messages` today.  
4. **Extension outbox** + **credential disk align** + retire old `ActivityTracker`.  
5. Only then re-evaluate Development vs Planning classification with fresh evidence.

---

## Evidence snapshot (2026-11-30 inspect)

| Probe | Result |
|-------|--------|
| `/api/health` | ok; device `5c893388…` |
| `/api/tracking/health` | running; Mac + Chrome ages seconds; Cursor frontmost; ChatGPT tab metadata present |
| Cursor `app_sessions` titles | 0/661 |
| `contextUpdated` events | 0 |
| Cursor `ai_sessions` / tool events | last 2026-10-23 |
| ChatGPT `tab_sessions` | last 2026-11-30 |
| ChatGPT `ai_sessions` live | last 2026-11-11 |
| Settings consents | cursor + chatgpt live **true**; pause **false** |
| `~/.cursor/hooks.json` | missing |
| Cursor hooks log | no user/project hooks |
| Agent PID | 4546 `MacActivityAgent --quiet` |
| Old ActivityTracker PID | 1236 still present |

---

*End of Phase 2 capture investigation. No code, permissions, database records, credentials, or processes were modified for this report.*
