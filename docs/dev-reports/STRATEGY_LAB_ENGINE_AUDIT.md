# INDEPENDENT STRATEGY LAB & ENGINE AUDIT (Beta 0.1.15, `516fb65` + probes)

**Role:** independent auditor. **Method:** docs archaeology, code tracing, 8 new
adversarial probes against the real engine, and a 22-scenario browser walk of the
running Strategy Lab. **No strategy code changed, no release built.**

Verdict key: **PASS** = approved rule implemented + exercised against the real engine
(positive and negative cases) · **PARTIAL** = implemented but with unapproved gaps ·
**UNDEFINED** = no approved definition and no implementation (correctly absent) ·
**NOT TESTED** = implemented but never exercised · **FAIL** = contradicts the spec.

## 1. Coverage matrix

### VOLCANO — PARTIAL (core PASS; retry + L2 set UNDEFINED)

| Rule | Impl | Lab | Test | Verdict |
|---|---|---|---|---|
| Entry: price above level + ≥1 bullish confirmation | `setups.ts:286` | `volcano-confirmed-long` | lifecycle-1, browser PASS | PASS |
| No confirmation → NO_CONFIRMATION, flat | `setups.ts` | `volcano-no-confirmation` | probe P6 (wrong-direction), browser PASS | PASS |
| Eligible from 09:31 ET | `timeRules.ts:69` | `volcano-not-eligible-at-open` | browser PASS | PASS |
| $5 minimum | `timeRules.ts:98` | `volcano-price-floor` | browser PASS | PASS |
| 11:30 cutoff blocks new entries, not management | `timeRules.ts` | `volcano-new-trade-cutoff`, `volcano-management-after-cutoff` | browser PASS (ENTRY+ADD @11:40) | PASS |
| Single 1-ATR stop, tick-rounded away | `stops.ts:138` | confirmed-long | lifecycle-1 ($100.09) | PASS |
| Direction permission (SHORT-only level refused) | `setups.ts:181` | — | domain suites | PASS |
| Failed-breakout retry policy | — | — | — | UNDEFINED (no docs, no impl) |
| L2 wall / full bullish-confirmation set | inert by design | BLOCKED note | — | UNDEFINED (correctly absent) |
| vs Hammer interaction | first-signal-wins (coincidental) | — | probe P1 pins order both ways | PARTIAL (works, no priority rule) |

### HAMMER — PASS (rejection price definition UNDEFINED, time window approved)

| Rule | Impl | Lab | Test | Verdict |
|---|---|---|---|---|
| 3-candle 2-min window, complete candles only | `hammerWindow.ts`, `setups.ts:374` | `hammer-window-expired` | browser PASS + E4/E8 suites | PASS |
| 50/50 ATR/HOD split stops | `stops.ts:99` | hammer01/02 visuals | lifecycle-2, browser PASS | PASS |
| Partial stop → special RE-ENTRY (stepped window) | `engine.ts` | — | lifecycle-2, probe asserts stepped flow | PASS |
| Full stop → flat, fresh ENTRY (not REENTRY) | `engine.ts:1997` | `hammer-entry-exit` | browser PASS | PASS |
| VWAP ADD, measured interesting volume, one-success limit | `engine.ts:1778` | `add-limit` visual | lifecycle-3, browser PASS | PASS |
| Stop management, sizing,ATR locked | `sizing.ts`, `atr.ts` | hammer02 matrix | suites + browser PASS | PASS |
| Rejection price-action definition | placeholder per SPEC §7 | — | — | UNDEFINED (time-box approved) |

### FLOOR BREAK — PASS (clean-flush UNDEFINED, correctly unimplemented)

| Rule | Impl | Lab | Test | Verdict |
|---|---|---|---|---|
| Break-below + selling confirmation, <10:00 ET | `setups.ts:590` | `floor-break-confirmed-short` | lifecycle-4, browser PASS | PASS |
| No confirmation → NO_CONFIRMATION | `setups.ts:612` | `floor-break-no-confirmation` | browser PASS | PASS |
| 10:00 ET cutoff | `timeRules.ts` | `floor-break-cutoff` | browser PASS | PASS |
| Stopout + retry, manual lower-level ADDs, 75/25 lineage | `engine.ts` | `floor-break-add-limit` (5/5) | lifecycle-4/5 | PASS |
| Max 2 ADDs (`ADD_LIMIT_EXCEEDED`) | `engine.ts:122` | add-limit visual | probe P5 (refused ADD keeps flags) | PASS |
| Clean-flush structure | `CLEAN_FLUSH_DEFINITION='UNDEFINED'` | BLOCKED note | lock assertion (lifecycle-6) | UNDEFINED (correctly absent) |
| "Failed-ADD strike limit" (mission §2 wording) | — | — | — | UNDEFINED (only the 2-add cap exists) |

### SHARED RULES

| Rule | Verdict |
|---|---|
| Risk sizing 1R/ATR, ATR never re-read, $0.50 sizing cap | PASS (suites + hammer02 matrix) |
| **Spread maximum $0.01** | **UNDEFINED — no docs, no implementation, no test.** The mission brief lists it as an audit item, but nothing in the repo defines or enforces it. Only tick-size display exists. |
| **Two-Strike Rule** | **UNDEFINED — removed/renamed.** Only `addCount` 2-add cap survives (`twoStrike` audit: 0 matches). Historical comments only. |
| **Late-entry rejection beyond 0.5 observed ATR** | **UNDEFINED — does not exist.** No reason code, no docs. |
| +4R/+10R (50% / 50%-of-remainder, base-risk dollars, one-shot) | PASS (lifecycle-7, §E, browser profit-targets 4/4) |
| ADD milestone reset (founder-approved 0.1.15) | PASS (addProfitMilestone both orders; probe P5 refused-ADD keeps flags) |
| VWAP trail monotonic + merge | PASS (browser trail 3/3 + merge 5/5, lifecycle-8) |
| EOD flatten (armed by default) | PASS in-engine (eod suites, lifecycle-10); **live-UNVERIFIED** (all sessions closed-market) |
| Restart persistence | PASS (lifecycle-11 export→restore→keep-trading; vwapAddRestart) |
| No look-ahead | PASS (complete-candle aggregation, window-causal scan, replay determinism) |
| Stale data (DELAYED/FEED_SILENT, stops suspended, entry refused) | PASS (timestampFreshness, stale-feed browser PASS) |
| Missing L2/T&S | PASS as restraint (inert + double-locked + absence asserted; no fabrication) |
| Paper-only enforcement | **PARTIAL** — behavioral checks PASS (`submitOrder` absent on engine/store); but `paperOnlyBoundary.test.ts:75-99` contains **four `expect(true).toBe(true)` placeholders** that prove nothing, and `liveOrderBoundaryScan` is a **source-text scan**, not execution. |
| Opposite-direction REVERSAL | Implemented (`engine.ts:1501`), **was NOT TESTED** — now pinned by probe P7 (REVERSAL + LONG ENTRY). Verdict: PASS (as of this audit). |

## 2. Adversarial probes (new, all green, 8/8)

`src/paper/__tests__/adversarialProbes.test.ts`: P1 conflicting setups (first-signal-wins
both orders — coincidental, no priority rule), P2 gap-through-both-stops (fills at stop
prices, reason notes gap, no phantom target), P3 duplicate guard (Volcano re-evaluate
inside 2 s → `DUPLICATE_SIGNAL`; Hammer repeats are consumed by the fired window first —
documented), P5 refused ADD keeps milestones (vs approved reset on success), P6
wrong-direction confirmation refused + VWAP-ADD cap refuses cleanly, P7 reversal.
Two probe drafts failed first: both were probe bugs (signal has no `kind`; `gapped` is in
reason text, not a field) — corrected, engine behavior confirmed correct.

## 3. Lab interface audit (real browser, 22/22 mounted, 21 PASS, 0 FAIL)

`interaction-test/lab-audit.mjs` + `screenshots-audit/` (22 PNGs + `audit-rows.json`).
Every catalog scenario mounts, controls function, charts progress, engine events match
the chart, rejections are shown with reason codes, SIMULATION labels present, zero page
errors. Event evidence samples: `ENTRY, PARTIAL_STOP, FULL_STOP`, `NO_TRADE |
Refusals: QUOTE_STALE`, `ENTRY, STOP_CANCELLED, EOD_FLATTEN`, `ENTRY, ADD`,
`TAKE_PROFIT_4R`, `STOP_TRAILED`, `STOP_MERGED`.

## 4. Defects (severity-ranked)

1. **S1 — Replay Lab default session is silent (UX).** Default level (772.30 FLOOR_BREAK
   SHORT) yields 0 signals / 0 events on the bundled session (verified by probe:
   `NO_CONFIRMATION` dominates; engine never fires). Rejections are invisible
   (`logNoTradeRejections` off, no verdict panel, no PASS/FAIL). A user sees a dead
   chart. Fix: enable rejection logging in the replay player, show per-step verdicts,
   and pick a default level that fires (e.g. Volcano LONG @770.00 — full lifecycle
   ENTRY→ADD→4R→FULL_STOP on this session).
2. **S2 — Paper-only boundary has placeholder tests.** Four `expect(true)` tests +
   source-text scan. The behavioral half is real; replace placeholders with compilation
   or import-graph assertions.
3. **S3 — No conflicting-setup priority rule (UNDEFINED, works by coincidence).**
   Level-array order decides Volcano-vs-Floor on one print (probe P1). Harmless today
   (single-level arming is the norm), but multi-level arming has nondeterministic-by-
   intent semantics. Founder decision needed only if multi-level same-print arming is
   a supported workflow.
4. **S4 — Dead `applyVwapProtection` export** (37.5/37.5/25, `stops.ts:204`, only used
   by its own test). Remove or re-integrate; current state invites misreading.
5. **S5 — Mission-brief rules that do not exist:** spread $0.01 cap, two-strike rule,
   0.5-ATR late-entry rejection, failed-ADD strike limit, Volcano retry policy.
   All UNDEFINED in docs and code. Either specify them (new scope) or strike them
   from acceptance criteria — do not treat their absence as failure.

## 5. Exact founder decisions still required

- D1: S3 — specify setup priority for same-print multi-level conflicts, or confirm
  single-level arming and leave coincidental order.
- D2: S4 — delete or reinstate `applyVwapProtection`.
- D3: S5 — specify or strike the five phantom rules (spread cap, two-strike,
  late-entry, strike limit, Volcano retry).
- D4 (standing): Floor Break clean-flush (parked), live fills/EOD observation.

## 6. Verdict

**Strategies match the approved specification where a specification exists — VERIFIED
for Volcano/Hammer/Floor Break core flows and all shared mechanics, with 21/22 Lab
scenarios green in-browser and 8/8 adversarial probes green.** The gaps are all in
places where no rule was ever approved (S5/D3), one dead export (S4), placeholder
tests (S2), and one replay-Lab UX defect (S1). No strategy code was changed; no
release built. Recommended next work: S1 fix + S2 hardening, then founder rulings on
D1–D4.
