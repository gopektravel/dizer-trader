# Beta setup validation — Volcano, Hammer, Floor Break + shared risk/exits

**Date:** 2026-10-25
**Branch:** `feature/human-workspace`
**Base commit at the start of this pass:** `91804dc` (`Fix VWAP ADD volume confirmation, one-allowance limit, persistence, and Scenario Lab category scoring`)
**Mode:** paper-only, deterministic replay. No live trading, no provider/credential/OpenD changes, no
change to `origin/main`.

This report records only work that was actually executed in this pass and only tests that actually
passed. Where a rule has no approved definition, or the repository has no historical input for it,
the case is marked **BLOCKED** or **PARTIAL** instead of being simulated with invented data.

---

## 1. What was validated

Fifteen new deterministic Scenario Lab scenarios were added in
`src/scenario/setupScenarios.ts` and registered in:

- `src/scenario/scenarios.ts` → `ALL_SCENARIOS` (appended after the original three generic scenarios,
  so index-based callers keep their meaning);
- `src/scenario/labCatalog.ts` → `LAB_SCENARIOS` (as `kind: 'generic'`, `replay: 'steps'`).

Every scenario drives a **fresh production `PaperExecutionEngine`** through the real public API
(`evaluate`, `onPrice`, `updateSettings`). Nothing is mocked: setup detection, time rules, confirmations,
sizing, stop construction, stop processing, profit targets, VWAP trailing and stop merging are the
production code. The only simulation is the input bars/quotes/timestamps, which every scenario names
`SIMULATION`.

The replay obeys a no-look-ahead contract:

- 2-minute Hammer candles are fed only after both 1-minute bars exist, and the evaluation instant is
  the minute after the bucket;
- a stop-out print is dated after the entry that created the stop and before the next bar is fed;
- the Hammer window state machine is advanced one causal transition at a time (open → DONE → re-arm →
  next breakout), never by feeding a later structure into an earlier evaluation.

---

## 2. Results — 15/15 scenarios PASS

| # | Scenario | Rule exercised | Observed evidence | Result |
|---|---|---|---|---|
| 1 | `volcano-confirmed-long` | Volcano: price above level + ≥1 qualifying bullish confirmation | ENTRY 50 sh LONG @ $100.30; one 1-ATR stop 50 sh @ $100.09 | PASS |
| 2 | `volcano-no-confirmation` | No confirmation ⇒ no trigger | `NO_TRADE` / `NO_CONFIRMATION`; flat | PASS |
| 3 | `volcano-not-eligible-at-open` | Volcano only from 09:31 ET | `NO_TRADE` / `VOLCANO_NOT_ELIGIBLE_UNTIL` at 09:30; flat | PASS |
| 4 | `volcano-price-floor` | Volcano has an independent $5 floor | `NO_TRADE` / `VOLCANO_PRICE_FLOOR` at $4.90; flat | PASS |
| 5 | `volcano-new-trade-cutoff` | 11:30 ET blocks NEW initial positions | `NO_TRADE` / `NEW_TRADE_CUTOFF`; flat | PASS |
| 6 | `volcano-management-after-cutoff` | 11:30 ET does **not** block management | ENTRY 50 @ $100.30, then ADD 50 @ $101.20 at 11:40; stops 75 NEW @ $100.99 / 25 OLD @ $100.09 | PASS |
| 7 | `hammer-window-expired` | Rejection must complete in the first three complete 2-minute candles | `NO_TRADE` / `WINDOW_EXPIRED_NO_REJECTION`; flat | PASS |
| 8 | `hammer-failed-attempts-block` | Two **failed** attempts block further Hammer entries at that level | ENTRY 50 @ $99.80 with ATR/HOD stops $100.01/$100.52; two stops out (25+25); HOD re-derived to $100.72 on attempt 2; attempt 3 refused `HAMMER_FAILED_ATTEMPTS_EXHAUSTED` | PASS |
| 9 | `floor-break-confirmed-short` | Floor Break: break below + qualifying selling confirmation before 10:00 ET | ENTRY 50 sh SHORT @ $99.80 at 09:45; one 1-ATR stop 50 sh @ $100.01 | PASS (mechanics) / PARTIAL (confirmation set — §4.2) |
| 10 | `floor-break-no-confirmation` | No selling confirmation ⇒ no trigger | `NO_TRADE` / `NO_CONFIRMATION`; flat | PASS |
| 11 | `floor-break-cutoff` | No Floor Break at/after 10:00 ET | `NO_TRADE` / `FLOOR_BREAK_CUTOFF` at 10:00; flat | PASS |
| 12 | `floor-break-add-limit` | Maximum two adds per sequence | 50 → 100 → 150 shares; third qualifying break `NO_TRADE` / `ADD_LIMIT_EXCEEDED`; second add re-structures stops 112 NEW / 38 OLD | PASS |
| 13 | `shared-profit-targets-4r-10r` | +4R takes 50% of current size; +10R takes 50% of the remainder | 50 → close 25 at $101.10 (R = configured $10) → close 13 at $104.30 → 12 remain; stops reconciled to 12 | PASS |
| 14 | `shared-vwap-trail-monotonic` | VWAP stop trail is tighten-only | $100.09 → $100.39 on VWAP $100.60; later VWAP $100.20 emits no event and leaves $100.39 | PASS |
| 15 | `shared-vwap-stop-merge` | VWAP trail + merge + whole-position exit | 2 × 25 sh @ $100.01/$100.52 → both trailed to $99.71 → merged into one 50 sh stop → $99.72 print exits all 50 sh in one `FULL_STOP` | PASS |

Automated assertions live in `src/scenario/__tests__/setupScenarios.test.ts` and read the engine's
**full journal from the last step only** (each `StepResult.events` is cumulative; flattening steps would
double-count). They assert event kinds, order, quantities, `remainingAfter`, fill/trigger prices,
`reasonCode`, `atrSource`, and `stopStructureAfter` — not just PASS/FAIL of the lab.

### 2.1 Verified engine behaviours worth naming

- A full stop flattens the book, clears `direction`, and resets the sequence counters, so the next
  Hammer signal is a fresh `ENTRY` (kind `ENTRY`), not `REENTRY`. Attempt 2's HOD stop is re-derived
  from the *new* daily high ($100.70 + 2 ticks = $100.72).
- A single stop-out increments the failed-attempt counter **once** (`stoppedSinceEntry` suppresses the
  second leg), which is why two stopped-out attempts — six fill events — block the third entry rather
  than blocking after one trade.
- The 75/25 post-add reallocation is applied to generic **and** VWAP adds in this revision
  (`reallocateStops75_25`): 75% of the whole position sits on the new 1-ATR leg, 25% keeps the most
  protective pre-add price.
- Profit targets use the configured base `riskUSD` ($10), never a sum over lots. The second close uses
  the quantity open at that moment: `round(25 / 2) = 13`, leaving 12.
- The merged stop is one leg, so the exit is one `FULL_STOP` for 50 shares — not two 25-share partials.
- The 1-ATR stop is rounded **away from the position** to the tick: $100.30 − $0.20 rounds to $100.09
  (LONG), and $99.80 + $0.20 rounds to $100.01 (SHORT). This is conservative behaviour, not a bug.

---

## 3. Verification commands (actually run)

| Command | Result |
|---|---|
| `npx vitest run src/scenario` | **5 files passed, 101 tests passed** |
| `npx vitest run` | **150 files passed, 1 skipped**; **2470 tests passed, 3 skipped** |
| `npx tsc --noEmit` | **exit 0** |

The full-suite count moved from the pre-pass 149/2448 to 150/2470: one new test file and 22 new tests,
with no existing test changed from pass to fail. `runAllScenarios` in `hammer02.test.ts` now replays all
18 registered scenarios (3 original + 15 new) and asserts `allPass === true`.

---

## 4. BLOCKED and PARTIAL — what this pass does **not** prove

### 4.1 Volcano Level 2 “absorbing wall” / “wall consumption” — BLOCKED

There is **no historical Level 2 or Time & Sales source in this repository**, and the production L2/T&S
detectors are deliberately inert:

- `src/paper/confirmations.ts` states there is no L2 imbalance/wall/sweep/absorption code and no T&S
  buy/sell-pressure aggregation;
- the L2/T&S detectors return `null` and are disabled by default (`largeSizeShares: null`,
  `minImbalance: null`);
- `printMetrics.ts` deliberately forbids deriving BUYER/SELLER pressure.

Inventing an L2 wall in a scenario would prove nothing about the engine, so these cases are **BLOCKED**
rather than simulated. All 15 scenarios contain **zero** `level2_*` or `t_s_*` confirmations; a test
asserts this.

### 4.2 Floor Break “clean flush” / valid selling-confirmation set — PARTIAL

The canonical correction report records the exact valid selling-confirmation set for Floor Break as
**still unspecified**. Scenario 9 therefore proves the engine mechanics **given one qualifying selling
confirmation** (`vwap_break`), not that the final confirmation set matches a fully specified rule. No
flush-strength threshold was invented.

### 4.3 Unresolved “+4R/ADD special rule” — BLOCKED

The strategy documents do not define an activation condition for this special rule. No scenario and no
test asserts one, and no code was changed to guess it. Scenario 13 validates the **defined** +4R/+10R
milestones only.

### 4.4 Confirmation realism — PARTIAL for Volcano/Floor Break

- Hammer scenarios exercise the **production volume classifier** from real bars
  (`interesting_volume`, `rising_rvol` appear on the entry events).
- Volcano and Floor Break scenarios supply the qualifying `vwap_break` through the production replay
  hook (`extraConfirmationsByLevel`). That hook is real engine input, but the cross itself is scripted,
  so these runs do not independently re-validate the VWAP-cross detector.
- ATR is supplied as an explicit override in every scenario (`atrSource: INPUT_OVERRIDE`); ATR(14)
  computation is covered by the existing unit suites, not re-proven here.

### 4.5 Not in this scenario set

- VWAP ADD / VWAP REENTRY entry mechanics. They are covered by
  `src/paper/__tests__/vwapTrailing.test.ts`, `vwapAddRestart.test.ts` and `engine.test.ts`, but are
  not one of these 15 replays.
- Buying-power/executable-size policy and short availability remain explicitly unresolved product
  decisions (out of scope, unchanged).
- §17's exported `applyVwapProtection` (37.5% / 37.5% / 25%) is still unit-tested in `stops.test.ts`
  but is **not called by `PaperExecutionEngine`** in this revision; the engine documents the 75/25
  reallocation as its replacement. Flagged as legacy/dead surface for owner review, not changed here.

---

## 5. Experimental confirmation thresholds

The provisional Scenario Lab thresholds remain **disabled in shipping defaults**
(`DEFAULT_SCENARIO_LAB_THRESHOLDS.enabled === false`; normal 25, degraded 50; weights
`[25, 25, 25, 25]`). They are not part of the approved strategy and no normal scenario run produces a
threshold check.

A test-only experiment (no default changed) produced:

| Scenario | Score / 100 | Normal 25 | Degraded 50 |
|---|---|---|---|
| `volcano-confirmed-long` | 0 (only `vwap_break`) | FAIL | FAIL |
| `shared-vwap-stop-merge` (Hammer fixture bars) | 50 (Volume + RVOL, from the production classifier) | PASS | PASS |

`vwap_break` is intentionally excluded from the four threshold categories, so a pure VWAP-break setup
scores 0. These are **small-sample observations**, not evidence of profitability, and the thresholds
stay off in normal trading.

---

## 6. Findings, severity-ranked

| Severity | Finding | Status |
|---|---|---|
| HIGH | Volcano wall-absorption behaviour cannot be validated without historical L2/T&S (no source, detectors inert). | BLOCKED — reported, not simulated |
| HIGH | Floor Break's “valid selling confirmation” set is still unspecified; only a single `vwap_break` selling confirmation is demonstrated. | PARTIAL |
| MEDIUM | The “+4R/ADD special rule” has no approved activation condition. | BLOCKED — nothing asserted |
| MEDIUM | VWAP ADD/REENTRY entry mechanics are not in this replay set (unit-covered elsewhere). | Not claimed |
| LOW | `applyVwapProtection` (37.5/37.5/25) is exported and unit-tested but unreachable from the engine, which uses 75/25. | Observation for owner review |
| LOW | `logNoTradeRejections` also logs `SETUP_NOT_PERMITTED` for the other two setups on the same level (3 refusal rows per evaluation: one real + two permission noise). Scenario assertions filter by setup. | Expected behaviour, journal noise |
| LOW | Stop tick rounding makes “1 ATR” land at $100.09 / $100.01 rather than $100.10 / $100.00. | Correct conservative rounding |
| INFO | No engine defect was found in the 15 validated behaviours. | — |

No fixes were made to strategy logic in this pass; the only code added is the scenario catalog, its
catalog wiring, and its tests.

---

## 7. Reproduce

```powershell
npx vitest run src/scenario
npx vitest run
npx tsc --noEmit
```

Scenario source: `src/scenario/setupScenarios.ts`
Assertions: `src/scenario/__tests__/setupScenarios.test.ts`

---

## 8. Artifacts

Built in Phase 5 of the same pass with `npx tauri build` (`targets: "nsis"`), version **0.1.12**
(`package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` all agree). The frontend was
compiled by the configured `beforeBuildCommand` (`npm run build` → `tsc && vite build`), then the
Rust release profile was compiled in **14m 04s**, then `makensis` produced the installer. Both files
below were written by that single run.

| Artifact | Path | Bytes | Modified (local) | SHA-256 |
|---|---|---|---|---|
| Windows executable | `src-tauri/target/release/dizer-trader.exe` | 6,949,888 (6.63 MB) | 2026-10-25 18:17:03 | `28EC62AA219CDEDC2DB0CC91479B9C4A09817F0EA34E9BCA16FFDB48F5CDAAA9` |
| NSIS installer | `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.12_x64-setup.exe` | 2,779,793 (2.65 MB) | 2026-10-25 18:17:03 | `6DA473ECB6068A241F653507A6638558A8B4F529D6A5E027A47D0B9DEEB09A1A` |

Verified from the executable's own version resource: `FileVersion 0.1.12`, `ProductVersion 0.1.12`,
`ProductName Dizer Trader`.

Notes, stated plainly:

- The build ran on `feature/human-workspace` from base commit `91804dc` **plus the uncommitted
  scenario/test/report changes described in this document**, which were committed immediately
  afterwards. The binary therefore cannot carry a commit hash of its own; the source content used is
  exactly what that follow-up commit records.
- The build log was written outside the repository
  (`%TEMP%\opencode\tauri-build-0.1.12.log`) and is not committed. It ends with
  `Finished \`release\` profile [optimized] target(s) in 14m 04s`, `Built application at: …\dizer-trader.exe`
  and `Finished 1 bundle at: …\Dizer Trader_0.1.12_x64-setup.exe`.
- The installer was **produced, not executed**, in this pass: no install/uninstall or launched-app
  smoke test was performed here, so no runtime acceptance claim is made for these two files beyond a
  successful compile, link, patch and bundle.
- No build artifact is committed to git; `src-tauri/target/**` stays ignored.

---

## 9. Bottom line

The **mechanics** of Volcano LONG, Hammer SHORT (window expiry + two-failed-attempt block), Floor
Break SHORT (cutoff + 2-add limit) and the shared risk/exit rules (75/25 post-add reallocation, +4R/
+10R, monotonic VWAP trail, VWAP merge, whole-position stop) are confirmed against the real engine:
**15/15 deterministic scenarios pass**, and the full suite is green (2,470 passed / 3 skipped).

What is **not** confirmed, and must not be read as confirmed: Volcano wall absorption (no historical
L2/T&S), the full Floor Break selling-confirmation set (unspecified), and the +4R/ADD special rule
(no approved activation condition). Those remain BLOCKED/PARTIAL above.
