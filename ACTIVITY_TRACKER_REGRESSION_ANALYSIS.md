# Mac Activity Tracker — Regression Analysis (Working → Zero Phases)

**Investigation time:** 2026-11-18T11:00Z (IST ~16:30)  
**Mode:** Investigation only — no code changes, no process restarts, no event replay/deletion  
**Repos:** Why Mac→Postgres uploads stopped after a previously working period, and what changed.

---

## Executive summary

Uploads did **not** stop because of a mac-agent source commit that broke capture. Capture still works.

They stopped because the **long-lived LaunchAgent process kept using a revoked Device secret in memory** after server-side credential rotation at **exactly** the last natural Postgres Mac event time:

| Event | Timestamp (UTC) |
|---|---|
| Last natural Mac event in Postgres | **2026-11-11T07:43:55.068Z** |
| Device `8bb3c75d-…` original secret **revoked** | **2026-11-11T07:43:55.532Z** |
| Agent stderr thereafter | Continuous **`http sink status: 401`** / **`check-in status: 401`** |

High CPU is a **separate, confirmed** defect: LaunchAgent runs with **stdin = `/dev/null`**, while `main.swift` installs an `NSFileHandle.readabilityHandler` on stdin → busy loop on `availableData` / `fstat`.

Running from Trash is a **consequence** of moving the project tree while launchd left the Oct 15 process alive on the open vnode — not the root cause of 401s.

---

## 1. Git / version history

### Where history lives

| Tree | Git? | Role |
|---|---|---|
| `/Users/chaithra/Desktop/tracker` | **No `.git`** | Current restored server/extension workspace (Docker restore); **no mac-agent** |
| `/Users/chaithra/.Trash/tracker` | **Yes** (3 commits) | Full project including `mac-agent` + history |

Desktop Cursor work on the restored tree cannot be diffed via git; mac-agent history must be read from **Trash** repo.

### Commits (Trash repo)

| Commit | Date (IST) | Summary | Touches mac-agent upload? |
|---|---|---|---|
| `1456ada` | 2026-10-19 | Initial project (server, agent, extension) | **Introduces** `EventSink.swift` HTTP POST + JSONL |
| `fbfe8aa` | 2026-11-10 23:25 | PostgreSQL runtime, Docker, ETL, `localCredentials.js`, devices changes | **Server credential lifecycle**; mac-agent sources **unchanged** |
| `2c6c90c` | 2026-11-11 13:28 | Card-wise report UI / remove Work Cards | **Dashboard only** — after Mac uploads already dead |

### Last known working agent binary / process

- **Binary built:** 2026-10-16 (`…/mac-agent/.build/release/MacActivityAgent`)
- **Process launched:** 2026-10-15 15:57:54 IST (launchd), still PID **92969**
- **Last known working upload era:** through **2026-11-11T07:43:55Z** (Postgres `events` / `app_sessions`)
- **mac-agent upload code revision:** still **`1456ada` EventSink** — no later commit modified it

### Changes since working upload era (relevant)

1. **`fbfe8aa` (Nov 10)** — Postgres bootstrap / `localCredentials` / device credential rewriting on server. Created the operational path that **rotates** `device_credentials` rows.
2. **Nov 11 ~07:43–07:45 UTC testing** — **rapid revoke/recreate** of secrets for device `8bb3c75d-…` (12 credential rows; original Oct 15 secret revoked at 07:43:55.532Z).
3. **`2c6c90c` (Nov 11 13:28 IST)** — reporting UI only; **not** the upload break (break already at 07:43 UTC ≈ 13:13 IST).
4. **Project directory moved to Trash**; Desktop restored without `mac-agent` / without `.git`.

### Most likely regression-inducing change

**Confirmed primary:** Not a mac-agent git diff. **Server-side device credential rotation** (enabled/used after Postgres work in `fbfe8aa` + Nov 11 test enroll) while the LaunchAgent process **never reloads** `device-credentials.json`.

**Secondary design gap (code, unchanged since `1456ada`):** `HTTPEventSink` loads secrets once at process start (`main.swift`); failed POSTs are logged and **not** retried from JSONL; JSONL is append-only, not an upload queue.

---

## 2. Agent process — path, launchd, instances

### Actual running executable

| Field | Value |
|---|---|
| PID | **92969** (only MacActivityAgent instance) |
| PPID | **1** (`launchd`) |
| `ps` argv path | `/Users/chaithra/Desktop/tracker/mac-agent/.build/release/MacActivityAgent --quiet` |
| `lsof` text vnode | **`/Users/chaithra/.Trash/tracker/mac-agent/.build/arm64-apple-macosx/release/MacActivityAgent`** |
| Launch | 2026-10-15 15:57:54; elapsed ~34 days |
| launchd job | **`com.macactivitytracker.agent`** (listed with PID 92969) |

**Single instance** — no duplicate agents in `ps`.

### Launch configuration

File: `~/Library/LaunchAgents/com.macactivitytracker.agent.plist`

- `ProgramArguments`: absolute path under **Desktop/tracker/mac-agent/.build/release/MacActivityAgent** + `--quiet`
- `RunAtLoad` + **`KeepAlive`**
- Stdout/stderr: `/tmp/macactivitytracker-agent.log` / `.err`
- Installed by `scripts/install-launchagents.sh` (embeds `REPLACE_WITH_PROJECT_ROOT` → absolute Desktop path)

### Why it appears to run from Trash

**Confirmed mechanism:**

1. LaunchAgent was installed when the project lived on Desktop.
2. Process started and mapped the Mach-O binary into memory / open file vnode.
3. Later the Desktop `tracker` tree was moved to **`~/.Trash/tracker`** (vnode path updates to Trash; process keeps running).
4. `ps` still shows the **original argv string** (Desktop path).
5. `lsof` shows the **real** text file under Trash.
6. Err log shows launchd/helper failures when KeepAlive tried to re-exec after path loss:

```text
getcwd: cannot access parent directories: Operation not permitted
/bin/bash: /Users/chaithra/Desktop/tracker/scripts/run-agent-launchd.sh: Operation not permitted
```

So Trash is **where the still-open binary inode lives after the project move**, not an alternate intentional install. KeepAlive cannot cleanly restart a new binary from Desktop because that path no longer exists.

---

## 3. Event pipeline (capture → Postgres)

```
NSWorkspace / IdleMonitor
        │
        ▼
AgentController.emit
        │
        ├─► JSONLFileSink → ~/Library/Application Support/MacActivityTracker/events.jsonl
        │     (always succeeds; append-only archive — NOT a retry queue)
        │
        └─► HTTPEventSink → POST http://127.0.0.1:8787/api/events
              Authorization: Device <id> <secret loaded at startup>
                    │
                    ├─ 2xx → Postgres events + app_sessions
                    └─ 401 → fputs("http sink status: 401"); event NOT re-queued
```

### Why events keep accumulating locally

- Capture path healthy → JSONL grows (5k+ lines after last natural PG sync).
- HTTP path gets **401** → no Postgres insert.
- **There is no batch uploader that drains JSONL.** “Unsent” means “written locally while HTTP failed,” not a stuck outbox worker.

### Uploader state

| Behavior | Evidence |
|---|---|
| Stopped? | **No** — still POSTing (401 spam in stderr) |
| Stuck retrying same backlog? | **No** — fire-and-forget per event; no backlog reader |
| Crashing? | **No** — process up 34 days |
| Auth failing? | **Yes — confirmed** `http sink status: 401` (5355+) and `check-in status: 401` (3047+) |

Credentials on disk were refreshed (mtime **2026-11-18 11:46 IST**), and manual POSTs with that file succeed — but the **running process still uses the secret loaded earlier into `HTTPEventSink`**, so it keeps getting 401.

---

## 4. High CPU — exact reason

### Confirmed (CPU sample)

`sample 92969 3` hot path:

- Thread on **`com.apple.NSFileHandle.fd_monitoring`**
- Stack: `NSFileHandle` readability callback → **`availableData` → `fstat`** (majority of samples on that worker)
- Corresponds to `main.swift` interactive stdin handler:

```swift
FileHandle.standardInput.readabilityHandler = { handle in
    let data = handle.availableData
    guard !data.isEmpty, ...
```

### LaunchAgent stdin

`lsof` for PID 92969: **fd 0 = `/dev/null`**.

With stdin attached to `/dev/null`, the readability handler is woken repeatedly (EOF / always-readable), causing a **busy loop** → **~99% CPU**. This is independent of 401s but worsens with LaunchAgent `--quiet` (no interactive terminal).

### Not the primary CPU cause (ruled down by sample)

- Infinite WorkspaceMonitor poll (2s timer) — main thread mostly idle in `mach_msg`
- JSONL rewrite loop — not dominant in sample
- HTTP 401 retry storm — errors are one-shot per event, not a spin loop

---

## 5. Historical evidence around 2026-11-11T07:43:55Z

### Postgres

- Last natural Mac activity cluster ends at **07:43:55.068Z**.
- `device_credentials` for `8bb3c75d-…`: Oct 15 secret **revoked 07:43:55.532Z**, then a burst of test rotations through **07:45:15Z**.

### Agent stderr (`/tmp/macactivitytracker-agent.err`, 14 394 lines)

- Before first 401: many **`Could not connect to the server`** (server briefly down / unreachable).
- First **`http sink status: 401`** at line **3908**, immediately after a connect error — consistent with server coming back with **new secrets** while agent still held the old one.
- After that: essentially uninterrupted 401s for HTTP sink + check-in while `[RUNNING]` / `[IDLE]` lines show capture continuing (Cursor, Chrome, etc.).

### Working vs failing

| | Working (e.g. Nov 6 / until Nov 11 07:43) | Failing (after) |
|---|---|---|
| HTTP auth | Secret matched DB | Secret revoked; process not restarted |
| Postgres Mac events | Present | Absent (until unrelated manual probes) |
| Local JSONL | Growing | Growing |
| Phases | Non-zero when sticky + app_sessions | Zero (no app_sessions) |

---

## 6. Cursor development impact

| Question | Finding |
|---|---|
| Did a Cursor edit to EventSink break upload? | **No** — `EventSink.swift` unchanged after `1456ada` |
| Did Cursor/server Postgres work affect agent? | **Yes (indirect)** — `fbfe8aa` + Nov 11 credential churn revoked the secret the live agent held |
| Did packaging/launchd changes point at a bad binary? | LaunchAgent still points at Desktop build path; binary is Oct 16 build; **outdated relative to server credential state**, not relative to a newer unbuilt agent source |
| Did deleting/restoring the project in Cursor sessions matter? | **Yes** — Desktop tree loss → Trash vnode + failed KeepAlive restarts; Desktop restore **omitted mac-agent**, so Cursor workspace no longer contains the running agent’s sources |

**Do not blame “Trash install” alone:** Trash explains **which file vnode** is mapped and why relaunch fails; **401 + unreloaded secrets** explain upload failure; **stdin=/dev/null handler** explains CPU.

---

## 7. Confirmed vs hypotheses

### Confirmed

1. Continuous **HTTP 401** from live agent sink/check-in after credential revoke at last PG Mac timestamp.  
2. Capture still writes JSONL; HTTP failures are not re-queued.  
3. mac-agent upload source not changed in git after initial commit.  
4. Single launchd-managed process; argv Desktop / vnode Trash.  
5. High CPU dominated by **stdin `readabilityHandler`** against `/dev/null`.  
6. Phase zeros follow missing `app_sessions`, not a broken phase SQL query.

### Hypotheses (plausible, not fully proven)

1. Exact Cursor/test command on Nov 11 that called credential rewrite (which script/test) — only DB timestamps prove rotation happened.  
2. Whether any brief window used a new secret successfully before the next revoke (sub-second credential rows suggest test churn).  
3. Whether `run-agent-launchd.sh` was temporarily substituted into the plist (err mentions it; current plist execs the binary directly; script missing in Trash tree).

---

## 8. Permanent fix recommendation (do not implement now)

1. **Restart policy:** any `device-credentials.json` rewrite must restart `com.macactivitytracker.agent` (or agent must hot-reload secrets on 401).  
2. **On 401:** clear/reload credentials from disk once; stop spamming; surface health “Mac auth failed”.  
3. **LaunchAgent:** do not attach interactive stdin handler when stdin is not a TTY (fix CPU busy loop); only enable commands on a real terminal.  
4. **Restore mac-agent** into the live Desktop project; reinstall LaunchAgent paths; stop relying on Trash vnode.  
5. **Outbox (optional):** durable upload queue with ack, instead of fire-and-forget + JSONL archive.  
6. **Regression tests:** credential rotation → agent still posts; LaunchAgent CPU < threshold with stdin=/dev/null; health alert if JSONL grows without Mac PG inserts.

---

## 9. Key evidence paths

| Path | Why it matters |
|---|---|
| `/tmp/macactivitytracker-agent.err` | 401 / connect errors; capture still running |
| `~/Library/LaunchAgents/com.macactivitytracker.agent.plist` | Hard-coded Desktop binary path, KeepAlive |
| `~/Library/Application Support/MacActivityTracker/events.jsonl` | Local capture backlog |
| `~/Library/Application Support/MacActivityTracker/device-credentials.json` | On-disk secret (newer than process memory) |
| `/Users/chaithra/.Trash/tracker/.git` | Only git history for mac-agent |
| `/Users/chaithra/.Trash/tracker/mac-agent/Sources/MacActivityAgent/{main,EventSink}.swift` | Load-once auth + stdin handler |
| Postgres `device_credentials` / `events` | Revoke time = last natural Mac insert |

---

## Bottom line

| Question | Answer |
|---|---|
| Last known working version | Oct 16 release binary / `1456ada` agent code; uploads OK until **2026-11-11T07:43:55Z** |
| Changes since | Postgres/`localCredentials` + Nov 11 secret rotation; UI commit later; project moved to Trash |
| Most likely regression | **Credential revoke without agent restart** (not a mac-agent commit) |
| Exact upload stop reason | **`POST /api/events` → 401 invalid device credentials** with stale in-memory secret |
| High CPU reason | **stdin readabilityHandler busy-loop on `/dev/null` under LaunchAgent** |
| Why Trash | Project moved; open process vnode followed; launchd argv still Desktop |

**No code or process changes were made during this investigation.**
