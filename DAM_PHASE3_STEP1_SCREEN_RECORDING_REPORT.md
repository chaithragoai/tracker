# DAM Phase 3 – Step 1: Screen Recording & Cursor Window-Title Capture

**Date:** 2026-11-30 (IST ~13:05–13:20)  
**Mode:** READ-ONLY — no code changes, no process stop/restart, no permission toggles, no DB/credential edits  
**Prior reports read:** `DAM_CURRENT_ROOT_CAUSE_INVESTIGATION.md`, `DAM_PHASE1_RUNTIME_STABILISATION_REPORT.md`, `DAM_PHASE1_SERVER_ALIGNMENT_REPORT.md`, `DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md`  
**macOS:** 26.5.2 (Build 25F84)

---

## Step 1 status: NOT SUCCESSFUL

Success criteria from the brief are **not** met:

| # | Criterion | Result | Label |
|---|-----------|--------|-------|
| 1 | Cursor open with a file/project | Cursor frontmost with titled window visible to a **separate** probe | **CONFIRMED** (environment ready) |
| 2 | Mac agent obtains a non-empty window title | Agent stderr: **0** `title=` lines; latest Cursor `sessionStarted` has `"metadata": {}` | **CONFIRMED** failure |
| 3 | `contextUpdated` generated | PG + local JSONL: **0** `contextUpdated` events | **CONFIRMED** failure |
| 4 | PG `app_sessions` has non-empty `window_title` / `project_hint` | Cursor **664 empty / 0 titled**; global titled still **0** | **CONFIRMED** failure |

**Do not treat this step as fixed.** A permission toggle in Settings alone is not proof. Only agent stderr + events + Postgres non-empty titles prove success.

---

## Executive summary

| Finding | Label |
|---------|-------|
| Running agent is LaunchAgent `com.macactivitytracker.agent`, PID **4546**, binary path below | **CONFIRMED** |
| Binary is **adhoc / linker-signed**, **no** app bundle, **no** Info.plist, **no** Screen Recording entitlement in the binary | **CONFIRMED** |
| User/system **TCC.db** cannot be read (authorization denied) — Screen Recording row for this agent is **NOT VERIFIED** directly | **NOT VERIFIED** |
| Same `CGWindowList` + `kCGWindowName` API **can** return a real Cursor title on this Mac when called from a **new** probe process (`CGPreflightScreenCaptureAccess=true`) | **CONFIRMED** |
| Live **MacActivityAgent** still never surfaces titles (11+ days uptime since 2026-11-19) | **CONFIRMED** |
| Most likely ops gap: agent process lacks **effective** Screen Recording for **its** code identity, and/or must be **relaunched after** grant (not done in this step) | **PARTIALLY CONFIRMED** |
| Sampler/controller logic can attach titles once non-nil; several secondary code gaps remain (no TCC prompt API; `contextUpdated` only on title *change*; `projectHint` quirks on 2-part titles) | **CONFIRMED** |

---

## 1. Exact binary and LaunchAgent details

### 1.1 Running process

| Field | Value | Label |
|-------|-------|-------|
| PID | **4546** | **CONFIRMED** |
| Started | Thu Nov 19 12:34:51 2026 (~11 days uptime at inspect) | **CONFIRMED** |
| argv | `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet` | **CONFIRMED** |
| Mach-O text path (`lsof`) | `/Users/chaithra/Desktop/tracker/mac-agent/.build/arm64-apple-macosx/release/MacActivityAgent` | **CONFIRMED** |
| SHA-256 (both paths) | `64087985d335672c6ce825523b98cd4fa2fc50e5ff90a12f444f880e4d8adea7` | **CONFIRMED** identical |
| Built / mtime | 2026-11-19 12:33:44 | **CONFIRMED** |

### 1.2 LaunchAgent

| Field | Value |
|-------|-------|
| Plist | `~/Library/LaunchAgents/com.macactivitytracker.agent.plist` |
| Label | `com.macactivitytracker.agent` |
| `launchctl` state | **running**, `active count = 1`, pid **4546** |
| Program | same release `MacActivityAgent` path |
| KeepAlive | **true** (restarts if process exits) |
| Stderr | `/tmp/macactivitytracker-agent.err` |
| Stdout | `/tmp/macactivitytracker-agent.log` |

### 1.3 Code signature / packaging (matters for Screen Recording UI)

| Field | Value | Label |
|-------|-------|-------|
| Signature | **adhoc**, `linker-signed` | **CONFIRMED** |
| Team ID | not set | **CONFIRMED** |
| Info.plist | **not bound** (bare executable, not `.app`) | **CONFIRMED** |
| Entitlements | **none** dumped by `codesign -d --entitlements` | **CONFIRMED** |
| Identifier | `MacActivityAgent` (filename-derived) | **CONFIRMED** |

**Implication:** macOS Screen Recording is granted **per client identity** (often path / signature). This binary will not appear as a polished app name; you typically **add it with “+”** and select the executable. Settings showing some other app (Chrome, Cursor, Terminal) as enabled does **not** grant this LaunchAgent.

---

## 2. Screen Recording permission inspection

### 2.1 What could not be verified

| Probe | Result | Label |
|-------|--------|-------|
| `~/Library/Application Support/com.apple.TCC/TCC.db` | `authorization denied` | **NOT VERIFIED** |
| `/Library/Application Support/com.apple.TCC/TCC.db` | `authorization denied` | **NOT VERIFIED** |
| Whether System Settings UI lists `MacActivityAgent` as On/Off | Not read (would need UI automation or TCC); **not assumed** | **NOT VERIFIED** |
| In-process `CGPreflightScreenCaptureAccess()` **inside PID 4546** | Not callable without injecting into the agent (forbidden this step) | **NOT VERIFIED** |

### 2.2 Behavioral evidence for the **running agent**

| Probe | Result | Label |
|-------|--------|-------|
| `/tmp/macactivitytracker-agent.err` contains `title=` | **0** matches | **CONFIRMED** |
| Startup note present | `Note: Window titles for Cursor/IDE need Screen Recording permission…` | **CONFIRMED** |
| Latest Cursor `sessionStarted` in `events.jsonl` | `2026-11-30T07:35:11.623Z`, `"metadata": {}`, Cursor pid **58589** | **CONFIRMED** |
| Postgres | Cursor titled **0 / 664**; `contextUpdated` count **0**; global titled **0 / 2526+** | **CONFIRMED** |

**Conclusion for the running agent:** It is **not** currently retrieving other apps’ window titles. That is **CONFIRMED** from behavior. The exact TCC auth_value for this binary remains **NOT VERIFIED**.

### 2.3 Functional proof that titles exist on this Mac (separate process)

A **throwaway** Swift probe (compiled under `/tmp`, **not** the agent, deleted after run) called the **same APIs** as `WindowTitleSampler`:

| Result | Value | Label |
|--------|-------|-------|
| `CGPreflightScreenCaptureAccess()` | `true` | **CONFIRMED** (for **probe** identity only) |
| Cursor layer-0 window title | `DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md — tracker` | **CONFIRMED** |
| Other Cursor windows | Some `<EMPTY>` (normal; sampler skips empty) | **CONFIRMED** |
| Frontmost | Cursor `com.todesktop.230313mzl4w4u92` pid **58589** (same pid as agent’s session events) | **CONFIRMED** |

**Interpretation (careful):**

- This proves the **API + Cursor title string** are available to **a process that has effective Screen Recording / capture preflight**.
- It does **not** prove the **LaunchAgent** has that right.
- Adhoc binaries get **distinct** TCC identities. Probe ≠ agent.
- Agent has been running since **Nov 19**. Even if Screen Recording was later enabled for `MacActivityAgent`, macOS commonly requires **relaunch** before the new grant applies. **Restart was not performed** this step → relaunch hypothesis is **PARTIALLY CONFIRMED** (consistent with evidence; not proven by TCC row).

### 2.4 Does the running binary have permission to retrieve titles?

| Statement | Label |
|-----------|--------|
| Running agent **successfully** retrieves titles today | **CONFIRMED false** (behavior) |
| Running agent’s TCC Screen Recording bit is On/Off | **NOT VERIFIED** |
| Machine-wide “Screen Recording works for every process” | **CONFIRMED false** as a safe assumption — only the probe was shown to read names |
| Settings UI looking “enabled” for unrelated apps is enough | **CONFIRMED** insufficient |

---

## 3. How you can verify or grant permission (manual)

### 3.1 Open the correct Settings panel

1. Open **System Settings**.
2. Go to **Privacy & Security → Screen Recording**  
   (wording may be “Screen & System Audio Recording” on newer macOS).
3. Unlock with your password/Touch ID if required.

### 3.2 Find or add **this** binary (not Chrome/Cursor alone)

Target executable (either path is the same file bytes):

```text
/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent
```

or:

```text
/Users/chaithra/Desktop/tracker/mac-agent/.build/arm64-apple-macosx/release/MacActivityAgent
```

- If **MacActivityAgent** appears in the list: turn it **On**.
- If it does **not** appear:
  1. Click **+**.
  2. Press **⌘⇧G**, paste the `release/MacActivityAgent` path above, press Go.
  3. Select **MacActivityAgent** → Open.
  4. Ensure the toggle is **On**.

**Do not** assume that enabling **Cursor**, **Terminal**, or **Google Chrome** satisfies the LaunchAgent.

### 3.3 Restart the LaunchAgent after any change (you must do this; this step did not)

macOS often applies Screen Recording only to **new** process starts.

After toggling:

```bash
launchctl kickstart -k gui/$(id -u)/com.macactivitytracker.agent
```

Or: unload/load the plist, or log out/in.  
`KeepAlive` will bring the process back; confirm a **new PID** (not 4546).

Then watch:

```bash
tail -f /tmp/macactivitytracker-agent.err
```

Focus Cursor with a file open. You want a line like:

```text
[RUNNING] frontmost=Cursor bundle=com.todesktop.230313mzl4w4u92 title=…
```

If `title=` is still missing after grant + kickstart, permission is still ineffective or a code issue remains — proceed to the verification procedure in §7.

### 3.4 What this agent never does automatically

Source has **no** calls to:

- `CGPreflightScreenCaptureAccess()`
- `CGRequestScreenCaptureAccess()`

So the agent **will not** show the system permission sheet by itself. You must grant via Settings (or a future code change that requests access — **out of scope for this step**).

---

## 4. Must the LaunchAgent be restarted after permission changes?

| Statement | Label |
|-----------|-------|
| Restart is **commonly required** on macOS after Screen Recording grant for CLI/LaunchAgent binaries | **PARTIALLY CONFIRMED** (platform behavior + 11-day-old PID vs fresh probe that *can* read titles) |
| This investigation restarted the agent | **CONFIRMED** no |
| `KeepAlive true` means `kickstart -k` is an appropriate user action | **CONFIRMED** from plist |

**Recommendation:** Treat “grant in Settings” and “relaunch agent” as a **single** ops action. Grant alone is not a success claim.

---

## 5. Code-level review (`WindowTitleSampler` / `AgentController`)

No source was modified. Findings only.

### 5.1 What is already correct for Cursor

| Item | Location | Label |
|------|----------|-------|
| Cursor bundle listed | `WindowTitleSampler.swift` L12 | **CONFIRMED** |
| Name heuristic includes `"cursor"` | L23–L30 | **CONFIRMED** |
| Uses `CGWindowList` + `kCGWindowName`, layer 0, largest non-empty window | L38–L61 | **CONFIRMED** |
| Probe using the same algorithm selected the real Cursor title | live probe | **CONFIRMED** |
| Attach to events when title non-empty | `AgentController.swift` L177–L184 | **CONFIRMED** |
| Server upsert/update of `window_title` / `project_hint` | `events.js` L246–275, L322–346 | **CONFIRMED** |
| Exclusions empty (Cursor not excluded) | `exclusions.json` | **CONFIRMED** |

**There is no evidence of a Cursor-specific filter bug preventing sampling** once names are visible to the process.

### 5.2 Additional implementation problems / gaps

| Issue | Detail | Impact | Label |
|-------|--------|--------|-------|
| **No Screen Recording request/preflight** | Never calls `CGRequestScreenCaptureAccess` / `CGPreflight…` | User never prompted; hard to self-heal | **CONFIRMED** |
| **Bare adhoc executable** | No `.app` / Info.plist | Easy to miss in Settings; fragile TCC identity if binary path/rebuild changes | **CONFIRMED** |
| **Empty title → silent skip** | `attachWindowContext` returns; `sampleWindowContext` `guard let title` | No `contextUpdated`, empty metadata — matches production | **CONFIRMED** |
| **`contextUpdated` only on title *change*** | L164: `title != lastWindowTitle`. On frontmost change, title is stored in `lastWindowTitle` and attached to `sessionStarted` only | After a successful grant, **first** stable title may land via `sessionStarted` **without** an immediate `contextUpdated`. Switching files in Cursor (title change) or a nil→non-nil transition triggers `contextUpdated` | **CONFIRMED** |
| **Wake path skips titles** | `onDidWake` L75–82 does not call `WindowTitleSampler` / `attachWindowContext` | After sleep, title may lag until frontmost change or 20s sample | **CONFIRMED** minor |
| **No telemetry when interesting app + nil title** | Only a one-time stderr note at start (L108) | Operators cannot see “permission failing now” | **CONFIRMED** |
| **Rebuild / path change** | New binary path or re-sign can create a **new** TCC client | Old Settings toggle may not apply to new build | **PARTIALLY CONFIRMED** (platform); not observed this step |

### 5.3 Will `projectHint` work once a title is available?

| Statement | Label |
|-----------|-------|
| `projectHint(from:)` runs whenever `attachWindowContext` gets a non-empty title | **CONFIRMED** (`AgentController.swift` L179–L181; `WindowTitleSampler.swift` L82–L99) |
| Live Cursor `kCGWindowName` format observed | `DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md — tracker` (**no** trailing ` — Cursor`) | **CONFIRMED** |
| Hint extracted by current logic for that string | **`DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md`** (2-part split → uses `parts[0]`, the **file**, not `tracker`) | **CONFIRMED** |
| Ideal 3-part `file — workspace — Cursor` would yield workspace (`parts[count-2]`) | **CONFIRMED** from code L90–L91 |
| Success criterion “`project_hint` where available” | A **non-empty** hint is expected for current Cursor titles; it may be the **filename**, not the folder name | **PARTIALLY CONFIRMED** usefulness |

So: extraction **will run** and usually produce **some** `project_hint` for Cursor’s em-dash titles; workspace-folder preference is **weaker** when CG omits the app-name suffix.

---

## 6. End-to-end path (Step 1 only)

```
Cursor window title (exists on screen)
  → CGWindowList kCGWindowName inside MacActivityAgent
      ✗ BREAK today: agent never observes non-empty names
         (TCC for this binary NOT VERIFIED; effective access CONFIRMED absent by behavior)
  → attachWindowContext / sampleWindowContext
      ✓ Logic OK once title non-nil
  → POST /api/events (sessionStarted and/or contextUpdated)
      ✓ Upload path live for other event types
  → app_sessions.window_title / project_hint
      ✗ Still empty in Postgres
```

Separate probe (not the agent) can read the title → **CONFIRMED** environmental feasibility if **this** binary is granted + relaunched.

---

## 7. Precise verification procedure (after you grant + relaunch)

Run these **in order**. Step 1 is successful only if **all** pass.

### A. Relaunch check

```bash
pgrep -lf MacActivityAgent
# Expect a PID different from 4546 if you kickstarted after this report
```

### B. Agent stderr (immediate)

1. `tail -f /tmp/macactivitytracker-agent.err`
2. Focus **Cursor** with a file open (title bar shows file / project).
3. **Pass:** line contains `frontmost=Cursor` **and** `title=` with non-empty text.  
4. **Fail:** `frontmost=Cursor` with **no** `title=`.

### C. Local event (within ~20s; switch files once to force `contextUpdated`)

```bash
python3 - <<'PY'
import json
from pathlib import Path
lines = Path.home().joinpath("Library/Application Support/MacActivityTracker/events.jsonl").read_text().splitlines()[-300:]
for line in lines:
    o = json.loads(line)
    if o.get("type") in ("contextUpdated", "sessionStarted") and (o.get("app") or {}).get("name") == "Cursor":
        md = o.get("metadata") or {}
        if md.get("windowTitle") or o.get("type") == "contextUpdated":
            print(o.get("type"), o.get("timestamp"), md)
PY
```

**Pass:** at least one event with `metadata.windowTitle` non-empty.  
For criterion 3 specifically: at least one `type=contextUpdated` (switch editor tabs/files if needed so the title string changes).

### D. PostgreSQL

```bash
docker exec -e PGPASSWORD=tracker-phase1-local-dev mac-activity-tracker-postgres \
  psql -U tracker -d mac_activity_tracker -c "
SELECT id, app_name, window_title, project_hint, started_at
FROM app_sessions
WHERE app_name ILIKE '%cursor%'
ORDER BY started_at DESC
LIMIT 5;
"
```

**Pass:** latest Cursor row(s) show **non-empty** `window_title`; `project_hint` non-empty when the title contains a separable segment (may be filename — see §5.3).

### E. Negative control (optional)

Turn Screen Recording **Off** for MacActivityAgent → kickstart → confirm `title=` disappears. Proves causality. (Only if you are willing to disrupt capture briefly.)

---

## 8. Out of scope (untouched this step)

- Cursor hooks / ChatGPT capture  
- Source code changes (including adding `CGRequestScreenCaptureAccess`)  
- Database records, credentials, Docker, classification  
- Stopping/restarting MacActivityAgent or ActivityTracker  
- Automatic permission changes  

---

## 9. Recommended next actions (human + later engineering)

**Ops (required before claiming Step 1 success):**

1. Manually add/enable **MacActivityAgent** under Screen Recording (§3).  
2. `launchctl kickstart -k gui/$(id -u)/com.macactivitytracker.agent`.  
3. Execute verification §7 until criteria 2–4 pass.

**Engineering (later step; not done now):**

1. Call `CGRequestScreenCaptureAccess()` once at agent start; log `CGPreflightScreenCaptureAccess()` periodically when Cursor is frontmost and title is nil.  
2. Emit a diagnostic event or stderr heartbeat for “interesting app, empty title”.  
3. Consider packaging as a signed `.app` for stable TCC identity.  
4. Optionally treat first non-nil title as `contextUpdated` even when equal path already attached on `sessionStarted`, to make criterion 3 easier.  
5. Optionally prefer workspace segment for 2-part `file — workspace` titles (today → filename).

---

## 10. Evidence snapshot

| Item | Value |
|------|-------|
| Agent PID | 4546 (since 2026-11-19) |
| Binary SHA-256 | `64087985d335…` |
| LaunchAgent | `com.macactivitytracker.agent` running |
| TCC.db | unreadable |
| Probe Cursor title | `DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md — tracker` |
| Probe `projectHint` mimic | `DAM_PHASE2_CAPTURE_ROOT_CAUSE_REPORT.md` |
| Agent `title=` count | 0 |
| `contextUpdated` in PG | 0 |
| Cursor `app_sessions` titled | 0 / 664 |

---

*End of Phase 3 Step 1 report. Permission was not changed; the capture issue is not claimed fixed.*
