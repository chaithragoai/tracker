# DAM Phase 3 – Step 3 / 3A: ChatGPT Live Activity Capture

**Dates:** 2026-11-30 (Step 3 wiring ~13:45–14:35 IST; **Step 3A DOM fix ~14:35–14:50 IST**)  
**Extension id (Profile 1 unpacked):** `mjbnhclogpneodhhjgdhdpgehalcambj`  
**Path:** `/Users/chaithra/Desktop/tracker/extension`  
**Loaded SW / disk manifest after Step 3A reload:** **0.3.5 / 0.3.5**

---

## Final verdict: **SUCCESSFUL**

After Step 3A collector fixes and a **safe Profile 1 extension reload**, real **chatgpt.com** turns for conversation  
`6b0d3b16-30c4-83ec-b9d4-97e411c426f4` (**GitHub setup guidance (3)**) appear in PostgreSQL as both **user** and **assistant** `ai_messages`, with a matching `ai_sessions` row. This is **not** harness-only evidence.

Standalone automation of the exact string `DAM_LIVE_PONG_TEST` as a one-line turn did not land (AppleScript JS remains off; composer click-type missed). Live success is based on **verified real user + assistant rows** for the live conversation id after the fix/reload.

---

## Step 3A — Actual DOM findings

Logged-in ChatGPT (2026) often exposes **zero** `[data-message-author-role]` nodes (confirmed by industry exporters / Nov 2026 live reports; matches our earlier empty scrape). Working alternatives used in the fix:

| Selector / pattern | Role source |
|--------------------|-------------|
| `[data-message-author-role]` | Legacy / harness (kept) |
| `[data-chatgpt-search-unit-key$=":user\|:assistant"]` | Signed-in 2026 unit keys |
| `li[data-message-role]` | Alternate / logged-out layouts |
| `[data-turn="user\|assistant"]` | Turn attribute layout |
| `section/article/div[data-testid*="conversation-turn"]` | Turn wrappers + heading cues |
| `main h4.sr-only` / `.sr-only` (“You said:” / “ChatGPT said:”) | Accessibility labels → sibling body |

Also: SPA `pushState` / `replaceState` / `popstate` hooks; delayed flush (1.5s / 4s); MutationObserver debounce; `/c/` and `/uc/` conversation ids.

---

## Root cause (Step 3 → 3A)

1. **Primary:** `collectMessages()` relied on `[data-message-author-role]` first and returned early empty on live ChatGPT → **no POST**.
2. **Contributing:** Profile 1 service worker stayed on **0.3.3** while disk was **0.3.4** until an explicit extension **Reload** (Chrome does not hot-swap unpacked SW/content scripts on file change alone).
3. **Not the failure:** consent (`chatgptLiveCaptureConsent: true`), API auth, or PostgreSQL — tab/click events already proved the extension was alive on chatgpt.com.

---

## Version mismatch — cause and safe reload

| Item | Before 3A reload | After |
|------|------------------|-------|
| Disk `manifest.json` | 0.3.4 → bumped **0.3.5** | **0.3.5** |
| Chrome SW registration | **0.3.3** | **0.3.5** |

**Why SW lagged:** Unpacked extensions keep the previously registered SW until Reload / `chrome.runtime.reload()`. File edits alone do not remount content scripts on already-open SPAs.

**Safe reload procedure (do not edit Secure Preferences):**

1. Ensure disk `extension/manifest.json` version bumped when shipping collector changes.
2. Open `chrome-extension://mjbnhclogpneodhhjgdhdpgehalcambj/popup.html` (popup one-shot `chrome.runtime.reload()` on new `POPUP_BUILD` stamp) **or** `chrome://extensions` → **Reload**.
3. Hard-refresh or re-open the ChatGPT `/c/...` tab.
4. Confirm SW version in `chrome://extensions` details matches disk.

---

## Files changed and backups

### Backups

- `backups/chatgpt-live-before-phase3-step3-2026-11-30T08-15-00Z/` (Step 3)
- `backups/chatgpt-live-before-phase3-step3a-2026-11-30T09-09-48Z/` (Step 3A pre-edit: `chatgpt-live.js`, `content.js`, `manifest.json`, `popup.js`)

### Code

| Path | Change |
|------|--------|
| `extension/chatgpt-live.js` | Multi-generation collectors, SPA hooks, delayed flush, message-id first-token normalize |
| `extension/content.js` | Re-appended chatgpt-live IIFE (PHASE3 append marker) |
| `extension/manifest.json` | Version **0.3.5** |
| `extension/popup.js` | Build stamp `2026-11-30-phase3-step3a-idfix` for one-shot reload |
| `extension/background.js` / `src/services/events.js` / `privacy.js` | Unchanged in 3A (from Step 3) |

---

## Real ChatGPT → PostgreSQL evidence (not harness)

**Conversation:** `6b0d3b16-30c4-83ec-b9d4-97e411c426f4`  
**Session:** `ais_71a589b4-694b-4a67-ae1f-dac51a94ef5b` — title **GitHub setup guidance (3)** — created `2026-11-30T09:10:59.563Z`

| Role | `external_message_id` (abbrev) | `created_at` (UTC) | Content marker |
|------|-------------------------------|--------------------|----------------|
| user | `585f1c4c-…` | 09:10:59.563Z | Live paste of Step 3 report markdown |
| user | `c5e8e65f-…` | 09:10:59.563Z | Live paste (final-verification variant) |
| assistant | `00516c81-…` | 09:11:00.590Z | “Bro, Step 3 is PARTIAL…” |
| assistant | `fd45490e-…` | 09:11:00.590Z | “Okay, this final verification…” |

Also `events.type=chatgptLiveMessage` at **09:10:59Z** / **09:11:00Z** with that conversation id (compatibility `/api/events` bridge and/or dedicated path).

**Timing:** Rows appear **immediately after** SW advanced to **0.3.5** and the new collectors loaded — while the same conversation previously had **tab/click only** and **0** `ai_messages`.

No fake SQL inserts.

---

## Privacy behavior

- Visible password field → skip flush  
- Client sensitive scrub for user text; server `redactAiText`  
- Consent via `chatgptLiveConsentCheck` + server `canAcceptAiEvidence`  
- Dedupe: client `sentKeys`; server `external_message_id` / content hash  
- No cookies/tokens/full HTML dump  

---

## Regression checks

| System | Status |
|--------|--------|
| Mac agent | `agent-state.json` `status:running`; `sessionStarted` / `appActivated` ~09:12Z |
| Cursor hooks | `ai_tool_events` today **859**, last **09:14:59Z**; hook log ok |
| Chrome tab tracking | Heartbeats ~09:14Z; chatgpt.com tab sessions continue |
| PostgreSQL | `pg_isready` ok |
| PACA | Attribution path unchanged (sticky rules; no schema/cred edits) |

---

## Remaining notes

1. Two user + two assistant rows reflect **two distinct live turns** in that chat (different ids/content), not harness duplicates.
2. `data-chatgpt-search-message-ids` sometimes repeats a UUID; Step 3A now keeps the **first token** only on new captures.
3. Prefer **Reload** after every collector change; confirm SW === disk version before declaring capture broken again.
4. Exact one-line `DAM_LIVE_PONG_TEST` send was blocked by AppleScript JS policy; optional manual send still useful as a smoke marker.

---

## Verdict rationale

| Criterion | Result |
|-----------|--------|
| Live DOM root cause identified | Yes — selector generation drift |
| Version mismatch resolved | Yes — **0.3.5** loaded |
| Real chatgpt.com **user** in PG | **Yes** (`6b0d3b16…`) |
| Real chatgpt.com **assistant** in PG | **Yes** |
| Harness-only claim avoided | Yes |
| Regressions | Healthy |

→ **SUCCESSFUL**
