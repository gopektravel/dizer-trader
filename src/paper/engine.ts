/**
 * Paper Party — the internal paper-execution engine.
 *
 * This is the simulation layer a future broker adapter will consume. It owns simulated
 * positions, lots, stop legs and the event journal. It talks to NO broker and NO provider:
 * every price it acts on is handed to it, and every "fill" is its own bookkeeping.
 *
 * ─── THE FIVE INVARIANTS THIS FILE EXISTS TO KEEP ──────────────────────────────────────
 *
 *  1. R IS A CONSTANT (§2). `riskUSD` comes from settings and is never multiplied by entry
 *     count. 4R is always 4 × the configured base risk no matter how many lots are open.
 *
 *  2. ATR IS CAPTURED, NEVER RE-READ (§3). Each lot stores the ATR(14) used at its own
 *     entry, and no lot is ever re-sized when ATR later moves.
 *
 *  3. A POSITION CANNOT BE BOTH LONG AND SHORT (§13). The opposite side is closed in full
 *     before the new side opens, inside one synchronous call, so there is no observable
 *     moment where both directions exist.
 *
 *  4. Σ(active stop legs) ≤ open quantity (§27). Every quantity change routes through
 *     `reconcileStops`, and the invariant is asserted after each mutation rather than
 *     assumed.
 *
 *  5. EVERY FILL HAS A CAUSE (§29). No mutation happens without an event carrying the
 *     confirmations, the ATR, the prices, the stop structure before/after and the position
 *     before/after.
 *
 * ─── WHY EVERY MUTATION GOES THROUGH `record` ─────────────────────────────────────────
 *
 * Lot quantities, stop legs and balances are private and are only ever changed inside a
 * method that also calls `record(...)`. That is what makes §30's "each completed trade
 * sequence reconstructable from its events" true by construction rather than by
 * convention: there is no second code path that can move shares without leaving a trace.
 *
 * No React, no Tauri, no DOM. The clock is injected so tests and replay are deterministic.
 */

import { etDayKey, etWall } from '../indicators/session';
import {
  computePaperAtr,
  explainMissingAtr,
  type PaperAtr,
} from './atr';
import {
  DEFAULT_DERIVED_CONFIRMATION_SETTINGS,
  detectPerLevelConfirmations,
  type DerivedConfirmationSettings,
  type Level2Snapshot,
  type TapePrint,
} from './confirmations';
import {
  HammerWindowTracker,
  type HammerWindowView,
} from './hammerWindow';
import {
  activeStopQuantity,
  buildInitialStops,
  findTriggeredStops,
  legViews,
  reconcileStops,
  reallocateStops75_25,
  stopsAreConsistent,
  updateStopLegs,
} from './stops';
import {
  averageEntry,
  currentRUsd,
  openPnL as computeOpenPnL,
  rMultiple,
  roundStopToTick,
  roundToTick,
  sizeEntry,
  tickSizeFor,
  type SizingResult,
} from './sizing';
import { executableSizeView, resolveExecutableSize } from './buyingPower';
import {
  evaluateSetups,
  type SetupDetectionInput,
  type SetupRejection,
  type SetupSignal,
} from './setups';
import {
  DEFAULT_TIME_RULE_SETTINGS,
  isEodFlattenDue,
  type TimeRuleSettings,
} from './timeRules';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';
import type {
  Confirmation,
  Direction,
  EntryKind,
  ExecutionEvent,
  ExecutionEventKind,
  ExitReason,
  HammerAttemptState,
  PositionLot,
  PositionView,
  SetupId,
  StopKind,
  StopLeg,
  StopLegView,
  TickerPosition,
  TradeSequence,
} from './types';

/**
 * §4: THE MAXIMUM IS TWO **FAILED** HAMMER ATTEMPTS PER KEY LEVEL.
 *
 * `failed` is the counter, not `attempts`. Two failures block the third Hammer attempt at that
 * level; an attempt that is still running, or that was profitable, never consumes one of the two.
 */
export const MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL = 2;

/**
 * §add rule: the maximum number of position-increasing actions per trade sequence.
 *
 * The initial ENTRY does not count. A third add is refused with `ADD_LIMIT_EXCEEDED`, and a
 * full exit starts a genuinely new sequence with a fresh count.
 */
export const MAX_ADDS_PER_SEQUENCE = 2;

/**
 * Maximum age of a quote before it's considered stale (milliseconds).
 * 30 seconds is a reasonable threshold for intraday trading.
 */
export const STALE_QUOTE_MS = 30_000;

/**
 * How long a just-executed signal signature is remembered, to suppress DUPLICATE entries.
 *
 * A signal is identified by (setup, direction, key level, breakout/rejection instant). Two
 * entries with the SAME signature inside this window are the same intent arriving twice —
 * a double-click, an OS key-repeat, or the same closed bar being evaluated by two different
 * UI effects — and only the first is executed. The window is deliberately shorter than one
 * 1-minute bar, so a genuine new setup on a new bar is never mistaken for a duplicate.
 */
export const DUPLICATE_SIGNAL_WINDOW_MS = 2_000;

/** §20–§22: the two one-time profit-target milestones, in R units. */
export const PROFIT_TARGETS = [
  { r: 4, event: 'TAKE_PROFIT_4R', flag: 'fourRTaken' },
  { r: 10, event: 'TAKE_PROFIT_10R', flag: 'tenRTaken' },
] as const;

/**
 * §10: HOW A 50% PROFIT-TARGET CLOSE IS ROUNDED TO WHOLE SHARES.
 *
 * `closeQty = min(openQty, max(1, round(openQty / 2)))`.
 *
 *   - `round` is half-up on the exact quotient, so an ODD quantity rounds to the NEAREST whole
 *     share: 101 → 51, 7 → 4, 5 → 3. Floor would systematically under-close and would leave 3
 *     shares where 2 were intended; ceiling would systematically over-close.
 *   - `max(1, …)` guarantees at least one share closes, so a +4R target on a 1-share position
 *     still books the profit instead of silently doing nothing.
 *   - `min(openQty, …)` guarantees the close never exceeds what is open.
 *
 * The 10R close uses the SAME formula against the quantity open AT THAT MOMENT — the remainder
 * the 4R close left — which is §20's worked example, not a second rounding policy.
 *
 * DOCUMENTED AND DETERMINISTIC rather than left to whatever `Math.round` happened to do at the
 * call site, because a target that closes a different number of shares on a different day is a
 * result nobody can reproduce.
 */
export function profitTargetCloseQuantity(openQty: number): number {
  if (!(openQty > 0)) return 0;
  return Math.min(Math.floor(openQty), Math.max(1, Math.round(openQty / 2)));
}

/**
 * Beta 0.1.7 — the automatic per-entry risk budget: EXACTLY 1% of current equity.
 *
 * This is the single source of truth for the rule, exported so the engine, the Paper panel
 * label and the tests all compute the SAME number from the same function.
 */
export function autoRiskBudgetForEquity(equityUSD: number, riskPercent = 1): number {
  const equity = Number.isFinite(equityUSD) ? equityUSD : 0;
  // Beta 0.1.15: the budget is a PERCENT of equity (1% by default), so Settings can tune it.
  // A non-finite or non-positive percentage fails safe to the historical 1%, never to 0%,
  // because a zero budget would silently refuse every entry.
  const percent = Number.isFinite(riskPercent) && riskPercent > 0 ? riskPercent : 1;
  const budget = equity * (percent / 100);
  return Math.max(0.01, Math.round(budget * 100) / 100);
}

/**
 * §10: THE TOLERANCE ON A PROFIT-TARGET COMPARISON, in dollars.
 *
 * A HALF CENT — the smallest amount of money that can exist on this account — and it exists
 * because of binary floating point, not because the rule is fuzzy.
 */
export const PROFIT_TARGET_EPSILON_USD = 0.005;

/** Paper-account configuration. Persisted (§31). */
export interface PaperSettings {
  /** §1: explicit starting paper balance. Never derived. */
  readonly startingBalanceUSD: number;
  /** §1/§2: explicit base dollar risk. 1R === this number, always. */
  readonly riskUSD: number;
  /**
   * Beta 0.1.15 — the automatic per-NEW-ENTRY risk budget, as a PERCENT of current equity.
   */
  readonly riskPercent: number;
  readonly timeRules: TimeRuleSettings;
  readonly confirmations: DerivedConfirmationSettings;
  /**
   * When true, a `NO_TRADE` event is journalled for every armed level that did not fire.
   */
  readonly logNoTradeRejections: boolean;
}

/**
 * A PARTIAL settings change (Beta 0.1.15).
 */
export type PaperSettingsPatch = {
  readonly startingBalanceUSD?: number;
  readonly riskUSD?: number;
  readonly riskPercent?: number;
  readonly timeRules?: Partial<TimeRuleSettings>;
  readonly confirmations?: Partial<DerivedConfirmationSettings>;
  readonly logNoTradeRejections?: boolean;
};

/** §1 defaults: $1,000 balance, $10 risk — the brief's own example. */
export const DEFAULT_PAPER_SETTINGS: PaperSettings = {
  startingBalanceUSD: 1000,
  riskUSD: 10,
  riskPercent: 1,
  timeRules: DEFAULT_TIME_RULE_SETTINGS,
  confirmations: DEFAULT_DERIVED_CONFIRMATION_SETTINGS,
  logNoTradeRejections: false,
};

/** What one `closeShares` call actually closed, and on which lots. §5's provenance. */
export interface ShareCloseResult {
  /** Shares still open on this ticker afterwards. */
  readonly remaining: number;
  /** lotId → shares closed from that lot and the realized P&L they booked. */
  readonly closedByLot: ReadonlyMap<string, { quantity: number; realizedPnl: number }>;
}

/** Per-ticker mutable state. Private; exposed only through snapshot views. */
interface SymbolState {
  symbol: string;
  direction: Direction | null;
  lots: PositionLot[];
  stops: StopLeg[];
  currentPrice: number;
  /** Next entry index in the current trade sequence. 1 for the first entry. */
  entryIndex: number;
  fourRTaken: boolean;
  tenRTaken: boolean;
  sequenceId: string | null;
  /** §18: the most recent VWAP add, so a later reconfirmation can be classified. */
  lastVwapAdd?: { readonly vwap: number; readonly atMs: number; readonly eventId: string };
  /** True while any VWAP leg is active, so one break cannot add repeatedly. */
  vwapLegActive: boolean;
  /** Previous observed price, so a VWAP CROSS can be distinguished from a hover. */
  lastPrice: number;
  /** Realized P&L booked into the current sequence, for export (§30). */
  sequenceRealizedPnl: number;
  /** Set once a stop has been hit since the last entry, which makes the next add a RE-ENTRY. */
  stoppedSinceEntry: boolean;
  /**
   * ADD COUNT for the current trade sequence (§add rule).
   *
   * Counts position-increasing actions (manual DOUBLE, VWAP adds, re-entries) that have
   * succeeded on this sequence. The initial ENTRY does not count. Maximum 2 adds per
   * sequence; a third is refused with `ADD_LIMIT_EXCEEDED`.
   */
  addCount: number;
  /**
   * VWAP ADD count for the current trade sequence.
   *
   * Counts volume-confirmed VWAP adds (entryKind = VWAP_ADD). The rule allows exactly
   * ONE such add per sequence; a second is refused with `VWAP_ADD_LIMIT_EXCEEDED`.
   */
  vwapAddCount: number;
  /**
   * Provider event timestamp of the last ACCEPTED quote for this symbol.
   * TRANSIENT: not persisted — after restart there are no quotes yet.
   */
  lastQuoteReceivedAtMs?: number;
  /**
   * Local receipt timestamp of the last ACCEPTED quote for this symbol.
   * TRANSIENT: not persisted — after restart there are no quotes yet.
   */
  lastLocalReceivedAtMs?: number;
  /** Last computed staleness for this symbol. TRANSIENT, like the timestamps above. */
  quoteStale: boolean;
  /** Which kind of staleness set `quoteStale`, so a refusal can report it faithfully. */
  lastQuoteStaleKind?: 'DELAYED' | 'FEED_SILENT';
  /** Throttle: `atMs` of the last `QUOTE_STALE` event recorded, so one stale episode is one row. */
  lastQuoteStaleEventAtMs?: number;
  /**
   * The scheduled EOD close for this symbol was DUE but could not be performed, because no
   * valid observed price was available at that moment.
   */
  eodRecoveryRequired?: boolean;
}

/** Everything needed to evaluate one ticker's setups. */
export interface EvaluationInput {
  readonly symbol: string;
  readonly price: number;
  /**
   * §17: an EXPLICIT ATR override, for a deterministic replay or a test.
   */
  readonly atr?: number | null;
  readonly vwap: number | null;
  /** 1-minute bars, oldest first. The source for ATR(14) and for the Hammer's 2-minute window. */
  readonly bars: readonly CandleBar[];
  readonly armedLevels: readonly KeyLevel[];
  /**
   * §16: the detection feed — bars, price and VWAP.
   */
  readonly feed?: {
    readonly level2?: Level2Snapshot | null;
    readonly prints?: readonly TapePrint[];
  };
  /**
   * Extra per-level confirmations to APPEND to what the engine measures.
   */
  readonly extraConfirmationsByLevel?: ReadonlyMap<string, readonly Confirmation[]>;
  /** Absolute instant of this evaluation. Drives the ET labels, session phase and EOD. */
  readonly atMs: number;
  /**
   * STALE-QUOTE SAFETY: the source timestamp of the quote this evaluation was built from.
   */
  readonly receivedAtMs?: number;
}

/** Where the ATR a lot was sized from came from. §17. */
export type AtrSource = 'INPUT_OVERRIDE' | 'CANONICAL_1M_ATR14' | 'UNAVAILABLE';

/** Result of one evaluation: what fired, what did not, and what was journalled. */
export interface EvaluationResult {
  readonly signal: SetupSignal | null;
  readonly rejections: readonly SetupRejection[];
  readonly events: readonly ExecutionEvent[];
}

/** Inputs for the §16/§18 VWAP add, evaluated separately from setup detection. */
export interface VwapEvaluationInput {
  readonly symbol: string;
  readonly price: number;
  readonly vwap: number;
  readonly atr: number;
  readonly atMs: number;
  /**
   * §17: WHERE the ATR above came from, so the add's event records it.
   */
  readonly atrSource: AtrSource;
  /** Confirmations observed on the break. Used for the journal; the cross is measured here. */
  readonly confirmations?: readonly Confirmation[];
}

/** The full snapshot the UI and the exporter read. */
export interface PaperSnapshot {
  readonly settings: PaperSettings;
  readonly startingBalanceUSD: number;
  readonly realizedPnlUSD: number;
  readonly unrealizedPnlUSD: number;
  readonly equityUSD: number;
  /** `startingBalanceUSD + realizedPnlUSD`. The canonical account balance. */
  readonly accountBalanceUSD: number;
  /** `max(10, accountBalanceUSD * 0.01)`. The dynamic 1R every decision uses. */
  readonly currentRUSD: number;
  readonly openPositionCount: number;
  readonly positions: readonly TickerPosition[];
  readonly events: readonly ExecutionEvent[];
  readonly sequences: readonly TradeSequence[];
  readonly hammerAttempts: readonly HammerAttemptState[];
  /**
   * Symbols whose scheduled EOD close is STILL OWED.
   */
  readonly eodRecoveryPending: readonly string[];
  /** True when this instance began life by restoring persisted state (§31). */
  readonly restoredFromPersistence: boolean;
  /** Monotonic counter a `useSyncExternalStore` consumer can use as a cheap identity. */
  readonly revision: number;
}

export interface PaperExecutionEngineOptions {
  readonly settings?: Partial<PaperSettings>;
  /** Injected clock. Defaults to `Date.now`; replay and tests pass their own. */
  readonly now?: () => number;
}

/** The persisted shape. Versioned so a future migration has something to branch on (§30). */
export interface PersistedPaperState {
  readonly version: number;
  readonly savedAtMs: number;
  readonly settings: PaperSettings;
  readonly realizedPnlUSD: number;
  readonly counters: { readonly events: number; readonly sequences: number; readonly lots: number };
  readonly symbols: readonly PersistedSymbol[];
  readonly hammerAttempts: readonly HammerAttemptState[];
  readonly events: readonly ExecutionEvent[];
  readonly sequences: readonly TradeSequence[];
}

/** Persisted per-ticker state. Includes open lots and stop legs (§31). */
export interface PersistedSymbol {
  readonly symbol: string;
  readonly direction: Direction | null;
  readonly lots: readonly PositionLot[];
  readonly stops: readonly StopLeg[];
  readonly currentPrice: number;
  readonly entryIndex: number;
  readonly fourRTaken: boolean;
  readonly tenRTaken: boolean;
  readonly sequenceId: string | null;
  readonly vwapLegActive: boolean;
  readonly lastPrice: number;
  readonly sequenceRealizedPnl: number;
  readonly stoppedSinceEntry: boolean;
  readonly lastVwapAdd?: { vwap: number; atMs: number; eventId: string };
  /**
   * Add count for the current trade sequence. OPTIONAL for backward compat.
   */
  readonly addCount?: number;
  /**
   * VWAP add count for the current trade sequence. OPTIONAL for backward compat.
   */
  readonly vwapAddCount?: number;
}

/** Bump when the persisted shape changes in a way a loader must handle. */
export const PERSISTED_VERSION = 1;

/** Quote freshness verdict for one symbol. */
export interface QuoteFreshness {
  readonly symbol: string;
  readonly stale: boolean;
  /**
   * FRESH — the newest data is current.
   * FEED_SILENT — the feed has produced nothing new for longer than the threshold.
   * DELAYED — the newest data arrived late, but the feed itself is still delivering.
   */
  readonly status: 'FRESH' | 'DELAYED' | 'FEED_SILENT';
  /** How long since the last quote was received, in milliseconds. */
  readonly ageMs: number;
  readonly lastReceivedAtMs?: number;
  readonly lastLocalReceivedAtMs?: number;
}

/** The result of a manual stop edit. */
export interface PaperStopUpdateResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly previousStops?: ReadonlyArray<{ legId: string; stopPrice: number }>;
}

/** ET minutes since midnight for an instant. The engine's clock is ET, always. */
function etMinuteOf(ms: number): number {
  const wall = etWall(ms);
  return wall.hour * 60 + wall.minute;
}

/** ET wall-clock label, e.g. `09:54 ET`. */
function etLabel(ms: number): string {
  const wall = etWall(ms);
  const hh = String(wall.hour).padStart(2, '0');
  const mm = String(wall.minute).padStart(2, '0');
  return `${hh}:${mm} ET`;
}

/** True when the symbol holds no open shares — i.e. the next entry is an INITIAL ENTRY. */
function wasFlatPosition(state: SymbolState): boolean {
  return state.direction === null || state.lots.every((l) => l.openQuantity <= 0);
}

export class PaperExecutionEngine {
  private settings: PaperSettings;
  private readonly now: () => number;

  private readonly symbols = new Map<string, SymbolState>();
  private readonly hammerAttempts = new Map<string, HammerAttemptState>();
  /**
   * Owns the HAMMER REJECTION WINDOW state (§7 of that rule).
   */
  private readonly hammerWindows = new HammerWindowTracker();
  /**
   * DUPLICATE-ENTRY GUARD. Per symbol, the instant each recently executed signal signature was
   * last filled.
   */
  private readonly recentSignalExecutions = new Map<string, Map<string, number>>();
  private readonly events: ExecutionEvent[] = [];
  private readonly sequences: TradeSequence[] = [];

  private realizedPnlUSD = 0;
  private eventCounter = 0;
  private lotCounter = 0;
  private sequenceCounter = 0;
  private revision = 0;
  private restored = false;

  private readonly listeners = new Set<() => void>();

  constructor(options: PaperExecutionEngineOptions = {}) {
    this.settings = PaperExecutionEngine.mergeSettings(DEFAULT_PAPER_SETTINGS, options.settings);
    this.now = options.now ?? Date.now;
  }

  /**
   * §1: the CURRENT 1R, in dollars — the single source of truth for every R decision.
   */
  currentRUSD(): number {
    return currentRUsd(this.settings.startingBalanceUSD, this.realizedPnlUSD, this.settings.riskPercent);
  }

  /**
   * §5: the ATR-MODELED total-position risk, in dollars.
   */
  modeledRiskUSD(state: SymbolState): number {
    return state.lots
      .filter((l) => l.openQuantity > 0)
      .reduce((sum, l) => sum + l.openQuantity * (Number.isFinite(l.atr) ? l.atr : 0), 0);
  }

  /**
   * The ACTUAL dollar loss if every remaining share hit its own protective stop.
   */
  protectiveStopExposureUSD(state: SymbolState): number {
    let total = 0;
    for (const leg of state.stops) {
      if (!leg.active || leg.quantity <= 0) continue;
      const lot = state.lots.find((l) => l.id === leg.sourceLotId && l.openQuantity > 0);
      const ref = lot?.fillPrice ?? state.currentPrice;
      total += leg.quantity * Math.abs(leg.stopPrice - ref);
    }
    return total;
  }

  /** The ATR-modeled risk, in dollars, for a symbol. §5. */
  getModeledRiskUSD(symbol: string): number {
    const state = this.symbols.get(symbol);
    if (!state) return 0;
    return this.modeledRiskUSD(state);
  }

  /** The actual stop exposure, in dollars, for a symbol. §5/§6. */
  getProtectiveStopExposureUSD(symbol: string): number {
    const state = this.symbols.get(symbol);
    if (!state) return 0;
    return this.protectiveStopExposureUSD(state);
  }

  /**
   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.
   */
  static mergeSettings(base: PaperSettings, patch?: PaperSettingsPatch): PaperSettings {
    if (!patch) return base;
    return {
      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,
      riskUSD: patch.riskUSD ?? base.riskUSD,
      riskPercent: patch.riskPercent ?? base.riskPercent,
      timeRules: patch.timeRules
        ? { ...base.timeRules, ...patch.timeRules }
        : base.timeRules,
      confirmations: patch.confirmations
        ? { ...base.confirmations, ...patch.confirmations }
        : base.confirmations,
      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,
    };
  }

  /** The current settings. */
  getSettings(): PaperSettings {
    return this.settings;
  }

  /** Applies a partial settings change and notifies subscribers. */
  updateSettings(patch: PaperSettingsPatch): PaperSettings {
    this.settings = PaperExecutionEngine.mergeSettings(this.settings, patch);
    this.bump();
    return this.settings;
  }

  /** Subscribes to engine mutations. Returns an unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Advances the revision and notifies subscribers. */
  private bump(): void {
    this.revision += 1;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A misbehaving subscriber must never take the engine down.
      }
    }
  }

  /**
   * Reconciles stops without emitting events (used during state restoration).
   */
  private reconcileStopsQuietly(state: SymbolState): void {
    const openQty = this.openQuantity(state);
    const reconciled = reconcileStops(state.stops, openQty);
    state.stops = reconciled.stops;
    state.vwapLegActive = state.stops.some((s) => s.active && s.kind.startsWith('VWAP'));
    if (openQty === 0) {
      state.lots = state.lots.filter((l) => l.openQuantity > 0);
      state.direction = null;
      state.vwapLegActive = false;
    }
  }

  /**
   * Returns the total open quantity for a symbol.
   */
  openQuantity(state: SymbolState): number {
    let total = 0;
    for (const lot of state.lots) total += lot.openQuantity;
    return total;
  }

  /**
   * Returns all events for a given symbol.
   */
  getEvents(symbol: string): readonly ExecutionEvent[] {
    return this.events.filter((e) => e.symbol === symbol);
  }

  /**
   * The next event id. Zero-padded so a journal sorted by id reads chronologically.
   */
  private nextEventId(): string {
    return `evt-${(this.eventCounter + 1).toString().padStart(6, '0')}`;
  }

  /**
   * Records one journal row and attaches it to the current trade sequence.
   *
   * §29: EVERY FILL HAS A CAUSE. This is the ONLY place an event is created.
   */
  private record(
    kind: ExecutionEventKind,
    symbol: string,
    atMs: number,
    payload: Partial<ExecutionEvent> = {}
  ): ExecutionEvent {
    this.eventCounter += 1;
    const event = {
      id: `evt-${this.eventCounter.toString().padStart(6, '0')}`,
      sequence: this.eventCounter,
      kind,
      symbol,
      atMs,
      atEt: etLabel(atMs),
      tradingDayKey: etDayKey(atMs),
      reason: '',
      reasonCode: kind,
      ...payload,
    } as ExecutionEvent;
    this.events.push(event);
    const sequenceId = this.symbols.get(symbol)?.sequenceId;
    if (sequenceId) {
      const sequence = this.sequences.find((s) => s.id === sequenceId);
      if (sequence) sequence.eventIds.push(event.id);
    }
    return event;
  }

  /**
   * Gets or creates the mutable state for a symbol.
   */
  private ensureSymbol(symbol: string, price: number): SymbolState {
    const existing = this.symbols.get(symbol);
    if (existing) return existing;
    const created: SymbolState = {
      symbol,
      direction: null,
      lots: [],
      stops: [],
      currentPrice: price,
      entryIndex: 0,
      fourRTaken: false,
      tenRTaken: false,
      sequenceId: null,
      vwapLegActive: false,
      lastPrice: price,
      sequenceRealizedPnl: 0,
      stoppedSinceEntry: false,
      addCount: 0,
      vwapAddCount: 0,
      quoteStale: false,
    };
    this.symbols.set(symbol, created);
    return created;
  }

  /**
   * §23: the EOD flatten comes FIRST, and is not entry-aware.
   *
   * ORDER IS DELIBERATE: mark → EOD flatten → stale check → stops → profit targets.
   */
  onPrice(input: {
    symbol: string;
    price: number;
    atMs?: number;
    receivedAtMs?: number;
    /**
     * The session VWAP at this print, used by the VWAP TRAILING rule.
     *
     * Omitted means "no VWAP observed", and the trailing rule does nothing. It is never
     * guessed: a trailing stop anchored to a VWAP nobody supplied would be a fabricated
     * risk level.
     */
    vwap?: number;
    /**
     * The OBSERVED ATR (uncapped) at this print, used as the trailing offset.
     *
     * Omitted means the engine uses the average OBSERVED ATR of the open lots — never the
     * $0.50 sizing-capped ATR. The trailing offset is a risk distance, not a sizing
     * distance, so it must use the real one.
     */
    atr?: number;
  }): readonly ExecutionEvent[] {
    const atMs = input.atMs ?? this.now();
    const receivedAtMs = input.receivedAtMs ?? atMs;
    const produced: ExecutionEvent[] = [];
    if (!Number.isFinite(input.price) || input.price <= 0) return produced;

    const state = this.ensureSymbol(input.symbol, input.price);
    state.lastPrice = state.currentPrice;
    state.currentPrice = input.price;

    // Track quote freshness: record when this quote was received
    state.lastQuoteReceivedAtMs = receivedAtMs;
    state.lastLocalReceivedAtMs = atMs;

    // §23 EOD RECOVERY: the close that fell due with no price is completed by the
    // FIRST REAL PRICE, and it completes as an EOD FLATTEN — never as a stop. Booking a
    // stop here would say the position was stopped out, when in fact it was still owed a
    // scheduled close.
    if (state.eodRecoveryRequired === true && this.openQuantity(state) > 0) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'EOD_FLATTEN', atMs, {
          reason: `EOD flatten completed on the first real price after the recovery flag: the close fell due at the ${this.settings.timeRules.eodFlattenEtMinute} ET regular close and was owed until now.`,
          reasonCode: 'EOD_FLATTEN',
        })
      );
      state.eodRecoveryRequired = false;
      this.bump();
      return produced;
    }

    // §23 EOD flatten, at or after the configured regular close.
    if (isEodFlattenDue(etMinuteOf(atMs), this.settings.timeRules) && this.openQuantity(state) > 0) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'EOD_FLATTEN', atMs, {
          reason: `EOD flatten at or after the ${this.settings.timeRules.eodFlattenEtMinute} ET regular close.`,
          reasonCode: 'EOD_FLATTEN',
        })
      );
      state.eodRecoveryRequired = false;
      this.bump();
      return produced;
    }

    // Check for stale quote before processing stops and profit targets
    const quoteAgeMs = atMs - (state.lastQuoteReceivedAtMs ?? receivedAtMs);
    const isQuoteStale = quoteAgeMs > STALE_QUOTE_MS;

    if (isQuoteStale && this.openQuantity(state) > 0) {
      state.quoteStale = true;
      state.lastQuoteStaleKind = 'DELAYED';
      produced.push(
        this.record('QUOTE_STALE', state.symbol, atMs, {
          setup: this.latestSetup(state),
          direction: state.direction ?? undefined,
          quantity: this.openQuantity(state),
          triggerPrice: input.price,
          fillPrice: input.price,
          reason: `Quote is stale (${quoteAgeMs}ms old, threshold ${STALE_QUOTE_MS}ms). Stops and profit targets suspended until fresh data resumes.`,
          reasonCode: 'QUOTE_STALE',
          quoteAgeMs,
        })
      );
      this.bump();
      // Do NOT process stops or profit targets on stale data
      return produced;
    }
    state.quoteStale = false;

    produced.push(...this.processStops(state, input.price, atMs));

    // ─── VWAP TRAILING ───
    //
    // The stops are evaluated BEFORE the trail, on purpose: a print that breaks the existing
    // stop fills at that stop's own price. Trailing first would move the stop toward the
    // print and fill a bit better than the market gave, which is the optimistic assumption
    // the engine refuses to make anywhere else.
    //
    // The trail then tightens the stop for the ticks that follow, and the profit targets
    // run after it so the runner's legs are the ones that get trailed.
    produced.push(...this.applyVwapTrailing(state, input.vwap, input.atr, atMs));

    // ─── VWAP STOP MERGING ───
    //
    // The trail moves the eligible groups toward the VWAP band; the merge then combines the
    // groups the VWAP qualifies into ONE, at the most protective of their prices.
    produced.push(...this.mergeVwapStops(state, input.vwap, atMs));

    produced.push(...this.processProfitTargets(state, input.price, atMs));

    if (produced.length > 0) this.bump();
    return produced;
  }

  /**
   * §VWAP TRAILING — a MONOTONIC, DIRECTIONAL stop-tightening rule.
   *
   * THE FORMULA (one OBSERVED ATR, uncapped — never the $0.50 sizing ATR):
   *
   *   LONG:   candidateStop = VWAP − observedATR   →   newStop = max(existingStop, candidateStop)
   *   SHORT:  candidateStop = VWAP + observedATR   →   newStop = min(existingStop, candidateStop)
   *
   * The `max`/`min` is what makes it MONOTONIC: a stop can only ever move TOWARD the
   * price, never away from it. A VWAP that moves the wrong way therefore leaves every
   * stop exactly where it was — the rule cannot loosen protection, and it cannot be
   * talked into a worse fill.
   *
   * WHICH STOP GROUPS ARE ELIGIBLE — the AMBIGUITY, AND THE POLICY CHOSEN.
   *
   * The recovered engine does not establish an eligibility rule: the pre-75/25 code had
   * separate VWAP legs (VWAP_1ATR / VWAP_2ATR) that trailed by construction, and the 75/25
   * reallocation replaced them with a single NEW leg at fill ± 1 ATR plus an OLD group at
   * the most protective pre-add stop. Nothing in the recovered source says which of those
   * groups may trail.
   *
   * THE POLICY IMPLEMENTED HERE: EVERY ACTIVE STOP LEG OF THE POSITION IS ELIGIBLE.
   *
   * The reasons, so the choice is auditable rather than invisible:
   *
   *  1. The rule is strictly monotonic in the protective direction, so including a leg can
   *     only ever tighten it. A narrower rule could not make the book SAFER; it could only
   *     make it less protected.
   *  2. The 75/25 OLD group is 25% of the position and sits at the most protective
   *     pre-add stop. Excluding it would leave a quarter of the position without a
   *     VWAP-anchored stop, which is the opposite of what the rule is for.
   *  3. The owner's requirement names "eligible active stop groups, INCLUDING THE RUNNER".
   *     The runner is whatever shares remain after a profit target, and they sit on
   *     whichever legs are still active. If the eligibility rule excluded some legs, the
   *     runner would sometimes have no trailing stop at all.
   *
   * Trailing changes PRICES ONLY. The 75/25 share allocation is untouched: the NEW and OLD
   * groups keep their quantities, and the retired (inactive) legs are never resurrected.
   */
  private applyVwapTrailing(
    state: SymbolState,
    vwap: number | undefined,
    observedAtr: number | undefined,
    atMs: number
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    if (vwap === undefined || !Number.isFinite(vwap) || vwap <= 0) return produced;
    if (state.direction === null) return produced;

    const atr = this.trailingAtr(state, observedAtr);
    if (atr === null || !(atr > 0)) return produced;

    const openQty = this.openQuantity(state);
    if (openQty <= 0) return produced;

    const direction = state.direction;
    const candidateRaw = direction === 'LONG' ? vwap - atr : vwap + atr;
    if (!Number.isFinite(candidateRaw)) return produced;
    const candidate = roundStopToTick(candidateRaw, direction);

    const before = this.stopViews(state);
    const changed: { kind: StopKind; from: number; to: number; quantity: number }[] = [];

    // Only ACTIVE legs with shares are eligible. A retired leg is never resurrected.
    state.stops = state.stops.map((leg) => {
      if (!leg.active || leg.quantity <= 0) return leg;
      const tightened =
        direction === 'LONG'
          ? candidate > leg.stopPrice
            ? candidate
            : leg.stopPrice
          : candidate < leg.stopPrice
            ? candidate
            : leg.stopPrice;
      if (tightened === leg.stopPrice) return leg;
      changed.push({ kind: leg.kind, from: leg.stopPrice, to: tightened, quantity: leg.quantity });
      return { ...leg, stopPrice: tightened };
    });

    if (changed.length === 0) return produced;

    // The quantities are untouched by a trail, but the §27 invariant is re-asserted so a
    // trail can never leave a leg protecting more shares than are open.
    this.reconcileStopsQuietly(state);
    if (!stopsAreConsistent(state.stops, this.openQuantity(state))) {
      throw new Error(
        `Stop invariant violated for ${state.symbol} after a VWAP trail: active=${activeStopQuantity(state.stops)} open=${this.openQuantity(state)}`
      );
    }

    const after = this.stopViews(state);
    produced.push(
      this.record('STOP_TRAILED', state.symbol, atMs, {
        setup: this.latestSetup(state),
        direction,
        quantity: changed.reduce((sum, c) => sum + c.quantity, 0),
        triggerPrice: vwap,
        fillPrice: vwap,
        atr,
        atrSource: 'INPUT_OVERRIDE',
        stopStructureBefore: before,
        stopStructureAfter: after,
        positionBefore: this.positionView(state) ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason: `VWAP trail: ${changed.length} stop group(s) tightened toward VWAP ${vwap.toFixed(2)} ± ${atr.toFixed(4)} observed ATR (${direction}). ${changed
          .map((c) => `${c.kind} ${c.quantity} sh ${c.from.toFixed(2)} → ${c.to.toFixed(2)}`)
          .join('; ')}. A stop never loosens.`,
        reasonCode: 'STOP_TRAILED',
      })
    );
    return produced;
  }

  /**
   * The OBSERVED ATR used as the trailing offset.
   *
   * The caller's live ATR wins when supplied. Otherwise the engine falls back to the
   * average OBSERVED ATR of the open lots — the ATR captured at each lot's own entry —
   * which is never the $0.50 sizing-capped ATR.
   */
  private trailingAtr(state: SymbolState, observedAtr: number | undefined): number | null {
    if (observedAtr !== undefined && Number.isFinite(observedAtr) && observedAtr > 0) {
      return observedAtr;
    }
    const open = state.lots.filter((l) => l.openQuantity > 0 && Number.isFinite(l.atr) && l.atr > 0);
    if (open.length === 0) return null;
    let total = 0;
    for (const lot of open) total += lot.atr;
    return total / open.length;
  }

  /**
   * §VWAP STOP MERGING — consolidate the stop groups the VWAP rule qualifies into ONE.
   *
   * THE RULE:
   *
   *   LONG:  every ACTIVE stop whose price is BELOW VWAP qualifies. When two or more
   *          qualify they become ONE active stop at the HIGHEST qualifying price, carrying
   *          the SUM of their assigned shares.
   *   SHORT: every ACTIVE stop whose price is ABOVE VWAP qualifies. When two or more
   *          qualify they become ONE active stop at the LOWEST qualifying price, carrying
   *          the SUM of their assigned shares.
   *
   * NEVER LOOSENS PROTECTION: the merged price is the most protective of the members
   * (highest for a LONG, lowest for a SHORT), so no share ends up with a stop worse than the
   * one it had. A stop that is ALREADY tighter than the VWAP anchor does not qualify and is
   * left exactly where it is.
   *
   * NO DUPLICATED SHARES: the superseded members are RETIRED (inactive, quantity 0) and the
   * surviving merged leg carries the sum, so the total active quantity is unchanged.
   *
   * IDEMPOTENT: with one qualifying stop there is nothing to merge and the method returns
   * without touching anything, so running it twice changes nothing the second time.
   *
   * PERSISTENT: the merged leg is an ordinary stop leg, so it survives export/restore with
   * its quantity, price and kind intact.
   */
  private mergeVwapStops(state: SymbolState, vwap: number | undefined, atMs: number): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    if (vwap === undefined || !Number.isFinite(vwap) || vwap <= 0) return produced;
    if (state.direction === null) return produced;
    const openQty = this.openQuantity(state);
    if (openQty <= 0) return produced;

    const direction = state.direction;
    const active = state.stops.filter((s) => s.active && s.quantity > 0);
    const qualifying = active.filter((s) =>
      direction === 'LONG' ? s.stopPrice < vwap : s.stopPrice > vwap
    );
    // Fewer than two qualifying stops: nothing to merge, and nothing is touched.
    if (qualifying.length < 2) return produced;

    // The merged price is the MOST PROTECTIVE of the qualifying members.
    let winner = qualifying[0];
    for (const leg of qualifying) {
      const better =
        direction === 'LONG' ? leg.stopPrice > winner.stopPrice : leg.stopPrice < winner.stopPrice;
      if (better) winner = leg;
    }

    const mergedQty = qualifying.reduce((sum, s) => sum + s.quantity, 0);
    const loserIds = new Set(qualifying.filter((s) => s.id !== winner.id).map((s) => s.id));

    const before = this.stopViews(state);
    state.stops = state.stops.map((leg) => {
      if (leg.id === winner.id) return { ...leg, quantity: mergedQty };
      if (loserIds.has(leg.id)) return { ...leg, active: false, quantity: 0 };
      return leg;
    });
    this.reconcileStopsQuietly(state);
    if (!stopsAreConsistent(state.stops, this.openQuantity(state))) {
      throw new Error(
        `Stop invariant violated for ${state.symbol} after a VWAP merge: active=${activeStopQuantity(state.stops)} open=${this.openQuantity(state)}`
      );
    }

    const after = this.stopViews(state);
    produced.push(
      this.record('STOP_MERGED', state.symbol, atMs, {
        setup: this.latestSetup(state),
        direction,
        quantity: mergedQty,
        triggerPrice: vwap,
        fillPrice: vwap,
        stopStructureBefore: before,
        stopStructureAfter: after,
        positionBefore: this.positionView(state) ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason: `VWAP merge: ${qualifying.length} stop group(s) below/above VWAP ${vwap.toFixed(2)} combined into one ${direction} stop at ${winner.stopPrice.toFixed(2)} carrying ${mergedQty} sh (${qualifying
          .map((s) => `${s.kind} ${s.quantity} sh @ ${s.stopPrice.toFixed(2)}`)
          .join('; ')}). The merged stop is the most protective of the group; protection never loosens and no share is duplicated.`,
        reasonCode: 'STOP_MERGED',
      })
    );
    return produced;
  }

  /**
   * §AFTER THE FIRST PROFIT — switch the stop allocation from 75/25 to 50/50.
   *
   * BEFORE the first profit-taking, an accepted add installs 75% NEW / 25% OLD. The moment
   * a +4R take books profit, the REMAINING shares are re-allocated 50/50: half
   * at the NEW group's price (the add's fill ± 1 observed ATR) and half at the OLD group's
   * price (the most protective valid pre-add stop).
   *
   * RE-ARMING (Beta 0.1.15, approved rule): a later successful ADD resets the profit
   * milestones and re-establishes 75/25, so the NEXT +4R take runs this rebalance again.
   * The flags are one-shot per ADD cycle, not once per sequence.
   *
   * WHY IT IS SAFE: the OLD group is the MORE protective of the two (it is the most
   * protective pre-add stop), so the shares that move from NEW to OLD get a TIGHTER stop, not
   * a looser one. No share is left less protected than it was.
   *
   * ODD QUANTITIES: the split is floor/remainder, and the EXTRA share goes to the OLD
   * group — the more protective one. That is deterministic and never over-closes.
   *
   * IT IS NOT APPLIED when:
   *   - the position never had an add (its Hammer legs are ALREADY 50/50);
   *   - a VWAP MERGE has already collapsed the groups into ONE active stop. The merged stop
   *     keeps its FULL assigned quantity; two stops are never artificially recreated.
   */
  private rebalanceTo5050AfterFirstProfit(state: SymbolState): { newQty: number; oldQty: number } | null {
    const active = state.stops.filter((s) => s.active && s.quantity > 0);
    // Exactly two groups: a NEW group (the add's own 1-ATR leg) and an OLD group.
    if (active.length !== 2) return null;
    const newLeg = active.find((s) => s.kind === 'ADD_LONG_ATR' || s.kind === 'ADD_SHORT_ATR');
    if (!newLeg) return null;
    const oldLeg = active.find((s) => s.id !== newLeg.id);
    if (!oldLeg) return null;

    const remaining = this.openQuantity(state);
    if (remaining <= 0) return null;
    const newQty = Math.floor(remaining / 2);
    const oldQty = remaining - newQty;
    if (newQty <= 0 || oldQty <= 0) return null;

    state.stops = state.stops.map((s) =>
      s.id === newLeg.id ? { ...s, quantity: newQty } : s.id === oldLeg.id ? { ...s, quantity: oldQty } : s
    );
    this.reconcileStopsQuietly(state);
    return { newQty, oldQty };
  }

  /**
   * §8: the stop execution loop.
   */
  private processStops(state: SymbolState, price: number, atMs: number): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    while (state.direction !== null) {
      const openQty = this.openQuantity(state);
      if (openQty <= 0) break;
      const triggered = findTriggeredStops(state.stops, state.direction, price);
      if (triggered.length === 0) break;

      const leg = triggered[0];
      const closeQty = Math.min(leg.quantity, openQty);
      const fillPrice = leg.stopPrice;
      const lotPrice = this.lotPriceFor(state);
      const perShare = state.direction === 'LONG' ? fillPrice - lotPrice : lotPrice - fillPrice;
      const gapped = state.direction === 'LONG' ? price < fillPrice : price > fillPrice;
      const stopsBefore = this.stopViews(state);
      const positionBefore = this.positionView(state);
      const realizedBefore = this.realizedPnlUSD;

      const { remaining } = this.closeShares(
        state,
        closeQty,
        fillPrice,
        atMs,
        openQty <= closeQty ? 'FULL_STOP' : 'PARTIAL_STOP'
      );

      state.stops = state.stops.map((s) =>
        s.id === leg.id ? { ...s, active: false, hitAtMs: atMs, quantity: 0 } : s
      );

      const kind: ExecutionEventKind = remaining === 0 ? 'FULL_STOP' : 'PARTIAL_STOP';
      const attempt = this.markAttemptFailed(state, leg);
      // The sequence has now been stopped out: the NEXT entry on it is a RE-ENTRY, and the
      // second leg of the same stop-out does not consume a second Hammer failure.
      state.stoppedSinceEntry = true;
      this.reconcile(state);

      produced.push(
        this.record(kind, state.symbol, atMs, {
          setup: this.latestSetup(state),
          direction: state.direction ?? undefined,
          quantity: closeQty,
          remainingAfter: remaining,
          triggerPrice: leg.stopPrice,
          fillPrice,
          atr: leg.atrAtStop,
          vwap: leg.vwapAtStop,
          hod: leg.hodAtStop,
          lotId: leg.sourceLotId,
          hitStopKind: leg.kind,
          hitStopPrice: leg.stopPrice,
          attemptNumber: attempt?.failed,
          stopStructureBefore: stopsBefore,
          stopStructureAfter: this.stopViews(state),
          positionBefore: positionBefore ?? undefined,
          positionAfter: this.positionView(state) ?? undefined,
          realizedPnLBefore: realizedBefore,
          realizedPnLAfter: this.realizedPnlUSD,
          reason: `${kind === 'FULL_STOP' ? 'Full' : 'Partial'} stop: ${closeQty} sh @ ${fillPrice.toFixed(2)} on ${leg.kind}${gapped ? ` (observed ${price.toFixed(2)} gapped past the stop)` : ''}. Per-share P&L ${perShare >= 0 ? '+' : ''}$${perShare.toFixed(2)}${attempt ? `; Hammer level ${attempt.keyLevelId} now has ${attempt.failed}/2 FAILED attempts${attempt.blocked ? ' — further Hammer entries blocked here until a profit on this level resets it' : ''}` : ''}.`,
          reasonCode: kind,
        })
      );

      if (remaining === 0) this.closeSequenceIfFlat(state, atMs, 'FULL_STOP');
    }
    return produced;
  }

  /**
   * Closes `quantity` shares from a symbol's lots, FIFO.
   */
  private closeShares(
    state: SymbolState,
    quantity: number,
    fillPrice: number,
    atMs: number,
    reason: ExitReason = 'PARTIAL_STOP'
  ): ShareCloseResult {
    let remainingToClose = quantity;
    const closedByLot = new Map<string, { quantity: number; realizedPnl: number }>();
    for (const lot of state.lots) {
      if (remainingToClose <= 0) break;
      if (lot.openQuantity <= 0) continue;
      const closeQty = Math.min(lot.openQuantity, remainingToClose);
      const realized =
        (lot.direction === 'LONG' ? fillPrice - lot.fillPrice : lot.fillPrice - fillPrice) * closeQty;
      lot.openQuantity -= closeQty;
      lot.realizedPnl += realized;
      (lot as { closeReason?: ExitReason }).closeReason = reason;
      this.realizedPnlUSD += realized;
      state.sequenceRealizedPnl += realized;
      const entry = closedByLot.get(lot.id) ?? { quantity: 0, realizedPnl: 0 };
      entry.quantity += closeQty;
      entry.realizedPnl += realized;
      closedByLot.set(lot.id, entry);
      remainingToClose -= closeQty;
    }
    void atMs;
    return { remaining: this.openQuantity(state), closedByLot };
  }

  /** The average fill price of a symbol's open lots. */
  private lotPriceFor(state: SymbolState): number {
    const open = state.lots.filter((l) => l.openQuantity > 0);
    if (open.length === 0) return state.currentPrice;
    return averageEntry(open);
  }

  /** The setup of the most recent open lot, for the journal. */
  private latestSetup(state: SymbolState): SetupId | undefined {
    for (let i = state.lots.length - 1; i >= 0; i -= 1) {
      if (state.lots[i].openQuantity > 0) return state.lots[i].setup;
    }
    return undefined;
  }

  /**
   * §10/§20: the profit targets.
   *
   * 4R takes 50% of the CURRENT position; 10R takes 50% of what is LEFT.
   */
  private processProfitTargets(state: SymbolState, price: number, atMs: number): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const baseRisk = this.settings.riskUSD;
    if (!(baseRisk > 0)) return produced;

    for (const target of PROFIT_TARGETS) {
      if (state.direction === null) break;
      if (target.flag === 'fourRTaken' ? state.fourRTaken : state.tenRTaken) continue;

      const openLots = state.lots.filter((l) => l.openQuantity > 0);
      const openQty = this.openQuantity(state);
      if (openLots.length === 0 || openQty <= 0) break;

      const openPnlValue = computeOpenPnL(openLots, price);
      const threshold = target.r * baseRisk;
      if (openPnlValue < threshold - PROFIT_TARGET_EPSILON_USD) continue;

      const closeQty = profitTargetCloseQuantity(openQty);
      if (closeQty <= 0) continue;

      const fillPrice = roundToTick(price);
      // The DYNAMIC 1R AT THE MOMENT OF THE TAKE, snapshotted BEFORE the close books its
      // own P&L — the take must not redefine the R it was measured against.
      const riskAtTake = this.currentRUSD();
      const realizedBefore = this.realizedPnlUSD;
      const stopsBefore = this.stopViews(state);
      const positionBefore = this.positionView(state);
      const setup = this.latestSetup(state);
      const direction = state.direction;

      const { remaining, closedByLot } = this.closeShares(state, closeQty, fillPrice, atMs, target.event);
      if (target.flag === 'fourRTaken') state.fourRTaken = true;
      else state.tenRTaken = true;

      const eventId = this.nextEventId();
      const reset = this.resetAttemptsAfterProfit(state, closedByLot, atMs, eventId);
      this.reconcile(state);

      // §AFTER THE FIRST PROFIT — the stop allocation switches from 75/25 to 50/50.
      // Each +4R take runs this (the flags are one-shot per ADD cycle: a later ADD
      // re-arms them, so a second +4R take after an ADD rebalances again).
      const rebalance =
        target.event === 'TAKE_PROFIT_4R' ? this.rebalanceTo5050AfterFirstProfit(state) : null;

      produced.push(
        this.record(target.event, state.symbol, atMs, {
          setup,
          direction: direction ?? undefined,
          quantity: closeQty,
          remainingAfter: remaining,
          triggerPrice: price,
          fillPrice,
          riskUSD: riskAtTake,
          openPnLBefore: openPnlValue,
          openPnLAfter: computeOpenPnL(
            state.lots.filter((l) => l.openQuantity > 0),
            price
          ),
          realizedPnLBefore: realizedBefore,
          realizedPnLAfter: this.realizedPnlUSD,
          stopStructureBefore: stopsBefore,
          stopStructureAfter: this.stopViews(state),
          positionBefore: positionBefore ?? undefined,
          positionAfter: this.positionView(state) ?? undefined,
          resetAttemptCount: reset.keyLevelIds.length,
          resetKeyLevelIds: reset.keyLevelIds,
          resetProvenance: reset.provenance,
          reason: `${target.r}R target: ticker open P&L ${openPnlValue >= 0 ? '+' : ''}$${openPnlValue.toFixed(2)} reached ${target.r}R (+${threshold.toFixed(2)} on a ${baseRisk.toFixed(2)} dynamic 1R at the moment of the take — R is the configured base risk, unaffected by the number of entries). Closed ${closeQty} of ${openQty} open shares (50%, rounded to whole shares) at ${fillPrice.toFixed(2)}; ${remaining} remain${reset.keyLevelIds.length > 0 ? `; Hammer failed-attempt counter reset for level(s) ${reset.keyLevelIds.join(', ')}` : '; no Hammer level earned this reset'}.${rebalance ? ` Stop allocation switched from 75/25 to 50/50 on the remaining ${remaining} sh: ${rebalance.newQty} sh NEW / ${rebalance.oldQty} sh OLD.` : ''}`,
          reasonCode: target.event,
        })
      );

      if (remaining === 0) this.closeSequenceIfFlat(state, atMs, target.event);
    }
    return produced;
  }

  /**
   * §27: the stop invariant is ASSERTED after every mutation, not assumed.
   */
  private reconcile(state: SymbolState): void {
    this.reconcileStopsQuietly(state);
    if (!stopsAreConsistent(state.stops, this.openQuantity(state))) {
      throw new Error(
        `Stop invariant violated for ${state.symbol}: active=${activeStopQuantity(state.stops)} open=${this.openQuantity(state)}`
      );
    }
  }

  /**
   * §17: WHERE the ATR came from.
   */
  private resolveAtr(input: EvaluationInput): {
    atr: PaperAtr | null;
    source: AtrSource;
    reason?: string;
  } {
    const override = input.atr;
    if (override !== null && override !== undefined && Number.isFinite(override) && override > 0) {
      return {
        atr: {
          value: override,
          period: 14,
          smoothing: 'wilder',
          timeframe: '1m',
          lastBarTs: 0,
          source: 'replay',
          barCount: 0,
        } as unknown as PaperAtr,
        source: 'INPUT_OVERRIDE',
      };
    }
    const canonical = computePaperAtr(input.bars);
    if (canonical) return { atr: canonical, source: 'CANONICAL_1M_ATR14' };
    const missing = explainMissingAtr(input.bars);
    return {
      atr: null,
      source: 'UNAVAILABLE',
      reason: `${missing.reasonCode}: ${missing.reason}`,
    };
  }

  /**
   * §16: evaluates one ticker's armed setups and executes the one that fired.
   */
  evaluate(input: EvaluationInput): EvaluationResult {
    const atMs = input.atMs;
    const state = this.ensureSymbol(input.symbol, input.price);
    const resolved = this.resolveAtr(input);

    const windowState = this.hammerWindows.update({
      symbol: input.symbol,
      bars: input.bars,
      levels: input.armedLevels,
      atMs,
    });

    const confirmationsByLevel = detectPerLevelConfirmations(
      {
        bars: input.bars,
        price: input.price,
        vwap: input.vwap,
        level2: input.feed?.level2 ?? null,
        prints: input.feed?.prints,
      },
      input.armedLevels,
      this.settings.confirmations,
      input.extraConfirmationsByLevel ?? new Map()
    );

    const detectionInput: SetupDetectionInput = {
      symbol: input.symbol,
      price: input.price,
      atr: resolved.atr?.value ?? null,
      vwap: input.vwap,
      bars: input.bars,
      armedLevels: input.armedLevels,
      confirmationsByLevel,
      etMinute: etMinuteOf(atMs),
      sessionPhase: 'REGULAR',
      tradingDayKey: etDayKey(atMs),
      openDirection: state.direction,
      timeRules: this.settings.timeRules,
      hammerWindows: windowState,
    };
    const { signal, rejections } = evaluateSetups(detectionInput);

    const produced: ExecutionEvent[] = [];

    // §23: EOD RECOVERY. The scheduled close fell due and could not be priced, so the book is
    // waiting on a real quote. A NEW entry is refused for THAT reason — a generic rejection
    // would leave the trader believing the setup was bad rather than that the position is
    // waiting on a close.
    if (state.eodRecoveryRequired === true && this.openQuantity(state) > 0) {
      produced.push(
        this.record('NO_TRADE', input.symbol, atMs, {
          setup: signal?.setup,
          direction: state.direction ?? undefined,
          keyLevelId: signal?.keyLevelId,
          reason: `No trade: the EOD close for ${input.symbol} is still owed — it fell due with no valid observed price, so the position is waiting on a real quote.`,
          reasonCode: 'EOD_RECOVERY',
        })
      );
      this.bump();
      return { signal, rejections, events: produced };
    }

    // STALE-QUOTE SAFETY: refuse a NEW entry when the source quote is already old.
    //
    // The check uses the CALLER-SUPPLIED `receivedAtMs` — the PROVIDER's own event timestamp —
    // and NOT the local receipt time. The local clock says when WE processed the quote; only
    // the provider's clock says how old the DATA is, and conflating the two is the bug the
    // staleness work exists to avoid. When no source timestamp is supplied there is nothing
    // to judge, and no refusal is invented.
    const sourceMs = input.receivedAtMs;
    if (sourceMs !== undefined && atMs - sourceMs > STALE_QUOTE_MS) {
      const ageMs = atMs - sourceMs;
      state.quoteStale = true;
      state.lastQuoteStaleKind = 'DELAYED';
      produced.push(
        this.record('NO_TRADE', input.symbol, atMs, {
          setup: signal?.setup,
          direction: state.direction ?? undefined,
          keyLevelId: signal?.keyLevelId,
          keyLevelPrice: signal?.keyLevelPrice,
          triggerPrice: signal?.triggerPrice,
          atr: resolved.atr?.value ?? undefined,
          atrSource: resolved.source,
          riskUSD: this.settings.riskUSD,
          reason: `No trade: the quote this evaluation was built from is stale (${ageMs}ms old, threshold ${STALE_QUOTE_MS}ms). The open position and its stops are untouched.`,
          reasonCode: 'QUOTE_STALE',
          quoteAgeMs: ageMs,
          quoteStaleness: 'DELAYED',
        })
      );
      this.bump();
      return { signal, rejections, events: produced };
    }
    state.quoteStale = false;

    // ─── VWAP TRAILING ───
    //
    // The bar path trails too, so the rule does not depend on which entry point the app
    // drives. It is MONOTONIC, so trailing from both paths converges on the same stop and
    // the second pass simply finds nothing to change.
    produced.push(...this.applyVwapTrailing(state, input.vwap ?? undefined, resolved.atr?.value ?? undefined, atMs));

    if (this.settings.logNoTradeRejections) {
      for (const rejection of rejections) {
        produced.push(
          this.record('NO_TRADE', input.symbol, atMs, {
            setup: rejection.setup,
            keyLevelId: rejection.keyLevelId,
            reason: rejection.reason,
            reasonCode: rejection.reasonCode,
          })
        );
      }
    }

    if (signal) {
      produced.push(
        ...this.executeSignal(input.symbol, signal, resolved.atr?.value ?? null, atMs, resolved.source)
      );
      if (signal.setup === 'HAMMER') this.hammerWindows.markFired(signal.keyLevelId);
    }

    if (produced.length > 0) this.bump();
    return { signal, rejections, events: produced };
  }

  /** The Hammer rejection window for a key level, for the UI. */
  getHammerWindow(keyLevelId: string): HammerWindowView | null {
    return this.hammerWindows.get(keyLevelId) ?? null;
  }

  /**
   * §5/§12/§16: executes a fired setup.
   *
   * THIS IS THE 75/25 INTEGRATION POINT for ADD, DOUBLE, VWAP_ADD and VWAP_REENTRY:
   * after an accepted add, the WHOLE position's stops are reallocated to exactly TWO groups:
   * 75% NEW at the actual add fill ± 1 observed ATR, and 25% OLD at the most protective
   * valid pre-add stop.
   */
  private executeSignal(
    symbol: string,
    signal: SetupSignal,
    atr: number | null,
    atMs: number,
    atrSource: AtrSource = 'CANONICAL_1M_ATR14'
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const state = this.ensureSymbol(symbol, signal.triggerPrice);
    const effectiveAtr = atr ?? signal.atr;

    const sizing = this.sizeFor(effectiveAtr);
    if (!sizing.ok || sizing.shares <= 0) {
      produced.push(
        this.record('NO_TRADE', symbol, atMs, {
          setup: signal.setup,
          direction: signal.direction,
          keyLevelId: signal.keyLevelId,
          keyLevelPrice: signal.keyLevelPrice,
          triggerPrice: signal.triggerPrice,
          atr: effectiveAtr,
          atrSource,
          riskUSD: this.settings.riskUSD,
          reason: `Setup ${signal.setup} fired but no trade: ${sizing.reason}`,
          reasonCode: sizing.reasonCode ?? 'SIZING_REFUSED',
        })
      );
      return produced;
    }

    if (state.direction !== null && state.direction !== signal.direction) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'REVERSAL', atMs, {
          reason: `Reversal: closing the entire ${state.direction} ${this.openQuantity(state)} sh before the ${signal.direction} ${signal.setup}.`,
          reasonCode: 'REVERSAL',
        })
      );
    }

    if (signal.setup === 'HAMMER') {
      const attempt = this.attemptFor(signal.keyLevelId, symbol);
      if (attempt.blocked) {
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            keyLevelPrice: signal.keyLevelPrice,
            triggerPrice: signal.triggerPrice,
            atr: effectiveAtr,
            atrSource,
            riskUSD: this.settings.riskUSD,
            attemptNumber: attempt.failed,
            reason: `Hammer blocked on level ${signal.keyLevelId}: ${attempt.failed}/2 FAILED attempts used. A Hammer profit taken on THIS level resets the counter.`,
            reasonCode: 'HAMMER_FAILED_ATTEMPTS_EXHAUSTED',
          })
        );
        return produced;
      }
    }

    // DUPLICATE-ENTRY GUARD: the same intent arriving twice inside the window is the SAME
    // intent, not two. A double-click, an OS key-repeat, or the same closed bar evaluated by
    // two different UI effects must not open two positions.
    const signature = this.signalSignature(signal, atMs);
    if (this.isDuplicateSignal(symbol, signature, atMs)) {
      produced.push(
        this.record('NO_TRADE', symbol, atMs, {
          setup: signal.setup,
          direction: signal.direction,
          keyLevelId: signal.keyLevelId,
          keyLevelPrice: signal.keyLevelPrice,
          triggerPrice: signal.triggerPrice,
          atr: effectiveAtr,
          atrSource,
          riskUSD: this.settings.riskUSD,
          reason: `Setup ${signal.setup} fired but no trade: the same signal was already executed within the last ${DUPLICATE_SIGNAL_WINDOW_MS}ms.`,
          reasonCode: 'DUPLICATE_SIGNAL',
        })
      );
      return produced;
    }

    const kind = this.decideKind(state, signal);
    const isVwapAdd = kind === 'VWAP_ADD' || kind === 'VWAP_REENTRY';
    const isAdd = !wasFlatPosition(state);

    if (isAdd) {
      // ─── THE ADD LIMIT: maximum two position-increasing actions per sequence. ───
      if (state.addCount >= 2) {
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            keyLevelPrice: signal.keyLevelPrice,
            quantity: 0,
            reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count`,
            reasonCode: 'ADD_LIMIT_EXCEEDED',
          })
        );
        return produced;
      }
    }

    state.entryIndex += 1;
    this.lotCounter += 1;
    const lotId = `lot-${this.lotCounter.toString().padStart(6, '0')}`;
    const eventId = this.nextEventId();

    const lot: PositionLot = {
      id: lotId,
      symbol,
      setup: signal.setup,
      direction: signal.direction,
      keyLevelId: signal.keyLevelId,
      keyLevelPrice: signal.keyLevelPrice,
      entryKind: kind,
      entryIndex: state.entryIndex,
      quantity: sizing.shares,
      triggerPrice: signal.triggerPrice,
      fillPrice: signal.triggerPrice,
      atr: sizing.atr,
      riskUSD: sizing.configuredRiskUSD,
      openQuantity: sizing.shares,
      realizedPnl: 0,
      confirmations: signal.confirmations,
      reason: signal.reason,
      atMs,
      atEt: etLabel(atMs),
      vwap: signal.vwap ?? undefined,
      hod: signal.hod ?? undefined,
    };

    const positionBefore = this.positionView(state);
    const stopsBefore = this.stopViews(state);
    const averageEntryBefore = positionBefore?.averageEntry;
    const wasFlat = state.direction === null;
    const sequenceIdBefore = state.sequenceId;

    state.lots.push(lot);
    state.direction = signal.direction;
    if (wasFlat) {
      this.startSequence(state, lot, atMs);
      state.fourRTaken = false;
      state.tenRTaken = false;
      state.addCount = 0;
    }

    let reallocationNote = '';
    let reallocation: { newShares: number; newPrice: number; oldShares: number; oldPrice: number } | null =
      null;

    if (wasFlat) {
      // ─── INITIAL ENTRY: the Hammer's own 50/50 structure, unchanged by the 75/25 rule. ───
      const built = buildInitialStops({
        symbol,
        direction: signal.direction,
        setup: signal.setup,
        quantity: sizing.shares,
        fillPrice: lot.fillPrice,
        atr: sizing.atr,
        tickSize: tickSizeFor(lot.fillPrice),
        hod: signal.hod ?? null,
        sourceEventId: eventId,
        sourceLotId: lotId,
        atMs,
      });
      if (built === null) {
        // ATOMIC REFUSAL: the lot that was pushed a moment ago is rolled back, the sequence
        // it opened is discarded, and the direction is restored. A refusal that left a lot
        // behind would be a POSITION the trader never asked for, and its stop structure
        // would be dangling.
        this.rollbackLot(state, lot, wasFlat, sequenceIdBefore);
        this.reconcileStopsQuietly(state);
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            quantity: sizing.shares,
            atr: sizing.atr,
            atrSource,
            riskUSD: sizing.configuredRiskUSD,
            attemptNumber: this.hammerAttempts.get(signal.keyLevelId)?.attempts,
            reason: `Setup ${signal.setup} confirmed but no trade: the stop structure could not be built (ATR ${sizing.atr.toFixed(4)}, HOD ${signal.hod ?? 'unavailable'}). Refusing to open a position that cannot be protected.`,
            reasonCode: 'STOP_STRUCTURE_UNBUILDABLE',
          })
        );
        return produced;
      }
      state.stops = built;
      reallocationNote = `Initial ${signal.setup} stop structure (50/50 ATR/HOD) unchanged.`;
    } else {
      // ─── ADD / RE-ENTRY / VWAP ADD / VWAP RE-ENTRY: 75/25 WHOLE-POSITION REALLOCATION. ───
      const totalQuantity = this.openQuantity(state);
      const reallocated = reallocateStops75_25({
        symbol,
        direction: signal.direction,
        atr: sizing.atr,
        totalQuantity,
        existingStops: state.stops,
        newFillPrice: lot.fillPrice,
        tickSize: tickSizeFor(lot.fillPrice),
        newLotId: lotId,
        sourceEventId: eventId,
        atMs,
        vwap: signal.vwap ?? undefined,
      });
      if (reallocated === null || reallocated.newLeg === null) {
        // ATOMIC REFUSAL: the lot is rolled back, so the position is exactly as it was.
        this.rollbackLot(state, lot, wasFlat, sequenceIdBefore);
        this.reconcileStopsQuietly(state);
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            quantity: sizing.shares,
            atr: sizing.atr,
            atrSource,
            riskUSD: sizing.configuredRiskUSD,
            reason: `Add refused: there is no valid pre-add stop to carry forward, so the position could not be re-protected.`,
            reasonCode: 'NO_VALID_OLD_STOP',
          })
        );
        return produced;
      }
      const oldLeg = reallocated.oldLeg;
      reallocation = {
        newShares: reallocated.newLeg.quantity,
        newPrice: reallocated.newLeg.stopPrice,
        oldShares: oldLeg?.quantity ?? 0,
        oldPrice: oldLeg?.stopPrice ?? 0,
      };
      state.stops = reallocated.allLegs;
      reallocationNote = `75/25 reallocation: ${reallocation.newShares} sh NEW @ ${reallocation.newPrice.toFixed(2)} (fill ± 1 ATR), ${reallocation.oldShares} sh OLD at ${reallocation.oldPrice.toFixed(2)} (most protective pre-add stop).`;

      if (isVwapAdd) {
        state.lastVwapAdd = { vwap: signal.vwap ?? 0, atMs, eventId };
      }
    }

    const rejectionWindowNote =
      signal.setup === 'HAMMER' && signal.rejectionIndex !== undefined
        ? `Rejection window: 2-minute candle ${signal.rejectionIndex} of 3, counting the breakout candle as 1.`
        : '';

    if (signal.setup === 'HAMMER') this.countAttempt(signal.keyLevelId, symbol);
    if (isAdd) state.addCount += 1;
    // APPROVED RULE — +4R/ADD ordering (Beta 0.1.15): every successful ADD re-arms the
    // profit milestones, even when +4R already fired. New shares change the position's
    // economics, so a take booked before the ADD must not suppress profit-taking after
    // it. The 75/25 allocation was just established above; the next successful +4R take
    // flips the flags back on and the 50/50 rebalance runs again.
    if (isAdd && (state.fourRTaken || state.tenRTaken)) {
      state.fourRTaken = false;
      state.tenRTaken = false;
      reallocationNote +=
        ' Profit milestones re-armed by this ADD: the next +4R take transitions the stops to 50/50 again.';
    }
    state.stoppedSinceEntry = false;
    this.reconcile(state);

    const positionAfter = this.positionView(state);
    const realizedAfter = this.realizedPnlUSD;

    produced.push(
      this.record(kind, symbol, atMs, {
        setup: signal.setup,
        direction: signal.direction,
        keyLevelId: signal.keyLevelId,
        keyLevelPrice: signal.keyLevelPrice,
        entryKind: kind,
        entryIndex: lot.entryIndex,
        lotId,
        quantity: sizing.shares,
        remainingAfter: this.openQuantity(state),
        triggerPrice: lot.triggerPrice,
        fillPrice: lot.fillPrice,
        atr: sizing.atr,
        atrSource,
        riskUSD: sizing.configuredRiskUSD,
        vwap: signal.vwap ?? undefined,
        hod: signal.hod ?? undefined,
        tickSize: tickSizeFor(lot.fillPrice),
        confirmations: signal.confirmations,
        attemptNumber: this.hammerAttempts.get(signal.keyLevelId)?.attempts,
        hitStopKind: signal.hitStopKind,
        hitStopPrice: signal.hitStopPrice,
        rejectionIndex: signal.rejectionIndex,
        rejectionAtMs: signal.rejectionAtMs,
        breakoutAtMs: signal.breakoutAtMs,
        breakoutHigh: signal.breakoutHigh,
        previousHod: signal.previousHod,
        rejectionSequenceHigh: signal.rejectionSequenceHigh,
        madeNewDailyHigh: signal.madeNewDailyHigh,
        interestingVolumeMinutes: signal.interestingVolumeMinutes,
        sizingView: executableSizeView(
          resolveExecutableSize({
            sizing: { shares: sizing.shares, ok: sizing.ok },
            referencePrice: lot.fillPrice,
            startingCashUSD: this.settings.startingBalanceUSD,
          })
        ),
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: positionAfter ?? undefined,
        averageEntryBefore,
        averageEntryAfter: positionAfter?.averageEntry,
        openPnLAfter: positionAfter?.openPnL,
        realizedPnLAfter: realizedAfter,
        reason: `${kind} ${signal.setup} ${signal.direction}: ${sizing.shares} sh @ ${lot.fillPrice.toFixed(2)} = 1R of $${sizing.totalRiskUSD.toFixed(2)} at ATR(14) $${sizing.atr.toFixed(4)} (configured risk $${sizing.configuredRiskUSD.toFixed(2)}, risk/sh $${sizing.riskPerShare.toFixed(4)}). Level ${signal.keyLevelId} @ ${signal.keyLevelPrice.toFixed(2)}. notional ${(sizing.shares * lot.fillPrice).toFixed(2)} against a $${this.settings.startingBalanceUSD.toFixed(2)} starting balance — leverage allowed; reported only, never capped. Confirmations: ${signal.confirmations.map((c) => c.id).join(', ') || 'none'}. ${reallocationNote} ${rejectionWindowNote}`,
        reasonCode: `${kind}_${signal.setup}`,
      })
    );

    return produced;
  }

  /**
   * §18: the VWAP add, evaluated SEPARATELY from setup detection.
   */
  evaluateVwapAdd(input: VwapEvaluationInput): readonly ExecutionEvent[] {
    const state = this.symbols.get(input.symbol);
    if (!state) return [];
    if (state.direction !== 'SHORT') return [];
    if (state.vwapLegActive) return [];

    // §18: exactly ONE volume-confirmed VWAP ADD per sequence.
    // The rule applies to VWAP_ADD (not VWAP_REENTRY). If a VWAP_ADD has already
    // been taken in this sequence, refuse any further VWAP_ADD.
    const isReentry = state.stoppedSinceEntry;
    if (!isReentry && state.vwapAddCount >= 1) {
      const produced = [
        this.record('NO_TRADE', input.symbol, input.atMs, {
          setup: 'HAMMER',
          direction: 'SHORT',
          reason: `VWAP add refused: exactly one volume-confirmed VWAP ADD is allowed per sequence. This sequence already has ${state.vwapAddCount}/1.`,
          reasonCode: 'VWAP_ADD_LIMIT_EXCEEDED',
        }),
      ];
      this.bump();
      return produced;
    }

    if (!Number.isFinite(input.vwap) || !Number.isFinite(input.atr) || input.atr <= 0) return [];
    if (!Number.isFinite(input.price) || input.price <= 0) return [];

    // A CROSS, not a hover: for a SHORT, the price must have broken DOWN through VWAP. The
    // last observed price is the one BEFORE this evaluation, so a hover above VWAP is not
    // a cross and does not add.
    const crossing = state.lastPrice > input.vwap && input.price < input.vwap;
    if (!crossing) return [];

    // The VWAP ADD (not REENTRY) requires a volume-confirmed break: at least one
    // 'interesting_volume' confirmation must be present on the cross.
    if (!isReentry) {
      const hasVolumeConfirmation = (input.confirmations ?? []).some(
        (c) => c.id === 'interesting_volume' && c.measured === true && c.placeholder !== true
      );
      if (!hasVolumeConfirmation) {
        const produced = [
          this.record('NO_TRADE', input.symbol, input.atMs, {
            setup: 'HAMMER',
            direction: 'SHORT',
            reason: `VWAP add refused: a volume-confirmed VWAP cross requires 'interesting_volume' confirmation. None observed.`,
            reasonCode: 'VWAP_ADD_NO_VOLUME_CONFIRMATION',
          }),
        ];
        this.bump();
        return produced;
      }
    }

    const atMs = input.atMs;
    const sizing = this.sizeFor(input.atr);
    if (!sizing.ok || sizing.shares <= 0) return [];

    this.lotCounter += 1;
    const lotId = `lot-${this.lotCounter.toString().padStart(6, '0')}`;
    const eventId = this.nextEventId();

    state.entryIndex += 1;
    const entryKind: EntryKind = state.stoppedSinceEntry ? 'VWAP_REENTRY' : 'VWAP_ADD';

    // The VWAP add belongs to the Hammer that opened the position: the key level is carried
    // forward so the attempt counters stay attributable.
    const hammerLot = [...state.lots].reverse().find((l) => l.openQuantity > 0 && l.setup === 'HAMMER');
    const keyLevelId = hammerLot?.keyLevelId ?? '';
    const keyLevelPrice = hammerLot?.keyLevelPrice ?? input.vwap;

    const lot: PositionLot = {
      id: lotId,
      symbol: input.symbol,
      setup: 'HAMMER',
      direction: 'SHORT',
      keyLevelId,
      keyLevelPrice,
      entryKind,
      entryIndex: state.entryIndex,
      quantity: sizing.shares,
      triggerPrice: input.price,
      fillPrice: input.price,
      atr: sizing.atr,
      riskUSD: sizing.configuredRiskUSD,
      openQuantity: sizing.shares,
      realizedPnl: 0,
      confirmations: input.confirmations ?? [],
      reason: 'VWAP cross',
      atMs,
      atEt: etLabel(atMs),
      vwap: input.vwap,
    };

    const stopsBefore = this.stopViews(state);
    const positionBefore = this.positionView(state);
    state.lots.push(lot);
    state.direction = 'SHORT';

    // ─── VWAP ADD / RE-ENTRY: 75/25 WHOLE-POSITION REALLOCATION. ───
    const totalQuantity = this.openQuantity(state);
    const reallocated = reallocateStops75_25({
      symbol: input.symbol,
      direction: 'SHORT',
      atr: sizing.atr,
      totalQuantity,
      existingStops: state.stops,
      newFillPrice: lot.fillPrice,
      tickSize: tickSizeFor(lot.fillPrice),
      newLotId: lotId,
      sourceEventId: eventId,
      atMs,
      vwap: input.vwap,
    });
    if (reallocated === null || reallocated.newLeg === null) {
      // Atomic rejection: the lot is rolled back, no state is mutated.
      state.lots.pop();
      this.reconcileStopsQuietly(state);
      this.bump();
      return [];
    }
    state.lastVwapAdd = { vwap: input.vwap, atMs, eventId };
    state.stoppedSinceEntry = false;
    state.addCount += 1;
    // APPROVED RULE — +4R/ADD ordering (Beta 0.1.15): see executeSignal. A successful
    // VWAP ADD re-arms the profit milestones; the next +4R take flips them back on and
    // rebalances to 50/50.
    let milestonesRearmed = false;
    if (state.fourRTaken || state.tenRTaken) {
      state.fourRTaken = false;
      state.tenRTaken = false;
      milestonesRearmed = true;
    }
    if (!isReentry) {
      state.vwapAddCount += 1;
    }
    this.reconcile(state);

    const oldLeg = reallocated.oldLeg;
    state.stops = reallocated.allLegs;
    const produced = [
      this.record(entryKind, input.symbol, atMs, {
        setup: 'HAMMER',
        direction: 'SHORT',
        keyLevelId,
        keyLevelPrice,
        entryKind,
        entryIndex: lot.entryIndex,
        lotId,
        quantity: sizing.shares,
        remainingAfter: this.openQuantity(state),
        triggerPrice: input.price,
        fillPrice: input.price,
        atr: sizing.atr,
        atrSource: input.atrSource,
        riskUSD: sizing.configuredRiskUSD,
        vwap: input.vwap,
        confirmations: input.confirmations ?? [],
        sizingView: executableSizeView(
          resolveExecutableSize({
            sizing: { shares: sizing.shares, ok: sizing.ok },
            referencePrice: lot.fillPrice,
            startingCashUSD: this.settings.startingBalanceUSD,
          })
        ),
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason: `${entryKind}: VWAP ${input.vwap.toFixed(2)} cross at ${input.price.toFixed(2)}. ${sizing.shares} sh added; 75/25 reallocation: ${reallocated.newLeg.quantity} sh NEW @ ${reallocated.newLeg.stopPrice.toFixed(2)} (fill ± 1 ATR), ${oldLeg?.quantity ?? 0} sh OLD at ${(oldLeg?.stopPrice ?? 0).toFixed(2)} (most protective pre-add stop).${milestonesRearmed ? ' Profit milestones re-armed by this ADD: the next +4R take transitions the stops to 50/50 again.' : ''}`,
        reasonCode: 'VWAP_ADD_HAMMER',
      }),
    ];
    this.bump();
    return produced;
  }

  /**
   * The identity of a fired signal: (setup, direction, key level, the instant the intent
   * was formed). The instant is the rejection/bar time when there is one, so two DIFFERENT
   * reconfirmations are never mistaken for one re-delivered signal.
   */
  private signalSignature(signal: SetupSignal, atMs: number): string {
    const intentMs = signal.intentAtMs ?? signal.rejectionAtMs ?? signal.breakoutAtMs ?? atMs;
    return `${signal.setup}|${signal.direction}|${signal.keyLevelId}|${intentMs}`;
  }

  /** True when this exact signal was already executed inside the duplicate window. */
  private isDuplicateSignal(symbol: string, signature: string, atMs: number): boolean {
    let perSymbol = this.recentSignalExecutions.get(symbol);
    if (!perSymbol) {
      perSymbol = new Map<string, number>();
      this.recentSignalExecutions.set(symbol, perSymbol);
    }
    const previous = perSymbol.get(signature);
    if (previous !== undefined && atMs - previous < DUPLICATE_SIGNAL_WINDOW_MS) return true;
    perSymbol.set(signature, atMs);
    return false;
  }

  /**
   * Rolls a just-pushed lot back out of the state.
   *
   * ATOMICITY: a refused add must leave the ENTIRE state exactly as it was. The lot goes,
   * the sequence it opened goes, and the direction returns to what it was.
   */
  private rollbackLot(
    state: SymbolState,
    lot: PositionLot,
    startedSequence: boolean,
    sequenceIdBefore: string | null
  ): void {
    const index = state.lots.findIndex((l) => l.id === lot.id);
    if (index >= 0) state.lots.splice(index, 1);
    if (startedSequence) {
      state.sequenceId = sequenceIdBefore;
      if (sequenceIdBefore) {
        const idx = this.sequences.findIndex((s) => s.id === sequenceIdBefore);
        if (idx >= 0) this.sequences.splice(idx, 1);
        this.sequenceCounter = Math.max(0, this.sequenceCounter - 1);
      }
    }
    if (this.openQuantity(state) <= 0) {
      state.direction = null;
    }
  }

  /**
   * §16: decides whether a fired signal is an ENTRY, an ADD or a RE-ENTRY.
   */
  private decideKind(state: SymbolState, signal: SetupSignal): EntryKind {    if (state.direction === null) return 'ENTRY';
    if (state.direction !== signal.direction) return 'ENTRY';
    if (state.stoppedSinceEntry) return 'REENTRY';
    return 'ADD';
  }

  /**
   * Sizes one entry/add at 1R of the CURRENT dynamic 1R.
   */
  private sizeFor(atr: number): SizingResult {
    return sizeEntry(this.currentRUSD(), atr);
  }

  /**
   * §30: starts a new trade sequence.
   */
  private startSequence(state: SymbolState, lot: PositionLot, atMs: number): void {
    this.sequenceCounter += 1;
    const id = `seq-${this.sequenceCounter.toString().padStart(6, '0')}`;
    this.sequences.push({
      id,
      symbol: state.symbol,
      direction: lot.direction,
      setup: lot.setup,
      startedAtMs: atMs,
      startedAtEt: etLabel(atMs),
      tradingDayKey: etDayKey(atMs),
      realizedPnl: 0,
      grossQuantity: lot.quantity,
      eventIds: [],
      carriedAcrossRestart: false,
    });
    state.sequenceId = id;
  }

  /** Closes the current sequence when the position is flat. */
  private closeSequenceIfFlat(state: SymbolState, atMs: number, reason: ExitReason): void {
    if (this.openQuantity(state) > 0) return;
    // A FLAT position starts a genuinely new sequence, so the add count resets with it.
    state.addCount = 0;
    state.vwapAddCount = 0;
    state.stoppedSinceEntry = false;
    const id = state.sequenceId;
    if (!id) return;
    const sequence = this.sequences.find((s) => s.id === id);
    if (!sequence) return;
    sequence.closedAtMs = atMs;
    sequence.closedAtEt = etLabel(atMs);
    sequence.closeReason = reason;
    sequence.realizedPnl = state.sequenceRealizedPnl;
  }

  /**
   * §4/§15: the Hammer attempt counters, per key level.
   */
  private countAttempt(keyLevelId: string, symbol: string): void {
    const existing = this.hammerAttempts.get(keyLevelId);
    const attempts = (existing?.attempts ?? 0) + 1;
    this.hammerAttempts.set(keyLevelId, {
      keyLevelId,
      symbol,
      attempts,
      failed: existing?.failed ?? 0,
      blocked: (existing?.failed ?? 0) >= MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL,
      lastEventId: existing?.lastEventId,
      lastResetAtMs: existing?.lastResetAtMs,
      lastResetEventId: existing?.lastResetEventId,
    });
  }

  /** The Hammer attempt state for a key level, or null. */
  getHammerAttempt(keyLevelId: string): HammerAttemptState | null {
    return this.hammerAttempts.get(keyLevelId) ?? null;
  }

  /** The attempt state for a key level, created if absent. */
  private attemptFor(keyLevelId: string, symbol: string): HammerAttemptState {
    const existing = this.hammerAttempts.get(keyLevelId);
    if (existing) return existing;
    const created: HammerAttemptState = {
      keyLevelId,
      symbol,
      attempts: 0,
      failed: 0,
      blocked: false,
    };
    this.hammerAttempts.set(keyLevelId, created);
    return created;
  }

  /**
   * §4: a stop-out on a Hammer level counts as a FAILED attempt.
   *
   * ONE FAILURE PER TRADE, NOT PER LEG: a Hammer carries two legs (ATR and HOD), and walking
   * through both of them is ONE stopped-out trade, not two failures. The `stoppedSinceEntry`
   * flag is what says "this sequence has already been stopped out", so the SECOND leg of the
   * same stop-out does not consume another failure.
   */
  private markAttemptFailed(state: SymbolState, leg: StopLeg): HammerAttemptState | null {
    if (state.stoppedSinceEntry) return null;
    // The attempt is attributed through the STOP'S SOURCE LOT. A leg that protects a
    // Hammer lot is a Hammer attempt, whichever group the 75/25 reallocation put it in.
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);
    const setup = lot?.setup;
    if (setup !== 'HAMMER') return null;
    const keyLevelId = lot?.keyLevelId;
    if (!keyLevelId) return null;

    const existing = this.hammerAttempts.get(keyLevelId);
    const failed = (existing?.failed ?? 0) + 1;
    const attempt: HammerAttemptState = {
      keyLevelId,
      symbol: state.symbol,
      attempts: existing?.attempts ?? 0,
      failed,
      blocked: failed >= MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL,
      lastEventId: existing?.lastEventId,
      lastResetAtMs: existing?.lastResetAtMs,
      lastResetEventId: existing?.lastResetEventId,
    };
    this.hammerAttempts.set(keyLevelId, attempt);
    return attempt;
  }

  /**
   * §5: a PROFIT TAKEN resets the failed-attempt counter for the level that earned it.
   */
  private resetAttemptsAfterProfit(
    state: SymbolState,
    closedByLot: ReadonlyMap<string, { quantity: number; realizedPnl: number }>,
    atMs: number,
    eventId: string
  ): {
    keyLevelIds: string[];
    provenance: { keyLevelId: string; realizedPnlUSD: number }[];
  } {
    const keyLevelIds: string[] = [];
    const provenance: { keyLevelId: string; realizedPnlUSD: number }[] = [];
    for (const [lotId, closed] of closedByLot) {
      if (!(closed.realizedPnl > 0)) continue;
      const lot = state.lots.find((l) => l.id === lotId);
      if (!lot || lot.setup !== 'HAMMER') continue;
      const keyLevelId = lot.keyLevelId;
      if (!keyLevelId || keyLevelIds.includes(keyLevelId)) continue;
      const attempt = this.hammerAttempts.get(keyLevelId);
      if (!attempt) continue;
      // A PROFIT ON THIS LEVEL RESETS THE LEVEL COMPLETELY: the failed counter AND the
      // attempt counter both go back to zero, because the level has been paid.
      this.hammerAttempts.set(keyLevelId, {
        ...attempt,
        attempts: 0,
        failed: 0,
        blocked: false,
        lastResetAtMs: atMs,
        lastResetEventId: eventId,
      });
      keyLevelIds.push(keyLevelId);
      provenance.push({ keyLevelId, realizedPnlUSD: closed.realizedPnl });
    }
    return { keyLevelIds, provenance };
  }

  /** The position view for a symbol, or null when flat. */
  getPosition(symbol: string): TickerPosition | null {
    const state = this.symbols.get(symbol);
    if (!state) return null;
    return this.tickerPosition(state);
  }

  /** The compact position description used inside events. */
  private positionView(state: SymbolState): PositionView | null {
    const openLots = state.lots.filter((l) => l.openQuantity > 0);
    if (openLots.length === 0 || state.direction === null) return null;
    const quantity = this.openQuantity(state);
    return {
      quantity,
      direction: state.direction,
      averageEntry: averageEntry(openLots),
      openPnL: computeOpenPnL(openLots, state.currentPrice),
      lotCount: openLots.length,
    };
  }

  /** The full position view of a symbol's state. */
  private tickerPosition(state: SymbolState): TickerPosition | null {
    const openLots = state.lots.filter((l) => l.openQuantity > 0);
    if (openLots.length === 0 || state.direction === null) return null;
    const quantity = this.openQuantity(state);
    const openPnL = computeOpenPnL(openLots, state.currentPrice);
    const setup = this.latestSetup(state);
    return {
      symbol: state.symbol,
      direction: state.direction,
      quantity,
      averageEntry: averageEntry(openLots),
      currentPrice: state.currentPrice,
      openPnL,
      setup: setup ?? 'HAMMER',
      lots: openLots.map((l) => ({ ...l })),
      stops: state.stops.map((s) => ({ ...s })),
      fourRTaken: state.fourRTaken,
      tenRTaken: state.tenRTaken,
      addCount: state.addCount,
      openR: rMultiple(openPnL, this.currentRUSD()),
    };
  }

  /** The stop views for a symbol's state. */
  private stopViews(state: SymbolState): StopLegView[] {
    return legViews(state.stops);
  }

  /** The full snapshot the UI and exporter read. */
  getSnapshot(): PaperSnapshot {
    const positions: TickerPosition[] = [];
    for (const state of this.symbols.values()) {
      const view = this.tickerPosition(state);
      if (view) positions.push(view);
    }
    positions.sort((a, b) => a.symbol.localeCompare(b.symbol));

    const unrealizedPnlUSD = positions.reduce((sum, p) => sum + p.openPnL, 0);
    const accountBalanceUSD = this.settings.startingBalanceUSD + this.realizedPnlUSD;
    const attempts = [...this.hammerAttempts.values()].map((a) => ({ ...a }));
    attempts.sort((a, b) => a.keyLevelId.localeCompare(b.keyLevelId));

    const eodRecoveryPending = [...this.symbols.values()]
      .filter((s) => s.eodRecoveryRequired === true && this.openQuantity(s) > 0)
      .map((s) => s.symbol)
      .sort();

    return {
      settings: this.settings,
      startingBalanceUSD: this.settings.startingBalanceUSD,
      realizedPnlUSD: this.realizedPnlUSD,
      unrealizedPnlUSD,
      equityUSD: accountBalanceUSD + unrealizedPnlUSD,
      accountBalanceUSD,
      currentRUSD: currentRUsd(
        this.settings.startingBalanceUSD,
        this.realizedPnlUSD,
        this.settings.riskPercent
      ),
      openPositionCount: positions.length,
      positions,
      events: this.events.map((e) => ({ ...e })),
      sequences: this.sequences.map((s) => ({ ...s, eventIds: [...s.eventIds] })),
      hammerAttempts: attempts,
      eodRecoveryPending,
      restoredFromPersistence: this.restored,
      revision: this.revision,
    };
  }

  /** The export payload for persistence. §30/§31. */
  exportState(atMs?: number): PersistedPaperState {
    return {
      version: PERSISTED_VERSION,
      savedAtMs: atMs ?? this.now(),
      settings: this.settings,
      realizedPnlUSD: this.realizedPnlUSD,
      counters: {
        events: this.eventCounter,
        sequences: this.sequenceCounter,
        lots: this.lotCounter,
      },
      symbols: [...this.symbols.values()].map((s) => ({
        symbol: s.symbol,
        direction: s.direction,
        lots: s.lots.map((l) => ({ ...l })),
        stops: s.stops.map((x) => ({ ...x })),
        currentPrice: s.currentPrice,
        entryIndex: s.entryIndex,
        fourRTaken: s.fourRTaken,
        tenRTaken: s.tenRTaken,
        sequenceId: s.sequenceId,
        vwapLegActive: s.vwapLegActive,
        lastPrice: s.lastPrice,
        sequenceRealizedPnl: s.sequenceRealizedPnl,
        stoppedSinceEntry: s.stoppedSinceEntry,
        addCount: s.addCount,
        vwapAddCount: s.vwapAddCount,
        lastVwapAdd: s.lastVwapAdd ? { ...s.lastVwapAdd } : undefined,
      })),
      hammerAttempts: [...this.hammerAttempts.values()].map((a) => ({ ...a })),
      events: this.events.map((e) => ({ ...e })),
      sequences: this.sequences.map((s) => ({ ...s, eventIds: [...s.eventIds] })),
    };
  }

  /**
   * Rebuilds an engine from persisted state (§31/§AG).
   */
  static fromPersistedState(
    data: PersistedPaperState,
    options: PaperExecutionEngineOptions = {}
  ): PaperExecutionEngine {
    const engine = new PaperExecutionEngine({ ...options, settings: data.settings });
    engine.realizedPnlUSD = data.realizedPnlUSD;
    engine.eventCounter = data.counters.events;
    engine.sequenceCounter = data.counters.sequences;
    engine.lotCounter = data.counters.lots;

    for (const s of data.symbols) {
      engine.symbols.set(s.symbol, {
        symbol: s.symbol,
        direction: s.direction,
        lots: s.lots.map((l) => ({ ...l })),
        stops: s.stops.map((x) => ({ ...x })),
        currentPrice: s.currentPrice,
        entryIndex: s.entryIndex,
        fourRTaken: s.fourRTaken,
        tenRTaken: s.tenRTaken,
        sequenceId: s.sequenceId,
        vwapLegActive: s.vwapLegActive,
        lastPrice: s.lastPrice,
        sequenceRealizedPnl: s.sequenceRealizedPnl,
        stoppedSinceEntry: s.stoppedSinceEntry,
        addCount:
          typeof s.addCount === 'number' && Number.isFinite(s.addCount)
            ? Math.max(0, Math.trunc(s.addCount))
            : s.sequenceId !== null && s.lots.length > 0
              ? Math.max(0, s.lots.length - 1)
              : 2, // conservative: legacy/unambiguous — no extra adds granted
        lastVwapAdd: s.lastVwapAdd ? { ...s.lastVwapAdd } : undefined,
        vwapAddCount:
          typeof s.vwapAddCount === 'number' && Number.isFinite(s.vwapAddCount)
            ? Math.max(0, Math.trunc(s.vwapAddCount))
            : 0, // default to zero when absent (backward compat)
        // Freshness is deliberately NOT restored: a new run has seen no quotes yet.
        quoteStale: false,
      });
      // Protection is re-derived from the restored open quantity rather than trusted blindly.
      engine.reconcileStopsQuietly(engine.symbols.get(s.symbol)!);
    }

    for (const attempt of data.hammerAttempts) {
      engine.hammerAttempts.set(attempt.keyLevelId, { ...attempt });
    }
    engine.events.push(...data.events);
    for (const s of data.sequences) {
      engine.sequences.push({ ...s, eventIds: [...s.eventIds] });
    }
    for (const seq of engine.sequences) {
      if (!seq.closedAtMs) seq.carriedAcrossRestart = true;
    }
    engine.restored = true;
    engine.revision += 1;

    // MISSED-EOD RECOVERY (§23).
    //
    // If an open position's newest journal entry belongs to an EARLIER New York date than
    // today, the close due at that session's regular close never ran: the app was quit for
    // the day, or the feed was dead when the bell came.
    //
    // It is deliberately NOT closed here. At this instant there is no market price to fill
    // at, and inventing one would book a P&L the market never offered. The symbol is FLAGGED
    // instead — new entries refused, position and protective stops preserved untouched — and
    // the next real quote completes the close.
    const todayKey = etDayKey(engine.now());
    for (const state of engine.symbols.values()) {
      if (engine.openQuantity(state) <= 0) continue;
      const lastDayKey = PaperExecutionEngine.lastTradingDayFor(engine.events, state.symbol);
      if (lastDayKey !== null && lastDayKey !== todayKey) {
        state.eodRecoveryRequired = true;
      }
    }
    return engine;
  }

  /**
   * Flattens a symbol's open position.
   */
  flattenSymbol(symbol: string, atMs?: number, reason?: string): readonly ExecutionEvent[] {
    const state = this.symbols.get(symbol);
    if (!state) return [];
    const when = atMs ?? this.now();
    const produced = this.flattenSymbolInternal(state, 'MANUAL_FLATTEN', when, {
      reason: reason ?? `Manual flatten of ${this.openQuantity(state)} sh.`,
      reasonCode: 'MANUAL_FLATTEN',
    });
    if (produced.length > 0) this.bump();
    return produced;
  }

  /**
   * Flattens EVERY open position.
   */
  flattenAll(atMs?: number, reason?: string): readonly ExecutionEvent[] {
    const when = atMs ?? this.now();
    const produced: ExecutionEvent[] = [];
    for (const state of this.symbols.values()) {
      if (this.openQuantity(state) <= 0) continue;
      produced.push(
        ...this.flattenSymbolInternal(state, 'MANUAL_FLATTEN', when, {
          reason: reason ?? `Manual flatten of ${this.openQuantity(state)} sh.`,
          reasonCode: 'MANUAL_FLATTEN',
        })
      );
    }
    if (produced.length > 0) this.bump();
    return produced;
  }

  /**
   * The internal flatten. Cancels every stop with its OWN event, then closes the position.
   */
  private flattenSymbolInternal(
    state: SymbolState,
    reason: ExitReason,
    atMs: number,
    payload: Partial<ExecutionEvent> = {}
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const openQty = this.openQuantity(state);
    if (openQty <= 0) return produced;

    // Cancel every ACTIVE stop with its own event, so the journal says the stops were
    // cancelled rather than silently disappearing.
    for (const leg of state.stops.filter((s) => s.active)) {
      produced.push(
        this.record('STOP_CANCELLED', state.symbol, atMs, {
          setup: this.latestSetup(state),
          direction: state.direction ?? undefined,
          quantity: leg.quantity,
          triggerPrice: leg.stopPrice,
          fillPrice: leg.stopPrice,
          lotId: leg.sourceLotId,
          hitStopKind: leg.kind,
          hitStopPrice: leg.stopPrice,
          stopStructureBefore: this.stopViews(state),
          reason: `Stop ${leg.id} at ${leg.stopPrice.toFixed(2)} cancelled by ${reason}.`,
          reasonCode: 'STOP_CANCELLED',
        })
      );
    }
    state.stops = state.stops.map((s) => (s.active ? { ...s, active: false } : s));

    const realizedBefore = this.realizedPnlUSD;
    const positionBefore = this.positionView(state);
    const fillPrice = state.currentPrice;
    const { remaining } = this.closeShares(state, openQty, fillPrice, atMs, reason);

    produced.push(
      this.record(reason, state.symbol, atMs, {
        setup: this.latestSetup(state),
        direction: state.direction ?? undefined,
        quantity: openQty,
        remainingAfter: remaining,
        triggerPrice: fillPrice,
        fillPrice,
        realizedPnLBefore: realizedBefore,
        realizedPnLAfter: this.realizedPnlUSD,
        stopStructureBefore: positionBefore ? this.stopViews(state) : [],
        stopStructureAfter: [],
        positionBefore: positionBefore ?? undefined,
        positionAfter: undefined,
        reason: payload.reason ?? `Flattened ${openQty} sh at ${fillPrice.toFixed(2)}.`,
        reasonCode: payload.reasonCode ?? reason,
      })
    );

    this.reconcileStopsQuietly(state);
    this.closeSequenceIfFlat(state, atMs, reason);
    if (this.openQuantity(state) <= 0) {
      // The position is gone, so the owed close is no longer owed: the flag must not
      // survive into a LATER trade on the same ticker.
      state.eodRecoveryRequired = false;
    }
    return produced;
  }

  /**
   * §23: the CLOCK-driven EOD check.
   */
  checkEodDue(atMs: number): readonly ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const minute = etMinuteOf(atMs);
    if (!isEodFlattenDue(minute, this.settings.timeRules)) return produced;

    for (const state of this.symbols.values()) {
      if (this.openQuantity(state) <= 0) continue;
      if (!Number.isFinite(state.currentPrice) || state.currentPrice <= 0) {
        state.eodRecoveryRequired = true;
        continue;
      }
      produced.push(
        ...this.flattenSymbolInternal(state, 'EOD_FLATTEN', atMs, {
          reason: `EOD flatten at or after the ${this.settings.timeRules.eodFlattenEtMinute} ET regular close.`,
          reasonCode: 'EOD_FLATTEN',
        })
      );
      state.eodRecoveryRequired = false;
    }

    if (produced.length > 0) this.bump();
    return produced;
  }

  /**
   * Manually edits a stop price. Only ACTIVE legs on an OPEN position may be edited.
   */
  updatePaperStop(
    symbol: string,
    updates: ReadonlyArray<{ legId: string; stopPrice: number }>
  ): PaperStopUpdateResult {
    const state = this.symbols.get(symbol);
    if (!state) return { ok: false, error: 'NO_POSITION' };
    if (this.openQuantity(state) <= 0) return { ok: false, error: 'NO_OPEN_POSITION' };

    const previousStops = state.stops
      .filter((s) => s.active)
      .map((s) => ({ legId: s.id, stopPrice: s.stopPrice }));

    const activeIds = new Set(state.stops.filter((s) => s.active).map((s) => s.id));
    for (const update of updates) {
      if (!activeIds.has(update.legId)) {
        return { ok: false, error: `UNKNOWN_OR_INACTIVE_LEG:${update.legId}`, previousStops };
      }
      if (!Number.isFinite(update.stopPrice) || update.stopPrice <= 0) {
        return { ok: false, error: `INVALID_STOP_PRICE:${update.legId}`, previousStops };
      }
    }

    state.stops = updateStopLegs(state.stops, updates);
    this.reconcile(state);
    this.bump();
    return { ok: true, previousStops };
  }

  /**
   * §28: resets the paper account. Clears every position, event, sequence and counter.
   */
  resetAll(): void {
    this.symbols.clear();
    this.hammerAttempts.clear();
    this.events.length = 0;
    this.sequences.length = 0;
    this.realizedPnlUSD = 0;
    this.eventCounter = 0;
    this.lotCounter = 0;
    this.sequenceCounter = 0;
    this.bump();
  }

  /**
   * The add count for a symbol's current sequence.
   */
  getAddCount(symbol: string): number {
    const state = this.symbols.get(symbol);
    return state?.addCount ?? 0;
  }

  /**
   * The quote freshness for a symbol.
   *
   * TWO CLOCKS, because they answer different questions:
   *
   *  - the PROVIDER's own event timestamp — how old the DATA is;
   *  - the LOCAL receipt timestamp — how long since anything was delivered to us.
   *
   * A feed that has stopped producing shows up in the first; a feed that is producing but
   * whose data is old shows up in the second. Either one is enough to refuse a new entry.
   */
  getQuoteFreshness(symbol: string, atMs?: number): QuoteFreshness {
    const state = this.symbols.get(symbol);
    if (!state) return { symbol, stale: false, status: 'FRESH', ageMs: 0 };
    const now = atMs ?? this.now();
    const lastLocal = state.lastLocalReceivedAtMs;
    const lastQuote = state.lastQuoteReceivedAtMs;
    if (lastLocal === undefined && lastQuote === undefined) {
      return { symbol, stale: false, status: 'FRESH', ageMs: 0 };
    }
    const localAge = lastLocal === undefined ? 0 : Math.max(0, now - lastLocal);
    const providerAge = lastQuote === undefined ? 0 : Math.max(0, now - lastQuote);
    const stale = localAge > STALE_QUOTE_MS || providerAge > STALE_QUOTE_MS;
    const status: QuoteFreshness['status'] = stale ? 'FEED_SILENT' : 'FRESH';
    return {
      symbol,
      stale,
      status,
      ageMs: localAge,
      lastReceivedAtMs: lastQuote,
      lastLocalReceivedAtMs: lastLocal,
    };
  }

  /**
   * §23: the feed watchdog. Returns the symbols whose feed has gone SILENT — no quote at
   * all for longer than the threshold.
   */
  checkFeedFreshness(nowMs?: number): string[] {
    const now = nowMs ?? this.now();
    const stale: string[] = [];
    for (const state of this.symbols.values()) {
      const lastLocal = state.lastLocalReceivedAtMs;
      const lastQuote = state.lastQuoteReceivedAtMs;
      if (lastLocal === undefined && lastQuote === undefined) continue;
      const localAge = lastLocal === undefined ? 0 : Math.max(0, now - lastLocal);
      const providerAge = lastQuote === undefined ? 0 : Math.max(0, now - lastQuote);
      if (localAge > STALE_QUOTE_MS || providerAge > STALE_QUOTE_MS) {
        state.quoteStale = true;
        state.lastQuoteStaleKind = 'FEED_SILENT';
        stale.push(state.symbol);
      }
    }
    return stale.sort();
  }

  /**
   * §10: closes a FRACTION of the open position, FIFO.
   */
  closePositionFraction(
    symbol: string,
    fraction: number,
    atMs?: number,
    reason?: string
  ): readonly ExecutionEvent[] {
    const state = this.symbols.get(symbol);
    if (!state) return [];
    const when = atMs ?? this.now();
    const openQty = this.openQuantity(state);
    if (openQty <= 0) return [];
    if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) return [];

    const closeQty = Math.max(1, Math.round(openQty * fraction));
    const fillPrice = state.currentPrice;
    const realizedBefore = this.realizedPnlUSD;
    const positionBefore = this.positionView(state);
    const stopsBefore = this.stopViews(state);
    const { remaining, closedByLot } = this.closeShares(state, closeQty, fillPrice, when, 'MANUAL_FLATTEN');
    // The surviving legs are RECONCILED to the smaller position before the row is written,
    // so the event's "after" structure shows the quantities the book actually carries.
    this.reconcile(state);

    const provenance = [...closedByLot.entries()]
      .map(([lotId, closed]) => `${lotId}: ${closed.quantity} sh (+$${closed.realizedPnl.toFixed(2)})`)
      .join(', ');

    const produced = [
      this.record('MANUAL_FLATTEN', symbol, when, {
        setup: this.latestSetup(state),
        direction: state.direction ?? undefined,
        quantity: closeQty,
        remainingAfter: remaining,
        triggerPrice: fillPrice,
        fillPrice,
        realizedPnLBefore: realizedBefore,
        realizedPnLAfter: this.realizedPnlUSD,
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason:
          reason ??
          `Closed ${closeQty} of ${openQty} sh (${(fraction * 100).toFixed(0)}%) at ${fillPrice.toFixed(2)}. Lots: ${provenance}.`,
        reasonCode: 'MANUAL_PARTIAL_CLOSE',
      }),
    ];

    if (remaining === 0) this.closeSequenceIfFlat(state, when, 'MANUAL_FLATTEN');
    this.bump();
    return produced;
  }

  /**
   * §add rule: the manual DOUBLE. Adds one more lot at the current price, with the 75/25
   * whole-position stop reallocation applied on acceptance.
   */
  doublePosition(symbol: string, atMs?: number, reason?: string): readonly ExecutionEvent[] {
    const state = this.symbols.get(symbol);
    if (!state) return [];
    const when = atMs ?? this.now();
    if (this.openQuantity(state) <= 0) return [];
    if (state.direction === null) return [];

    // The add limit: maximum two position-increasing actions per sequence.
    if (state.addCount >= 2) {
      const produced = [
        this.record('NO_TRADE', symbol, when, {
          setup: this.latestSetup(state),
          direction: state.direction,
          quantity: 0,
          reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count.${reason ? ` Request: ${reason}.` : ''}`,
          reasonCode: 'ADD_LIMIT_EXCEEDED',
        }),
      ];
      this.bump();
      return produced;
    }

    const price = state.currentPrice;
    const atr = this.latestAtr(state);
    if (atr === null || atr <= 0) {
      const produced = [
        this.record('NO_TRADE', symbol, when, {
          setup: this.latestSetup(state),
          direction: state.direction,
          quantity: 0,
          reason:
            'Add refused: no observed ATR is available for the open lot, so the add cannot be sized or protected.',
          reasonCode: 'ATR_UNAVAILABLE',
        }),
      ];
      this.bump();
      return produced;
    }

    const sizing = this.sizeFor(atr);
    if (!sizing.ok || sizing.shares <= 0) {
      const produced = [
        this.record('NO_TRADE', symbol, when, {
          setup: this.latestSetup(state),
          direction: state.direction,
          quantity: 0,
          reason: `Add refused: ${sizing.reason}`,
          reasonCode: sizing.reasonCode ?? 'SIZING_REFUSED',
        }),
      ];
      this.bump();
      return produced;
    }

    const rNow = this.currentRUSD();
    const openQtyBefore = this.openQuantity(state);

    // ─── THE INCREMENTAL 1R GATE. ───
    //
    // The INCREMENTAL modeled risk of an add is the NEW lot's ATR applied to the WHOLE open
    // position: `openQtyBefore × newATR`. If the position were re-marked at the add's ATR,
    // that is the extra risk the regime change costs — and it must fit inside the CURRENT 1R.
    //
    // It is deliberately NOT `newShares × ATR`: the add's own lot is already inside the
    // modeled total, and the gate exists to stop a growing position from quietly carrying
    // more than one R of ATR-modeled risk.
    const incrementalModeled = openQtyBefore * sizing.atr;
    if (incrementalModeled > rNow + 1e-9) {
      const produced = [
        this.record('NO_TRADE', symbol, when, {
          setup: this.latestSetup(state),
          direction: state.direction,
          quantity: sizing.shares,
          atr: sizing.atr,
          atrSource: 'INPUT_OVERRIDE',
          riskUSD: sizing.configuredRiskUSD,
          reason: `Add refused: the incremental modeled risk ($${incrementalModeled.toFixed(2)} = ${openQtyBefore} sh × ATR $${sizing.atr.toFixed(4)}) exceeds the current 1R budget of $${rNow.toFixed(2)}.`,
          reasonCode: 'DOUBLE_RISK_BUDGET_EXCEEDED',
        }),
      ];
      this.bump();
      return produced;
    }

    this.lotCounter += 1;
    const lotId = `lot-${this.lotCounter.toString().padStart(6, '0')}`;
    const eventId = this.nextEventId();
    state.entryIndex += 1;

    const existingLots = state.lots.filter((l) => l.openQuantity > 0);
    const lastLot = existingLots[existingLots.length - 1];

    const lot: PositionLot = {
      id: lotId,
      symbol,
      setup: lastLot?.setup ?? 'HAMMER',
      direction: state.direction,
      keyLevelId: lastLot?.keyLevelId ?? '',
      keyLevelPrice: lastLot?.keyLevelPrice ?? price,
      entryKind: state.stoppedSinceEntry ? 'REENTRY' : 'ADD',
      entryIndex: state.entryIndex,
      quantity: sizing.shares,
      triggerPrice: price,
      fillPrice: price,
      atr: sizing.atr,
      riskUSD: sizing.configuredRiskUSD,
      openQuantity: sizing.shares,
      realizedPnl: 0,
      confirmations: [],
      reason: 'Manual double',
      atMs: when,
      atEt: etLabel(when),
    };

    const stopsBefore = this.stopViews(state);
    const positionBefore = this.positionView(state);
    state.lots.push(lot);
    state.stoppedSinceEntry = false;

    // ─── 75/25 WHOLE-POSITION REALLOCATION. ───
    const totalQuantity = this.openQuantity(state);
    const reallocated = reallocateStops75_25({
      symbol,
      direction: state.direction,
      atr: sizing.atr,
      totalQuantity,
      existingStops: state.stops,
      newFillPrice: price,
      tickSize: tickSizeFor(price),
      newLotId: lotId,
      sourceEventId: eventId,
      atMs: when,
    });
    if (reallocated === null || reallocated.newLeg === null) {
      // Atomic rejection: the lot is rolled back, no state is mutated.
      state.lots.pop();
      this.reconcileStopsQuietly(state);
      const produced = [
        this.record('NO_TRADE', symbol, when, {
          setup: lot.setup,
          direction: state.direction,
          quantity: sizing.shares,
          atr: sizing.atr,
          atrSource: 'INPUT_OVERRIDE',
          riskUSD: sizing.configuredRiskUSD,
          reason:
            'Add refused: there is no valid pre-add stop to carry forward, so the position could not be re-protected.',
          reasonCode: 'NO_VALID_OLD_STOP',
        }),
      ];
      this.bump();
      return produced;
    }

    state.stops = reallocated.allLegs;
    state.addCount += 1;
    // APPROVED RULE — +4R/ADD ordering (Beta 0.1.15): see executeSignal. A successful
    // manual DOUBLE re-arms the profit milestones; the next +4R take rebalances to 50/50.
    let milestonesRearmed = false;
    if (state.fourRTaken || state.tenRTaken) {
      state.fourRTaken = false;
      state.tenRTaken = false;
      milestonesRearmed = true;
    }
    this.reconcile(state);

    const oldLeg = reallocated.oldLeg;
    const positionAfter = this.positionView(state);
    const notionalUSD = sizing.shares * price;
    const produced = [
      this.record(lot.entryKind, symbol, when, {
        setup: lot.setup,
        direction: state.direction,
        entryKind: lot.entryKind,
        entryIndex: lot.entryIndex,
        lotId,
        quantity: sizing.shares,
        remainingAfter: this.openQuantity(state),
        triggerPrice: price,
        fillPrice: price,
        atr: sizing.atr,
        atrSource: 'INPUT_OVERRIDE',
        riskUSD: sizing.configuredRiskUSD,
        sizingView: executableSizeView(
          resolveExecutableSize({
            sizing: { shares: sizing.shares, ok: sizing.ok },
            referencePrice: price,
            startingCashUSD: this.settings.startingBalanceUSD,
          })
        ),
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: positionAfter ?? undefined,
        averageEntryBefore: positionBefore?.averageEntry,
        averageEntryAfter: positionAfter?.averageEntry,
        openPnLAfter: positionAfter?.openPnL,
        reason: `DOUBLE ${state.direction}: ${sizing.shares} sh @ ${price.toFixed(2)} = 1R of $${sizing.totalRiskUSD.toFixed(2)} at ATR(14) $${sizing.atr.toFixed(4)}. notional ${notionalUSD.toFixed(2)} against a $${this.settings.startingBalanceUSD.toFixed(2)} starting balance — leverage allowed; reported only, never capped. 75/25 reallocation: ${reallocated.newLeg.quantity} sh NEW @ ${reallocated.newLeg.stopPrice.toFixed(2)} (fill ± 1 ATR), ${oldLeg?.quantity ?? 0} sh OLD at ${(oldLeg?.stopPrice ?? 0).toFixed(2)} (most protective pre-add stop).${milestonesRearmed ? ' Profit milestones re-armed by this ADD: the next +4R take transitions the stops to 50/50 again.' : ''}`,
        reasonCode: 'MANUAL_DOUBLE',
      }),
    ];
    this.bump();
    return produced;
  }

  /** The average ATR of the open lots, for the DOUBLE path. */
  private latestAtr(state: SymbolState): number | null {
    const open = state.lots.filter((l) => l.openQuantity > 0);
    if (open.length === 0) return null;
    let total = 0;
    for (const lot of open) total += lot.atr;
    return total / open.length;
  }

  /**
   * Returns the trading day key for the last event of a symbol.
   */
  static lastTradingDayFor(events: readonly ExecutionEvent[], symbol: string): string | null {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event.symbol === symbol && typeof event.tradingDayKey === 'string' && event.tradingDayKey.length > 0) {
        return event.tradingDayKey;
      }
    }
    return null;
  }
}

export { PaperExecutionEngine as PaperEngine };
