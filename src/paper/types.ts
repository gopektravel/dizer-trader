/**
 * Paper Party — internal paper-execution domain types.
 *
 * THIS IS THE SIMULATION LAYER. Nothing here talks to a broker, an order API, or a
 * provider. Every "fill" is Dizer marking its own book against a price Dizer can see.
 * The shapes are deliberately broker-shaped (lots, legs, events, fills) so that a future
 * broker adapter can CONSUME the same event stream without the strategy layer changing.
 *
 * THE ONE INVARIANT THAT SHAPES ALL OF THIS: a position is a LIST OF LOTS plus a LIST OF
 * STOP LEGS. There is no single `stop` field and no single `entryPrice` field on the
 * combined position, because §17/§19 of the product brief require a position to carry
 * several simultaneous stops at different prices. Anything that flattens lots into one
 * average number throws away the provenance the trader needs to debug the setup.
 *
 * Nothing in this file imports React, Tauri, market data or the engine. It is types only.
 */

import type { KeyLevelSetupId } from '../universe/keyLevelSetupPermission';

/** Side of a simulated position. Never both for one symbol at one time (test AF). */
export type Direction = 'LONG' | 'SHORT';

/**
 * The setups this engine can detect.
 *
 * ALIASED, NOT REDECLARED. A key level's SETUP PERMISSION is expressed in these same ids
 * (`universe/keyLevelSetupPermission.ts`), so the vocabulary a level is permitted to use and
 * the vocabulary the engine can detect are the same type. Two separate unions would let a
 * level permit a setup the engine cannot name — or detect a setup no level can permit — and
 * the mismatch would only surface as a silently inert level at runtime.
 *
 * A single registry (`KEY_LEVEL_SETUP_IDS`) is the source of truth; `DETECTORS` in
 * `setups.ts` is the exhaustiveness check that a new id actually has a detector behind it.
 */
export type SetupId = KeyLevelSetupId;

/**
 * Every confirmation the engine can cite.
 *
 * FIVE OF THESE HAVE NO WORKING DETECTOR IN THIS BUILD (`level2_large_buyer`,
 * `level2_large_seller`, `bullish_ts_pressure`, `bearish_ts_pressure`, `price_rejection`).
 * Their detectors exist as interface + configurable parameters and return `null` until a
 * human sets the parameters, because the brief forbids inventing thresholds and forbids
 * fabricating a signal (test AD). They are listed here because the EVENT SCHEMA must be
 * able to name them the moment a detector exists — a journal written today must still be
 * readable when `level2_large_seller` starts firing next quarter.
 */
export type ConfirmationId =
  | 'interesting_volume'
  | 'rising_rvol'
  | 'vwap_break'
  | 'level2_large_buyer'
  | 'level2_large_seller'
  | 'bullish_ts_pressure'
  | 'bearish_ts_pressure'
  | 'price_rejection';

/**
 * Confirmations that are backed by a real computation in THIS build.
 *
 * "Measured" means a detector ran and produced numbers. It does NOT mean the confirmation is
 * APPROVED to qualify a setup — see `PLACEHOLDER_CONFIRMATIONS`. The two axes are separate and
 * conflating them is how a placeholder silently becomes a trade trigger.
 */
export const MEASURED_CONFIRMATIONS: ReadonlySet<ConfirmationId> = new Set<ConfirmationId>([
  'interesting_volume',
  'rising_rvol',
  'vwap_break',
  'price_rejection',
]);

/**
 * CONFIRMATIONS THAT MUST NOT QUALIFY A SETUP.
 *
 * `price_rejection` is measurable — "swept the level intrabar and closed back on the original
 * side" is a definition, not a tuned parameter, so a detector for it can honestly exist today.
 * What it is NOT is a finished strategy rule: which structure counts as a rejection, how far
 * the sweep must reach, and whether it needs a minimum range are all still undecided. So it is
 * MEASURED and SIMULTANEOUSLY marked placeholder, and every qualifying set filters it out via
 * `isQualifyingConfirmation`.
 *
 * The alternative — treating it as an approved detector — is exactly the failure mode this set
 * exists to prevent: a structural reading quietly becoming the trigger for real trades.
 *
 * Once Jesse specifies the price-action definition, this entry is deleted and `price_rejection`
 * starts qualifying. Nothing else has to move.
 */
export const PLACEHOLDER_CONFIRMATIONS: ReadonlySet<ConfirmationId> = new Set<ConfirmationId>([
  'price_rejection',
]);

/**
 * One confirmation, with the numbers that produced it.
 *
 * `measured: false` is a first-class value, not an error: it marks a confirmation that a
 * caller asserted without a detector behind it. The UI shows it differently and the
 * journal records it, so a result produced by an unmeasured confirmation is never
 * mistaken for evidence.
 */
export interface Confirmation {
  readonly id: ConfirmationId;
  /** False when no detector produced this and a caller supplied it directly. */
  readonly measured: boolean;
  /** Detector name, for audit. Never the strategy's own opinion. */
  readonly source: string;
  /** Raw inputs the detector used. Numbers where available; null when unavailable. */
  readonly values: Readonly<Record<string, number | string | boolean | null>>;
  /**
   * True when the evidence is real but the RULE behind it is not yet decided.
   *
   * A placeholder confirmation is measured and journalled like any other — it is visible, it is
   * auditable, and it is preserved on the lot — but it must NEVER be counted as a qualifying
   * confirmation for a setup. See `PLACEHOLDER_CONFIRMATIONS`. This flag is optional because a
   * caller-supplied confirmation with no detector behind it is already disqualifying via
   * `measured: false`.
   */
  readonly placeholder?: boolean;
}

/** Why a position or a leg of it was closed. */
export type ExitReason =
  | 'PARTIAL_STOP'
  | 'FULL_STOP'
  | 'TAKE_PROFIT_4R'
  | 'TAKE_PROFIT_10R'
  | 'REVERSAL'
  | 'EOD_FLATTEN'
  | 'MANUAL_FLATTEN';

/** Every event type the simulation can emit. §25 of the brief asks for exactly these. */
export type ExecutionEventKind =
  | 'ENTRY'
  | 'ADD'
  | 'REENTRY'
  | 'VWAP_ADD'
  | 'VWAP_REENTRY'
  | 'PARTIAL_STOP'
  | 'FULL_STOP'
  | 'TAKE_PROFIT_4R'
  | 'TAKE_PROFIT_10R'
  | 'REVERSAL'
  | 'EOD_FLATTEN'
  | 'MANUAL_FLATTEN'
  | 'NO_TRADE'
  /**
   * A quote arrived that was too old to act on: either the event itself was DELAYED
   * (already older than the staleness threshold on arrival) or the FEED had gone silent
   * (a gap longer than the threshold since the previous quote). Recorded so a journal reader
   * can tell "no setup fired" apart from "data was untrustworthy, so action was withheld".
   */
  | 'QUOTE_STALE'
  | 'STOP_CANCELLED'
  /**
   * A VWAP TRAIL moved one or more protective stops. Not a fill: no shares changed hands.
   * Journalled so a reader can see WHEN a stop moved and WHY, which is the whole point of
   * a trailing rule being visible rather than silent.
   */
  | 'STOP_TRAILED'
  /**
   * A VWAP MERGE combined several stop groups into one. Not a fill: no shares changed
   * hands, and the merged group carries the SUM of the members' assigned shares.
   */
  | 'STOP_MERGED';

/** What KIND of fill produced a lot. Distinguishes the first entry from every later add. */
export type EntryKind = 'ENTRY' | 'ADD' | 'REENTRY' | 'VWAP_ADD' | 'VWAP_REENTRY';

/**
 * Why a position-size stop leg exists. The type is the stop's REASON, which is what the
 * UI shows and what the journal records, so a stop's purpose is never inferred from price.
 *
 * `ADD_LONG_ATR` / `ADD_SHORT_ATR` are the §12 generic add stop: the new lot's own
 * `addEntryPrice ∓ 1 ATR`, using the ATR captured at THAT add. They are DISTINCT kinds rather
 * than a reused `VOLCANO_ATR`/`FLOOR_BREAK_ATR` because an add on a Volcano position is not a
 * Volcano entry, and collapsing the two would make the journal unable to say which stop an add's
 * shares were actually protected by.
 */
export type StopKind =
  | 'VOLCANO_ATR'
  | 'HAMMER_ATR'
  | 'HAMMER_HOD'
  | 'FLOOR_BREAK_ATR'
  | 'ADD_LONG_ATR'
  | 'ADD_SHORT_ATR'
  | 'VWAP_1ATR'
  | 'VWAP_2ATR'
  | 'PROTECT_ATR'
  // §75/25 Post-add reallocation: OLD stop groups
  | 'OLD_ATR'
  | 'OLD_HOD'
  | 'OLD_VWAP_1ATR'
  | 'OLD_VWAP_2ATR'
  | 'OLD_PROTECT_ATR';

/**
 * ONE STOP LEG. A position may hold several at once, at different prices, created by
 * different entries.
 *
 * `quantity` is the shares this leg protects RIGHT NOW. It shrinks when another leg or a
 * manual flatten consumes shares, and it can never exceed the open quantity (test AE) —
 * `reconcileStopLegs` is the only thing allowed to change it.
 */
export interface StopLeg {
  readonly id: string;
  readonly symbol: string;
  readonly direction: Direction;
  /** Shares currently protected by this leg. */
  readonly quantity: number;
  readonly stopPrice: number;
  readonly kind: StopKind;
  /** Event id of the fill that created this leg, so the leg points back at its cause. */
  readonly sourceEventId: string;
  /** Lot id this leg protects, when it protects exactly one lot. */
  readonly sourceLotId?: string;
  /** ATR captured when the leg was created — never re-read later. */
  readonly atrAtStop?: number;
  /** VWAP captured when the leg was created (VWAP legs only). */
  readonly vwapAtStop?: number;
  /** HOD the HOD leg was built from (HAMMER_HOD only). */
  readonly hodAtStop?: number;
  readonly createdAtMs: number;
  readonly active: boolean;
  /** Set when the leg is consumed. A leg is consumed exactly once. */
  readonly hitAtMs?: number;
}

/**
 * ONE ENTRY. Lots are never merged: aggregating them into an average price is a VIEW over
 * this array, not a replacement for it (§12 requires provenance to survive aggregation).
 */
export interface PositionLot {
  readonly id: string;
  readonly symbol: string;
  readonly setup: SetupId;
  readonly direction: Direction;
  readonly keyLevelId: string;
  readonly keyLevelPrice: number;
  readonly entryKind: EntryKind;
  /** 1 for the first entry of a trade sequence, 2 for the first add, and so on. */
  readonly entryIndex: number;
  readonly quantity: number;
  /** Price observed at the moment the trigger fired. Kept even when fill == trigger. */
  readonly triggerPrice: number;
  /**
   * Simulated fill price. V1 fills AT the trigger (§26), but it is a SEPARATE FIELD on
   * purpose: a future slippage model must not require a schema change.
   */
  readonly fillPrice: number;
  /** ATR(14, 1m) at the instant of this entry. §3: never re-read, never retroactive. */
  readonly atr: number;
  /** Configured base dollar risk. Always the same number for every entry (§2). */
  readonly riskUSD: number;
  /** Shares of THIS lot still open. */
  openQuantity: number;
  /** Realized P&L booked against this lot, for exactness when a leg splits it. */
  realizedPnl: number;
  readonly confirmations: readonly Confirmation[];
  readonly reason: string;
  readonly atMs: number;
  /** Pre-formatted ET wall clock, so a journal line is readable without re-deriving. */
  readonly atEt: string;
  readonly vwap?: number;
  readonly hod?: number;
  /**
   * §3 of the canonical Hammer rule, kept PER LOT so §12's per-lot provenance survives a
   * mixed-position exit: which daily high the breakout beat, how high the rejection sequence
   * actually got, and which 1-minute minutes carried the interesting volume.
   */
  previousHod?: number | null;
  rejectionSequenceHigh?: number;
  madeNewDailyHigh?: boolean;
  interestingVolumeMinutes?: readonly number[];
  /** Why this lot was (partly) closed, for the journal. Set when shares are booked out. */
  closeReason?: ExitReason;
}

/** A simulated fill. `triggerPrice` and `fillPrice` are both recorded (§26). */
export interface SimulatedFill {
  readonly eventId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: number;
  readonly triggerPrice: number;
  readonly fillPrice: number;
  readonly atMs: number;
  readonly atEt: string;
}

/**
 * A full trade sequence, reconstructed from its events (§30).
 *
 * This exists so a completed trade can be exported to JSON/CSV/journal WITHOUT reading UI
 * state. `eventIds` is the audit trail; `realizedPnl` is the money.
 */
export interface TradeSequence {
  readonly id: string;
  readonly symbol: string;
  readonly direction: Direction;
  readonly setup: SetupId;
  readonly startedAtMs: number;
  readonly startedAtEt: string;
  /** ET trading-day key (`YYYY-MM-DD` in America/New_York) for day grouping on export. */
  readonly tradingDayKey: string;
  realizedPnl: number;
  /** Quantity added across the whole sequence, for the export summary. */
  grossQuantity: number;
  eventIds: string[];
  closedAtMs?: number;
  closedAtEt?: string;
  closeReason?: ExitReason;
  /** True when this sequence ended because the app restarted with it still open. */
  carriedAcrossRestart?: boolean;
}

/**
 * ONE event. This is the journal row, the debug row and the export row — one shape, so the
 * three can never disagree. §29 lists the required fields; every one is here.
 */
export interface ExecutionEvent {
  readonly id: string;
  /** Monotonic per-engine counter. Defines order independently of wall-clock ties. */
  readonly sequence: number;
  readonly kind: ExecutionEventKind;
  readonly symbol: string;
  readonly atMs: number;
  readonly atEt: string;
  /** ET trading-day key. */
  readonly tradingDayKey: string;

  // --- what happened -------------------------------------------------------
  readonly setup?: SetupId;
  readonly direction?: Direction;
  readonly keyLevelId?: string;
  readonly keyLevelPrice?: number;
  readonly entryKind?: EntryKind;
  readonly entryIndex?: number;
  readonly lotId?: string;
  readonly quantity?: number;
  readonly remainingAfter?: number;

  // --- prices --------------------------------------------------------------
  readonly triggerPrice?: number;
  readonly fillPrice?: number;
  readonly atr?: number;
  /**
   * §17: WHERE the ATR on this event came from.
   *
   * `INPUT_OVERRIDE` is a replay or a test supplying the ATR of a historical moment;
   * `CANONICAL_1M_ATR14` is the production path. Recorded so a reader can always tell which of
   * the two produced a lot, and so a lot sized from a supplied number is never mistaken for one
   * the chart's own ATR would have produced. Required by the `EvaluationInput.atr` contract,
   * which promises this is journalled.
   */
  readonly atrSource?: 'INPUT_OVERRIDE' | 'CANONICAL_1M_ATR14' | 'UNAVAILABLE';
  readonly riskUSD?: number;
  readonly vwap?: number;
  readonly hod?: number;
  /** Tick size at the stop price, captured so a journal row can be re-derived. */
  readonly tickSize?: number;

  // --- evidence ------------------------------------------------------------
  readonly confirmations?: readonly Confirmation[];

  // --- state before / after (§29) -----------------------------------------
  readonly stopStructureBefore?: readonly StopLegView[];
  readonly stopStructureAfter?: readonly StopLegView[];
  readonly positionBefore?: PositionView;
  readonly positionAfter?: PositionView;
  readonly averageEntryBefore?: number;
  readonly averageEntryAfter?: number;
  readonly openPnLBefore?: number;
  readonly openPnLAfter?: number;
  readonly realizedPnLBefore?: number;
  readonly realizedPnLAfter?: number;

  // --- why -----------------------------------------------------------------
  readonly reason: string;
  /** Machine-readable reason code. Stable across releases; safe to filter on. */
  readonly reasonCode: string;
  /** Hammer two-attempt bookkeeping (§15). */
  readonly attemptNumber?: number;
  /** Which stop leg was hit, for a VWAP re-entry (§18) and for any stop. */
  hitStopKind?: StopKind;
  hitStopPrice?: number;
  /**
   * HAMMER REJECTION WINDOW PROVENANCE.
   *
   * `rejectionIndex` is the 1-based 2-minute candle the rejection completed on, counted from
   * the breakout candle as 1, and is always within `1..HAMMER_REJECTION_WINDOW_CANDLES`.
   * Recorded so a journal reader can re-derive the window rule from the event stream alone,
   * without needing the live window state that produced it.
   */
  rejectionIndex?: number;
  rejectionAtMs?: number;
  breakoutAtMs?: number;
  breakoutHigh?: number;
  /**
   * §3 of the Hammer rejection rule: the daily high the breakout had to beat, from bars strictly
   * before the breakout candle. `null` when no same-day bar predates it.
   */
  previousHod?: number | null;
  /** §3: highest price traded from the breakout candle through the rejection candle. */
  rejectionSequenceHigh?: number;
  /** §3: whether the rejection sequence actually made a new daily high. */
  madeNewDailyHigh?: boolean;
  /** §1: ET minutes inside the rejection sequence the production classifier marked interesting. */
  interestingVolumeMinutes?: readonly number[];
  /**
   * §14: STRATEGY DESIRED SIZE vs BROKER EXECUTABLE SIZE.
   *
   * Both numbers are journalled on every entry so a paper result can be re-read under the real
   * broker constraint later without re-running it. `constrained` is always false today because
   * the buying-power model is `UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT` — this records that
   * nothing was applied, which is different from recording that nothing could apply.
   */
  readonly sizingView?: ExecutableSizeView;
  /**
   * §5: how many Hammer key levels had their attempt counters reset by this profitable take.
   * A COUNT rather than a boolean, because the event should say how many levels the reset
   * actually touched — "true" would hide a zero.
   */
  resetAttemptCount?: number;
  /**
   * §5: WHICH key levels earned that reset, with the provenance the reset decision used.
   *
   * A count cannot be audited; a list of key-level ids can. An empty array is meaningful and
   * distinct from the field being absent: it records that a profitable take happened and
   * correctly reset nothing.
   */
  resetKeyLevelIds?: readonly string[];
  /** §5: the realized profit, per key level, that justified each reset above. */
  resetProvenance?: readonly { readonly keyLevelId: string; readonly realizedPnlUSD: number }[];

  // --- data-freshness provenance (stale-quote safety) ----------------------
  /**
   * How old the quote already was when this event was created, in milliseconds.
   *
   * Present on `QUOTE_STALE` events and on the `NO_TRADE` an entry refusal produces. It is the
   * AGE OF THE DATA, not the time since the last event: the two are different facts, and
   * conflating them is exactly the bug the staleness work exists to avoid.
   */
  readonly quoteAgeMs?: number;
  /** For a silent feed, the gap in ms since the previous quote's own timestamp. */
  readonly quoteGapMs?: number;
  /** Which kind of staleness this was, so a reader need not re-derive it from the numbers. */
  readonly quoteStaleness?: 'DELAYED' | 'FEED_SILENT';
}

/**
 * §14: the two sizing concepts, kept separate in the journal.
 *
 * Declared here rather than in `buyingPower.ts` so `types.ts` stays the leaf both can import
 * without a cycle — `buyingPower.ts` re-exports it for callers that want the whole boundary.
 */
export interface ExecutableSizeView {
  /** §3: `floor(baseRiskUSD / ATR)`. What the STRATEGY asked for. */
  readonly desiredShares: number;
  /**
   * What the EXECUTION ENVIRONMENT would allow. Equal to `desiredShares` today because no
   * constraint has been specified — and deliberately not because cash is unlimited.
   */
  readonly executableShares: number;
  /** True only when a specified constraint reduced the order. Always false today. */
  readonly constrained: boolean;
  readonly reasonCode: string;
  /** `desiredShares * referencePrice`. What the position would consume. */
  readonly notionalUSD: number;
  /** OBSERVATION ONLY: notional exceeds starting cash. Reported, never enforced. */
  readonly exceedsStartingCash: boolean;
  readonly policyStatus: string;
}

/** Compact stop description used inside events (a leg is too big to inline safely). */
export interface StopLegView {
  readonly kind: StopKind;
  readonly quantity: number;
  readonly stopPrice: number;
  readonly active: boolean;
}

/** Compact position description used inside events. */
export interface PositionView {
  readonly quantity: number;
  readonly direction: Direction;
  readonly averageEntry: number;
  readonly openPnL: number;
  readonly lotCount: number;
}

/** Combined view of one ticker's position. Derived, never stored as a second truth. */
export interface TickerPosition {
  readonly symbol: string;
  readonly direction: Direction;
  readonly quantity: number;
  readonly averageEntry: number;
  readonly currentPrice: number;
  readonly openPnL: number;
  readonly setup: SetupId;
  readonly lots: readonly PositionLot[];
  readonly stops: readonly StopLeg[];
  /** 4R already taken for THIS ticker sequence. §22: explicit, one-shot. */
  readonly fourRTaken: boolean;
  readonly tenRTaken: boolean;
  readonly addCount: number;
  /** Sequence-wide open P&L in R units, for display only. */
  readonly openR: number;
}

/**
 * §4/§5: per-key-level Hammer bookkeeping.
 *
 * TWO INDEPENDENT COUNTS, because the canonical rule is "MAXIMUM = TWO **FAILED** HAMMER
 * ATTEMPTS PER KEY LEVEL", not "two attempts":
 *
 *   `failed`   THE BLOCK COUNTER. Incremented only by actual failed-stop behaviour — a stop leg
 *              on a Hammer lot of THIS level being hit. `failed >= 2` blocks further Hammer
 *              entries here. A successful / non-failed attempt never consumes one of the two.
 *
 *   `attempts` INFORMATIONAL ONLY. Every Hammer lot opened on this level, including adds,
 *              re-entries and VWAP adds. It exists so the journal can show how much trading
 *              the level saw; it is deliberately NOT the block condition, and a VWAP
 *              reconfirmation being counted here must never read as a failure.
 *
 * Keyed by KEY LEVEL, not by ticker and not globally, so two armed levels on one ticker carry
 * two independent counters and exhausting one leaves the other tradable.
 */
export interface HammerAttemptState {
  readonly keyLevelId: string;
  readonly symbol: string;
  /** Informational: how many Hammer lots have been opened on this level. */
  attempts: number;
  /** THE BLOCK COUNTER: how many Hammer stops on this level have been hit. */
  failed: number;
  /** Re-derived from `failed >= MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL`; never set independently. */
  blocked: boolean;
  /** Event id of the last stop that failed an attempt on this level, for the journal. */
  lastEventId?: string;
  /** When the counters were last reset by a Hammer profit take on THIS level (§5). */
  lastResetAtMs?: number;
  /** Event id of the profit take that earned the last reset, so the reset is attributable. */
  lastResetEventId?: string;
}

/** A strategy's request to trade. The strategy layer emits these; it never mutates state. */
export interface TradeIntent {
  readonly kind: EntryKind;
  readonly symbol: string;
  readonly setup: SetupId;
  readonly direction: Direction;
  readonly keyLevelId: string;
  readonly keyLevelPrice: number;
  readonly triggerPrice: number;
  readonly atr: number;
  readonly confirmations: readonly Confirmation[];
  readonly reason: string;
  readonly vwap?: number;
  readonly hod?: number;
  /**
   * §3: the daily high the breakout had to beat, measured from bars STRICTLY BEFORE the
   * breakout candle. `null` when no same-day bar predates the breakout, which makes the
   * Hammer's new-high requirement unverifiable rather than trivially satisfied.
   */
  readonly previousHod?: number | null;
  /**
   * §3: the highest price traded from the breakout candle through the rejection candle. This is
   * what gets compared against `previousHod`, and it is deliberately NOT `breakoutHigh` alone —
   * the sweep may extend past the breakout candle.
   */
  readonly rejectionSequenceHigh?: number;
  /** §3: whether the sequence actually made a new daily high. A Hammer REQUIRES this. */
  readonly madeNewDailyHigh?: boolean;
  /**
   * §1 of the Hammer rejection rule: the ET minutes of the 1-minute bars inside the rejection
   * sequence that the production Interesting Volume classifier marked. Kept per lot so the
   * 1-minute-to-2-minute mapping can be re-derived from the journal alone.
   */
  readonly interestingVolumeMinutes?: readonly number[];
}

/**
 * Everything the strategy layer needs to decide, and NOTHING it does not.
 *
 * Deliberately a flat snapshot rather than live subscriptions: a strategy must be a pure
 * function of an input it was handed, so the same input always produces the same intent.
 */
export interface SetupEvaluationInput {
  readonly symbol: string;
  /** Latest traded price. */
  readonly price: number;
  /** ATR(14) 1-minute. Null when it cannot be computed — sizing is then refused. */
  readonly atr: number | null;
  /** Session VWAP. Null when unavailable. */
  readonly vwap: number | null;
  /** High of day associated with the current interaction. Null when unavailable. */
  readonly hod: number | null;
  /** Closed 1-minute bars, oldest first. The detection window. */
  readonly bars: readonly import('../types/marketData').CandleBar[];
  /** The armed level being evaluated, plus every other armed level on the ticker. */
  readonly armedLevels: readonly import('../universe/keyLevels').KeyLevel[];
  /** Whether a position is already open on this ticker, and its direction. */
  readonly openDirection: Direction | null;
  /** Already-taken profit-target milestones for this ticker sequence. */
  readonly fourRTaken: boolean;
  readonly tenRTaken: boolean;
  /** Per-key-level Hammer failure counters for this ticker. */
  readonly hammerAttempts: Readonly<Record<string, HammerAttemptState>>;
  /** ET wall-clock minutes since midnight, and the session phase. */
  readonly etMinutes: number;
  readonly sessionPhase: 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS' | 'CLOSED';
  readonly tradingDayKey: string;
  /** Which stop legs already exist, so Hammer/VWAP do not rebuild a structure. */
  readonly existingStops: readonly StopLeg[];
  /** Previous VWAP add state for §18 re-entry. */
  readonly lastVwapAddVwap?: number;
  readonly lastVwapAddHitAtMs?: number;
  /** Detected confirmations for the current bar, from the confirmation framework. */
  readonly confirmations: readonly Confirmation[];
}