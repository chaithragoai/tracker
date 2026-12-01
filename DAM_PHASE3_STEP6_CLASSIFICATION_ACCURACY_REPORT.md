# DAM Phase 3 – Step 6: Work Classification Accuracy Improvement

**Date:** 2026-11-30 (IST ~15:20–16:00)  
**Prior:** `DAM_PHASE3_STEP5_REAL_WORLD_CAPTURE_VERIFICATION.md` (PARTIAL — Planning-heavy / Documentation=0 / large Unclassified)

---

## Final verdict: **PARTIAL**

Classification rules were audited and improved with evidence-based path/tool scoring. Automated tests (**16/16** including prior tab tests) pass. Live weekly/card-wise **replay** (no PG history rewrite) shows **Documentation 0 → 648s** today from real `.md` Cursor edits, Development adjusted accordingly, measured↔eligible+review still reconciles, sticky **IP-16** unchanged, AI still adds no working time.

Not SUCCESSFUL: prior coding week remains Planning-dominated (no titles/hooks then); Testing **NOT VERIFIED** live; Planning and Unclassified buckets remain large; cannot claim high overall accuracy.

---

## 1. Root causes (audit)

| Cause | Effect |
|-------|--------|
| `CODE_FILE_RE` included **`.md`** | Markdown titles scored as “code file” |
| Doc detection used `/\.md$/` | Failed on Cursor titles `file.md — tracker` → **no Documentation** |
| `scoreToolEvent` treated all Write/edits as **Development** | Report/PRD edits mislabeled Development |
| AI phase refine allowed **planning** to override **development** | ChatGPT/DAM prompts with “requirements/plan/architecture” demoted coding windows |
| Broad `\btest\b` in shell scoring risk | Over-eager Testing (tightened to runners) |
| Pre–Step 1 empty window titles + no hooks | Nov 23–27 eligible time had almost no file/tool evidence → Planning/uncertain |

Decision sites: `classifyWorkKind` (`workUnderstanding.js`) + `scoreAiEvidence` / `scoreToolEvent` (`workClassification.js`) → `classifySegment` in weekly/card-wise reports. AI tools are evidence only; durations stay app-focus exclusive of idle.

---

## 2. Existing logic (before)

- Categories from apps/tabs/notes/AI → `categoryToPhase` (low confidence → uncertain).
- Cursor Write/file_edit → always Development weight 7–8.
- Strong Dev tools could force Development; else AI `bestPhase` could set Planning even over Development.
- Review/uncertain preserved when evidence weak.

---

## 3. New classification rules

| Phase | Evidence (requires strength; not filename alone) |
|-------|--------------------------------------------------|
| **Development** | Source extension in title/path; Write/StrReplace/`file_edit` on source; weak Shell without test runners |
| **Documentation** | `.md`/README/PRD/report paths; Write/`file_edit` on docs; title `file.md — app` |
| **Testing** | `node --test`, jest/pytest/playwright/vitest/`npm test`, etc.; test-file edits; **not** bare Shell |
| **Debugging** | Tool failures, debug keywords, meaningful errors |
| **Research** | Reference sites / unclear AI chat |
| **Planning** | Meetings → planning; requirement/roadmap chat **without** hard file/tool evidence |
| **Uncertain** | App-only / insufficient evidence → review (unchanged) |

**Guards:** Planning chat cannot demote Development/Documentation/Testing/Debugging; doc edits outweigh planning wording; AI adds no seconds; sticky attribution untouched.

---

## 4. Files changed and backups

**Backup:** `backups/classification-before-phase3-step6-2026-11-30T09-54-59Z/`  
(`workClassification.js`, `workUnderstanding.js`)

| File | Change |
|------|--------|
| `src/services/workClassification.js` | Path kind helpers; edit-by-path; test-runner RE; strong doc/test scores; planning outweighed by edits |
| `src/services/workUnderstanding.js` | Source vs doc titles; phase refine guards |
| `test/workClassificationAccuracy.test.js` | **New** — scenarios 1–11 + guards |

**Deploy:** `docker compose build tracker-server` + `up -d --no-deps --force-recreate tracker-server` (Postgres volumes untouched).

---

## 5. Before-and-after comparison

### Replay note

Reports recompute classification from existing PG sessions/events/tools. **No historical rows rewritten.** Figures are **live API replay estimates** after server image update. Measured seconds drift slightly as the clock advances.

### Today (week starting 2026-11-30) — card-wise phases

| Phase | Before (s) | After (s) | Δ |
|-------|------------|-----------|---|
| Planning | 2335 | 2335 | 0 |
| Development | 2460 | 1843 | −617 |
| Documentation | **0** | **648** | **+648** |
| Research | 145 | 145 | 0 |
| Debugging | 5 | 5 | 0 |
| Testing | 0 | 0 | 0 |
| Unclassified | 2945 | 2945 | 0 |

Eligible weekly categories moved similarly (Documentation **0 → 648**; Development **2454 → 1836**). Review **2945** unchanged.  
`measuredEqualsEligiblePlusReview`: **true** before and after. `aiAddsNoWorkingTime`: **true**. Sticky **IP-16** unchanged.

### Prior week (2026-11-23–29) — eligible categories

| Phase | Before | After |
|-------|--------|-------|
| Planning | 21760 | 21760 |
| Development | 0 | 0 |
| Documentation | 0 | 0 |
| Research | 910 | 910 |

**Unchanged** — expected without titled sessions / Cursor hooks in that window. Historical Development under-count is **not** fixed by classifier alone.

---

## 6. Automated test results

```
node --test test/workClassificationAccuracy.test.js test/classifySegmentTabs.test.js
→ 16/16 PASS
extension/test/outbox.test.js → 8/8 PASS
```

Covered: source→Dev, test runner→Testing, markdown/PRD→Docs, planning/research/debugging, uncertain, mixed paths, hash dedupe, attribution-neutral, bare shell ≠ Testing, planning cannot override source Development.

---

## 7. Live verification

| Check | Result |
|-------|--------|
| Real Cursor coding evidence (hooks Write/Shell on tracker) | **Verified** — hooks log ok; Development still present (~1843s) |
| Real document editing (`.md` report Writes with `path_basename`) | **Verified** — Documentation **648s** appears in reports |
| Real automated test execution as employee work | **NOT VERIFIED** (no dedicated live test-suite focus window claimed) |
| PostgreSQL | Unchanged schema; AI/chat sessions intact; no destructive writes |
| Daily/weekly recon | **OK** |
| AI evidence ≠ working time | **OK** |

---

## 8. Regression results

| Area | Status |
|------|--------|
| MacActivityAgent PID 74031 | OK |
| Cursor hooks | OK (live) |
| ChatGPT live rows (`6b0d3b16-…`) | OK (4 messages retained) |
| Extension disk 0.3.6 | OK (Profile 1 SW reload still ops item from Step 5) |
| Outbox unit tests | OK |
| PACA sticky IP-16 | OK |
| Reports math | OK |

---

## 9. Remaining limitations

1. Large **Unclassified/review** (~2945s today) when evidence is weak — intentional.  
2. **Planning** still large (ChatGPT / meeting-like / keyword windows without hard files).  
3. **Historical** title-less weeks stay Planning-heavy.  
4. **Testing** improved in rules/tests only — not live-proven this step.  
5. Mixed windows still approximate one phase per slice.  
6. Not 100% accuracy.

---

## Verdict rationale

**PARTIAL** — real improvement on Documentation vs mislabeled Development, with tests and reconciling live reports, without breaking attribution or inventing time. Remaining Planning/Unclassified volume and unverified Testing, plus unchanged historical week, block SUCCESSFUL.
}