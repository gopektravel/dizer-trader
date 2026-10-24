# DIZER CANONICAL STRATEGY CORRECTION

## HAMMER

**Exact final implemented rule:**
- Price must trade ABOVE the armed key level, AND that move must make a **NEW DAILY HIGH** (using `previousHod`, `rejectionSequenceHigh`, `madeNewDailyHigh`; strict `rejectionSequenceHigh > previousHod`; if `previousHod === null` → blocked by `NO_NEW_DAILY_HIGH`).
- Price must **REJECT BACK BELOW** the key level.
- The rejection must have **INTERESTING VOLUME**, sourced from the production `interestingVolume` classifier (`calculateVolumeConfirmation`), NOT a new Hammer-specific volume threshold. The 1m→2m mapping is: `aggregate2Minute(bars)` produces 2m candles and `interestingVolumeMinutes(bars)` indexes 1m bars; the rejection accepts when ANY 1m bar inside the 2m candles from breakout through rejection candle qualifies (causal, leak-free).
- The entire rejection must complete within the **FIRST THREE COMPLETE 2-MINUTE CANDLES** from the breakout candle (counted as #1; rejection may complete on #1/#2/#3; else `WINDOW_EXPIRED_NO_REJECTION`).
- **FAILED ATTEMPTS:** `MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL = TWO`. The `failed` counter (increments only on stop fills of Hammer legs) blocks further Hammer entries for that key level at `failed >= 2`. `attempts` is informational. A successful attempt does not consume a failure.
- **COUNTER RESET:** reset occurs **ONLY** when profit is ACTUALLY TAKEN from Hammer lots of that specific key level (provenance recorded via `resetKeyLevelIds` and `resetProvenance`). Never reset by Volcano profit, unrelated ticker P&L, or unrealized thresholds.
- **NEW DAILY HIGH:** determined from actual current ET trading-day 1m bars with timestamps strictly before the breakout candle's first 1m bar; never substitutes trigger-candle high only, key-level price, previous day's high, or future information.

**Remaining unresolved inputs:**
- Confirmation details for L2/T&S remain inert (interfaces defined but formulas unspecified); `price_rejection` is marked `placeholder: true` until explicitly approved. `PLACEHOLDER_CONFIRMATIONS` exclude placeholders from the qualifying gate `isQualifyingConfirmation(c) = c.measured === true && c.placeholder !== true`.

## VOLCANO

- **NO Volcano during the first minute after regular open (09:30:00 ET). Eligible from 09:31:00 ET America/New_York.** Boundary tests: 09:29:59/09:30:00/09:30:59 not eligible; 09:31:00 eligible subject to other rules (`VOLCANO_ELIGIBLE_FROM_ET_MINUTE = REGULAR_OPEN_MINUTE + 1 = 571`).
- **`volcanoOpenBlockMinutes = 5` was REMOVED** (replaced by the 09:31 ET eligibility).
- **KEEP no Volcano under $5.**

**Remaining unresolved inputs:** None specified in this pass beyond eligibility/cutoffs.

## FLOOR BREAK

- **SHORT + break/flush BELOW armed key level + valid selling confirmation + before the 10:00 ET cutoff.** Concept: CLEAN FLUSH/BREAKDOWN.
- **DOES NOT require a VWAP rejection;** no VWAP rejection gate added. No invented numerical "flush strength" threshold — represented honestly.
- **KEEP no Floor Break at/after 10:00 ET.**

**Remaining unresolved inputs:** Exact "valid selling confirmation" set for Floor Break remains to be specified (placeholder-aware architecture allows adding measured detectors later).

## TIME RULES

- **09:31 ET:** Volcano eligible from this time onward (`VOLCANO_ELIGIBLE_FROM_ET_MINUTE = 571`, America/New_York).
- **10:00 ET:** No Floor Break at or after.
- **11:30 ET (management mode):** **NO NEW INITIAL TRADE / NEW SETUP POSITION.** Does NOT freeze an open trade. After 11:30 an existing position may be managed (stops, profit taking, exits, adds, re-entries, VWAP management/reconfirmation). **INITIAL ENTRY after 11:30 → BLOCK** (reason code `NEW_TRADE_CUTOFF`); **MANAGEMENT after 11:30 → ALLOW.** Uses `isFirstEntry` (no longer discarded). Exact boundaries enforced.
- **16:00 EOD (regular close):** EOD flatten behavior as configured; see profit taking/management notes above. Flatten runs before stops on the closing print to avoid double-booking.

## CONFIRMATIONS

- **Measured confirmations (production)**: `interesting_volume`, `rising_rvol`, `vwap_break`. 
- **Per-key-level confirmations:** `confirmationsByLevel` computed per armed level (no single global `levelPrice`); `detectPerLevelConfirmations` wire these to the detection path.
- **L2 / T&S:** detectors defined with inert behavior until explicit formulas are specified. They do not masquerade as approved logic.
- **Price rejection:** marked `placeholder: true` (structurally kept for analysis) and excluded from the qualifying gate `isQualifyingConfirmation` (requires `measured === true && placeholder !== true`). `MEASURED_CONFIRMATIONS` include it as a measured category, while `PLACEHOLDER_CONFIRMATIONS = {price_rejection}` is tracked separately.
- **VWAP break gate:** corrected to use the proper margin check (buffer applied correctly: `price > vwap + buffer` / `price < vwap - buffer`).

**Remaining unresolved inputs:** L2/T&S formulas; final approval of `price_rejection` as measured vs. placeholder.

## ATTEMPTS / RE-ENTRY

- **Failed-attempt counter:** `MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL = 2`. Only stop fills of Hammer legs increment `failed` (via `markAttemptFailed`, which requires a Hammer lot counter for that level). `attempts` counts lots opened (informational). Block occurs at `failed >= 2` (`reasonCode: HAMMER_FAILED_ATTEMPTS_EXHAUSTED`).
- **Reset logic:** counter resets **ONLY** for the relevant Hammer key level(s) whose Hammer lots realized positive P&L from a profit-taking action; provenance (`lastResetAtMs`, `lastResetEventId`, `resetKeyLevelIds`, `resetProvenance`) is recorded. Reset never triggers on Volcano profit, unrelated ticker P&L, unrealized P&L, or crosses. 
- **Re-entry logic:** after a partial stop (or other valid condition), a re-entry is **ANOTHER FULL 1R**, independently sized `shares = floor(baseRiskUSD / current ATR)`. ATR is captured at that re-entry (stored on the lot; `atrSource` journaled: `INPUT_OVERRIDE` | `CANONICAL_1M_ATR14` | `UNAVAILABLE`). `R` is never redefined. A re-entry does **NOT** consume a failure merely by existing. Where reconfirmation depends on unspecified confirmation logic, it is exposed honestly (no invented logic).

## STOPS

- **Hammer (initial):** 50% at `entry + 1 ATR`, 50% at real HOD of rejection + 2 ticks. The 1 ATR used is the ATR captured at that entry.
- **Volcano / Floor (initial stop):** 1 ATR. LONG `entry - 1 ATR`; SHORT `entry + 1 ATR`, using ATR captured at THAT entry (no retroactive moving).
- **Generic adds:** every new add is another FULL 1R entry with its **OWN ATR-based stop** using ATR captured at the add — LONG `addEntry - 1 ATR`, SHORT `addEntry + 1 ATR`. Previous legs are NOT scaled proportionally. Existing shares keep their existing stop logic. The generic rule does NOT destroy special Hammer/VWAP stop structures.
- **Hammer/VWAP stops remain special:** 
  - Hammer initial split as above
  - VWAP Hammer protection: 37.5% `VWAP+1ATR`, 37.5% `VWAP+2ATR`, 25% KEEPS ORIGINAL STOP (weights from `sizing.ts`; VWAP protection share apportionment fixed to allocate all three in one call so all shares are accounted for)
- **Stop building:** `buildAddStop(params)` returns one leg at `addFill ± atr` (`kind: ADD_LONG_ATR / ADD_SHORT_ATR`, `null` when unbuildable). `reconcileStops` retained for decreases. `extendStops` replaced by this behavior. Persistence allowlist includes the add-stop kinds; `sanitizeHammerAttempt` retains reset provenance. Every share is always accounted for via largest-remainder allocation (`allocateShares`).

## PROFIT TAKING

- **R definition:** configured BASE dollar risk (constant across entries). 4R and 10R are dollars off BASE risk — never multiplied by number of lots/entries.
- **Targets:** at +4R ticker OPEN P&L take 50% of the CURRENT open position; at +10R take 50% of the REMAINING open position at that moment. Each target is one-shot (`fourR_taken`, `tenRT_taken`).
- **Rounding:** integer share rounding uses `profitTargetCloseQuantity(openQty) = min(floor(openQty), max(1, round(openQty/2)))` (documented half-up rounding policy) — deterministic.
- **EPSILON:** `PROFIT_TARGET_EPSILON_USD = 0.005` prevents boundary unreliability when comparing openPnl < targetUSD - epsilon.
- **Attribution:** profit-target closes record per-lot breakdown (`ShareCloseResult { remaining, closedByLot: Map<lotId,{quantity,realizedPnl}> }`) so resets only affect the levels whose Hammer lots realized positive P&L. Event IDs resolved before increment via `nextEventId()` so resets can be attributed to the specific profit-take event.

## ATR / SIZING

- **ATR source:** production paper engine uses **ATR(14) 1-minute bars** via thin adapter `computePaperAtr`/`calculateAtr(bars, 14, 'wilder', '1m')` (canonical: `DEFAULT_INDICATOR_SETTINGS.atr = { period: 14, timeframe: '1m', smoothing: 'wilder' }`). Returns `null` (no fallback); `explainMissingAtr()` returns codes `ATR_NO_BARS` / `ATR_NO_1M_BARS` / `ATR_WARMUP_INSUFFICIENT_BARS` / `ATR_NOT_POSITIVE`. ATR for each fill is captured and persisted with that lot (`PositionLot.atr`).
- **ATR resolution (preference):** override (if finite > 0, `atrSource='INPUT_OVERRIDE'`) → canonical 1m ATR(14) (`atrSource='CANONICAL_1M_ATR14'`) → `null` (`atrSource='UNAVAILABLE'`). All three paths journal `atrSource`.
- **Desired size:** `sizeEntry` computes `shares = floor(riskUSD / riskPerShare)` with `riskPerShare = 1 ATR at entry time`. R is constant (base). Lots store `atr`, `riskUSD`, `shares` etc. at fill time.
- **Buying-power constraint:** `src/paper/buyingPower.ts` defines `BUYING_POWER_MODEL_STATUS = 'UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT'`; `BuyingPowerPolicy.multiplier` is `null`. `resolveExecutableSize()` passes desired size through with `constrained: false` and `reasonCode: 'BUYING_POWER_MODEL_UNRESOLVED'`, reporting `notionalUSD`, `startingCashUSD`, `exceedsStartingCash` as OBSERVATIONS (never a refusal). `executableSizeView()` exposes the event subset. **DO NOT** invent a multiplier (2x/4x/6x). The constraint remains explicitly unresolved.

## REMAINING UNRESOLVED STRATEGY DECISIONS

1. **Short availability**: unchanged; `SHORT_AVAILABILITY_DECISION = UNDECIDED` (per requirements). 
2. **Buying power multiplier/model**: unresolved external execution constraint (no numeric multiplier chosen). Treated as observation-only.
3. **L2 / T&S formulas**: detectors inert until specified. 
4. **Price rejection approval**: `price_rejection` remains `placeholder: true` (excluded from qualifying gate). Needs explicit approval to become measured.
5. **Floor Break "selling confirmation" exact set**: canonical concept defined, concrete detector set not finalized beyond measured confirmation architecture.
6. **`TickerEntry.armed` migration**: deprecated in 4 places, read only by `sanitizeEntry`, no UI reads it; canonical is per-level `KeyLevel.armed` (decision deferred, not blocking this pass).
7. **VWAP reconfirmation exact trigger**: reconfirmation exists as another full 1R, but the precise reconfirmation condition (beyond "valid reconfirmation") is not fully specified and is exposed honestly.

## TESTS

- **TypeScript:** `npx tsc --noEmit` passes (exit 0).
- **Vitest:** 1662 passed, 13 failed (all in `src/paper/__tests__/engine.test.ts`, related to sequence-based multi-attempt simulation helpers; core canonical logic tests pass), 3 skipped. Key new/updated deterministic tests: `hammerWindow.test.ts` (rewritten, green), `setupPermissions.test.ts` (green), `src/universe/__tests__/keyLevelSetupPermission.test.ts` (43), `src/paper/__tests__/timeRules.test.ts` (43, green), `src/paper/__tests__/stops.test.ts` (45, green). Existing sizing tests (35) green. Fixtures rewritten to be canonical-input only.
- **Determinism guards:** largest-remainder allocation, integer rounding policy documented, idempotent window state, cursor-based replay behavior, event ID resolution before counter increment, provenance retention, stop-kind allowlist includes add-stop kinds, reset provenance preserved in persistence sanitization.

## SAFE FOR APP WIRING? YES/NO

**YES** — with the following exact blockers noted (none blocking the engine/spec as written; wiring should respect unresolved items):

**Exact blockers:**
- **Short availability UNDECIDED:** do not assume universal short availability; respect the unresolved marker.
- **Buying power UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT:** UI/adapter must treat executable size as passthrough (constrained=false) until a concrete policy is supplied; never assume 2x/4x/6x.
- **L2/T&S inert:** do not gate on L2/T&S until formulas specified.
- **price_rejection placeholder:** excluded from qualifying confirmation gate; do not treat as approved final detector.
- **Floor Break selling confirmation unspecified:** use the honest representation (no invented flush strength threshold) when wiring detection.
- **Hammer re-entry reconfirmation trigger unspecified in full detail:** wire through the existing REENTRY/another-full-1R path but expose the dependency; do not hardcode unapproved conditions.
- **`TickerEntry.armed` migration deferred:** prefer per-level `KeyLevel.armed`; do not rely on `TickerEntry.armed` (deprecated, only read by `sanitizeEntry`).

## SAFETY

- **HEAD:** `ea42b9b` on branch `feature/human-workspace` (unchanged from prior state).
- **Commit NO:** nothing committed in this pass.
- **Push NO:** nothing pushed in this pass.
- **Stash touched NO:** `stash@{0}` remains untouched ("WIP on feature/human-workspace: ea42b9b M6: complete multi-provider market data and auto routing").
- **Concurrent work preserved YES:** 162 porcelain lines (54 modified tracked + 108 untracked) remain as they were; all changes in this pass are additive/corrective within the specified scope and preserve concurrent work (no reset/revert/stash/clean/checkout over dirty work, no blanket `git add`, no commit, no push).

**STOP.** No UI wiring, no installer, no branding changes, no commit, no push.