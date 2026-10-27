# CORRECTED STRATEGY AUDIT (Beta 0.1.15, `7ec83e8` + fixes)

Follow-up to `STRATEGY_LAB_ENGINE_AUDIT.md`. The first audit classified five rules as
nonexistent because they were absent from current docs. That was premature: the founder
directed reconciliation against historical sources. This correction does that work.

## 1. Historical sources consulted

| Source | Coverage |
|---|---|
| `docs/strategy/STRATEGY_SPEC.md` (sole strategy doc) | Domain model (§§3–7), HOD/Hammer window, SHORT_AVAILABILITY UNDECIDED |
| `DIZER_CANONICAL_STRATEGY_CORRECTION_REPORT.md` (Oct 24, `d8d4d58`) | Authoritative rule-by-rule correction: Hammer window, attempts/reset, Volcano eligibility, Floor Break, time rules, confirmations, stops, profit-taking, ATR/sizing, unresolved list |
| `d8d4d58` tree (all reports + code at Oct 24) | Full-text sweeps for all five rules |
| `recovery/engine.ts.final-2026-10-22.ts` + `recovery_engine/engine.0363…ts` | Historical PRODUCTION engine behavior (recovered snapshots) |
| Git history (25 commits) + `git log -S` | Rule introduction/removal traces |
| Founder conversation / continuation handover | **Not found anywhere in the workspace** (repo, docs, recovery dirs, root). Requested below if it exists elsewhere. |

## 2. Reconciliation of the five rules (real engine tests for each)

### R1 — Spread maximum $0.01 → HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED
Sweeps of every historical report, the canonical correction, STRATEGY_SPEC, both
recovery engines, and all of `src/paper` at both `d8d4d58` and HEAD: zero hits for a
spread gate. Only tick-size display exists. No test can be written for a rule with no
definition — there is nothing to run. If the founder holds the approval, the missing
source is requested (exact wording, gate location, refusal code).

### R2 — Two-Strike Rule → VERIFIED CORRECT (definition recovered, implementation matches)
Recovered historical definition (three agreeing sources — canonical report "FAILED
ATTEMPTS: MAX…=TWO … increments only on stop fills of Hammer legs"; Oct 22 recovery
engine `markAttemptFailed` + `stoppedSinceEntry` guard identical to HEAD; current
`engine.test.ts` §4/§5 + `hitAllStops` helper): **two failed Hammer attempts per key
level block the third; one failure = the first stop-leg fill of a stop-out (partial or
full — the second leg is suppressed by `stoppedSinceEntry`); reset only on realized
profit from that level's Hammer lots.** The "FULL_STOP-only STRIKE" helper comment is
stale prose contradicted by the recovery engine, the canonical report, and pinned
tests — it is a docs nit, not an engine mismatch. No engine change made.

### R3 — Floor Break late-entry rejection beyond 0.5 observed ATR → HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED
Zero hits in all historical sources and both trees (`LATE_ENTRY`/0.5-ATR: no reason
code, no detector, no test). The existing cutoff architecture (10:00 Floor, 11:30 new
trades, 09:31 Volcano) is the complete historical time-gate set. Missing source
requested if approved elsewhere.

### R4 — Floor Break ADD limit → VERIFIED CORRECT (alleged alternative has no source)
The `d8d4d58` (Oct 24) engine **already** enforced `MAX_ADDS_PER_SEQUENCE = 2` with the
identical refusal text — predating all 0.1.13–0.1.15 work. The alleged approved rule
("unlimited successful ADDs; block after two failed ADD NEW stops") appears in no
historical source, and no "failed ADD NEW stop" counter exists in any tree (only the
2-add cap + 1R incremental gate + VWAP one-allowance). Refused ADDs are verified to
change nothing (probe P5: flags retained, no shares, no `re-armed`). **No mismatch:
implementation matches the historical implementation.** The alleged rule is marked
HISTORICAL SOURCE UNAVAILABLE.

### R5 — Volcano second-chance / disarm → HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED
Zero hits (`second chance`, `manual rearm`, `unconfirmed` gating) in all sources. The
manual ARM/DISARM control is user-driven and never auto-disarms on unconfirmed breaks
(verified in code + native trials). Missing source requested if approved elsewhere.

## 3. Corrected matrix (deltas vs the first audit)

| # | Rule | Verdict |
|---|---|---|
| 1 | Volcano core (entry, confirmation, timing, $5, stop, management) | VERIFIED CORRECT |
| 2 | Hammer core (window, 50/50, partial→RE-ENTRY, VWAP add + limit, sizing) | VERIFIED CORRECT |
| 3 | Floor Break core (entry, confirmation, cutoff, retry, ADD 75/25, 2-add cap) | VERIFIED CORRECT |
| 4 | Shared (sizing/ATR, +4R/+10R, milestone reset, VWAP trail/merge, EOD in-engine, persistence, no-look-ahead, stale-data, L2/T&S restraint, paper-only, REVERSAL) | VERIFIED CORRECT |
| 5 | Two-Strike Rule (recovered: 2 failed attempts/level, first-fill counting, profit-only reset) | VERIFIED CORRECT |
| 6 | Spread $0.01 cap | HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED |
| 7 | 0.5-ATR late-entry rejection | HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED |
| 8 | Unlimited ADDs + failed-ADD-stop block | HISTORICAL SOURCE UNAVAILABLE · current 2-add cap VERIFIED CORRECT |
| 9 | Volcano second-chance / auto-disarm | HISTORICAL SOURCE UNAVAILABLE · NOT IMPLEMENTED |
| 10 | Floor clean-flush, short availability, buying-power multiplier, Hammer price definition | REQUIRES FOUNDER DECISION (unchanged, parked) |

**No VERIFIED MISMATCH found: in no case does the implementation contradict a
verified approved rule.** The one behavioral nuance surfaced (stale FULL_STOP-only
comment vs first-fill counting) resolves in favor of the implementation — three
historical sources agree with the code.

## 4. Audit fixes implemented (S1–S4)

- **S1 (replay verdicts + default):** `ReplayLabPanel` now shows a per-step LAST
  VERDICT readout (signal → events, or refusal codes) plus a full-session fill
  summary (`ENTRY:n · ADD:n · …`), enables rejection logging in the replay engine,
  and defaults to Volcano LONG @ 770.00 — verified on the real session as ENTRY →
  ADD → TAKE_PROFIT_4R → FULL_STOP plus re-entries. Browser test extended
  (8/8 PASS, zero page errors).
- **S2 (paper-only placeholders):** the four `expect(true)` tests now assert real
  behavior — RiskEngine prototype has sizing/checks and no order verbs; the store's
  engine is a `PaperExecutionEngine` instance; engine+store expose no broker verbs;
  a full entry-to-journal snapshot contains no LIVE marker and settings carry no
  live flag. Full boundary file green (11/11).
- **S3 (same-print conflicts):** documented at the `DETECTORS` registry (level-major,
  first-signal-wins, no priority specified — do not read seniority into the order)
  and pinned by adversarial probe P1 (both orders). No priority invented.
- **S4 (`applyVwapProtection`):** audited — dead in production (only its own tests
  import it; the engine uses 75/25 reallocation + merge). **Recommendation: REMOVE**
  the export and migrate its four unit tests to the live 75/25 path (or delete them
  if covered: `stops.test.ts` T-series already covers 75/25 lineage). Not removed in
  this pass — awaits founder confirmation since test files reference it.

## 5. Test evidence this round

- Adversarial probes: 8/8 (`adversarialProbes.test.ts` + P7 REVERSAL).
- Interaction: replay-lab 8/8 in a real browser (S1 default verified firing).
- Full gates: **156 files / 2518 passed** (3 skipped) · `tsc` 0 errors · `cargo check`
  clean (pre-existing warnings only). No strategy-code behavior changed by the audit
  fixes (UI defaults, test bodies, one comment).

## 6. Deliverables & requests

- Corrected matrix above; no release built; user data and installers untouched.
- **Requested missing sources:** (a) the founder conversation / continuation handover,
  if it exists outside this workspace; (b) exact wording/approval for R1, R3, R5, and
  the R4 alternative, if they were approved anywhere recoverable.
- **Founder decisions still open:** D1 same-print priority · D2 `applyVwapProtection`
  removal · D3 specify-or-strike R1/R3/R5/R4-alt · D4 clean-flush, short availability,
  buying power · standing: live fills/EOD observation.
