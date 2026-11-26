# PACA Card Attribution Fix Plan

**Status:** Plan only — **no implementation in this step**  
**Date:** 2026-11-20  
**Inputs:** `ACTIVITY_CAPTURE_AND_CARD_ATTRIBUTION_AUDIT.md`, live sticky/evidence inspection, `src/services/pacaAttribution.js`, `weeklyTimeReport.js`, `workUnderstanding.js`, `cursorHooks.js`, Mac `WindowTitleSampler.swift`  
**Cards in scope:** ACS-42 (Schedule Management), IP-16 (Activity Tracker)

---

## 1. Problem restatement (from audit + code)

Today attribution is **sticky-interval only**:

- One active row in `paca_attribution_state` → one open row in `paca_attribution_intervals`.
- Weekly / card-wise / attribution reports assign each exclusive measured focus second to cards that **cover** that second via sticky windows (`cardsCovering`).
- Exactly one covering card → attribute; zero → Unassigned; more than one → Ambiguous.
- Auto-select on Paca sync **never replaces** an existing eligible sticky and **never chooses** among multiple In Progress cards (`maybeAutoSelectStickyFromStatusSync`).

Observed state:

| Fact | Value |
|------|--------|
| Sticky | **ACS-42** since `2026-11-18T07:22:15.255Z` (open interval) |
| IP-16 last sticky | Closed `2026-10-28` (`clear`) |
| Both cards | In Progress, assigned |
| Weekly IP-16 | **0** attributed seconds this week |
| Card keys in titles/URLs | **0** hits for `ACS-42` / `IP-16` |
| `window_title` / `project_hint` | Empty on recent `app_sessions` |
| Distinguishing tabs | Strong (Schedule vs Mac Activity Tracker / ports) |
| Cursor hooks recently | No new Cursor `events` this week; older hooks had `workspace_root_basenames: "tracker"` → IP-16 |

So dual-card work is invisible to IP-16 **by design of sticky**, not because reports disagree.

---

## 2. Existing mechanisms (inspect findings)

### 2.1 Manual card selection / switch

- UI: `setActivePacaTask` → `POST /api/paca/attribution/select` → `selectPacaTask`.
- Switch closes prior interval (`closed_reason = switch`) and opens a new interval — **no overlap**, no duplicate seconds.
- Clear → Unassigned until next select.
- Manual select remains the **hard override** and must stay.

### 2.2 Automatic sticky behavior today

- Auto-select only when sticky idle and **exactly one** newly In Progress card.
- With ACS-42 + IP-16 both IP and ACS-42 sticky → **keep ACS-42 forever** until user clears/switches or ACS-42 leaves IP.
- `suggestPacaTasksFromEvidence` only matches **cardKey tokens** in titles/URLs — suggestion only, **not** auto-select. Currently useless for these cards (no key tokens in evidence).

### 2.3 What is already exclusive (no double-count)

- Measured time = exclusive frontmost app focus minus idle.
- Multi-cover sticky windows → Ambiguous (excluded from every card).
- Any fix must keep: each measured second → **at most one** card **or** Uncertain/Ambiguous/Unassigned — never ACS-42 **and** IP-16.

### 2.4 Evidence surfaces available (without inventing)

| Surface | Useful for ACS-42 vs IP-16? | Current health |
|---------|------------------------------|----------------|
| Chrome `tab_sessions` title/url/domain | **High** | Healthy; best live signal |
| ChatGPT tab titles | **High** when titled (“Schedule app…”, “Mac Device Auth…”) | Healthy |
| Cursor `ai_sessions.metadata_json.workspace_root_basenames` | **High** if hooks fire (`tracker` vs schedule folder) | Stale / not flowing this week |
| Mac `window_title` / `project_hint` | **High** if populated (IDE workspace in title) | **Broken empty** (likely Screen Recording / sampler) |
| CardKey token in title/URL | High if present | **Absent** for ACS-42/IP-16 |
| “Cursor is frontmost” alone | **Forbidden** as sole assigner | Would mis-attribute |
| Clock / alternating timers | **Forbidden** | Would invent switches |
| Paca status In Progress alone | Only eligibility, not which card | Both eligible |

---

## 3. Reliable evidence to distinguish ACS-42 vs IP-16

Scores must be **positive, content-based**, and **card-specific**. Generic “Development app open” never picks a card.

### 3.1 Proposed signal catalog (local lexicon + observed patterns)

Lexicon is **local config**, not written to Paca. Seed from card titles + known paths/ports; user-editable later.

**IP-16 (Activity Tracker) — positive signals**

| Weight tier | Examples (observed / expected) |
|-------------|--------------------------------|
| Strong | Tab title/url contains `Mac Activity Tracker`; URL host/port `127.0.0.1:8787`; path basename `tracker` in IDE title / `project_hint` / Cursor `workspace_root_basenames`; token `IP-16` |
| Medium | ChatGPT/doc titles mentioning Activity Tracker / Mac agent recovery / device-auth for tracker; local files under `~/Desktop/tracker` (basename only in stored title) |
| Weak (supporting only) | Overlap with Cursor focus **while** a strong/medium IP-16 signal is already active in the same resolution window — never alone |

**ACS-42 (Schedule Management) — positive signals**

| Weight tier | Examples |
|-------------|----------|
| Strong | Tab/file title “Schedule Management”; URL `127.0.0.1:5173`; path `schedule mgmt` / `schedule%20mgmt`; ChatGPT “Schedule app context”; token `ACS-42` |
| Medium | Teams/SharePoint titles with Schedule / NGrid / AI Contractor Schedule (when string present); design HTML under schedule folder |
| Weak | Cursor/Chrome focus only while strong/medium ACS-42 signal already present |

**Neutral / never card-assigning alone**

- loginwindow, Finder, System Settings, WhatsApp
- Generic Teams/Outlook without project keywords
- Cursor or Chrome open with empty title and no overlapping distinctive tab
- Heartbeats, idle

### 3.2 What is *not* reliable enough

- Alternating ACS-42 ↔ IP-16 on a timer.
- “Two IP cards → split 50/50.”
- “Cursor open → IP-16” (user forbids; Cursor is used for both projects).
- Rewriting closed historical intervals’ `card_key` after the fact.
- Inferring from story points or Paca API fields beyond eligibility.

---

## 4. Proposed detection & attribution logic

### 4.1 Design principles

1. **Eligibility gate:** Only In Progress (or sticky-eligible) assigned cards are candidates.
2. **Evidence over sticky default when multi-candidate:** If ≥2 candidates, do **not** silently dump all measured time on the sticky card.
3. **Exclusive resolution:** Each measured exclusive slice → one card, or Uncertain (insufficient / conflicting), never two cards.
4. **Forward-preserving history:** Do not UPDATE past `paca_attribution_intervals` rows to change cards. Optional: close *current* open interval and open a new one when evidence warrants a switch (`closed_reason = evidence_switch`).
5. **Manual sticky wins as override** for a short grace / until contrary strong evidence (see below).
6. **No time-based flip-flop:** switches require evidence state change, with dwell/cooldown.

### 4.2 Operating modes

#### Mode A — Single eligible IP card

Keep today’s behavior: sticky (manual or auto) attributes all intersecting measured time. Unchanged.

#### Mode B — Multiple eligible IP cards (ACS-42 + IP-16 case)

Replace “sticky covers everything” with **evidence-resolved attribution** for reports and for optional live sticky alignment.

**Per measured exclusive slice** `[t0, t1]` (same pieces weekly/card-wise already build):

1. Collect overlapping evidence: engaged tabs, app session titles/hints, Cursor AI session metadata overlapping the slice (evidence only — AI adds **no** seconds).
2. Score each candidate card → `score(card)`.
3. Decision:

| Condition | Outcome |
|-----------|---------|
| Top score ≥ **STRONG_THRESHOLD** and lead over #2 ≥ **MARGIN** | Attribute slice to top card |
| Two+ cards both ≥ STRONG_THRESHOLD or lead < MARGIN | **Ambiguous / Uncertain** (review) — do not invent |
| No card reaches **MIN_THRESHOLD** | **Uncertain** (not sticky default) |
| Manual sticky selected within grace **and** sticky score ≥ MIN or no contrary strong evidence | Prefer sticky (user intent) |
| Contrary card has Strong exclusive evidence | Attribute to contrary card; optionally trigger sticky switch |

**Important:** Under Mode B, “sticky alone with zero distinctive evidence” → **Uncertain**, not ACS-42. That stops IP-16 starvation without inventing IP-16 time.

#### Mode C — Live sticky alignment (optional but recommended)

Periodic or on evidence change (e.g. after tab/session ingest, or 30–60s poll):

- If resolved “active card” ≠ current sticky and confidence is Strong + margin + **dwell ≥ N seconds** of consistent evidence:
  - Call existing `selectPacaTask` (closes prior with `evidence_switch`, opens new).
- Cooldown after switch (e.g. 2–5 minutes) unless Strong contrary evidence persists.
- Never switch on Weak signals or Cursor-only.
- UI banner: “Switched sticky to IP-16 based on Mac Activity Tracker / tracker workspace evidence (local only).”

This satisfies “when I switch to IP-16 work, attribute to IP-16” **and** “when I return to Schedule, attribute to ACS-42” without clock alternation.

### 4.3 Scoring sketch (implementation detail later)

```text
score(card) =
  Σ strong_hits * W_strong
+ Σ medium_hits * W_medium
+ Σ weak_hits * W_weak   # weak only if strong|medium already > 0 for that card
```

- Match cardKey as whole token (existing `suggestPacaTasksFromEvidence` regex).
- Match lexicon terms against tab title/url/domain and sanitized window_title/project_hint (case-insensitive).
- Match Cursor `workspace_root_basenames` / path basenames to lexicon project folders.
- Cap weak contribution so Cursor-alone cannot win.

Suggested starting thresholds (tune with tests, not production guesswork):

- `W_strong=3`, `W_medium=2`, `W_weak=0.5`
- `MIN_THRESHOLD=2`, `STRONG_THRESHOLD=3`, `MARGIN=2`
- Dwell before live switch: **90s** continuous preference; cooldown **120s**

### 4.4 Duplicate-time prevention

- Continue exclusive interval union for measured seconds.
- Mode B assigns each slice to **one** bucket only.
- Live sticky switch uses existing close-then-open; intervals abut, do not overlap.
- Do not attach the same slice to sticky ACS-42 **and** evidence IP-16.

### 4.5 Historical records

| Action | Allowed? |
|--------|----------|
| Leave closed intervals as-is | **Yes** (required) |
| Rewrite past `card_key` / measured history in PG | **No** |
| Change how **future** report builds score Mode B slices (including still-open sticky era after deploy) | **Yes**, with cutoff `evidenceAttributionFromMs = deploy time` so pre-fix days stay sticky-only |
| Reset PostgreSQL / rotate Paca credentials | **No** |

Recommendation: **cutoff timestamp** so Nov 18–deploy sticky ACS-42 mis-bins stay historically sticky-attributed; from cutoff forward, Mode B applies. Document cutoff in UI notes.

### 4.6 Enabling capture (supporting, not card invention)

Evidence quality today is limited by empty window titles. Plan includes **non-destructive** diagnostics/fixes after this plan is approved:

1. Verify macOS Screen Recording permission for MacActivityAgent (titles need CGWindowList names).
2. Confirm Cursor hooks still POST to `/api/ai-capture/cursor-hook` (workspace basename → IP-16 lexicon).
3. Do **not** treat fixing titles as assigning cards by themselves — only as better inputs to the scorer.

---

## 5. End-to-end behavior examples (ACS-42 ↔ IP-16)

| User activity | Evidence | Attribution |
|---------------|----------|-------------|
| Chrome on `127.0.0.1:8787` “Mac Activity Tracker” | Strong IP-16 | **IP-16**; sticky may switch after dwell |
| Chrome on ChatGPT “Schedule app context” | Strong ACS-42 | **ACS-42** |
| Cursor frontmost, titles empty, no distinctive tab | None | **Uncertain** (Mode B) — not ACS-42 by sticky default |
| Cursor + hooks `workspace_root_basenames=tracker` overlapping | Strong/medium IP-16 | **IP-16** |
| File `schedule mgmt/...Design.html` | Strong ACS-42 | **ACS-42** |
| Teams chat without schedule/tracker keywords | None | **Uncertain** |
| Both Schedule tab and Tracker tab overlapping same second | Conflict | **Ambiguous/Uncertain** |
| User manually selects IP-16 | Manual override | **IP-16** until clear/switch/contrary strong+dwell |

---

## 6. Limitations (explicit)

1. **Without distinctive content**, multi-card time becomes Uncertain — may under-count both cards vs today’s over-count on ACS-42. Correct per “do not invent.”
2. **Empty IDE titles** hide Schedule vs Tracker coding until Screen Recording / hooks work; browser tabs remain the main live signal.
3. **ChatGPT titles** can lag or be wrong if the user reuses a Schedule chat for tracker questions (observed: same ChatGPT URL used for Schedule and Mac Device Auth titles) — medium confidence; conflicting titles in one conversation → prefer Uncertain or last engaged title only with dwell.
4. **Lexicon is environment-specific** (ports 8787 vs 5173, folder names). Wrong lexicon → wrong card; ship as local config with safe defaults from card titles, not hard-coded only to this machine without documentation.
5. **Live sticky switch lag** (dwell + cooldown) means short hops may stay Uncertain or prior card briefly — better than flip-flop.
6. **Pre-cutoff history** remains ACS-42-sticky for dual work; reports will not silently rewrite last week.
7. **Phase classification** (Planning vs Development) is **out of scope** of this plan except that card assignment changes which card receives phases; phase bugs from the audit are separate.
8. **Does not write to Paca** — local attribution only, same as today.

---

## 7. Implementation outline (after plan approval only)

Ordered work; no code until approved:

1. **Local card evidence lexicon** module (load assigned In Progress cards + optional `card_evidence_lexicon.json` overrides).
2. **`scoreCardsForInterval(db, t0, t1, candidates)`** — pure function + unit tests (Schedule tab → ACS-42; Tracker :8787 → IP-16; Cursor-only → none; conflict → tie).
3. **Wire Mode B into** `weeklyTimeReport` / `cardWiseTimeReport` attribution loop (with deploy cutoff); map insufficient → existing Uncertain/Ambiguous buckets.
4. **Optional live aligner** calling `selectPacaTask` with `evidence_switch` + dwell/cooldown; UI notice.
5. **Extend `suggestPacaTasksFromEvidence`** to lexicon (not only cardKey) for UI suggestions — still not silent invent.
6. **Capture hygiene** (titles/hooks) as separate small tasks if needed for signal health.
7. **Regression tests:** multi-IP sticky ACS-42 + Tracker tab slice → IP-16; no double count; single-IP unchanged; manual select preserved; no PG wipe / no credential touch.

**Non-goals for this fix:** historical JSONL replay, Paca credential changes, phase-classifier redesign, inventing Development minutes.

---

## 8. Success criteria

- Working on Activity Tracker with strong evidence (e.g. `:8787` / `tracker` workspace) attributes measured exclusive time to **IP-16**, not ACS-42.
- Returning to Schedule evidence attributes to **ACS-42**.
- Cursor-only / empty evidence under dual IP → **Uncertain**, not a guessed card.
- No second counted on both cards.
- Closed historical intervals unchanged; no credential/DB reset.
- Manual sticky select/clear still works.

---

## 9. Decision gate

**This document is the approach. No code, schema, credential, or data changes have been made in this step.**

Next step after your approval: implement Mode B scoring + cutoff + tests, then optional live sticky aligner, then capture hygiene if titles remain empty.
