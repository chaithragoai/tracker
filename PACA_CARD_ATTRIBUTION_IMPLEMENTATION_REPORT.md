# PACA Card Attribution Implementation Report

**Date:** 2026-11-20  
**Plan:** `PACA_CARD_ATTRIBUTION_FIX_PLAN.md`  
**Forward cutoff:** `2026-11-20T05:35:00.000Z` (`EVIDENCE_ATTRIBUTION_FROM_ISO`)

---

## Summary

Evidence-based card attribution (Mode B) and live sticky alignment (Mode C) are implemented and verified against PostgreSQL + report APIs.

Live verify confirmed:

1. **Schedule → ACS-42** sticky + report attribution with Schedule Management / `:5173` evidence.  
2. **Activity Tracker → IP-16** automatic sticky switch (`closed_reason=evidence_switch`) and card-wise time on IP-16 while Tracker tabs/sessions were present.  
3. **Return to Schedule → ACS-42** sticky switch again after Schedule-only evidence.  
4. **Weak/conflict → Uncertain** (excluded from cards; not dumped onto sticky).  
5. **One open sticky interval** at all times during switches.  
6. **Historical IP-16 Oct interval unchanged.**

---

## Files changed

| File | Change |
|------|--------|
| `src/services/cardEvidenceAttribution.js` | **New** — lexicon load, scoring, Mode B slice resolve, Mode C aligner |
| `card_evidence_lexicon.json` | **New** — local ACS-42 / IP-16 keyword & path lexicon |
| `src/services/pacaAttribution.js` | `selectPacaTask(..., { closedReason })`; lexicon-aware `suggestPacaTasksFromEvidence` |
| `src/services/weeklyTimeReport.js` | Mode B resolve + cutoff boundary |
| `src/services/cardWiseTimeReport.js` | Mode B resolve + `excluded.uncertainSeconds` |
| `src/http.js` | Evidence-align GET/POST; schedule align after tab/app ingest |
| `src/index.js` | 30s evidence-align poll |
| `test/cardEvidenceAttribution.test.js` | **New** — pure + PG regression tests |
| `scripts/live-verify-card-evidence.mjs` | Live ACS-42 ↔ IP-16 verification helper |

**Not changed:** Paca credentials, Chrome/Mac device auth, PostgreSQL schema, unrelated reporting math.

---

## Detection logic implemented

### Lexicon (local only)

- **IP-16 strong:** `Mac Activity Tracker`, `:8787`, `activity tracker`, project basename `tracker`, …  
- **ACS-42 strong:** `Schedule Management`, `:5173`, `schedule app context`, `schedule mgmt`, …  
- Cursor / empty-title alone → **score 0** (blocked).

### Scoring

`score = strongHits×3 + mediumHits×2 + weak×0.5` (weak only after content; synonym hits capped).

### Mode B (reports, post-cutoff, ≥2 In Progress cards)

| Result | When |
|--------|------|
| Attribute to winner | Strong score + lead + not dual strong-tier conflict |
| Uncertain | Below threshold / no clear winner / Cursor-only |
| Ambiguous | Two+ cards with **strongHits ≥ 1** each |
| Legacy sticky | Slice midpoint **before** cutoff |

Pre-cutoff slices keep sticky-only rules (history preserved).

### Mode C (live sticky)

- Poll / ingest triggers `maybeAlignStickyFromEvidence`.  
- Requires clear winner + **90s dwell** + **120s cooldown** (defaults).  
- Switches via existing `selectPacaTask` with `closedReason: 'evidence_switch'`.  
- Never switches on timer alone or Cursor-open alone.

---

## Tests performed and results

### Automated (`docker exec … node --test test/cardEvidenceAttribution.test.js`)

**8/8 passed**, including:

- Schedule tab → ACS-42  
- `:8787` Tracker → IP-16  
- Cursor-only → uncertain  
- Dual strong Schedule+Tracker → ambiguous  
- Workspace `tracker` → IP-16  
- Pre-cutoff sticky vs post-cutoff IP-16  
- Live align ACS→IP→ACS, one open interval, closed history untouched  
- Weekly post-cutoff Tracker slice → IP-16 attributedSeconds > 0, ACS-42 = 0 for that slice  

### Live PostgreSQL + API (2026-11-20 ~05:44–05:46Z)

| Step | Result |
|------|--------|
| Sticky before | ACS-42 open `e2ba138f…` since 2026-11-18 |
| Insert Tracker tab+Chrome 120s; align | **Switched to IP-16** (`evidence_switch`) |
| Open intervals | **1** |
| IP-16 Oct history `0627b3c7…` | **Unchanged** (`clear` 2026-10-28) |
| Card-wise (with verify sessions present) | **ACS-42 1478s**, **IP-16 236s**; `uncertainSeconds` 319 |
| Weekly day 2026-11-20 (same window) | ACS-42 planning 1457; **IP-16 planning 131** (+ attributed) |
| Schedule-only evidence; align | **Switched back to ACS-42** |
| Open intervals | **1** |

Verify temp `live-ev-*` tab/app rows were deleted afterward (attribution **intervals** kept as real switch history).

---

## Actual time attribution (ACS-42 vs IP-16)

### During live verify (sessions still in PG)

- **IP-16** received measured card-wise time (**~236s**) while sticky was IP-16 and Tracker evidence was present — first non-zero IP-16 day attribution this week from dual-card work.  
- **ACS-42** retained pre/other post-cutoff classified time; weak multi-IP slices went to **Uncertain** (~319s excluded), not silently to ACS-42.

### After cleanup / final sticky ACS-42

- Sticky active: **ACS-42** (open interval after return switch).  
- Closed chain:

```text
IP-16  2026-10-19 → 2026-10-28  clear          (unchanged history)
ACS-42 2026-11-18 → 2026-11-20T05:44:44Z  evidence_switch
IP-16  2026-11-20T05:44:44 → 05:45:55Z  evidence_switch
ACS-42 2026-11-20T05:45:56Z → OPEN
```

---

## Historical records preserved

| Record | Status |
|--------|--------|
| IP-16 `0627b3c7…` Oct interval | Unchanged |
| Closed intervals’ `card_key` | Not rewritten |
| Pre-cutoff report slices | Sticky-only (legacy) |
| PG schema / credentials | Untouched |

Note: The long ACS-42 sticky `e2ba138f…` was **closed forward** at the first live evidence switch (`evidence_switch`). That is intended Mode C behavior, not a rewrite of a previously closed row. A brief test-damage incident (synthetic `nowMs` in 2099) was repaired before live verify by restoring `e2ba138f` open; subsequent switches are authentic.

---

## Remaining limitations

1. **Empty IDE window titles** still limit Cursor project detection until Screen Recording / titles populate.  
2. **Cursor hooks** must fire for `workspace_root_basenames` evidence.  
3. **Dwell 90s / cooldown 120s** delay live sticky switches (by design).  
4. **Uncertain under multi-IP** when evidence is weak — may under-count vs old sticky-everything behavior.  
5. **Sibling In Progress cards** (e.g. other ACS-*) can still dilute scores if lexicon terms overlap; strong-tier conflict rules and lexicon defaults mitigate this.  
6. Server image is not volume-mounted — deploy was via `docker cp` + restart; rebuild image for permanence.  
7. Host `better-sqlite3` binary is broken; PG tests must run **inside** the server container.

---

## Success criteria checklist

| Requirement | Met? |
|-------------|------|
| Evidence detects ACS-42 vs IP-16 | Yes |
| Clear winner switches sticky via `selectPacaTask` | Yes (PG) |
| No Cursor-only / timer-only switch | Yes |
| Weak/conflict → Uncertain | Yes (reports + excluded) |
| No duplicate open intervals / double-count | Yes (open_n=1; exclusive slices) |
| History preserved; forward cutoff | Yes |
| No credential / schema changes | Yes |
| DB + report confirmation | Yes (see live table above) |
