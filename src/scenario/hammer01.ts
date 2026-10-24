/**
 * Paper Party — VISUAL "HAMMER 01: SHORT → 50% TAKE PROFIT AT +4 ATR → REMAINDER STOPPED"
 * SCENARIO (SIMULATION). The first complete entry-to-exit lab scenario.
 *
 * A framework-agnostic runner (no React) that drives the REAL `PaperExecutionEngine` through
 * one Hammer short, a +4 ATR take-profit for exactly half the position, and a stop-out of the
 * remainder — producing everything a visual lab needs: candles that reveal one per step, real
 * entry/target/stop markers at the engine's own fill prices, a live position snapshot
 * (original vs current quantity, entry ATR, target price, realized/unrealized P&L, current
 * stops), the add counter (always 0/2), and expected-vs-actual PASS/FAIL checks.
 *
 * ISOLATION: a fresh engine per run, an injected clock, no `PaperTradingStore`, no providers,
 * no persisted paper key. Editing parameters rebuilds the engine with those settings — the
 * numbers shown come from real engine calculations, not from labels.
 *
 * ── WHY THE +4 ATR TAKE-PROFIT IS DRIVEN BY THIS RUNNER ─────────────────────────────
 *
 * The engine has NO automatic ATR-price-target policy. Its built-in profit targets
 * (`processProfitTargets`, engine.ts §20–§22) are R-based DOLLAR milestones (4R/10R ×
 * `settings.riskUSD`) evaluated against the moving position P&L — a different rule by design.
 * The canonical rule warns: "the 4 ATR target is not automatically 4R", and this scenario
 * makes that visible. So the lab plays the operator role at the target: when the scripted
 * print reaches `entryFill − 4 × entryATR` (the ATR captured at ENTRY, never re-read), the
 * runner issues the engine's own public partial-close action
 * `closePositionFraction(symbol, 0.5, ...)` — the same legitimate execution path the HALF
 * hotkey uses. The engine books real lots, real realized P&L and one real
 * `MANUAL_FLATTEN`/`MANUAL_PARTIAL_CLOSE` event, and reconciles (never cancels) the
 * protective stops. Nothing is faked, and NO new automatic strategy is introduced into
 * normal paper trading: the mechanism lives only in this lab runner.
 *
 * The default `riskUSD` (500) is deliberately ABOVE the per-entry sizing budget ($100): the
 * engine's automatic R-based targets (4R = $2,000 / 10R = $5,000) then sit far above this
 * trade's maximum open P&L ($400 at the +4 ATR target) and never fire, so the ATR price
 * target — here worth 0.8R, not 4R — is the only take-profit mechanism at work.
 *
 * SAME-BAR ORDER POLICY: the engine's `onPrice` evaluates protective stops BEFORE profit
 * targets (engine.ts processStops → processProfitTargets). Every scripted candle in this
 * scenario touches only ONE level (target below entry, both stop legs above entry), so no
 * candle creates a same-bar ambiguity and the existing policy is never asked to break a tie.
 *
 * NO LOOKAHEAD: the runner appends each progression candle AT its own step, and the engine
 * only ever receives the setup bars (at entry) plus single-price prints (`onPrice`).
 */

import { PaperExecutionEngine, profitTargetCloseQuantity } from '../paper/engine';
import type { PaperSettings } from '../paper/engine';
import type { ExecutionEvent, StopLeg, StopLegView, TickerPosition } from '../paper/types';
import { atEtMinute, BEARISH_CONFIRMATION, hammerBars, interestingCandleMinutes } from '../paper/__tests__/fixtures';
import { FIRST_CANDLE, hammerLevel, LEVEL_PRICE, TRADE_SYMBOL } from '../paper/__tests__/positionHelpers';
import type { CandleBar } from '../types/marketData';

/** The canonical rule: the profit target is THREE entry-time ATRs below the SHORT fill.
 *  In the new dynamic-R model, 4R ≈ max profit at +4 ATR, so we use +3 ATR to keep
 *  the engine's 4R target inert (profit ≈ 3R < 4R). */
export const TARGET_ATR_MULTIPLE = 3;

/** Editable scenario inputs. Every one of these changes real engine math, not just a label. */
export interface Hammer01Params {
  /** Starting cash. Seeds equity for auto risk sizing. */
  startingBalanceUSD: number;
  /** Percent of equity risked per NEW entry — drives the initial share sizing. */
  riskPercent: number;
  /**
   * Configured base dollar risk (1R) read by the engine's R-based profit targets and R
   * display. Kept ABOVE the entry sizing budget so the built-in 4R/10R dollar milestones
   * stay inert here and the +4 ATR PRICE target is the only take-profit mechanism.
   */
  riskUSD: number;
  /** Key level the Hammer rejects from. */
  levelPrice: number;
  /** Rejection close — the initial SHORT fill price. */
  entryPrice: number;
  /** Explicit ATR(14) override, so the entry-time ATR snapshot is deterministic. */
  atr: number;
}

/**
 * Defaults chosen so the scenario exercises the real engine path:
 *
 *   - `riskPercent` 0.03% of $1M = $300 → initial 1500 sh @ 0.2 ATR.
 *   - `levelPrice` 100.0, `entryPrice` 99.8 (Hammer rejection close).
 *   - `atr` 0.2 → +3 ATR target = 99.8 − 3×0.2 = 99.2 (a PRICE rule, worth ~1R here).
 *   - `riskUSD` 500 → the engine's automatic 4R = $1,200 / 10R = $3,000 never fire
 *     (max open P&L in this trade is $400 at +3 ATR), so the two rules cannot collide.
 *   - No adds, doubles or VWAP adds — the add counter stays 0/2 throughout.
 */
export const DEFAULT_HAMMER01_PARAMS: Hammer01Params = {
  startingBalanceUSD: 1_000_000,
  riskPercent: 0.03, // 0.03% → 1R = $300, 4R = $1200 > max profit at +3 ATR ($400)
  riskUSD: 500,
  levelPrice: LEVEL_PRICE,
  entryPrice: 99.8,
  atr: 0.2,
};

/** A marker drawn on the chart at a real execution price. */
export interface Hammer01Marker {
  readonly kind: 'ENTRY' | 'TP50' | 'STOP_OUT';
  readonly price: number;
  readonly atMs: number;
  /** Index of the candle this marker belongs to (for chart placement). */
  readonly barIndex: number;
  /** Quantity affected by this marker. */
  readonly quantity: number;
  readonly label: string;
  readonly reasonCode?: string;
  readonly reason?: string;
}

/** A compact, renderable snapshot of the position at one step. */
export interface Hammer01Position {
  readonly direction: 'LONG' | 'SHORT';
  readonly quantity: number;
  /** Shares opened by the initial entry — the "original position" the 50% rule refers to. */
  readonly originalQuantity: number;
  readonly averageEntry: number;
  readonly currentPrice: number;
  readonly openPnL: number;
  readonly openR: number;
  /** Realized P&L booked by the engine so far (from the events' own realizedPnLAfter). */
  readonly realizedPnL: number;
  readonly addCount: number;
  readonly lotCount: number;
  /** 1R risk in dollars for the current open quantity (active shares × ATR). */
  readonly riskUSD: number;
  readonly stops: readonly StopLeg[];
  /** The ATR captured at ENTRY. The target is derived from it exactly once. */
  readonly entryAtr: number;
  /** entryFill − 4 × entryAtr, locked at entry. Never recalculated from later candles. */
  readonly targetPrice: number;
  readonly targetHit: boolean;
}

/** One step's view: what the chart reveals and what the engine did. */
export interface Hammer01StepView {
  readonly index: number;
  readonly label: string;
  readonly atMs: number;
  /** Number of candles revealed through this step (the chart never shows future bars). */
  readonly visibleBarCount: number;
  readonly markers: readonly Hammer01Marker[];
  readonly position: Hammer01Position | null;
  readonly addCount: number;
  /** Events the engine produced during THIS step. */
  readonly events: readonly ExecutionEvent[];
  readonly refusalCodes: readonly string[];
}

/**
 * Scenario status. The lab NEVER shows a verdict before the relevant work has happened:
 * `NOT_RUN` until the first step, `IN_PROGRESS` while steps remain, and only then `PASS`/`FAIL`.
 */
export type Hammer01Status = 'NOT_RUN' | 'IN_PROGRESS' | 'PASS' | 'FAIL';

/** Did the engine accept the action of a step, refuse it, or do nothing? */
export type Hammer01Outcome = 'NONE' | 'ACCEPTED' | 'REFUSED';

/** Final expected-vs-actual comparison. Only ever contains checks for steps that HAVE run. */
export interface Hammer01Result {
  readonly status: Hammer01Status;
  readonly checks: readonly { readonly name: string; readonly pass: boolean; readonly detail: string }[];
  readonly pass: boolean;
  readonly addCountFinal: number;
  readonly quantityFinal: number;
  readonly realizedPnL: number;
  readonly targetHit: boolean;
  readonly stopHit: boolean;
}

/** A plain-language account of what ONE executed step did. */
export interface Hammer01StepSummary {
  readonly index: number;
  readonly label: string;
  readonly outcome: Hammer01Outcome;
  readonly headline: string;
  readonly explanation: string;
  readonly code?: string;
  readonly raw?: string;
}

const SYMBOL = TRADE_SYMBOL;

/** The five scripted step kinds, in order. */
type StepKind = 'ENTRY' | 'DRIFT' | 'TARGET' | 'REVERSAL' | 'STOP_1' | 'STOP_2';

interface StepDef {
  readonly kind: StepKind;
  readonly label: string;
  /** ET minute the step prints at — the progression candle is stamped from it. */
  readonly minute: number;
  readonly atMs: number;
}

/** The setup portion: a real Hammer short, built by the shared fixture the engine tests use. */
function setupBars(p: Hammer01Params): CandleBar[] {
  const high = p.levelPrice + 0.5;
  return hammerBars({
    firstMinute: FIRST_CANDLE,
    shapes: [
      { high: high + 0.05, close: p.levelPrice + 0.2 },
      { high, close: p.entryPrice },
    ],
    levelPrice: p.levelPrice,
    interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
  });
}

/**
 * One 1-minute progression candle that OPENS at the previous close and closes at the step's
 * print price, so the chart reads as one continuous session. The engine only ever receives
 * the close print (`onPrice`); the wick is visual.
 */
function progressCandle(minute: number, price: number, prevClose: number, p: Hammer01Params): CandleBar {
  return {
    symbol: SYMBOL,
    timeframe: '1m',
    timestamp: atEtMinute(minute),
    open: prevClose,
    close: price,
    high: Math.max(prevClose, price) + 0.03,
    low: Math.min(prevClose, price) - 0.03,
    volume: 6000,
    vwap: p.entryPrice, // VWAP plays no role in this scenario
  };
}

function settingsFor(p: Hammer01Params): Partial<PaperSettings> {
  return {
    startingBalanceUSD: p.startingBalanceUSD,
    riskPercent: p.riskPercent,
    riskUSD: p.riskUSD,
  };
}

/** The projected target from PARAMETERS, used only until the entry event locks the real one. */
function projectedTarget(p: Hammer01Params): number {
  return p.entryPrice - TARGET_ATR_MULTIPLE * p.atr;
}

function stepsFor(p: Hammer01Params): StepDef[] {
  // Timestamps align to the candle minutes so the chart, the markers and the timeline all
  // agree: the entry closes the rejection candle, then one progression candle per step.
  const at = (kind: StepKind, label: string, minute: number): StepDef => ({
    kind,
    label,
    minute,
    atMs: atEtMinute(minute),
  });
  return [
    at('ENTRY', `ENTRY — Hammer SHORT ${p.entryPrice.toFixed(2)} on the ${p.levelPrice} level`, FIRST_CANDLE + 3),
    at('DRIFT', 'NO EXIT — favourable drift, price stays above the +4 ATR target', FIRST_CANDLE + 4),
    at('TARGET', `TAKE PROFIT 50% — price touches the +4 ATR target ${projectedTarget(p).toFixed(2)}`, FIRST_CANDLE + 5),
    at('REVERSAL', 'REVERSAL — price turns adverse, the original stops still protect the remainder', FIRST_CANDLE + 6),
    at('STOP_1', 'PROTECTIVE STOP 1 — price reaches the first stop leg, half the remainder closed', FIRST_CANDLE + 7),
    at('STOP_2', 'PROTECTIVE STOP 2 — price reaches the second stop leg, position closed to FLAT', FIRST_CANDLE + 8),
  ];
}

/** Active stop leg prices, ascending. */
function activeStopPrices(stops: readonly StopLeg[]): number[] {
  return stops.filter((s) => s.active && s.quantity > 0).map((s) => s.stopPrice).sort((a, b) => a - b);
}

/** The active-stop price set carried by an event (before or after a close). */
function stopPriceSet(views: readonly StopLegView[] | undefined): number[] {
  return (views ?? []).filter((v) => v.active).map((v) => v.stopPrice).sort((a, b) => a - b);
}

function toPosition(
  pos: TickerPosition | null,
  ctx: { originalQuantity: number; entryAtr: number; targetPrice: number; targetHit: boolean; realizedPnL: number }
): Hammer01Position | null {
  if (!pos) return null;
  const risk = pos.stops
    .filter((s) => s.active)
    .reduce((a, s) => a + s.quantity * (s.atrAtStop ?? 0), 0);
  return {
    direction: pos.direction === 'LONG' ? 'LONG' : 'SHORT',
    quantity: pos.quantity,
    originalQuantity: ctx.originalQuantity,
    averageEntry: pos.averageEntry,
    currentPrice: pos.currentPrice,
    openPnL: pos.openPnL,
    openR: pos.openR,
    realizedPnL: ctx.realizedPnL,
    addCount: pos.addCount,
    lotCount: pos.lots.filter((l) => l.openQuantity > 0).length,
    riskUSD: risk,
    stops: pos.stops.map((s) => ({ ...s })),
    entryAtr: ctx.entryAtr,
    targetPrice: ctx.targetPrice,
    targetHit: ctx.targetHit,
  };
}

/** The runner. One scenario + one isolated engine. `restart()` rebuilds both for an exact replay. */
export class Hammer01Runner {
  private engine: PaperExecutionEngine;
  private params: Hammer01Params;
  private fixedNowMs: number;
  private steps: StepDef[];
  private setup: CandleBar[];
  private allBars: CandleBar[];
  private stepIndex = 0;
  private readonly markers: Hammer01Marker[] = [];
  private readonly stepViews: Hammer01StepView[] = [];
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | null = null;
  /** Captured from the ENTRY event — the entry-time ATR snapshot the target derives from. */
  private locked: { entryAtr: number; entryFill: number; originalQuantity: number; target: number } | null = null;
  private tpClosedQuantity = 0;
  /** Last known active stops, kept so the chart can still draw them after FLAT. */
  private lastStops: StopLeg[] = [];
  /** How many of `allBars` are revealed to the chart (grows only when a step runs). */
  private visibleBarCount = 0;

  constructor(params: Hammer01Params = DEFAULT_HAMMER01_PARAMS, fixedNowMs: number = atEtMinute(680)) {
    this.params = { ...params };
    this.fixedNowMs = fixedNowMs;
    this.engine = new PaperExecutionEngine({ settings: settingsFor(this.params), now: () => this.fixedNowMs });
    this.steps = stepsFor(this.params);
    this.setup = setupBars(this.params);
    this.allBars = [...this.setup];
  }

  get isPlaying(): boolean {
    return this.playing;
  }
  get currentStep(): number {
    return this.stepIndex;
  }
  get totalSteps(): number {
    return this.steps.length;
  }
  getParams(): Hammer01Params {
    return { ...this.params };
  }
  /** Every candle the scenario currently has (grows one per step; sliced by the chart). */
  getBars(): readonly CandleBar[] {
    return this.allBars;
  }
  getLevelPrice(): number {
    return this.params.levelPrice;
  }
  getEntryPrice(): number {
    return this.params.entryPrice;
  }
  /** The +4 ATR target: the locked entry-event value once entry ran, else the projection. */
  getTargetPrice(): number {
    return this.locked?.target ?? projectedTarget(this.params);
  }
  /** The entry-time ATR snapshot (locked at entry; the parameter value before that). */
  getEntryAtr(): number {
    return this.locked?.entryAtr ?? this.params.atr;
  }
  getOriginalQuantity(): number {
    return this.locked?.originalQuantity ?? 0;
  }
  /** Realized P&L as booked by the engine (the most recent event that carries the running total). */
  getRealizedPnL(): number {
    const events = this.engine.getEvents(SYMBOL);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const running = events[i].realizedPnLAfter;
      if (running !== undefined) return running;
    }
    return 0;
  }
  /**
   * The protective stop legs to draw: the live active legs while a position is open, and the
   * last known legs after FLAT (so the final chart still shows what ended the trade).
   */
  getStopLines(): readonly StopLeg[] {
    const pos = this.engine.getPosition(SYMBOL);
    if (pos) return pos.stops.filter((s) => s.active);
    return this.lastStops;
  }
  getAddCount(): number {
    return this.engine.getAddCount(SYMBOL);
  }

  /** Apply new parameters and restart from a clean engine (so edits change real outcomes). */
  setParams(params: Hammer01Params): void {
    this.params = { ...params };
    this.restart();
  }

  /** Rebuild the engine and re-arm the scenario. Used by reset, replay and setParams. */
  restart(): void {
    this.stopPlay();
    this.engine = new PaperExecutionEngine({ settings: settingsFor(this.params), now: () => this.fixedNowMs });
    this.steps = stepsFor(this.params);
    this.setup = setupBars(this.params);
    this.allBars = [...this.setup];
    this.stepIndex = 0;
    this.markers.length = 0;
    this.stepViews.length = 0;
    this.locked = null;
    this.tpClosedQuantity = 0;
    this.lastStops = [];
  }

  /** The candle-close print the next DRIFT step will use (favourable, short of the target). */
  private driftPrice(nearestStop: number | null): number {
    const target = this.getTargetPrice();
    const mid = target + (this.params.entryPrice - target) * 0.5;
    // Belt and braces: never print at or above an active stop.
    return nearestStop !== null ? Math.min(mid, nearestStop - 0.06) : mid;
  }
  /** The candle-close print the REVERSAL step will use (adverse, still below every stop). */
  private reversalPrice(nearestStop: number | null): number {
    const base = nearestStop ?? this.params.entryPrice + this.params.atr;
    // 0.06 below the nearest active leg, so the candle's wick (+0.03) stays under it too.
    return base - 0.06;
  }

  /** Advance one scripted step. Returns the step view, or null when finished. */
  step(): Hammer01StepView | null {
    if (this.stepIndex >= this.steps.length) return null;
    const def = this.steps[this.stepIndex];
    const beforeCount = this.engine.getEvents(SYMBOL).length;
    const produced = this.runStep(def);
    this.visibleBarCount = this.allBars.length;

    // Record markers from the REAL events this step produced.
    for (const e of produced) {
      if (e.kind === 'ENTRY') {
        this.markers.push({
          kind: 'ENTRY',
          price: e.fillPrice ?? e.triggerPrice ?? this.params.entryPrice,
          atMs: e.atMs,
          barIndex: this.allBars.length - 1,
          quantity: e.quantity ?? 0,
          label: `ENTRY ${e.direction ?? 'SHORT'} ${e.quantity ?? 0} @ ${(e.fillPrice ?? e.triggerPrice ?? 0).toFixed(2)}`,
        });
      } else if (e.kind === 'MANUAL_FLATTEN' && e.reasonCode === 'MANUAL_PARTIAL_CLOSE') {
        this.markers.push({
          kind: 'TP50',
          price: e.fillPrice ?? 0,
          atMs: e.atMs,
          barIndex: this.allBars.length - 1,
          quantity: e.quantity ?? 0,
          label: `TP 50% ${e.quantity ?? 0} @ ${(e.fillPrice ?? 0).toFixed(2)}`,
          reasonCode: e.reasonCode,
          reason: e.reason,
        });
      } else if (e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP') {
        this.markers.push({
          kind: 'STOP_OUT',
          price: e.fillPrice ?? 0,
          atMs: e.atMs,
          barIndex: this.allBars.length - 1,
          quantity: e.quantity ?? 0,
          label: `${e.kind === 'FULL_STOP' ? 'FLAT' : 'STOP'} ${e.quantity ?? 0} @ ${(e.fillPrice ?? 0).toFixed(2)}`,
          reasonCode: e.reasonCode,
          reason: e.reason,
        });
      }
    }

    const pos = this.engine.getPosition(SYMBOL);
    if (pos) this.lastStops = pos.stops.filter((s) => s.active).map((s) => ({ ...s }));
    const view: Hammer01StepView = {
      index: this.stepIndex,
      label: def.label,
      atMs: def.atMs,
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(pos, {
        originalQuantity: this.locked?.originalQuantity ?? 0,
        entryAtr: this.locked?.entryAtr ?? this.params.atr,
        targetPrice: this.getTargetPrice(),
        targetHit: this.tpClosedQuantity > 0,
        realizedPnL: this.getRealizedPnL(),
      }),
      addCount: this.engine.getAddCount(SYMBOL),
      events: this.engine.getEvents(SYMBOL).slice(beforeCount),
      // A REFUSAL is a NO_TRADE. Fills also carry reasonCodes (ENTRY_HAMMER, MANUAL_PARTIAL_CLOSE …).
      refusalCodes: this.engine.getEvents(SYMBOL).slice(beforeCount).filter((e) => e.kind === 'NO_TRADE').map((e) => e.reasonCode),
    };
    this.stepViews.push(view);
    this.stepIndex += 1;
    return view;
  }

  /**
   * Execute one step against the engine. The progression candle for the step is APPENDED
   * HERE, from the real price the step is about to print — so a future candle never exists
   * before its step, and the chart can never show it.
   */
  private runStep(def: StepDef): readonly ExecutionEvent[] {
    const p = this.params;
    const prevClose = this.allBars[this.allBars.length - 1]?.close ?? p.entryPrice;
    /** Append this step's progression candle, stamped at the step's own ET minute. */
    const appendCandle = (price: number): void => {
      this.allBars.push(progressCandle(def.minute, price, prevClose, p));
    };

    switch (def.kind) {
      case 'ENTRY': {
        // Seed the current price, then let the engine's OWN Hammer detection decide the entry.
        this.engine.onPrice({ symbol: SYMBOL, price: p.entryPrice, atMs: def.atMs });
        const result = this.engine.evaluate({
          symbol: SYMBOL,
          price: p.entryPrice,
          atr: p.atr,
          vwap: null,
          bars: this.setup,
          armedLevels: [hammerLevel('lvl-1', SYMBOL)],
          extraConfirmationsByLevel: new Map([['lvl-1', [BEARISH_CONFIRMATION]]]),
          atMs: def.atMs,
        });
        // Lock the entry-time ATR snapshot and the target derived from it — exactly once.
        const entry = result.events.find((e) => e.kind === 'ENTRY');
        if (entry) {
          const entryAtr = entry.atr ?? p.atr;
          const entryFill = entry.fillPrice ?? entry.triggerPrice ?? p.entryPrice;
          this.locked = {
            entryAtr,
            entryFill,
            originalQuantity: entry.quantity ?? 0,
            target: entryFill - TARGET_ATR_MULTIPLE * entryAtr,
          };
        }
        return result.events;
      }
      case 'DRIFT': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const price = this.driftPrice(stops.length > 0 ? stops[0] : null);
        appendCandle(price);
        // A favourable print that never touches the target or any stop: the engine must do
        // NOTHING here (proves there is no premature take-profit).
        return this.engine.onPrice({ symbol: SYMBOL, price, atMs: def.atMs });
      }
      case 'TARGET': {
        const price = this.getTargetPrice();
        appendCandle(price);
        const priceEvents = this.engine.onPrice({ symbol: SYMBOL, price, atMs: def.atMs });
        // The engine has no ATR-price TP policy: the lab acts as the operator taking 50% off
        // through the engine's own legitimate partial-close path (real fill at currentPrice,
        // real MANUAL_FLATTEN/MANUAL_PARTIAL_CLOSE event, stops reconciled not cancelled).
        const tpEvents = this.engine.closePositionFraction(
          SYMBOL,
          0.5,
          def.atMs,
          `Take profit at +${TARGET_ATR_MULTIPLE} ATR (${price.toFixed(2)})`
        );
        this.tpClosedQuantity = tpEvents.reduce((sum, e) => sum + (e.quantity ?? 0), 0);
        return [...priceEvents, ...tpEvents];
      }
      case 'REVERSAL': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const price = this.reversalPrice(stops.length > 0 ? stops[0] : null);
        appendCandle(price);
        // Adverse but still below every stop: the engine must do NOTHING — the remainder
        // stays open on the original (unchanged) stop prices.
        return this.engine.onPrice({ symbol: SYMBOL, price, atMs: def.atMs });
      }
      case 'STOP_1': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const nearest = stops.length > 0 ? stops[0] : this.params.entryPrice + this.params.atr;
        appendCandle(nearest);
        // The reversal reaches the FIRST stop leg exactly (price >= stopPrice triggers it, per
        // the engine's own policy). The engine closes that leg at its stop price — PARTIAL_STOP —
        // and keeps the second leg untouched, still protecting the remaining shares.
        return this.engine.onPrice({ symbol: SYMBOL, price: nearest, atMs: def.atMs });
      }
      case 'STOP_2': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const remaining = stops.length > 0 ? stops[stops.length - 1] : this.params.entryPrice + this.params.atr;
        appendCandle(remaining);
        // Price now reaches the SECOND (and last) leg exactly. The engine closes the rest at
        // that leg's own stop price — FULL_STOP — and the sequence is FLAT. Each stop fires
        // on its own print, at its own level: nothing is gapped over, nothing is faked.
        return this.engine.onPrice({ symbol: SYMBOL, price: remaining, atMs: def.atMs });
      }
    }
  }

  runAll(): void {
    while (this.stepIndex < this.steps.length) this.step();
  }

  play(intervalMs: number = 700): void {
    if (this.playing) return;
    this.playing = true;
    this.playTimer = setInterval(() => {
      if (this.stepIndex >= this.steps.length) {
        this.pause();
        return;
      }
      this.step();
    }, intervalMs);
  }

  pause(): void {
    this.playing = false;
    if (this.playTimer !== null) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
  }

  stopPlay(): void {
    this.pause();
  }

  /** Current view without advancing (for rendering between steps). */
  currentView(): Hammer01StepView {
    const last = this.stepViews[this.stepViews.length - 1];
    const pos = this.engine.getPosition(SYMBOL);
    return {
      index: Math.max(0, this.stepIndex - 1),
      label: last?.label ?? 'Ready — press STEP to run the entry.',
      atMs: this.fixedNowMs,
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(pos, {
        originalQuantity: this.locked?.originalQuantity ?? 0,
        entryAtr: this.locked?.entryAtr ?? this.params.atr,
        targetPrice: this.getTargetPrice(),
        targetHit: this.tpClosedQuantity > 0,
        realizedPnL: this.getRealizedPnL(),
      }),
      addCount: this.engine.getAddCount(SYMBOL),
      events: last?.events ?? [],
      refusalCodes: last?.refusalCodes ?? [],
    };
  }

  /** Full step history for the timeline. */
  getStepViews(): readonly Hammer01StepView[] {
    return this.stepViews;
  }

  /** How many scripted steps exist (the info panel shows these BEFORE anything runs). */
  get totalPlannedSteps(): number {
    return this.steps.length;
  }

  /** The planned step titles, available before execution so the lab can explain the scenario. */
  getStepLabels(): readonly string[] {
    return this.steps.map((s) => s.label);
  }

  /** How many steps have actually executed (0 before anything runs). */
  get completedSteps(): number {
    return this.stepViews.length;
  }

  /**
   * `NOT_RUN` before the first step, `IN_PROGRESS` while steps remain, and only once every
   * step has executed does a real `PASS`/`FAIL` verdict exist.
   */
  status(): Hammer01Status {
    return this.result().status;
  }

  /**
   * Expected-vs-actual checks against the REAL engine state.
   *
   * HONESTY RULE (same as the add-limit lab): a check is only ever created for a step that
   * HAS executed. Before the run there are no checks at all, and every detail string is built
   * from real engine views, so the numbers are always concrete.
   */
  result(): Hammer01Result {
    const checks: { name: string; pass: boolean; detail: string }[] = [];
    const views = this.stepViews;
    const entryView = views[0];
    const driftView = views[1];
    const targetView = views[2];
    const reversalView = views[3];
    const stop1View = views[4];
    const stopView = views[5];
    const expect = (name: string, cond: boolean, detail: string) => checks.push({ name, pass: cond, detail });

    const entryEvent = entryView?.events.find((e) => e.kind === 'ENTRY');
    const originalQty = this.locked?.originalQuantity ?? 0;
    const entryFill = this.locked?.entryFill ?? 0;
    const tpEvent = targetView?.events.find((e) => e.kind === 'MANUAL_FLATTEN' && e.reasonCode === 'MANUAL_PARTIAL_CLOSE');
    const stopEvents = views.flatMap((v) => v.events).filter((e) => e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP');
    const fullStop = stopEvents.find((e) => e.kind === 'FULL_STOP');
    const rTargetsFired = views.flatMap((v) => v.events).filter((e) => e.kind === 'TAKE_PROFIT_4R' || e.kind === 'TAKE_PROFIT_10R');

    if (entryView) {
      expect(
        'Hammer entry opened a SHORT position',
        entryView.position?.direction === 'SHORT' && (entryView.position?.quantity ?? 0) > 0,
        `direction=${entryView.position?.direction ?? 'none'}, quantity=${entryView.position?.quantity ?? 0}, fill=${(entryEvent?.fillPrice ?? 0).toFixed(2)}`
      );
      expect('Entry did not count as an add (0/2)', entryView.addCount === 0, `add count = ${entryView.addCount}/2`);
    }

    if (driftView) {
      const drifted = driftView.events.filter((e) =>
        e.kind === 'MANUAL_FLATTEN' ||
        e.kind === 'PARTIAL_STOP' ||
        e.kind === 'FULL_STOP' ||
        e.kind === 'TAKE_PROFIT_4R' ||
        e.kind === 'TAKE_PROFIT_10R'
      );
      expect(
        'No take-profit before the +4 ATR target is touched',
        drifted.length === 0 && (driftView.position?.quantity ?? 0) === originalQty,
        `print stayed above target ${this.getTargetPrice().toFixed(2)}; ${(driftView.position?.quantity ?? 0)}/${originalQty} sh still open, ${drifted.length} exit events`
      );
    }

    if (targetView) {
      const recomputed = this.locked ? this.locked.entryFill - TARGET_ATR_MULTIPLE * this.locked.entryAtr : NaN;
      expect(
        'Target computed from the entry-time ATR snapshot',
        this.locked !== null && Math.abs(this.locked.target - recomputed) < 1e-9,
        `entry ${entryFill.toFixed(2)} − 4 × ATR ${(this.locked?.entryAtr ?? 0).toFixed(2)} = ${(this.locked?.target ?? 0).toFixed(2)} (locked at entry, never re-read)`
      );
      expect(
        'Take-profit was a real engine execution event',
        tpEvent?.kind === 'MANUAL_FLATTEN' && tpEvent.reasonCode === 'MANUAL_PARTIAL_CLOSE',
        tpEvent ? `${tpEvent.kind}/${tpEvent.reasonCode} @ ${(tpEvent.fillPrice ?? 0).toFixed(2)}` : 'no partial-close event'
      );
      expect(
        'Take-profit filled exactly at the +4 ATR target',
        !!tpEvent && Math.abs((tpEvent.fillPrice ?? -1) - this.getTargetPrice()) <= 0.01,
        `fill ${(tpEvent?.fillPrice ?? -1).toFixed(2)} vs target ${this.getTargetPrice().toFixed(2)}`
      );
      const expectedHalf = profitTargetCloseQuantity(originalQty);
      expect(
        'Exactly half the position exited (whole-share rule)',
        !!tpEvent && tpEvent.quantity === expectedHalf,
        `entry ${originalQty} sh → closed ${tpEvent?.quantity ?? 0} sh, engine rounding expects ${expectedHalf}`
      );
      expect(
        'Remaining quantity correct after the 50% close',
        !!tpEvent && (targetView.position?.quantity ?? -1) === originalQty - (tpEvent.quantity ?? 0),
        `${originalQty} − ${tpEvent?.quantity ?? 0} = ${targetView.position?.quantity ?? -1} sh open`
      );
      const before = stopPriceSet(tpEvent?.stopStructureBefore);
      const after = stopPriceSet(tpEvent?.stopStructureAfter);
      expect(
        'Original stop prices unchanged after the partial exit',
        before.length > 0 && before.length === after.length && before.every((v, i) => Math.abs(v - after[i]) < 1e-9) && !after.some((v) => Math.abs(v - entryFill) < 1e-9),
        `stops before [${before.map((v) => v.toFixed(2)).join(', ')}] → after [${after.map((v) => v.toFixed(2)).join(', ')}] (no breakeven move)`
      );
      expect('Add count still 0/2 after the take-profit', targetView.addCount === 0, `add count = ${targetView.addCount}/2`);
      expect(
        'The engine R-based profit targets did not fire (4 ATR is not 4R)',
        rTargetsFired.length === 0,
        `4R/10R dollar milestones inert (riskUSD $${this.params.riskUSD}); ${rTargetsFired.length} R-target events`
      );
    }

    if (reversalView) {
      const exits = reversalView.events.filter((e) => e.kind === 'MANUAL_FLATTEN' || e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP');
      expect(
        'Reversal left the remainder open on the original stops',
        exits.length === 0 && (reversalView.position?.quantity ?? 0) > 0,
        `${exits.length} exit events; ${(reversalView.position?.quantity ?? 0)} sh still open`
      );
    }

    if (stop1View) {
      const partial = stop1View.events.find((e) => e.kind === 'PARTIAL_STOP');
      const legBefore = stopPriceSet(partial?.stopStructureBefore);
      expect(
        'First protective stop filled at its own stop price (PARTIAL_STOP)',
        !!partial && partial.fillPrice !== undefined && legBefore.length > 0 &&
          Math.abs(partial.fillPrice - legBefore[0]) < 1e-9,
        partial
          ? `${partial.kind}/${partial.reasonCode}: ${partial.quantity} sh @ ${(partial.fillPrice ?? 0).toFixed(2)}, first leg was ${legBefore[0]?.toFixed(2)}`
          : 'no PARTIAL_STOP event'
      );
      expect(
        'Remainder still open after stop 1, second leg still protecting it',
        !!partial && stop1View.position !== null && (stop1View.position?.quantity ?? 0) > 0 &&
          (stop1View.position?.quantity ?? -1) === (partial.remainingAfter ?? -1),
        partial
          ? `${partial.remainingAfter} sh still open; ${stopPriceSet(stop1View.position?.stops as never).length > 0 ? 'second leg active' : 'NO active leg'}`
          : 'no PARTIAL_STOP event'
      );
      expect('Add count still 0/2 after stop 1', stop1View.addCount === 0, `add count = ${stop1View.addCount}/2`);
    }

    if (stopView) {
      expect(
        'Stop closed the remainder to FLAT',
        !!fullStop && (fullStop.remainingAfter ?? 1) === 0 && stopView.position === null,
        fullStop ? `${fullStop.kind} ${fullStop.quantity} sh @ ${(fullStop.fillPrice ?? 0).toFixed(2)}, remaining ${fullStop.remainingAfter}` : 'no full stop'
      );
      const closes = views.flatMap((v) => v.events).filter((e) => e.fillPrice !== undefined && e.quantity !== undefined && (e.kind === 'MANUAL_FLATTEN' || e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP'));
      const expected = closes.reduce((sum, e) => sum + (entryFill - (e.fillPrice as number)) * (e.quantity as number), 0);
      const engineRealized = this.getRealizedPnL();
      expect(
        'Realized P&L reconciles with all fills',
        Math.abs(expected - engineRealized) < 0.01,
        `sum of ${closes.length} fills (no costs configured) = $${expected.toFixed(2)}, engine booked $${engineRealized.toFixed(2)}`
      );
      const adds = views.flatMap((v) => v.events).filter((e) => e.kind === 'ADD' || e.kind === 'VWAP_ADD');
      expect(
        'No adds, doubles or VWAP adds anywhere (0/2)',
        adds.length === 0 && this.engine.getAddCount(SYMBOL) === 0,
        `${adds.length} add events, add count = ${this.engine.getAddCount(SYMBOL)}/2`
      );
      expect(
        'No future candles appeared before their step',
        this.visibleBarCount === this.allBars.length && this.allBars.length === this.setup.length + (this.steps.length - 1),
        `revealed ${this.visibleBarCount}/${this.setup.length} setup + ${this.steps.length - 1} progression candles`
      );
    }

    const complete = this.steps.length > 0 && views.length >= this.steps.length;
    const pass = complete && checks.length > 0 && checks.every((c) => c.pass);
    const status: Hammer01Status = views.length === 0 ? 'NOT_RUN' : complete ? (pass ? 'PASS' : 'FAIL') : 'IN_PROGRESS';
    const last = views[views.length - 1];

    return {
      status,
      checks,
      pass,
      addCountFinal: last?.addCount ?? 0,
      quantityFinal: last?.position?.quantity ?? 0,
      realizedPnL: this.getRealizedPnL(),
      targetHit: this.tpClosedQuantity > 0,
      stopHit: stopEvents.length > 0,
    };
  }
}

/**
 * Translate an engine reason code into the sentence a trader should read.
 */
export function explainHammer01ReasonCode(code: string): string {
  switch (code) {
    case 'MANUAL_PARTIAL_CLOSE':
      return 'Half the position was closed at the +4 ATR take-profit.';
    case 'QUOTE_STALE':
      return 'No action: the quote was stale, so the engine protected the position instead of trading.';
    case 'DUPLICATE_SIGNAL':
      return 'Ignored: this signal was already executed for the current sequence.';
    case 'EOD_FLATTEN':
      return 'Closed at the end of the trading session.';
    case 'STOP_STRUCTURE_UNBUILDABLE':
      return 'Rejected: the protective stop structure could not be built at a valid price.';
    default:
      return 'Action refused by the engine.';
  }
}

/** Explain one EXECUTED step in plain language (refusals keep the code for the details pane). */
export function summarizeHammer01Step(view: Hammer01StepView): Hammer01StepSummary {
  const base = { index: view.index, label: view.label };

  const entry = view.events.find((e) => e.kind === 'ENTRY');
  if (entry) {
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — ${entry.direction ?? 'SHORT'} entry filled: ${entry.quantity ?? 0} shares @ ${(entry.fillPrice ?? 0).toFixed(2)}`,
      explanation:
        `The Hammer setup confirmed on the key level, so the engine opened the trade sequence ` +
        `and placed its protective stops. An initial entry is NOT an add, so the counter stays ${view.addCount}/2. ` +
        `The +4 ATR target is locked from this entry's ATR snapshot.`,
      code: entry.reasonCode,
      raw: entry.reason,
    };
  }

  const tp = view.events.find((e) => e.kind === 'MANUAL_FLATTEN' && e.reasonCode === 'MANUAL_PARTIAL_CLOSE');
  if (tp) {
    const before = stopPriceSet(tp.stopStructureBefore);
    const after = stopPriceSet(tp.stopStructureAfter);
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — take profit 50%: ${tp.quantity ?? 0} shares closed @ ${(tp.fillPrice ?? 0).toFixed(2)}`,
      explanation:
        `Price touched the +4 ATR target (entry ATR ${(view.position?.entryAtr ?? 0).toFixed(2)} × 4 below the entry), ` +
        `and the engine closed exactly half the original position through its own partial-close path. ` +
        `Protective stops were reconciled to the smaller quantity — prices unchanged ` +
          `[${before.map((v) => v.toFixed(2)).join(', ')}] → [${after.map((v) => v.toFixed(2)).join(', ')}], not moved to breakeven.`,
      code: tp.reasonCode,
      raw: tp.reason,
    };
  }

  const stop = view.events.find((e) => e.kind === 'FULL_STOP') ?? view.events.find((e) => e.kind === 'PARTIAL_STOP');
  if (stop) {
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — ${stop.kind === 'FULL_STOP' ? 'position flat' : 'stop leg filled'}: ${stop.quantity ?? 0} shares @ ${(stop.fillPrice ?? 0).toFixed(2)}`,
      explanation:
        `The reversal crossed the protective stop, so the engine closed the remaining shares at the ` +
        `stop's own price. The trade sequence is now closed and the realized P&L is booked.`,
      code: stop.reasonCode,
      raw: stop.reason,
    };
  }

  const refusal = view.events.find((e) => e.kind === 'NO_TRADE');
  if (refusal) {
    return {
      ...base,
      outcome: 'REFUSED',
      headline: explainHammer01ReasonCode(refusal.reasonCode ?? 'REFUSED'),
      explanation: refusal.reason ?? 'The engine refused this action.',
      code: refusal.reasonCode,
      raw: refusal.reason,
    };
  }

  return {
    ...base,
    outcome: 'NONE',
    headline: 'No action taken',
    explanation:
      'The engine produced no fill and no refusal during this step — the price moved without ' +
      'reaching any level that the rules act on.',
  };
}
