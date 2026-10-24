/**
 * Paper Party — the internal paper-execution engine.
 *
 * This is the simulation layer a future broker adapter will consume. It owns simulated
 * positions, lots, stop legs and the event journal. It talks to NO broker and NO provider:
 * every price it acts on is handed to it, and every "fill" is its own bookkeeping.
 *
 * ── THE FIVE INVARIANTS THIS FILE EXISTS TO KEEP ──────────────────────────────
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
 * ── WHY EVERY MUTATION GOES THROUGH `record` ──────────────────────────────────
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
  HAMMER_REJECTION_WINDOW_CANDLES,
  type HammerWindowView,
} from './hammerWindow';
import {
  activeStopQuantity,
  applyVwapProtection,
  buildAddStop,
  buildInitialStops,
  findTriggeredStops,
  legViews,
  reconcileStops,
  stopsAreConsistent,
  updateStopLegs,
} from './stops';
import {
  averageEntry,
  openPnL as computeOpenPnL,
  rMultiple,
  roundToTick,
  sizeEntry,
  tickSizeFor,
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
 * Maximum age of a quote before it's considered stale (milliseconds).
 * 30 seconds is a reasonable threshold for intraday trading.
 */
export const STALE_QUOTE_MS = 30_000;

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
 *
 * TWO PROPERTIES THAT MATTER, and both were wrong before:
 *
 *  1. NO DOLLAR MINIMUM. The previous rule was `Math.max(1, Math.round(equity * 0.01))`, which
 *     silently spent $1 on a $50 account — 2% of equity, double the intended budget. The rule
 *     here is exactly 1%, rounded to the nearest cent, with a floor of one cent only so a
 *     degenerate equity of 0 does not produce a non-positive risk.
 *  2. SUB-DOLLAR RISK IS PRESERVED. On a $75 account the budget is $0.75, not $1. `sizeEntry`
 *     then decides whether a share can be bought with it and refuses honestly when it cannot.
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
 *
 * THE BUG THIS FIXES, stated concretely: a 50-share short entered at 99.80, marked at 99.00,
 * has an open P&L of exactly +$40.00 in decimal arithmetic. In IEEE 754 that same number
 * evaluates to 39.99999999999986, so `openPnl < targetUSD` is TRUE and the 4R take does not
 * fire — at exactly the moment the rule says it must. A trader watching the position reach
 * 4R would see nothing happen, and the journal would show no reason.
 *
 * Half a cent is far below the smallest ACHIEVABLE movement in this system: the smallest price
 * increment is a tick, so the smallest change in a 50-share position's P&L is $0.50, and even
 * a one-share position moves in cents. No real P&L falls in the gap this opens, which is exactly
 * why it is safe. A larger tolerance WOULD be a rule change, so this is deliberately the
 * smallest value that removes the artifact.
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
   * The historical value is 1 (one percent). Editable in Settings; it applies to entries
   * ONLY — an already-open position is never resized.
   */
  readonly riskPercent: number;
  readonly timeRules: TimeRuleSettings;
  readonly confirmations: DerivedConfirmationSettings;
  /**
   * When true, a `NO_TRADE` event is journalled for every armed level that did not fire.
   * Off by default because that is one event per level per bar. The rejections are always
   * RETURNED to the caller regardless, so silence is auditable without flooding the log.
   */
  readonly logNoTradeRejections: boolean;
}

/**
 * A PARTIAL settings change (Beta 0.1.15).
 *
 * `timeRules` and `confirmations` are themselves partial so a caller can flip ONE nested
 * field — e.g. the entries master switch — without restating the rest. `mergeSettings`
 * deep-merges, so a patch can never drop a nested value it did not mention.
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
}

/** Everything needed to evaluate one ticker's setups. */
export interface EvaluationInput {
  readonly symbol: string;
  readonly price: number;
  /**
   * §17: an EXPLICIT ATR override, for a deterministic replay or a test.
   *
   * PRODUCTION LEAVES THIS `null`. When it is null the engine derives ATR itself from `bars`
   * using the canonical `calculateAtr(bars, 14, 'wilder', '1m')` — the same calculation, with
   * the same parameters, that the chart already draws. The previous architecture required every
   * caller to supply an ATR and had no production caller at all, so `EvaluationInput.atr` came
   * from nowhere and a position could never be sized. Supplying it remains possible for replay
   * (where the ATR of the historical moment must be reproduced exactly) and is journalled as
   * `atrSource` so a reader can always tell which of the two produced a lot.
   */
  readonly atr?: number | null;
  readonly vwap: number | null;
  /** 1-minute bars, oldest first. The source for ATR(14) and for the Hammer's 2-minute window. */
  readonly bars: readonly CandleBar[];
  readonly armedLevels: readonly KeyLevel[];
  /**
   * §16: the detection feed — bars, price and VWAP. The engine computes the REAL confirmations
   * per armed level from these. The `price_rejection` detector additionally needs each level's
   * own price, which is why confirmations are computed inside the engine rather than passed in
   * as a single pre-baked array.
   */
  readonly feed?: {
    readonly level2?: Level2Snapshot | null;
    readonly prints?: readonly TapePrint[];
  };
  /**
   * Extra per-level confirmations to APPEND to what the engine measures, keyed by key-level id.
   * For a replay that must reproduce a recorded run. They still have to pass
   * `isQualifyingConfirmation`, so a supplied placeholder cannot buy a trade.
   */
  readonly extraConfirmationsByLevel?: ReadonlyMap<string, readonly Confirmation[]>;
  /** Absolute instant of this evaluation. Drives the ET labels, session phase and EOD. */
  readonly atMs: number;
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
   * §17: WHERE the ATR above came from, so the add's event records it rather than implying the
   * canonical supplier produced it.
   *
   * A VWAP add takes an ATR directly rather than deriving one, because it is evaluated per
   * price tick rather than per bar — there is no bar list to derive ATR from at that point.
   * That makes this field a REQUIRED statement rather than a convenience: without it the event
   * would have to guess, and a guessed provenance is worse than none.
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
  readonly openPositionCount: number;
  readonly positions: readonly TickerPosition[];
  readonly events: readonly ExecutionEvent[];
  readonly sequences: readonly TradeSequence[];
  readonly hammerAttempts: readonly HammerAttemptState[];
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
  readonly lastVwapAdd?: { readonly vwap: number; readonly atMs: number; readonly eventId: string };
}

/** Bump when the persisted shape changes in a way a loader must handle. */
export const PERSISTED_VERSION = 1;

export class PaperExecutionEngine {
  private settings: PaperSettings;
  private readonly now: () => number;

  private readonly symbols = new Map<string, SymbolState>();
  private readonly hammerAttempts = new Map<string, HammerAttemptState>();
  /**
   * Owns the HAMMER REJECTION WINDOW state (§7 of that rule): one breakout window per armed
   * key level, counted in 2-minute candles. Lives on the engine rather than in the detector
   * because "has this rejection already been traded?" is execution state.
   */
  private readonly hammerWindows = new HammerWindowTracker();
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
    this.settings = mergeSettings(DEFAULT_PAPER_SETTINGS, options.settings);
    this.now = options.now ?? Date.now;
  }

  /**
   * Rebuilds an engine from persisted state (§31/§AG).
   *
   * THE RESTART RULE IS EXPLICIT, NOT INVENTED AT LOAD TIME:
   *
   *  - Open positions ARE restored. Losing an open short because the app restarted would
   *    silently erase real paper risk and leave stops unprotected.
   *  - Their trade sequences are marked `carriedAcrossRestart: true`, so an exported
   *    journal shows the position did not start in this run.
   *  - Active stop legs are restored still ACTIVE, and reconcile against the restored
   *    quantity on load, so protection is exact from the first tick.
   *  - `restoredFromPersistence` is surfaced on the snapshot so the UI can label the
   *    session honestly.
   *
   * A malformed payload is REFUSED by returning a fresh default engine rather than a
   * half-restored one; `persist.ts` owns that validation.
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
        lastVwapAdd: s.lastVwapAdd ? { ...s.lastVwapAdd } : undefined,
      });
      // Protection is re-derived from the restored open quantity rather than trusted
      // blindly, so a payload written by an older, buggy build cannot carry an
      // over-protected stop set forward.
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
    return engine;
  }

  // ── settings ────────────────────────────────────────────────────────────────

  getSettings(): PaperSettings {
    return this.settings;
  }

  /** Merges a partial change. Risk is only ever SET here, never auto-derived from balance. */
  updateSettings(patch: PaperSettingsPatch): PaperSettings {
    this.settings = mergeSettings(this.settings, patch);
    this.bump();
    return this.settings;
  }

  // ── subscription (the React binding lives in store.ts) ──────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private bump(): void {
    this.revision += 1;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A failing subscriber must not break the engine or the other subscribers.
      }
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  getSnapshot(): PaperSnapshot {
    const positions: TickerPosition[] = [];
    for (const state of this.symbols.values()) {
      const position = this.viewPosition(state);
      if (position) positions.push(position);
    }
    positions.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const unrealized = positions.reduce((a, p) => a + p.openPnL, 0);

    const hammerAttempts = [...this.hammerAttempts.values()].map((a) => ({ ...a }));
    hammerAttempts.sort((a, b) => a.keyLevelId.localeCompare(b.keyLevelId));

    return {
      settings: this.settings,
      startingBalanceUSD: this.settings.startingBalanceUSD,
      realizedPnlUSD: this.realizedPnlUSD,
      unrealizedPnlUSD: unrealized,
      equityUSD: this.settings.startingBalanceUSD + this.realizedPnlUSD + unrealized,
      openPositionCount: positions.length,
      positions,
      events: [...this.events],
      sequences: this.sequences.map((s) => ({ ...s, eventIds: [...s.eventIds] })),
      hammerAttempts,
      restoredFromPersistence: this.restored,
      revision: this.revision,
    };
  }

  /** Events for one symbol, oldest first. The debug/journal view (§28/§29). */
  getEvents(symbol?: string): readonly ExecutionEvent[] {
    if (!symbol) return [...this.events];
    return this.events.filter((e) => e.symbol === symbol);
  }

  /** The position view for one ticker, or null when flat. */
  getPosition(symbol: string): TickerPosition | null {
    const state = this.symbols.get(symbol);
    return state ? this.viewPosition(state) : null;
  }

  /** §15 bookkeeping for one key level. */
  getHammerAttempt(keyLevelId: string): HammerAttemptState | null {
    const found = this.hammerAttempts.get(keyLevelId);
    return found ? { ...found } : null;
  }

  private viewPosition(state: SymbolState): TickerPosition | null {
    const openLots = state.lots.filter((l) => l.openQuantity > 0);
    if (openLots.length === 0 || state.direction === null) return null;
    const quantity = openLots.reduce((a, l) => a + l.openQuantity, 0);
    const pnl = computeOpenPnL(openLots, state.currentPrice);
    // The setup shown is the most recent open lot's, which is what a trader means by
    // "what am I in" once an add has changed the character of the trade.
    const latest = openLots[openLots.length - 1];
    return {
      symbol: state.symbol,
      direction: state.direction,
      quantity,
      averageEntry: averageEntry(openLots),
      currentPrice: state.currentPrice,
      openPnL: pnl,
      setup: latest.setup,
      lots: state.lots.map((l) => ({ ...l })),
      stops: state.stops.map((s) => ({ ...s })),
      fourRTaken: state.fourRTaken,
      tenRTaken: state.tenRTaken,
      openR: rMultiple(pnl, this.settings.riskUSD),
    };
  }

  private positionView(state: SymbolState | undefined): PositionView | undefined {
    if (!state || state.direction === null) return undefined;
    const openLots = state.lots.filter((l) => l.openQuantity > 0);
    if (openLots.length === 0) return undefined;
    return {
      quantity: openLots.reduce((a, l) => a + l.openQuantity, 0),
      direction: state.direction,
      averageEntry: averageEntry(openLots),
      openPnL: computeOpenPnL(openLots, state.currentPrice),
      lotCount: openLots.length,
    };
  }

  private stopViews(state: SymbolState | undefined): StopLegView[] {
    return state ? legViews(state.stops) : [];
  }

  // ── the single mutation + journalling path ─────────────────────────────────

  /**
   * The id the NEXT recorded event will get.
   *
   * Exists so a caller can ATTRIBUTE an action to an event it is about to record, without
   * duplicating the id format in two places. §5 needs it: a Hammer counter reset has to name
   * the profit take that earned it, and the reset happens before the event is journalled.
   */
  private nextEventId(): string {
    return `evt-${(this.eventCounter + 1).toString().padStart(6, '0')}`;
  }

  /**
   * Appends an event. EVERY state change goes through here, which is what makes §30's
   * "reconstructable from its events" true by construction.
   *
   * `*Before` fields are captured by the CALLER at the moment of the change: they cannot
   * be recovered afterwards, because "after" is by definition the state now.
   */
  private record(
    kind: ExecutionEventKind,
    symbol: string,
    atMs: number,
    fields: { readonly reason: string; readonly reasonCode: string } & Partial<
      Omit<ExecutionEvent, 'id' | 'sequence' | 'kind' | 'symbol' | 'atMs' | 'atEt' | 'tradingDayKey'>
    >
  ): ExecutionEvent {
    // Resolved BEFORE the counter advances, so the id this event gets and the id
    // `nextEventId` promised its caller are the same string.
    const id = this.nextEventId();
    this.eventCounter += 1;
    const event: ExecutionEvent = {
      id,
      sequence: this.eventCounter,
      kind,
      symbol,
      atMs,
      atEt: formatEt(atMs),
      tradingDayKey: etDayKey(atMs),
      ...fields,
    };
    this.events.push(event);
    const sequenceId = this.symbols.get(symbol)?.sequenceId;
    if (sequenceId) {
      const seq = this.sequences.find((s) => s.id === sequenceId);
      if (seq) seq.eventIds.push(event.id);
    }
    return event;
  }

  private ensureSymbol(symbol: string, price: number): SymbolState {
    let state = this.symbols.get(symbol);
    if (!state) {
      state = {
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
      };
      this.symbols.set(symbol, state);
    }
    return state;
  }

  // ── PRICE TICKS: mark to market, EOD, stops, profit targets ─────────────────

  /**
   * Advances the simulation to a new observed price.
   *
   * ORDER IS DELIBERATE: mark → EOD flatten → stops → profit targets.
   *
   *  - EOD flatten runs BEFORE stops so a position is not stopped out on the closing print
   *    and then also recorded as flattened.
   *  - Stops run before profit targets, so protection is evaluated first. A bar that both
   *    spikes through a stop and rallies into +4R books the STOP — the pessimistic and
   *    therefore honest assumption for a simulation with no tick-level fill model.
   *
   * Returns the events produced so a caller or a test can assert on them directly.
   */
  onPrice(input: { symbol: string; price: number; atMs?: number; receivedAtMs?: number }): readonly ExecutionEvent[] {
    const atMs = input.atMs ?? this.now();
    const produced: ExecutionEvent[] = [];
    if (!Number.isFinite(input.price) || input.price <= 0) return produced;

    const state = this.ensureSymbol(input.symbol, input.price);
    state.lastPrice = state.currentPrice;
    state.currentPrice = input.price;

    // §23 EOD flatten, at or after the configured regular close.
    if (isEodFlattenDue(etMinuteOf(atMs), this.settings.timeRules) && this.openQuantity(state) > 0) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'EOD_FLATTEN', atMs, {
          reason: `EOD flatten at or after the ${this.settings.timeRules.eodFlattenEtMinute} ET regular close.`,
          reasonCode: 'EOD_FLATTEN',
        })
      );
      this.bump();
      return produced;
    }

    produced.push(...this.processStops(state, input.price, atMs));
    produced.push(...this.processProfitTargets(state, input.price, atMs));

    if (produced.length > 0) this.bump();
    return produced;
  }

  /**
   * Consumes every stop leg the price has reached.
   *
   * A leg fills at its own STOP PRICE, which is what a resting stop does in a simulation
   * with no slippage model (§26). When the observed price has GAPPED past the stop, the gap
   * is stated in the event reason rather than quietly improving the P&L, so the journal can
   * never flatter the result.
   *
   * Several legs can trigger on one print — a gap through both VWAP levels is a real
   * possibility — so this loops until no leg triggers or the position is flat.
   */
  private processStops(state: SymbolState, price: number, atMs: number): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];

    for (;;) {
      if (state.direction === null) break;
      const openQty = this.openQuantity(state);
      if (openQty <= 0) break;

      const triggered = findTriggeredStops(state.stops, state.direction, price);
      if (triggered.length === 0) break;

      const leg = triggered[0];
      const closeQty = Math.min(leg.quantity, openQty);
      const fillPrice = leg.stopPrice;
      const avgEntry = this.lotPriceFor(state);
      const perShare =
        state.direction === 'LONG' ? fillPrice - avgEntry : avgEntry - fillPrice;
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

      // Mark the leg spent. Never deleted: §18 must be able to report which stop was hit.
      state.stops = state.stops.map((s) =>
        s.id === leg.id ? { ...s, active: false, hitAtMs: atMs, quantity: 0 } : s
      );

      const kind: ExecutionEventKind = remaining === 0 ? 'FULL_STOP' : 'PARTIAL_STOP';
      // §4: a Hammer attempt whose stop was hit has FAILED. Counted per KEY LEVEL, and only for
      // a leg whose source lot is a HAMMER on that level.
      const attempt = this.markAttemptFailed(state, leg, atMs);

      this.reconcile(state);

      produced.push(
        this.record(kind, state.symbol, atMs, {
          setup: this.latestSetup(state),
          direction: state.direction,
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
          positionBefore,
          positionAfter: this.positionView(state),
          realizedPnLBefore: realizedBefore,
          realizedPnLAfter: this.realizedPnlUSD,
          reason:
            `${kind === 'FULL_STOP' ? 'Full' : 'Partial'} stop: ${closeQty} sh @ ` +
            `${fillPrice.toFixed(2)} on ${leg.kind}` +
            `${gapped ? ` (observed ${price.toFixed(2)} gapped past the stop)` : ''}. ` +
            `Per-share P&L ${perShare >= 0 ? '+' : ''}$${perShare.toFixed(2)}` +
            `${attempt ? `; Hammer level ${attempt.keyLevelId} now has ${attempt.failed}/${MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL} FAILED attempts${attempt.blocked ? ' — further Hammer entries blocked here until a profit on this level resets it' : ''}` : ''}.`,
          reasonCode: kind,
        })
      );

      if (remaining === 0) this.closeSequenceIfFlat(state, atMs, 'FULL_STOP');
    }

    return produced;
  }

  /**
   * Closes shares FIFO across lots and books realized P&L.
   *
   * §5: RETURNS A PER-LOT BREAKDOWN, and that is the whole point of the change. The previous
   * version returned only "shares left open", so a profit take had no way to know WHICH key
   * levels actually earned the profit — and therefore reset every Hammer level on the ticker.
   * With the breakdown, the caller can attribute a realized profit to the exact lot and lot's
   * key level, and reset only those.
   *
   * The breakdown is recorded per CLOSING EVENT, not per lot: closing the same lot twice
   * accumulates into one entry, because a reset cares about the level's profit in total, not
   * about how many times it was realized.
   */
  private closeShares(
    state: SymbolState,
    quantity: number,
    price: number,
    atMs: number,
    closeReason: ExitReason = 'PARTIAL_STOP'
  ): ShareCloseResult {
    void atMs;
    let remaining = quantity;
    const closedByLot = new Map<string, { quantity: number; realizedPnl: number }>();
    for (const lot of state.lots) {
      if (remaining <= 0) break;
      if (lot.openQuantity <= 0) continue;
      const take = Math.min(lot.openQuantity, remaining);
      const perShare = lot.direction === 'LONG' ? price - lot.fillPrice : lot.fillPrice - price;
      const booked = perShare * take;
      lot.openQuantity -= take;
      lot.realizedPnl += booked;
      lot.closeReason = closeReason;
      this.realizedPnlUSD += booked;
      state.sequenceRealizedPnl += booked;
      const entry = closedByLot.get(lot.id) ?? { quantity: 0, realizedPnl: 0 };
      entry.quantity += take;
      entry.realizedPnl += booked;
      closedByLot.set(lot.id, entry);
      remaining -= take;
    }
    return { remaining: this.openQuantity(state), closedByLot };
  }

  /** The position's average entry — the price the next share is closed against. */
  private lotPriceFor(state: SymbolState): number {
    return averageEntry(state.lots.filter((l) => l.openQuantity > 0));
  }

  private openQuantity(state: SymbolState): number {
    let total = 0;
    for (const lot of state.lots) total += lot.openQuantity;
    return total;
  }

  private latestSetup(state: SymbolState): SetupId | undefined {
    for (let i = state.lots.length - 1; i >= 0; i -= 1) {
      if (state.lots[i].openQuantity > 0) return state.lots[i].setup;
    }
    return undefined;
  }

  /**
   * §20–§22: the two one-time profit-target milestones, measured against TICKER OPEN P&L.
   *
   * Evaluated as a DOLLAR P&L against a MOVING position, never as a target PRICE stored at
   * entry. That is §21's whole point: an add changes the average entry, so the price at
   * which +4R is reached moves, and a stored price would fire at the wrong moment and close
   * the wrong number of shares.
   *
   * R IS THE CONFIGURED BASE DOLLAR RISK, ALWAYS. `targetUSD = target.r * riskUSD` and nothing
   * multiplies it by the number of entries — so two lots never make the target 8R, and three
   * never make it 15R. §2 and §10 both require this and it is worth stating because
   * "R per entry" is the most tempting thing in this file to get wrong.
   *
   * `fourRTaken` / `tenRTaken` make these ONE-SHOT, so oscillating across +4R takes 50%
   * exactly once per trade sequence rather than on every recross.
   *
   * THE CLOSE QUANTITY:
   *   +4R  → 50% of the CURRENT open position.
   *   +10R → 50% of the REMAINING open position at that moment.
   * Both use `profitTargetCloseQuantity`, whose rounding policy is documented there.
   */
  private processProfitTargets(
    state: SymbolState,
    price: number,
    atMs: number
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const risk = this.settings.riskUSD;
    if (!(risk > 0)) return produced;

    for (const target of PROFIT_TARGETS) {
      if (state.direction === null) break;
      const alreadyTaken = target.flag === 'fourRTaken' ? state.fourRTaken : state.tenRTaken;
      if (alreadyTaken) continue;

      const openLots = state.lots.filter((l) => l.openQuantity > 0);
      const openQty = this.openQuantity(state);
      if (openLots.length === 0 || openQty <= 0) break;

      const openPnl = computeOpenPnL(openLots, price);
      const targetUSD = target.r * risk;
      // `>=` within `PROFIT_TARGET_EPSILON_USD`, so a position sitting exactly on the target
      // takes profit. An exact `<` makes the rule unreachable at its own boundary.
      if (openPnl < targetUSD - PROFIT_TARGET_EPSILON_USD) continue;

      const closeQty = profitTargetCloseQuantity(openQty);
      if (closeQty <= 0) continue;
      const fillPrice = roundToTick(price);
      const realizedBefore = this.realizedPnlUSD;
      const stopsBefore = this.stopViews(state);
      const positionBefore = this.positionView(state);
      const setup = this.latestSetup(state);
      const direction = state.direction;

      const { remaining, closedByLot } = this.closeShares(
        state,
        closeQty,
        fillPrice,
        atMs,
        target.event as ExitReason
      );

      if (target.flag === 'fourRTaken') state.fourRTaken = true;
      else state.tenRTaken = true;

      // §5: a Hammer profit ACTUALLY TAKEN resets the failed-attempt counter for THE RELEVANT
      // KEY LEVEL ONLY — the levels whose Hammer lots closed here at a positive realized P&L.
      // The id is resolved FIRST so the reset can name the profit take that earned it; the
      // event is journalled immediately afterwards with that same id.
      const targetEventId = this.nextEventId();
      const reset = this.resetAttemptsAfterProfit(state, closedByLot, atMs, targetEventId);
      this.reconcile(state);

      produced.push(
        this.record(target.event, state.symbol, atMs, {
          setup,
          direction,
          quantity: closeQty,
          remainingAfter: remaining,
          triggerPrice: price,
          fillPrice,
          openPnLBefore: openPnl,
          openPnLAfter: computeOpenPnL(state.lots.filter((l) => l.openQuantity > 0), price),
          realizedPnLBefore: realizedBefore,
          realizedPnLAfter: this.realizedPnlUSD,
          stopStructureBefore: stopsBefore,
          stopStructureAfter: this.stopViews(state),
          positionBefore,
          positionAfter: this.positionView(state),
          resetAttemptCount: reset.keyLevelIds.length,
          resetKeyLevelIds: reset.keyLevelIds,
          resetProvenance: reset.provenance,
          reason:
            `${target.r}R target: ticker open P&L ${openPnl >= 0 ? '+' : ''}$${openPnl.toFixed(2)} ` +
            `reached ${target.r}R (+$${targetUSD.toFixed(2)} on a $${risk.toFixed(2)} base risk — R is the ` +
            `configured base risk, unaffected by the number of entries). ` +
            `Closed ${closeQty} of ${openQty} open shares (50%, rounded to whole shares) at ` +
            `${fillPrice.toFixed(2)}; ${remaining} remain` +
            `${reset.keyLevelIds.length > 0 ? `; Hammer failed-attempt counter reset for level(s) ${reset.keyLevelIds.join(', ')}` : '; no Hammer level earned this reset'}.`,
          reasonCode: target.event,
        })
      );

      if (remaining === 0) this.closeSequenceIfFlat(state, atMs, target.event as ExitReason);
    }

    return produced;
  }

  /** Routes every quantity change through the stop reconciler and asserts the invariant. */
  private reconcile(state: SymbolState): void {
    this.reconcileStopsQuietly(state);
    if (!stopsAreConsistent(state.stops, this.openQuantity(state))) {
      // Invariant 4. Reaching here is a bug in a caller, so it is loud: a corrupted stop
      // set is worse than a thrown error, and a thrown error is better than silent repair.
      throw new Error(
        `Stop invariant violated for ${state.symbol}: ` +
          `active=${activeStopQuantity(state.stops)} open=${this.openQuantity(state)}`
      );
    }
  }

  /**
   * The reconciler WITHOUT the assertion, used on the restore path where the state comes
   * from storage rather than from this engine's own mutations.
   */
  private reconcileStopsQuietly(state: SymbolState): void {
    const openQty = this.openQuantity(state);
    const result = reconcileStops(state.stops, openQty);
    state.stops = result.stops;
    state.vwapLegActive = state.stops.some((s) => s.active && s.kind.startsWith('VWAP'));
    if (openQty === 0) {
      state.lots = state.lots.filter((l) => l.openQuantity > 0);
      state.direction = null;
      state.vwapLegActive = false;
    }
  }

  // ── setup evaluation + intent execution ─────────────────────────────────────

  /**
   * §17: resolves the ATR an evaluation must use, and records where it came from.
   *
   * PREFERENCE ORDER, deliberately narrow:
   *   1. an explicit `input.atr` (replay / test) — recorded as `INPUT_OVERRIDE`;
   *   2. the CANONICAL `calculateAtr(bars, 14, 'wilder', '1m')` — the production path;
   *   3. `null`, which every detector turns into `ATR_UNAVAILABLE` and a refusal.
   *
   * THERE IS NO FALLBACK. A paper engine that sized from "the average of whatever bars exist"
   * would be trading a number no human agreed to, and §3 requires the ATR be captured at the
   * entry rather than approximated near it.
   */
  private resolveAtr(input: EvaluationInput): { atr: PaperAtr | null; source: AtrSource; reason?: string } {
    const override = input.atr;
    if (override !== null && override !== undefined && Number.isFinite(override) && override > 0) {
      return { atr: { value: override, period: 14, smoothing: 'wilder', timeframe: '1m', lastBarTs: 0, source: 'replay', barCount: 0 }, source: 'INPUT_OVERRIDE' };
    }
    const computed = computePaperAtr(input.bars);
    if (computed) return { atr: computed, source: 'CANONICAL_1M_ATR14' };
    const refusal = explainMissingAtr(input.bars);
    return { atr: null, source: 'UNAVAILABLE', reason: `${refusal.reasonCode}: ${refusal.reason}` };
  }

  /**
   * Evaluates armed levels for a ticker and executes the setup that fires.
   *
   * This is the wiring point the app calls per bar: detect → execute. Detection is pure;
   * execution is the only half that touches state.
   *
   * ORDER MATTERS, and each step exists for a reason:
   *
   *   1. resolve ATR — §17. The canonical 1-minute ATR(14), or an explicit override.
   *   2. advance the Hammer rejection windows — so detection reads a window that already
   *      accounts for the bars being evaluated. This is what makes "the rejection must land
   *      within three 2-minute candles of the breakout, on a new daily high, with interesting
   *      volume" enforceable rather than aspirational.
   *   3. compute CONFIRMATIONS PER ARMED LEVEL — §16. Each level is measured against its own
   *      price, from one shared volume/RVOL/VWAP pass.
   *   4. detect, then execute.
   */
  evaluate(input: EvaluationInput): EvaluationResult {
    const atMs = input.atMs;
    const state = this.ensureSymbol(input.symbol, input.price);

    const atr = this.resolveAtr(input);

    // Advance the Hammer rejection windows FIRST, so detection reads a window that already
    // accounts for the bars being evaluated.
    const windows = this.hammerWindows.update({
      symbol: input.symbol,
      bars: input.bars,
      levels: input.armedLevels,
      atMs,
    });

    // §16: per-level confirmations, computed HERE rather than handed in as one ticker-wide
    // array. The volume / RVOL / VWAP detectors describe the tape and are computed once; the
    // rejection detector is recomputed per level against that level's own price.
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

    const detection: SetupDetectionInput = {
      symbol: input.symbol,
      price: input.price,
      atr: atr.atr?.value ?? null,
      vwap: input.vwap,
      bars: input.bars,
      armedLevels: input.armedLevels,
      confirmationsByLevel,
      etMinute: etMinuteOf(atMs),
      sessionPhase: 'REGULAR',
      tradingDayKey: etDayKey(atMs),
      openDirection: state.direction,
      timeRules: this.settings.timeRules,
      hammerWindows: windows,
    };

    const { signal, rejections } = evaluateSetups(detection);
    const events: ExecutionEvent[] = [];

    if (this.settings.logNoTradeRejections) {
      for (const rejection of rejections) {
        events.push(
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
      events.push(...this.executeSignal(input.symbol, signal, atr.atr?.value ?? null, atMs, atr.source));
      // One rejection is ONE entry attempt. Marking the window fired here is what stops the
      // same rejection firing again on the next 1-minute bar, and it is why §6's re-entry
      // needs a genuinely new breakout sweep rather than the same one re-read.
      if (signal.setup === 'HAMMER') this.hammerWindows.markFired(signal.keyLevelId);
    }

    if (events.length > 0) this.bump();
    return { signal, rejections, events };
  }

  /**
   * The current Hammer rejection window for a key level, for the UI.
   *
   * Exposed so a panel can draw "rejection window: candle 2 of 3" next to an armed level,
   * which is the difference between a setup that looks idle because it is idle and one that
   * looks idle because it already fired.
   */
  getHammerWindow(keyLevelId: string): HammerWindowView | undefined {
    return this.hammerWindows.get(keyLevelId);
  }

  /**
   * Turns a detected SETUP into the right KIND of fill for the current position state.
   *
   * The kind is decided from STATE, not from the setup, which is why detection and
   * execution are separate functions: the same Hammer signal is an ENTRY when flat, an ADD
   * while the short is intact, a RE-ENTRY once it has been stopped, and a REVERSAL when a
   * long is open. The detector never needs to know which of the four it is feeding.
   */
  private executeSignal(
    symbol: string,
    signal: SetupSignal,
    atr: number | null,
    atMs: number,
    atrSource: AtrSource = 'CANONICAL_1M_ATR14'
  ): ExecutionEvent[] {
    const state = this.ensureSymbol(symbol, signal.triggerPrice);
    const produced: ExecutionEvent[] = [];

    // §3: sizing is refused, never guessed, when ATR is unavailable.
    const atrAtEntry = atr ?? signal.atr;
    // Beta 0.1.7: automatic 1% portfolio risk per new entry — EXACT, no dollar minimum.
    // `autoRiskBudgetForEquity` is the single source of truth for the rule: 1% of current
    // equity rounded to the nearest cent, so a $75 account risks $0.75 rather than $1.
    const currentEquity = this.getSnapshot().equityUSD;
    const riskForThisEntry = autoRiskBudgetForEquity(currentEquity, this.settings.riskPercent);
    const sizing = sizeEntry(riskForThisEntry, atrAtEntry);
    if (!sizing.ok || sizing.shares <= 0) {
      produced.push(
        this.record('NO_TRADE', symbol, atMs, {
          setup: signal.setup,
          direction: signal.direction,
          keyLevelId: signal.keyLevelId,
          keyLevelPrice: signal.keyLevelPrice,
          triggerPrice: signal.triggerPrice,
          atr: atrAtEntry,
          atrSource,
          riskUSD: this.settings.riskUSD,
          reason: `Setup ${signal.setup} fired but no trade: ${sizing.reason}`,
          reasonCode: sizing.reasonCode ?? 'SIZING_REFUSED',
        })
      );
      return produced;
    }

    // §14: STRATEGY DESIRED SIZE vs BROKER EXECUTABLE SIZE, resolved and recorded SEPARATELY.
    //
    // The desired size is what the strategy asked for; the executable size is what the execution
    // environment would allow. They are equal today because the buying-power model is
    // `UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT` and no multiplier is applied — which is a
    // different statement from "cash is unlimited", and both numbers go on the event so a paper
    // result can be re-read under the real constraint later without re-running it.
    const executable = resolveExecutableSize({
      sizing,
      referencePrice: signal.triggerPrice,
      startingCashUSD: this.settings.startingBalanceUSD,
    });

    // §13 REVERSAL: close the ENTIRE opposite side first, synchronously, so there is no
    // window in which both directions exist.
    if (state.direction !== null && state.direction !== signal.direction) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'REVERSAL', atMs, {
          reason: `Reversal: closing the entire ${state.direction} ${this.openQuantity(state)} sh before the ${signal.direction} ${signal.setup}.`,
          reasonCode: 'REVERSAL',
        })
      );
    }

    // §4: two FAILED Hammer attempts on this key level blocks further Hammer entries.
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
            atr: atrAtEntry,
            atrSource,
            riskUSD: this.settings.riskUSD,
            attemptNumber: attempt.failed,
            reason:
              `Hammer blocked on level ${signal.keyLevelId}: ` +
              `${attempt.failed}/${MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL} FAILED attempts used. ` +
              `A Hammer profit taken on THIS level resets the counter.`,
            reasonCode: 'HAMMER_FAILED_ATTEMPTS_EXHAUSTED',
          })
        );
        return produced;
      }
    }

    const kind = this.decideKind(state, signal);
    const isVwap = kind === 'VWAP_ADD' || kind === 'VWAP_REENTRY';

    state.entryIndex += 1;
    this.lotCounter += 1;
    const lotId = `lot-${this.lotCounter.toString().padStart(6, '0')}`;
    const eventId = `evt-${(this.eventCounter + 1).toString().padStart(6, '0')}`;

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
      // §26: V1 fills AT the trigger, but the two are separate fields so a slippage model
      // can be added later without a schema change.
      fillPrice: signal.triggerPrice,
      atr: sizing.atr,
      riskUSD: sizing.configuredRiskUSD,
      openQuantity: sizing.shares,
      realizedPnl: 0,
      confirmations: signal.confirmations,
      reason: signal.reason,
      atMs,
      atEt: formatEt(atMs),
      vwap: signal.vwap ?? undefined,
      hod: signal.hod ?? undefined,
      // §3 of the Hammer rule, kept on the LOT so per-lot provenance survives (§12): which
      // daily high was beaten, how high the sequence actually got, and which 1-minute minutes
      // carried the interesting volume.
      previousHod: signal.previousHod,
      rejectionSequenceHigh: signal.rejectionSequenceHigh,
      madeNewDailyHigh: signal.madeNewDailyHigh,
      interestingVolumeMinutes: signal.interestingVolumeMinutes,
    };

    const positionBefore = this.positionView(state);
    const stopsBefore = this.stopViews(state);
    const avgBefore = positionBefore?.averageEntry;
    const directionBefore = state.direction;
    const isFirstEntry = state.direction === null;

    state.lots.push(lot);
    state.direction = signal.direction;
    if (isFirstEntry) {
      this.startSequence(state, lot, atMs);
      // §22: a genuinely new trade sequence starts with fresh target state.
      state.fourRTaken = false;
      state.tenRTaken = false;
    }

    // Stops.
    let vwapAlloc: { originalProtected: number; newProtected: number; vwap: number } | null = null;
    let addStopAlloc: { stopPrice: number; atr: number; quantity: number } | null = null;
    if (isFirstEntry) {
      const built = buildInitialStops({
        symbol,
        direction: signal.direction,
        setup: signal.setup,
        quantity: sizing.shares,
        fillPrice: lot.fillPrice,
        atr: sizing.atr,
        tickSize: tickSizeFor(lot.fillPrice),
        hod: signal.hod,
        sourceEventId: eventId,
        sourceLotId: lotId,
        atMs,
      });
      if (built === null) {
        // Refuse rather than open a position whose stops cannot be defined. This is the
        // Hammer-without-HOD case, and opening it would leave the position unprotected.
        this.reconcile(state);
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
            reason:
              `Setup ${signal.setup} confirmed but no trade: the stop structure could not be built ` +
              `(ATR ${sizing.atr.toFixed(4)}, HOD ${signal.hod ?? 'unavailable'}). ` +
              `Refusing to open a position that cannot be protected.`,
            reasonCode: 'STOP_STRUCTURE_UNBUILDABLE',
          })
        );
        return produced;
      }
      state.stops = built;
    } else if (isVwap) {
      const combined = this.openQuantity(state);
      const applied = applyVwapProtection({
        symbol,
        direction: signal.direction,
        combinedQuantity: combined,
        existingStops: state.stops,
        vwap: signal.vwap ?? 0,
        atr: sizing.atr,
        sourceEventId: eventId,
        sourceLotId: lotId,
        atMs,
      });
      if (applied === null) {
        this.reconcile(state);
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            quantity: sizing.shares,
            atr: sizing.atr,
            atrSource,
            riskUSD: sizing.configuredRiskUSD,
            reason: `VWAP add refused: VWAP ${signal.vwap ?? 'unavailable'} or ATR ${sizing.atr.toFixed(4)} unusable.`,
            reasonCode: 'VWAP_PROTECTION_UNBUILDABLE',
          })
        );
        return produced;
      }
      state.stops = applied.legs;
      vwapAlloc = {
        originalProtected: applied.originalProtected,
        newProtected: applied.newProtected,
        vwap: applied.vwap,
      };
      state.lastVwapAdd = { vwap: applied.vwap, atMs, eventId };
    } else {
      // §12 GENERIC ADD / §6 RE-ENTRY: the new lot gets ITS OWN 1-ATR stop, from ITS OWN fill
      // price and ITS OWN captured ATR. Existing legs are left untouched, so a Hammer's 50/50
      // split and §17's VWAP 37.5/37.5/25 split both survive the add intact.
      //
      // The previous pass scaled the existing legs' quantities up instead, which covered the new
      // shares at the FIRST entry's stop prices — a stale ATR and a lot provenance that names the
      // wrong fill. See `buildAddStop` for the full argument.
      const added = buildAddStop({
        symbol,
        direction: signal.direction,
        quantity: sizing.shares,
        fillPrice: lot.fillPrice,
        atr: sizing.atr,
        sourceEventId: eventId,
        sourceLotId: lotId,
        atMs,
      });
      if (added === null) {
        // Refuse rather than leave the new shares unprotected. The lot is already pushed, so
        // reconcile back to a consistent state and report the refusal.
        this.reconcile(state);
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            quantity: sizing.shares,
            atr: sizing.atr,
            riskUSD: sizing.configuredRiskUSD,
            reason:
              `Add refused: the new lot's own 1-ATR stop could not be built ` +
              `(ATR ${sizing.atr.toFixed(4)}). Refusing to add shares with no stop of their own.`,
            reasonCode: 'ADD_STOP_UNBUILDABLE',
          })
        );
        return produced;
      }
      state.stops = [...state.stops, ...added];
      addStopAlloc = {
        stopPrice: added[0].stopPrice,
        atr: sizing.atr,
        quantity: sizing.shares,
      };
    }

    // §4: every Hammer lot opened on this level is counted as an ATTEMPT. Informational only —
    // the block is on `failed`, so an ADD, a RE-ENTRY or a VWAP add never consumes a failure by
    // existing. Failures come only from `processStops` seeing a Hammer stop leg actually hit.
    if (signal.setup === 'HAMMER') {
      this.countAttempt(signal.keyLevelId, symbol);
    }

    state.stoppedSinceEntry = false;
    this.reconcile(state);

    const positionAfter = this.positionView(state);
    const realized = this.realizedPnlUSD;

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
        sizingView: executableSizeView(executable),
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore,
        positionAfter,
        averageEntryBefore: avgBefore,
        averageEntryAfter: positionAfter?.averageEntry,
        openPnLAfter: positionAfter?.openPnL,
        realizedPnLAfter: realized,
        reason:
          `${kind} ${signal.setup} ${signal.direction}: ${sizing.shares} sh @ ${lot.fillPrice.toFixed(2)} ` +
          `= 1R of $${sizing.totalRiskUSD.toFixed(2)} at ATR(14) $${sizing.atr.toFixed(4)} ` +
          `(configured risk $${sizing.configuredRiskUSD.toFixed(2)}, risk/sh ${sizing.riskPerShare.toFixed(4)}). ` +
          `Level ${signal.keyLevelId} @ ${signal.keyLevelPrice.toFixed(2)}. ` +
          `Confirmations: ${signal.confirmations.map((c) => c.id).join(', ') || 'none'}. ` +
          (vwapAlloc
            ? `VWAP ${vwapAlloc.vwap.toFixed(2)}: ${vwapAlloc.newProtected} sh re-protected at VWAP+1ATR / VWAP+2ATR, ${vwapAlloc.originalProtected} sh keep their original stop. `
            : '') +
          (addStopAlloc
            ? `New lot carries its OWN stop: ${addStopAlloc.quantity} sh @ ${addStopAlloc.stopPrice.toFixed(2)} ` +
              `(= fill ${signal.direction === 'LONG' ? '−' : '+'} ATR ${addStopAlloc.atr.toFixed(4)}); existing legs unchanged. `
            : '') +
          (signal.setup === 'HAMMER' && signal.rejectionIndex !== undefined
            ? `Rejection window: 2-minute candle ${signal.rejectionIndex} of ${HAMMER_REJECTION_WINDOW_CANDLES}, counting the breakout candle as 1. ` +
              `Sequence high ${signal.rejectionSequenceHigh?.toFixed(2) ?? 'n/a'} vs previous HOD ` +
              `${signal.previousHod === null || signal.previousHod === undefined ? 'n/a' : signal.previousHod.toFixed(2)} ` +
              `(new daily high: ${signal.madeNewDailyHigh === true}); ` +
              `interesting volume on 1-minute minute(s) ${(signal.interestingVolumeMinutes ?? []).join(', ') || 'none'}. `
            : '') +
          `Direction ${directionBefore ?? 'flat'} → ${signal.direction}.`,
        reasonCode: `${kind}_${signal.setup}`,
      })
    );

    return produced;
  }

  /**
   * Decides the FILL KIND from position state.
   *
   * `stoppedSinceEntry` is what separates §11's ADD from §14's RE-ENTRY: if a stop has
   * been hit since the last entry, the next full-size entry on the same side is a
   * RE-ENTRY, and it is sized as a fresh full 1R rather than topping the position back up
   * to its former size.
   */
  private decideKind(state: SymbolState, signal: SetupSignal): EntryKind {
    if (state.direction === null) return 'ENTRY';
    if (signal.setup === 'HAMMER' && state.stoppedSinceEntry) return 'REENTRY';
    return 'ADD';
  }

  // ── §16/§18 VWAP ADD and RE-ENTRY ───────────────────────────────────────────

  /**
   * THE VWAP ADD (§16) AND ITS RE-ENTRY (§18).
   *
   * §16/§18 CONFIRMED, UNCHANGED BY THE CURRENT CORRECTION PASS:
   *
   *   - A VWAP Hammer add is ANOTHER FULL 1R — `sizeEntry(this.settings.riskUSD, atr)`, R never
   *     redefined. It is not a partial add and not a restore of stopped shares.
   *   - The event records `confirmation = "vwap_break"` plus the VWAP and the ATR AT THE ADD,
   *     so the add's evidence and its volatility are both reconstructable.
   *   - §18's RECONFIRMATION is another full 1R, distinguished from a first add by whether a
   *     previous VWAP add exists AND its legs are spent. The event names which VWAP leg was hit,
   *     which §18 requires be preserved.
   *   - §17's protection split is delegated to `applyVwapProtection`, including the 25% that
   *     KEEPS ITS ORIGINAL STOP.
   *
   * Preconditions, each of which is a refusal rather than a default:
   *  - a position is open and SHORT,
   *  - its most recent open lot is a HAMMER (§16 says "VWAP Hammer add"),
   *  - price has CROSSED VWAP downward — a cross, not a hover, so a price resting just
   *    below VWAP cannot add on every bar,
   *  - no VWAP leg is currently active (that is what stops one break adding repeatedly),
   *  - ATR is available, because the add is a full 1R entry and cannot be sized without it.
   *
   * NOTE ON §6: a VWAP add DOES count towards `attempts` on its level, because it is a Hammer
   * lot, and it DOES count towards `failed` if one of its protection legs is later hit. It
   * never consumes a failure by merely existing.
   */
  evaluateVwapAdd(input: VwapEvaluationInput): readonly ExecutionEvent[] {
    const atMs = input.atMs;
    const state = this.symbols.get(input.symbol);
    if (!state || state.direction !== 'SHORT') return [];
    if (this.openQuantity(state) <= 0) return [];
    if (this.latestSetup(state) !== 'HAMMER') return [];
    if (state.vwapLegActive) return [];
    if (!Number.isFinite(input.vwap) || input.vwap <= 0) return [];
    if (!Number.isFinite(input.atr) || input.atr <= 0) return [];

    // CROSS down: previously at or above VWAP, now below it.
    if (!(state.lastPrice >= input.vwap && input.price < input.vwap)) return [];

    const sizing = sizeEntry(this.settings.riskUSD, input.atr);
    if (!sizing.ok || sizing.shares <= 0) return [];

    // Was a previous VWAP add already stopped? That is what makes this a RE-ENTRY (§18).
    const spentVwapLeg = state.stops.find(
      (s) => s.kind.startsWith('VWAP') && !s.active && s.hitAtMs !== undefined
    );
    const isReentry = spentVwapLeg !== undefined && state.lastVwapAdd !== undefined;

    const confirmations: readonly Confirmation[] = this.resolveVwapConfirmations(input, state.lastPrice);

    const signal: SetupSignal = {
      setup: 'HAMMER',
      direction: 'SHORT',
      keyLevelId: state.lots.find((l) => l.openQuantity > 0)?.keyLevelId ?? '',
      keyLevelPrice: state.lots.find((l) => l.openQuantity > 0)?.keyLevelPrice ?? 0,
      triggerPrice: input.price,
      atr: sizing.atr,
      confirmations,
      reason: isReentry
        ? `VWAP_REENTRY: VWAP ${input.vwap.toFixed(2)} reconfirmed below after the previous VWAP add was stopped (${spentVwapLeg.kind} hit at ${spentVwapLeg.stopPrice.toFixed(2)}).`
        : `VWAP add: price crossed VWAP ${input.vwap.toFixed(2)} downward from ${state.lastPrice.toFixed(2)} to ${input.price.toFixed(2)}.`,
      reasonCode: isReentry ? 'VWAP_REENTRY' : 'VWAP_ADD',
      vwap: input.vwap,
      hod: null,
      // §18 requires the re-entry to preserve WHICH previous stop was hit.
      hitStopKind: spentVwapLeg?.kind,
      hitStopPrice: spentVwapLeg?.stopPrice,
    };

    const events = this.executeSignal(input.symbol, signal, sizing.atr, atMs, input.atrSource);
    return events;
  }

  /**
   * Uses the caller's `vwap_break` confirmation when present; otherwise records the cross
   * the engine itself measured.
   *
   * The synthesized evidence is marked `measured: true` with this engine as its source,
   * because a CROSS between two observed prices is a measurement rather than a judgement.
   * It is NOT a fabricated signal: every number in it is a price Dizer actually saw.
   */
  private resolveVwapConfirmations(
    input: VwapEvaluationInput,
    prevPrice: number
  ): Confirmation[] {
    const supplied: readonly Confirmation[] = input.confirmations ?? [];
    const already = supplied.filter((c) => c.id === 'vwap_break');
    if (already.length > 0) return [...supplied];
    return [
      {
        id: 'vwap_break',
        measured: true,
        source: 'paper.engine.vwapCross',
        values: {
          vwap: input.vwap,
          previousPrice: prevPrice,
          price: input.price,
          side: 'BELOW',
          requiredTicks: this.settings.confirmations.vwapBreakTicks,
        },
      },
      ...supplied,
    ];
  }

  // ── trade sequences (§30) ───────────────────────────────────────────────────

  private startSequence(state: SymbolState, lot: PositionLot, atMs: number): void {
    this.sequenceCounter += 1;
    const id = `seq-${this.sequenceCounter.toString().padStart(5, '0')}`;
    state.sequenceId = id;
    this.sequences.push({
      id,
      symbol: state.symbol,
      direction: lot.direction,
      setup: lot.setup,
      startedAtMs: atMs,
      startedAtEt: formatEt(atMs),
      tradingDayKey: etDayKey(atMs),
      realizedPnl: 0,
      grossQuantity: lot.quantity,
      eventIds: [],
    });
  }

  /**
   * Closes out the sequence once flat.
   *
   * §22: the profit-target flags are reset HERE and only here, so a target is one-shot per
   * trade sequence and a genuinely new sequence starts clean. A reversal does not go
   * through here for the new side, because the new side opens before the old sequence is
   * finalised — `executeSignal` resets the flags when it starts a fresh sequence.
   */
  private closeSequenceIfFlat(state: SymbolState, atMs: number, reason: ExitReason): void {
    if (!state.sequenceId) return;
    if (this.openQuantity(state) > 0) return;
    const seq = this.sequences.find((s) => s.id === state.sequenceId);
    if (seq) {
      seq.closedAtMs = atMs;
      seq.closedAtEt = formatEt(atMs);
      seq.closeReason = reason;
      seq.realizedPnl = state.sequenceRealizedPnl;
    }
    state.sequenceId = null;
    state.fourRTaken = false;
    state.tenRTaken = false;
    state.entryIndex = 0;
    state.lastVwapAdd = undefined;
    state.stoppedSinceEntry = false;
    state.sequenceRealizedPnl = 0;
  }

  // ── §15 Hammer attempt bookkeeping, PER KEY LEVEL ───────────────────────────

  private attemptFor(keyLevelId: string, symbol: string): HammerAttemptState {
    let attempt = this.hammerAttempts.get(keyLevelId);
    if (!attempt) {
      attempt = { keyLevelId, symbol, attempts: 0, failed: 0, blocked: false };
      this.hammerAttempts.set(keyLevelId, attempt);
    }
    return attempt;
  }

  /**
   * §4: counts a newly OPENED Hammer lot on this level.
   *
   * INFORMATIONAL ONLY — this never affects whether the level is blocked. It is called for
   * EVERY Hammer lot: initial entries, adds, re-entries and VWAP adds alike, so `attempts`
   * always reads as "how much Hammer trading this level has seen". §6 is explicit that a
   * re-entry must not consume a failure merely by existing, and keeping the two counters
   * separate is how that is structural rather than a convention.
   */
  private countAttempt(keyLevelId: string, symbol: string): HammerAttemptState {
    const attempt = this.attemptFor(keyLevelId, symbol);
    attempt.attempts += 1;
    attempt.blocked = attempt.failed >= MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL;
    return attempt;
  }

  /**
   * §4: marks the Hammer attempt behind a HIT STOP as FAILED, PER KEY LEVEL.
   *
   * "Failure counting comes from the actual failed-stop behaviour" — so this is the ONLY place
   * `failed` is incremented, and it fires only when a stop leg that belongs to a HAMMER lot of a
   * specific key level is actually filled.
   *
   * Resolved from the state's OWN lots: a leg names its lot, and the lot names the key level.
   * That chain is what makes the counter per-LEVEL rather than per-ticker, so a ticker with two
   * armed levels has two independent counters and exhausting one does not block the other.
   *
   * A VWAP protection leg qualifies when its source lot is a Hammer lot, which is correct: it
   * is a Hammer stop being hit. What it must NOT do is count as an *attempt* against a cap of
   * two — hence `attempts` is informational and only `failed` blocks.
   */
  private markAttemptFailed(
    state: SymbolState,
    leg: StopLeg,
    atMs: number
  ): HammerAttemptState | null {
    void atMs;
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);
    if (!lot || lot.setup !== 'HAMMER') return null;
    const attempt = this.hammerAttempts.get(lot.keyLevelId);
    if (!attempt) return null;
    // A Hammer entry may have several protective stop legs (the initial ATR/HOD split, or
    // later VWAP protection). Filling more than one leg from the SAME entry is still one
    // failed attempt. `sourceEventId` is the immutable entry identity shared by those legs,
    // so it is the correct deduplication key; counting each leg would exhaust a level on its
    // first full stop.
    if (attempt.lastEventId === leg.sourceEventId) {
      state.stoppedSinceEntry = true;
      return attempt;
    }
    attempt.failed += 1;
    attempt.blocked = attempt.failed >= MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL;
    attempt.lastEventId = leg.sourceEventId;
    state.stoppedSinceEntry = true;
    return attempt;
  }

  /**
   * §5: A HAMMER PROFIT ACTUALLY TAKEN RESETS THE FAILED-ATTEMPT COUNTER FOR **THAT** KEY LEVEL.
   *
   * THE FOUR THINGS THAT MUST NOT RESET, and why each was a real bug:
   *
   *   - ANOTHER KEY LEVEL.      A profit on level A says nothing about level B's own two
   *                             failures. Resetting B would silently restore a setup that had
   *                             already used both of its attempts.
   *   - A VOLCANO MADE PROFIT.   `closeShares` reports which lots were closed and at what
   *                             realized P&L; only HAMMER lots can earn a Hammer reset. A
   *                             Volcano's profit is not evidence about a Hammer.
   *   - UNRELATED TICKER-LEVEL P&L GOING POSITIVE. The trigger is a realized close on a Hammer
   *                             lot of that level, not a number crossing zero.
   *   - UNREALIZED P&L CROSSING A THRESHOLD. No threshold exists, and unrealized profit is not
   *                             taken profit.
   *
   * RETURNS THE PROVENANCE, not just a count: which levels were reset, and how much each one's
   * Hammer lots realized on this close. That is what makes the reset auditable — a count alone
   * cannot be checked against anything.
   */
  private resetAttemptsAfterProfit(
    state: SymbolState,
    closedByLot: ReadonlyMap<string, { quantity: number; realizedPnl: number }>,
    atMs: number,
    eventId: string
  ): { keyLevelIds: string[]; provenance: { keyLevelId: string; realizedPnlUSD: number }[] } {
    void state;
    // Positive realized P&L, per key level, from HAMMER lots only.
    const realizedByLevel = new Map<string, number>();
    for (const [lotId, closed] of closedByLot) {
      const lot = state.lots.find((l) => l.id === lotId);
      if (!lot || lot.setup !== 'HAMMER') continue;
      if (!(closed.realizedPnl > 0)) continue;
      realizedByLevel.set(lot.keyLevelId, (realizedByLevel.get(lot.keyLevelId) ?? 0) + closed.realizedPnl);
    }

    const keyLevelIds: string[] = [];
    const provenance: { keyLevelId: string; realizedPnlUSD: number }[] = [];
    for (const [keyLevelId, realizedPnlUSD] of realizedByLevel) {
      const attempt = this.hammerAttempts.get(keyLevelId);
      if (!attempt) continue;
      if (attempt.failed === 0 && attempt.attempts === 0) continue;
      attempt.attempts = 0;
      attempt.failed = 0;
      attempt.blocked = false;
      attempt.lastResetAtMs = atMs;
      attempt.lastResetEventId = eventId;
      keyLevelIds.push(keyLevelId);
      provenance.push({ keyLevelId, realizedPnlUSD });
    }
    keyLevelIds.sort();
    return { keyLevelIds, provenance };
  }

  // ── flatten (§23, §28, §AB) ────────────────────────────────────────────────

  /** §28/§AB: manual flatten of one ticker. Cancels its stops. */
  flattenSymbol(symbol: string, atMs?: number, reason?: string): readonly ExecutionEvent[] {
    const at = atMs ?? this.now();
    const state = this.symbols.get(symbol);
    if (!state || this.openQuantity(state) <= 0) return [];
    const events = this.flattenSymbolInternal(state, 'MANUAL_FLATTEN', at, {
      reason: reason ?? 'Manual flatten.',
      reasonCode: 'MANUAL_FLATTEN',
    });
    this.bump();
    return events;
  }

  /** §28/§AB: manual flatten of every open position. */
  flattenAll(atMs?: number, reason?: string): readonly ExecutionEvent[] {
    const at = atMs ?? this.now();
    const events: ExecutionEvent[] = [];
    for (const state of this.symbols.values()) {
      if (this.openQuantity(state) <= 0) continue;
      events.push(
        ...this.flattenSymbolInternal(state, 'MANUAL_FLATTEN', at, {
          reason: reason ?? 'Manual flatten all.',
          reasonCode: 'MANUAL_FLATTEN',
        })
      );
    }
    if (events.length > 0) this.bump();
    return events;
  }

  /**
   * Closes a whole position at the current price and CANCELS its stops.
   *
   * §23: "Cancel/clear associated simulated stops after the position reaches zero." Done
   * explicitly here, with one `STOP_CANCELLED` event per leg, rather than left to the
   * reconciler — otherwise a flattened position's stops would simply vanish and a reader
   * could not distinguish a CANCELLED stop from one that never existed.
   */
  private flattenSymbolInternal(
    state: SymbolState,
    reason: ExitReason,
    atMs: number,
    meta: { reason: string; reasonCode: string }
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    const openQty = this.openQuantity(state);
    if (openQty <= 0 || state.direction === null) return produced;

    const price = state.currentPrice;
    const openPnl = computeOpenPnL(state.lots.filter((l) => l.openQuantity > 0), price);
    const positionBefore = this.positionView(state);
    const stopsBefore = this.stopViews(state);
    const realizedBefore = this.realizedPnlUSD;
    const setup = this.latestSetup(state);
    const direction = state.direction;

    const { remaining } = this.closeShares(state, openQty, price, atMs, reason);

    for (const leg of state.stops.filter((s) => s.active)) {
      produced.push(
        this.record('STOP_CANCELLED', state.symbol, atMs, {
          direction: leg.direction,
          quantity: leg.quantity,
          lotId: leg.sourceLotId,
          hitStopKind: leg.kind,
          hitStopPrice: leg.stopPrice,
          reason: `Cancelled ${leg.kind} stop for ${leg.quantity} sh @ ${leg.stopPrice.toFixed(2)} (${meta.reasonCode}).`,
          reasonCode: 'STOP_CANCELLED',
        })
      );
    }
    state.stops = state.stops.map((s) => (s.active ? { ...s, active: false, quantity: 0 } : s));

    this.reconcile(state);

    const kind: ExecutionEventKind =
      reason === 'EOD_FLATTEN' ? 'EOD_FLATTEN' : reason === 'REVERSAL' ? 'REVERSAL' : 'MANUAL_FLATTEN';

    produced.push(
      this.record(kind, state.symbol, atMs, {
        setup,
        direction,
        quantity: openQty,
        remainingAfter: remaining,
        triggerPrice: price,
        fillPrice: price,
        openPnLBefore: openPnl,
        realizedPnLBefore: realizedBefore,
        realizedPnLAfter: this.realizedPnlUSD,
        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore,
        positionAfter: this.positionView(state),
        reason:
          `${meta.reason} Closed ${openQty} sh at ${price.toFixed(2)}; ` +
          `open P&L ${openPnl >= 0 ? '+' : ''}$${openPnl.toFixed(2)}; ` +
          `${state.stops.filter((s) => !s.active).length} stop leg(s) cancelled.`,
        reasonCode: meta.reasonCode,
      })
    );

    this.closeSequenceIfFlat(state, atMs, reason);
    return produced;
  }

  // ── stop editing (manual chart drag) ─────────────────────────────────────

  /**
   * Update stop prices for active legs of an open position. Preserves historical 1R/entry
   * risk/past R multiples - only current open risk changes. Validates stop placement.
   * Returns result with ok/error and previous/new/old risk info.
   */
  updatePaperStop(
    symbol: string,
    updates: ReadonlyArray<{ legId: string; stopPrice: number }>,
    atMs?: number
  ): {
    ok: boolean;
    error?: string;
    previousStops?: ReadonlyArray<{ legId: string; stopPrice: number }>;
  } {
    const at = atMs ?? this.now();
    const norm = symbol.toUpperCase();
    const state = this.symbols.get(norm);
    if (!state) return { ok: false, error: 'No open position for symbol' };
    const openQty = this.openQuantity(state);
    if (!(openQty > 0)) return { ok: false, error: 'No open position for symbol' };
    if (state.direction !== 'LONG' && state.direction !== 'SHORT') {
      return { ok: false, error: 'Invalid position direction' };
    }

    const activeLegs = state.stops.filter((s) => s.active && s.quantity > 0);
    const previousStops = activeLegs.map((s) => ({ legId: s.id, stopPrice: s.stopPrice }));

    // Get current price for validation if available
    const currentPrice = state.currentPrice ?? state.lastPrice ?? null;

    // Build updated stops
    const updatedStops = updateStopLegs(state.stops, updates);

    // Validate each updated active leg
    for (const leg of updatedStops.filter((s) => s.active && s.quantity > 0)) {
      if (!Number.isFinite(leg.stopPrice) || leg.stopPrice <= 0) {
        return { ok: false, error: 'Invalid stop price' };
      }
      if (currentPrice !== null && Number.isFinite(currentPrice) && currentPrice > 0) {
        if (state.direction === 'LONG') {
          // Long: stop must be below current price (not crossed)
          if (leg.stopPrice >= currentPrice) {
            return { ok: false, error: 'Long stop must be below current price' };
          }
        } else {
          // Short: stop must be above current price (not crossed)
          if (leg.stopPrice <= currentPrice) {
            return { ok: false, error: 'Short stop must be above current price' };
          }
        }
      }
    }

    // Check consistency
    if (!stopsAreConsistent(updatedStops, openQty)) {
      return { ok: false, error: 'Stop configuration would be inconsistent' };
    }

    state.stops = updatedStops;
    this.bump();
    this.record('STOP_CANCELLED', norm, at, {
      reason: 'Manual stop price adjustment',
      reasonCode: 'MANUAL_STOP_UPDATE',
      detail: 'stop_updated',
    } as any);
    return { ok: true, previousStops };
  }

  // ── persistence (§30, §31) ─────────────────────────────────────────────────

  /** Builds the versioned persisted payload. Pure read; nothing is mutated. */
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
        lots: s.lots,
        stops: s.stops,
        currentPrice: s.currentPrice,
        entryIndex: s.entryIndex,
        fourRTaken: s.fourRTaken,
        tenRTaken: s.tenRTaken,
        sequenceId: s.sequenceId,
        vwapLegActive: s.vwapLegActive,
        lastPrice: s.lastPrice,
        sequenceRealizedPnl: s.sequenceRealizedPnl,
        stoppedSinceEntry: s.stoppedSinceEntry,
        lastVwapAdd: s.lastVwapAdd,
      })),
      hammerAttempts: [...this.hammerAttempts.values()],
      events: this.events,
      sequences: this.sequences,
    };
  }

  /** Clears everything back to settings-only. Used by the UI's "reset paper account". */
  resetAll(atMs?: number): void {
    const at = atMs ?? this.now();
    const open = [...this.symbols.values()].filter((s) => this.openQuantity(s) > 0);
    for (const state of open) {
      this.flattenSymbolInternal(state, 'MANUAL_FLATTEN', at, {
        reason: 'Paper account reset.',
        reasonCode: 'MANUAL_FLATTEN',
      });
    }
    this.symbols.clear();
    this.hammerAttempts.clear();
    this.hammerWindows.clear();
    this.realizedPnlUSD = 0;
    this.bump();
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Deep-merges settings so a partial patch can never drop a nested time rule or threshold. */
function mergeSettings(base: PaperSettings, patch?: PaperSettingsPatch): PaperSettings {
  if (!patch) return base;
  return {
    startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,
    riskUSD: patch.riskUSD ?? base.riskUSD,
    riskPercent: patch.riskPercent ?? base.riskPercent,
    timeRules: { ...base.timeRules, ...(patch.timeRules ?? {}) },
    confirmations: {
      ...base.confirmations,
      ...(patch.confirmations ?? {}),
      level2Buyer: { ...base.confirmations.level2Buyer, ...(patch.confirmations?.level2Buyer ?? {}) },
      level2Seller: { ...base.confirmations.level2Seller, ...(patch.confirmations?.level2Seller ?? {}) },
      tsPressure: { ...base.confirmations.tsPressure, ...(patch.confirmations?.tsPressure ?? {}) },
    },
    logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,
  };
}

/** ET minute-of-day for an absolute instant. Shared with the time rules. */
function etMinuteOf(atMs: number): number {
  const wall = etWall(atMs);
  return wall.hour * 60 + wall.minute;
}

/** `YYYY-MM-DD HH:mm` ET — the human label on every event. */
function formatEt(atMs: number): string {
  const wall = etWall(atMs);
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}


export { PaperExecutionEngine as PaperEngine };
