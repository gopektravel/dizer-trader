/**
 * Paper Party — VISUAL "HAMMER 02: SHORT → NO TAKE PROFIT → PROTECTIVE STOPS → FLAT"
 * SCENARIO (SIMULATION). The losing counterpart to Hammer 01: a valid Hammer short that
 * never reaches its +4 ATR target, reverses, and is closed by the engine's OWN two protective
 * stop legs — leaving a realized loss and a flat book.
 *
 * A framework-agnostic runner (no React) that drives the REAL `PaperExecutionEngine` through
 * one Hammer short and both protective stops, producing everything a visual lab needs: candles
 * that reveal one per step, real entry/stop markers at the engine's own fill prices, a live
 * position snapshot (original vs current quantity, entry ATR, both stop legs with their
 * allocations, planned risk vs actual initial stop risk, remaining open risk, realized P&L in
 * dollars and R, the add counter always 0/2), and expected-vs-actual PASS/FAIL checks.
 *
 * ISOLATION: a fresh engine per run, an injected clock, no `PaperTradingStore`, no providers,
 * no persisted paper key, no real key levels. Editing parameters rebuilds the engine with
 * those settings — the numbers shown come from real engine calculations, not from labels.
 *
 * ── WHAT DRIVES WHAT (and what is deliberately NOT invented) ─────────────────────────
 *
 *   DETECTION   The engine's own `detectHammer` decides whether the setup is valid. The
 *               runner never opens a position by hand; it only calls `evaluate` with the
 *               setup bars and an armed Hammer level.
 *
 *   SIZING      `riskPercent` of equity sizes the INITIAL entry, exactly as the engine does
 *               (`autoRiskBudgetForEquity` → `sizeEntry`). `riskUSD` is the configured 1R
 *               denominator (and the add budget); it does NOT resize the first entry. This
 *               lab shows both numbers side by side rather than pretending they are one.
 *
 *   STOPS       `buildInitialStops` builds the canonical Hammer structure: half the shares at
 *               `entry + 1 ATR` (HAMMER_ATR) and half at `HOD + 2 ticks` (HAMMER_HOD). Both
 *               legs are kept, in their original order and at their original prices. The
 *               runner NEVER merges them into one stop, never moves them to breakeven and
 *               never closes anything by hand: each print below simply reaches the next leg,
 *               and the engine's `processStops` books the real PARTIAL_STOP / FULL_STOP fill.
 *
 *   EXITS       There is no take-profit step. A profitable print occurs, but it is small
 *               enough that the engine's automatic R-based targets (4R / 10R × `riskUSD`) do
 *               not fire — so a run that does fire one is reported as a FAIL, never hidden.
 *
 * ── GAP-FILL POLICY (preserved, not changed) ─────────────────────────────────────────
 *
 * `processStops` fills a triggered leg at the leg's OWN `stopPrice`, even when the observed
 * print has gapped past it, and states the gap in the event reason. This scenario prints
 * exactly AT each stop, so no gap occurs here; the policy is documented because it is a real
 * limitation of the simulation (no slippage model).
 *
 * ── NO LOOKAHEAD ─────────────────────────────────────────────────────────────────────
 *
 * Progression candles are appended AT their own step, from the price that step is about to
 * print, and the engine only ever receives single-price prints via `onPrice`. A future candle
 * never exists before its step, so the chart cannot show one.
 */

import { PaperExecutionEngine } from '../paper/engine';
import type { PaperSettings } from '../paper/engine';
import type { ExecutionEvent, StopKind, StopLeg, TickerPosition } from '../paper/types';
import { allocateShares, addTicks, rMultiple, roundStopToTick, sizeEntry, HAMMER_STOP_WEIGHTS } from '../paper/sizing';
import { atEtMinute, BEARISH_CONFIRMATION, hammerBars, interestingCandleMinutes } from '../paper/__tests__/fixtures';
import { FIRST_CANDLE, hammerLevel, LEVEL_PRICE, TRADE_SYMBOL } from '../paper/__tests__/positionHelpers';
import type { CandleBar } from '../types/marketData';

/** The canonical rule: the profit target that this scenario deliberately never reaches. */
export const FOUR_ATR_MULTIPLE = 4;

/** How far the favourable drift travels, in entry-time ATRs (well short of +4 ATR). */
export const DRIFT_ATR_FRACTION = 0.5;

/** Editable scenario inputs. Every one of these changes real engine math, not just a label. */
export interface Hammer02Params {
  /** Starting cash. Seeds equity for the auto risk sizing of the initial entry. */
  startingBalanceUSD: number;
  /** Percent of equity risked per NEW entry — drives the initial share sizing. */
  riskPercent: number;
  /**
   * Configured base dollar risk (1R). This is the R DENOMINATOR the engine uses for `openR`
   * and for its 4R/10R dollar targets, and the budget the add path applies. It does NOT size
   * the initial entry (riskPercent does). Kept above the entry budget by default so the
   * engine's automatic 4R/10R targets stay inert and no take-profit is taken.
   */
  riskUSD: number;
  /** Key level the Hammer rejects from. */
  levelPrice: number;
  /** Rejection close — the initial SHORT fill price. Must be BELOW the level to qualify. */
  entryPrice: number;
  /** Explicit ATR(14) override, so the entry-time ATR snapshot is deterministic. */
  atr: number;
}

/**
 * Defaults chosen so the scenario exercises the real engine path and PASSES (NEW MODEL):
 *
 *   - `riskPercent` 0.01% of $1M = $100 → initial 500 sh at ATR 0.20 (engine sizing).
 *   - `levelPrice` 100.0, `entryPrice` 99.8 (Hammer rejection close, below the level).
 *   - `atr` 0.2 → stops are 100.01 (entry + 1 ATR, rounded away) and 100.57 (HOD 100.55 + 2
 *     ticks), 250 shares each. Both are ABOVE the entry, as a short's protection must be.
 *   - Dynamic R = max(10, (1_000_000 + realized) × 0.01%) = $100 initially.
 *     The engine's 4R = $400 never fires: largest open profit is ~$25 (half ATR on 500 sh).
 *   - Result: the two stops book −$52.50 and −$192.50 → realized −$245.00 = −0.49R (dynamic).
 *   - Planned entry risk ($100) and actual initial stop risk ($245) are NOT the same number;
 *     showing both is the point of the scenario.
 *   - No adds, doubles or VWAP adds — the add counter stays 0/2 throughout.
 *   - `riskUSD` is retained for legacy config but NOT used as R denominator.
 */
export const DEFAULT_HAMMER02_PARAMS: Hammer02Params = {
  startingBalanceUSD: 1_000_000,
  riskPercent: 0.01,
  riskUSD: 500,
  levelPrice: LEVEL_PRICE,
  entryPrice: 99.8,
  atr: 0.2,
};

/** A marker drawn on the chart at a real execution price. */
export interface Hammer02Marker {
  readonly kind: 'ENTRY' | 'PARTIAL_STOP' | 'FINAL_STOP';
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

/** One protective stop leg as the scenario reports it (original allocation + whether it fired). */
export interface Hammer02StopRow {
  readonly kind: StopKind;
  readonly price: number;
  /** The leg's ORIGINAL allocation at entry. */
  readonly quantity: number;
  readonly hit: boolean;
  /** Fill booked by the engine when the leg fired (equals the leg price under this policy). */
  readonly fillPrice?: number;
  readonly fillQuantity?: number;
}

/** A compact, renderable snapshot of the position at one step. */
export interface Hammer02Position {
  readonly direction: 'LONG' | 'SHORT';
  readonly quantity: number;
  /** Shares opened by the initial entry. */
  readonly originalQuantity: number;
  readonly averageEntry: number;
  readonly currentPrice: number;
  readonly openPnL: number;
  readonly openR: number;
  readonly realizedPnL: number;
  readonly realizedR: number;
  readonly addCount: number;
  readonly lotCount: number;
  /** The ATR captured at ENTRY. Never re-read later. */
  readonly entryAtr: number;
  readonly stops: readonly StopLeg[];
}

/**
 * The risk/account view that survives FLAT. Every number is engine-derived or a sum of
 * engine stop legs; none of it is a label-only calculation.
 */
export interface Hammer02RiskView {
  readonly entryFill: number | null;
  readonly entryAtr: number;
  readonly originalQuantity: number;
  readonly currentQuantity: number;
  /** The per-entry risk budget the engine actually used to size this entry. */
  readonly plannedRiskUSD: number;
  /** Σ leg quantity × (stop − entry fill): what the stop STRUCTURE risks at entry. */
  readonly initialStopRiskUSD: number;
  /** The same sum over the legs still active — the risk still open, measured from entry. */
  readonly remainingStopRiskUSD: number;
  readonly realizedPnL: number;
  readonly realizedR: number;
  /** The engine's CURRENT dynamic 1R: max(10, (startingBalance + realized) × riskPercent/100). */
  readonly rDenominatorUSD: number;
  readonly addCount: number;
  readonly isFlat: boolean;
  /** Latest known legs (spent legs included and flagged), for drawing. */
  readonly stops: readonly StopLeg[];
  /** The legs exactly as built at entry, original allocations and prices. */
  readonly initialStops: readonly StopLeg[];
  /** The original stop structure as rows: price, allocation and whether it fired. */
  readonly stopRows: readonly Hammer02StopRow[];
  /** Original quantity × 4 × entry ATR, in dollars — the "+4 ATR is not 4R" reference. */
  readonly fourAtrMoveUSD: number;
}

/** One step's view: what the chart reveals and what the engine did. */
export interface Hammer02StepView {
  readonly index: number;
  readonly label: string;
  readonly atMs: number;
  /** The close print this step sent to the engine (NaN before the first step). */
  readonly printPrice: number;
  /** Number of candles revealed through this step (the chart never shows future bars). */
  readonly visibleBarCount: number;
  readonly markers: readonly Hammer02Marker[];
  readonly position: Hammer02Position | null;
  readonly account: Hammer02RiskView;
  readonly addCount: number;
  /** Events the engine produced during THIS step. */
  readonly events: readonly ExecutionEvent[];
  readonly refusalCodes: readonly string[];
}

/**
 * Scenario status. The lab NEVER shows a verdict before the relevant work has happened:
 * `NOT_RUN` until the first step, `IN_PROGRESS` while steps remain, and only then `PASS`/`FAIL`.
 */
export type Hammer02Status = 'NOT_RUN' | 'IN_PROGRESS' | 'PASS' | 'FAIL';

/** Did the engine accept the action of a step, refuse it, or do nothing? */
export type Hammer02Outcome = 'NONE' | 'ACCEPTED' | 'REFUSED';

/** Final expected-vs-actual comparison. Only ever contains checks for steps that HAVE run. */
export interface Hammer02Result {
  readonly status: Hammer02Status;
  readonly checks: readonly { readonly name: string; readonly pass: boolean; readonly detail: string }[];
  readonly pass: boolean;
  readonly addCountFinal: number;
  readonly quantityFinal: number;
  readonly realizedPnL: number;
  readonly realizedR: number;
  readonly rDenominatorUSD: number;
  readonly plannedRiskUSD: number;
  readonly initialStopRiskUSD: number;
  readonly entryFill: number;
  readonly entryAtr: number;
  readonly originalQuantity: number;
  readonly flat: boolean;
  readonly stopsFilled: number;
  readonly profitTargetFired: boolean;
}

/** A plain-language account of what ONE executed step did. */
export interface Hammer02StepSummary {
  readonly index: number;
  readonly label: string;
  readonly outcome: Hammer02Outcome;
  readonly headline: string;
  readonly explanation: string;
  readonly code?: string;
  readonly raw?: string;
}

const SYMBOL = TRADE_SYMBOL;

/** The five scripted step kinds, in order. There is deliberately NO target step. */
type StepKind = 'ENTRY' | 'DRIFT' | 'REVERSAL' | 'STOP_1' | 'STOP_2';

interface StepDef {
  readonly kind: StepKind;
  readonly label: string;
  /** ET minute the step prints at — the progression candle is stamped from it. */
  readonly minute: number;
  readonly atMs: number;
}

/** The setup portion: a real Hammer short, built by the shared fixture the engine tests use. */
function setupBars(p: Hammer02Params): CandleBar[] {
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
function progressCandle(minute: number, price: number, prevClose: number, p: Hammer02Params): CandleBar {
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

function settingsFor(p: Hammer02Params): Partial<PaperSettings> {
  return {
    startingBalanceUSD: p.startingBalanceUSD,
    riskPercent: p.riskPercent,
    riskUSD: p.riskUSD,
  };
}

function stepsFor(p: Hammer02Params): StepDef[] {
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
    at('DRIFT', `DRIFT — price moves ${DRIFT_ATR_FRACTION} ATR in our favour, never reaching +${FOUR_ATR_MULTIPLE} ATR`, FIRST_CANDLE + 4),
    at('REVERSAL', 'REVERSAL — price turns up, still below the first protective stop', FIRST_CANDLE + 5),
    at('STOP_1', 'PROTECTIVE STOP 1 — nearest stop leg fills, part of the position closes', FIRST_CANDLE + 6),
    at('STOP_2', 'PROTECTIVE STOP 2 — final stop leg fills, position closed to FLAT', FIRST_CANDLE + 7),
  ];
}

/** Active stop leg prices, ascending. */
function activeStopPrices(stops: readonly StopLeg[]): number[] {
  return stops.filter((s) => s.active && s.quantity > 0).map((s) => s.stopPrice).sort((a, b) => a - b);
}

/** The active-stop price set carried by an event (before or after a close). */
function stopPriceSet(views: readonly { readonly active: boolean; readonly stopPrice: number }[] | undefined): number[] {
  return (views ?? []).filter((v) => v.active).map((v) => v.stopPrice).sort((a, b) => a - b);
}

function roundedEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-9;
}

function toPosition(
  pos: TickerPosition | null,
  ctx: { originalQuantity: number; entryAtr: number; realizedPnL: number; dynamicR: number }
): Hammer02Position | null {
  if (!pos) return null;
  return {
    direction: pos.direction === 'LONG' ? 'LONG' : 'SHORT',
    quantity: pos.quantity,
    originalQuantity: ctx.originalQuantity,
    averageEntry: pos.averageEntry,
    currentPrice: pos.currentPrice,
    openPnL: pos.openPnL,
    openR: pos.openR,
    realizedPnL: ctx.realizedPnL,
    realizedR: rMultiple(ctx.realizedPnL, ctx.dynamicR),
    addCount: pos.addCount,
    lotCount: pos.lots.filter((l) => l.openQuantity > 0).length,
    entryAtr: ctx.entryAtr,
    stops: pos.stops.map((s) => ({ ...s })),
  };
}

/** The runner. One scenario + one isolated engine. `restart()` rebuilds both for an exact replay. */
export class Hammer02Runner {
  private engine: PaperExecutionEngine;
  private params: Hammer02Params;
  private fixedNowMs: number;
  private steps: StepDef[];
  private setup: CandleBar[];
  private allBars: CandleBar[];
  private stepIndex = 0;
  private readonly markers: Hammer02Marker[] = [];
  private readonly stepViews: Hammer02StepView[] = [];
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | null = null;
  /** Captured from the ENTRY event — the entry-time snapshot everything downstream uses. */
  private locked: { entryAtr: number; entryFill: number; originalQuantity: number; plannedRiskUSD: number } | null = null;
  /** The protective legs exactly as built at entry (prices + original allocations). */
  private initialStops: StopLeg[] = [];
  /** Latest known legs, kept so the chart can still draw both stops after FLAT. */
  private lastStops: StopLeg[] = [];
  /** The last close print the engine received (for the chart / flat view). */
  private lastPrice = NaN;
  /** How many of `allBars` are revealed to the chart (grows only when a step runs). */
  private visibleBarCount = 0;

  constructor(params: Hammer02Params = DEFAULT_HAMMER02_PARAMS, fixedNowMs: number = atEtMinute(680)) {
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
  getParams(): Hammer02Params {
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
  /** The entry-time ATR snapshot (locked at entry; the parameter value before that). */
  getEntryAtr(): number {
    return this.locked?.entryAtr ?? this.params.atr;
  }
  /** The engine's real entry fill (null before the entry has run). */
  getEntryFill(): number | null {
    return this.locked?.entryFill ?? null;
  }
  getOriginalQuantity(): number {
    return this.locked?.originalQuantity ?? 0;
  }
  /** The per-entry budget the engine used for sizing (null before entry). */
  getPlannedRiskUSD(): number {
    return this.locked?.plannedRiskUSD ?? 0;
  }
  /** The engine's current dynamic 1R. */
  getCurrentRUSD(): number {
    return this.engine.currentRUSD();
  }
  /** The +4 ATR price level the scenario never reaches (projected until entry, then locked). */
  getFourAtrTargetPrice(): number {
    const fill = this.locked?.entryFill ?? this.params.entryPrice;
    return fill - FOUR_ATR_MULTIPLE * this.getEntryAtr();
  }
  /** The legs exactly as built at entry (empty before the entry has run). */
  getInitialStops(): readonly StopLeg[] {
    return this.initialStops;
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
  getRealizedR(): number {
    return rMultiple(this.getRealizedPnL(), this.getCurrentRUSD());
  }
  getAddCount(): number {
    return this.engine.getAddCount(SYMBOL);
  }

  /**
   * The account/risk view, valid before, during and after the trade. Computed from the engine's
   * own realized P&L, its own stop legs and the entry snapshot — never from labels.
   */
  getAccount(): Hammer02RiskView {
    const pos = this.engine.getPosition(SYMBOL);
    const entryFill = this.locked?.entryFill ?? null;
    const latest = pos ? pos.stops.map((s) => ({ ...s })) : this.lastStops;
    const active = latest.filter((s) => s.active && s.quantity > 0);
    const riskFromEntry = (legs: readonly StopLeg[]): number => {
      if (entryFill === null) return 0;
      return legs.reduce((sum, s) => sum + s.quantity * (s.stopPrice - entryFill), 0);
    };
    const realized = this.getRealizedPnL();
    const currentR = this.getCurrentRUSD();
    const stopEvents = this.stepViews
      .flatMap((v) => v.events)
      .filter((e) => e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP');
    const stopRows: Hammer02StopRow[] = this.initialStops.map((leg) => {
      const ev = stopEvents.find((e) => e.hitStopKind === leg.kind && roundedEqual(e.hitStopPrice ?? e.fillPrice ?? NaN, leg.stopPrice));
      return {
        kind: leg.kind,
        price: leg.stopPrice,
        quantity: leg.quantity,
        hit: ev !== undefined,
        fillPrice: ev?.fillPrice,
        fillQuantity: ev?.quantity,
      };
    });
    return {
      entryFill,
      entryAtr: this.getEntryAtr(),
      originalQuantity: this.locked?.originalQuantity ?? 0,
      currentQuantity: pos?.quantity ?? 0,
      plannedRiskUSD: this.locked?.plannedRiskUSD ?? 0,
      initialStopRiskUSD: riskFromEntry(this.initialStops),
      remainingStopRiskUSD: riskFromEntry(active),
      realizedPnL: realized,
      realizedR: rMultiple(realized, currentR),
      rDenominatorUSD: currentR,
      addCount: this.engine.getAddCount(SYMBOL),
      isFlat: pos === null,
      stops: latest,
      initialStops: this.initialStops,
      stopRows,
      fourAtrMoveUSD: (this.locked?.originalQuantity ?? 0) * FOUR_ATR_MULTIPLE * (this.locked?.entryAtr ?? 0),
    };
  }

  /** Apply new parameters and restart from a clean engine (so edits change real outcomes). */
  setParams(params: Hammer02Params): void {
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
    this.initialStops = [];
    this.lastStops = [];
    this.lastPrice = NaN;
    this.visibleBarCount = 0;
  }

  /** The candle-close print the DRIFT step uses (favourable, far short of the +4 ATR target). */
  private driftPrice(): number {
    const entry = this.locked?.entryFill ?? this.params.entryPrice;
    const atr = this.locked?.entryAtr ?? this.params.atr;
    return entry - DRIFT_ATR_FRACTION * atr;
  }
  /** The candle-close print the REVERSAL step uses (adverse, still below every stop). */
  private reversalPrice(nearestStop: number | null): number {
    const base = nearestStop ?? (this.locked?.entryFill ?? this.params.entryPrice) + this.params.atr;
    // 0.06 below the nearest active leg, so the candle's wick (+0.03) stays under it too.
    return base - 0.06;
  }

  /** Advance one scripted step. Returns the step view, or null when finished. */
  step(): Hammer02StepView | null {
    if (this.stepIndex >= this.steps.length) return null;
    const def = this.steps[this.stepIndex];
    const beforeCount = this.engine.getEvents(SYMBOL).length;
    const { produced, printPrice } = this.runStep(def);
    this.lastPrice = printPrice;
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
      } else if (e.kind === 'PARTIAL_STOP') {
        this.markers.push({
          kind: 'PARTIAL_STOP',
          price: e.fillPrice ?? 0,
          atMs: e.atMs,
          barIndex: this.allBars.length - 1,
          quantity: e.quantity ?? 0,
          label: `STOP 1 · ${e.quantity ?? 0} @ ${(e.fillPrice ?? 0).toFixed(2)}`,
          reasonCode: e.reasonCode,
          reason: e.reason,
        });
      } else if (e.kind === 'FULL_STOP') {
        this.markers.push({
          kind: 'FINAL_STOP',
          price: e.fillPrice ?? 0,
          atMs: e.atMs,
          barIndex: this.allBars.length - 1,
          quantity: e.quantity ?? 0,
          label: `FLAT · ${e.quantity ?? 0} @ ${(e.fillPrice ?? 0).toFixed(2)}`,
          reasonCode: e.reasonCode,
          reason: e.reason,
        });
      }
    }

    const pos = this.engine.getPosition(SYMBOL);
    if (def.kind === 'ENTRY' && pos) {
      // The engine's ORIGINAL protective structure, captured once and never mutated by the lab.
      this.initialStops = pos.stops.map((s) => ({ ...s }));
    }
    if (pos) this.lastStops = pos.stops.map((s) => ({ ...s }));

    const view: Hammer02StepView = {
      index: this.stepIndex,
      label: def.label,
      atMs: def.atMs,
      printPrice: Number.isFinite(printPrice) ? printPrice : NaN,
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(pos, {
        originalQuantity: this.locked?.originalQuantity ?? 0,
        entryAtr: this.getEntryAtr(),
        realizedPnL: this.getRealizedPnL(),
        dynamicR: this.getCurrentRUSD(),
      }),
      account: this.getAccount(),
      addCount: this.engine.getAddCount(SYMBOL),
      events: this.engine.getEvents(SYMBOL).slice(beforeCount),
      // A REFUSAL is a NO_TRADE. Fills also carry reasonCodes (ENTRY_HAMMER, PARTIAL_STOP …).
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
  private runStep(def: StepDef): { produced: readonly ExecutionEvent[]; printPrice: number } {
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
        const entry = result.events.find((e) => e.kind === 'ENTRY');
        if (entry) {
          // Lock the entry snapshot: ATR, fill, quantity and the risk budget the engine used.
          this.locked = {
            entryAtr: entry.atr ?? p.atr,
            entryFill: entry.fillPrice ?? entry.triggerPrice ?? p.entryPrice,
            originalQuantity: entry.quantity ?? 0,
            plannedRiskUSD: entry.riskUSD ?? 0,
          };
        }
        return { produced: result.events, printPrice: p.entryPrice };
      }
      case 'DRIFT': {
        const price = this.driftPrice();
        appendCandle(price);
        // A favourable print that is nowhere near the +4 ATR target or any stop: the engine
        // must do NOTHING here. This is the proof that no take-profit is manufactured.
        return { produced: this.engine.onPrice({ symbol: SYMBOL, price, atMs: def.atMs }), printPrice: price };
      }
      case 'REVERSAL': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const price = this.reversalPrice(stops.length > 0 ? stops[0] : null);
        appendCandle(price);
        // Adverse but still below every stop: the engine must do NOTHING — the original stop
        // prices and allocations stay exactly as built at entry.
        return { produced: this.engine.onPrice({ symbol: SYMBOL, price, atMs: def.atMs }), printPrice: price };
      }
      case 'STOP_1': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const nearest = stops.length > 0 ? stops[0] : p.entryPrice + p.atr;
        appendCandle(nearest);
        // The reversal reaches the FIRST (nearest) stop leg exactly (price >= stopPrice triggers
        // it, per the engine's own policy). The engine closes that leg at its own stop price —
        // PARTIAL_STOP — and keeps the other leg untouched, still protecting the remainder.
        return { produced: this.engine.onPrice({ symbol: SYMBOL, price: nearest, atMs: def.atMs }), printPrice: nearest };
      }
      case 'STOP_2': {
        const stops = activeStopPrices(this.engine.getPosition(SYMBOL)?.stops ?? []);
        const remaining = stops.length > 0 ? stops[stops.length - 1] : p.entryPrice + 2 * p.atr;
        appendCandle(remaining);
        // Price now reaches the SECOND (and last) leg exactly. The engine closes the rest at
        // that leg's own stop price — FULL_STOP — and the sequence is FLAT. Each stop fires on
        // its own print, at its own level: nothing is gapped over and nothing is faked.
        return { produced: this.engine.onPrice({ symbol: SYMBOL, price: remaining, atMs: def.atMs }), printPrice: remaining };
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
  currentView(): Hammer02StepView {
    const last = this.stepViews[this.stepViews.length - 1];
    const pos = this.engine.getPosition(SYMBOL);
    return {
      index: Math.max(0, this.stepIndex - 1),
      label: last?.label ?? 'Ready — press STEP to run the entry.',
      atMs: this.fixedNowMs,
      printPrice: this.lastPrice,
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(pos, {
        originalQuantity: this.locked?.originalQuantity ?? 0,
        entryAtr: this.getEntryAtr(),
        realizedPnL: this.getRealizedPnL(),
        dynamicR: this.getCurrentRUSD(),
      }),
      account: this.getAccount(),
      addCount: this.engine.getAddCount(SYMBOL),
      events: last?.events ?? [],
      refusalCodes: last?.refusalCodes ?? [],
    };
  }

  /** Full step history for the timeline. */
  getStepViews(): readonly Hammer02StepView[] {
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
  status(): Hammer02Status {
    return this.result().status;
  }

  /**
   * Expected-vs-actual checks against the REAL engine state.
   *
   * HONESTY RULE: a check is only ever created for a step that HAS executed. Before the run
   * there are no checks at all, and every detail string is built from real engine views, so
   * the numbers are always concrete.
   */
  result(): Hammer02Result {
    const checks: { name: string; pass: boolean; detail: string }[] = [];
    const views = this.stepViews;
    const entryView = views[0];
    const driftView = views[1];
    const reversalView = views[2];
    const stop1View = views[3];
    const stopView = views[4];
    const expect = (name: string, cond: boolean, detail: string) => checks.push({ name, pass: cond, detail });

    const allEvents = views.flatMap((v) => v.events);
    const entryEvent = entryView?.events.find((e) => e.kind === 'ENTRY');
    const originalQty = this.locked?.originalQuantity ?? 0;
    const entryFill = this.locked?.entryFill ?? 0;
    const entryAtr = this.locked?.entryAtr ?? this.params.atr;
    const dynamicR = this.getCurrentRUSD();
    const plannedRiskUSD = this.locked?.plannedRiskUSD ?? 0;
    const account = this.getAccount();
    const stopEvents = allEvents.filter((e) => e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP');
    const fullStop = stopEvents.find((e) => e.kind === 'FULL_STOP');
    const partialStop = stopEvents.find((e) => e.kind === 'PARTIAL_STOP');
    const profitTargets = allEvents.filter((e) => e.kind === 'TAKE_PROFIT_4R' || e.kind === 'TAKE_PROFIT_10R');
    const adds = allEvents.filter((e) => e.kind === 'ADD' || e.kind === 'VWAP_ADD');
    const manualExits = allEvents.filter(
      (e) => e.kind === 'MANUAL_FLATTEN' || e.kind === 'REVERSAL' || e.kind === 'EOD_FLATTEN'
    );

    // ── ENTRY ────────────────────────────────────────────────────────────────────────
    if (entryView) {
      expect(
        'Engine detected a valid Hammer SHORT',
        entryEvent?.setup === 'HAMMER' &&
          entryEvent?.direction === 'SHORT' &&
          (entryEvent?.reasonCode ?? '').includes('HAMMER') &&
          (entryView.position?.direction === 'SHORT' && (entryView.position?.quantity ?? 0) > 0),
        entryEvent
          ? `${entryEvent.setup ?? 'none'} ${entryEvent.direction ?? 'none'} ${entryEvent.reasonCode ?? 'no-code'}, ${entryEvent.quantity ?? 0} sh opened at ${(entryEvent.fillPrice ?? 0).toFixed(2)}`
          : entryView.refusalCodes.length > 0
            ? `refused: ${entryView.refusalCodes.join(', ')}`
            : 'no ENTRY event'
      );

      // The quantity must match the engine's own defined-risk sizing, not a display number.
      // NEW MODEL: sizing budget is the dynamic 1R at entry time (locked.plannedRiskUSD), NOT autoRiskBudgetForEquity.
      const sizingBudget = this.locked?.plannedRiskUSD ?? this.engine.currentRUSD();
      const sizing = sizeEntry(sizingBudget, this.params.atr);
      expect(
        'Entry quantity came from the engine risk sizing',
        sizing.ok &&
          sizing.shares > 0 &&
          (entryEvent?.quantity ?? -1) === sizing.shares &&
          originalQty === sizing.shares,
        `Dynamic 1R $${sizingBudget.toFixed(2)} (at entry) ÷ ATR $${this.params.atr.toFixed(2)} (sizing ATR $${sizing.sizingAtr.toFixed(2)}) → ${sizing.shares} sh (engine sized ${entryEvent?.quantity ?? 0})`
      );

      expect(
        'ATR snapshot locked at entry',
        this.locked !== null && roundedEqual(entryEvent?.atr ?? NaN, this.locked.entryAtr) && roundedEqual(this.locked.entryAtr, this.params.atr),
        `entry event ATR ${(entryEvent?.atr ?? NaN).toFixed(4)} = locked snapshot ${(this.locked?.entryAtr ?? NaN).toFixed(4)}; later candles never re-read it`
      );

      // The two-leg Hammer stop structure, exactly as the engine built it.
      const expectedAtrPrice = roundStopToTick(entryFill + entryAtr, 'SHORT');
      const hod = entryEvent?.hod;
      const expectedHodPrice = typeof hod === 'number' ? addTicks(hod, 2, 'SHORT') : NaN;
      const allocations = allocateShares(originalQty, HAMMER_STOP_WEIGHTS);
      const expectedLegs = [
        { kind: 'HAMMER_ATR' as StopKind, price: expectedAtrPrice, quantity: allocations[0] ?? 0 },
        { kind: 'HAMMER_HOD' as StopKind, price: expectedHodPrice, quantity: allocations[1] ?? 0 },
      ].filter((l) => l.quantity > 0);
      const actualLegs = this.initialStops.map((s) => ({ kind: s.kind, price: s.stopPrice, quantity: s.quantity }));
      const legsMatch =
        actualLegs.length === expectedLegs.length &&
        actualLegs.every((l, i) => l.kind === expectedLegs[i].kind && roundedEqual(l.price, expectedLegs[i].price) && l.quantity === expectedLegs[i].quantity);
      const legsSum = actualLegs.reduce((a, l) => a + l.quantity, 0);
      expect(
        'Hammer stop structure built by the engine (prices + allocations)',
        legsMatch && legsSum === originalQty,
        actualLegs.length > 0
          ? actualLegs.map((l) => `${l.kind} ${l.price.toFixed(2)} × ${l.quantity}`).join(' · ') + ` — Σ ${legsSum}/${originalQty} sh`
          : 'no stop legs were built'
      );

      // The scenario needs two SEPARATE stops; equal prices would fire together and it reports FAIL.
      const distinctLegPrices = new Set(this.initialStops.map((s) => s.stopPrice.toFixed(2))).size === this.initialStops.length;
      expect(
        'Two distinct protective stop legs (so each can print separately)',
        this.initialStops.length === 2 && distinctLegPrices,
        this.initialStops.length === 2
          ? `leg prices ${this.initialStops.map((s) => s.stopPrice.toFixed(2)).join(' / ')}${distinctLegPrices ? ' (distinct)' : ' (SAME price — both legs would fire on one print)'}`
          : `${this.initialStops.length} leg(s) — a ${originalQty}-share position splits into ${this.initialStops.length} leg(s)`
      );

      expect(
        'Planned risk recorded separately from the stop structure risk',
        plannedRiskUSD > 0 && account.initialStopRiskUSD > 0 && roundedEqual(plannedRiskUSD, sizing.configuredRiskUSD),
        `planned (engine sizing budget) $${plannedRiskUSD.toFixed(2)} vs actual initial stop risk $${account.initialStopRiskUSD.toFixed(2)} — these are different measurements`
      );

      // §14: the initial entry records the notional observation; it is NOT capped by it.
      const sv = entryEvent?.sizingView;
      const notionalMatches = !!sv && roundedEqual(sv.notionalUSD, (entryEvent?.quantity ?? 0) * (entryEvent?.fillPrice ?? 0));
      expect(
        'Initial entry records the notional observation (no cap is applied)',
        !!sv &&
          notionalMatches &&
          sv.constrained === false &&
          sv.policyStatus === 'UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT' &&
          sv.exceedsStartingCash === (sv.notionalUSD > this.params.startingBalanceUSD),
        sv
          ? `notional $${sv.notionalUSD.toFixed(2)} vs starting cash $${this.params.startingBalanceUSD.toFixed(2)}; exceedsStartingCash=${sv.exceedsStartingCash}; constrained=${sv.constrained}; ${sv.policyStatus}`
          : 'no sizing view on the entry event'
      );

      expect('Entry did not count as an add (0/2)', entryView.addCount === 0, `add count = ${entryView.addCount}/2`);
    }

    // ── DRIFT ───────────────────────────────────────────────────────────────────────
    if (driftView) {
      const target = entryFill - FOUR_ATR_MULTIPLE * entryAtr;
      const driftExits = driftView.events.filter(
        (e) =>
          e.kind === 'PARTIAL_STOP' ||
          e.kind === 'FULL_STOP' ||
          e.kind === 'MANUAL_FLATTEN' ||
          e.kind === 'TAKE_PROFIT_4R' ||
          e.kind === 'TAKE_PROFIT_10R'
      );
      const driftPnl = driftView.position?.openPnL ?? 0;
      expect(
        `No profit-taking: drift stays short of the +${FOUR_ATR_MULTIPLE} ATR target`,
        driftExits.length === 0 &&
          (driftView.position?.quantity ?? 0) === originalQty &&
          (driftView.account.remainingStopRiskUSD > 0) &&
          Number.isFinite(driftView.printPrice) &&
          driftView.printPrice > target,
        `print ${driftView.printPrice.toFixed(2)} vs +${FOUR_ATR_MULTIPLE} ATR target ${target.toFixed(2)}; ${driftView.position?.quantity ?? 0}/${originalQty} sh open; ${driftExits.length} exit events; open P&L $${driftPnl.toFixed(2)} vs 4R $${(4 * dynamicR).toFixed(2)}`
      );
      expect(
        'Drift was favourable (price moved in the SHORT\'s favour)',
        (driftView.printPrice ?? NaN) < entryFill && driftPnl > 0,
        `print ${(driftView.printPrice ?? NaN).toFixed(2)} < entry ${entryFill.toFixed(2)}; open P&L $${driftPnl.toFixed(2)}`
      );
    }

    // ── REVERSAL ────────────────────────────────────────────────────────────────────
    if (reversalView) {
      const reversalExits = reversalView.events.filter(
        (e) => e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP' || e.kind === 'MANUAL_FLATTEN'
      );
      const nearestBefore = stopPriceSet(stop1View?.events.find((e) => e.kind === 'PARTIAL_STOP')?.stopStructureBefore)[0];
      const printed = reversalView.printPrice;
      expect(
        'Adverse reversal (still below the first stop) left the position untouched',
        reversalExits.length === 0 &&
          (reversalView.position?.quantity ?? 0) === originalQty &&
          printed > entryFill &&
          (nearestBefore === undefined || printed < nearestBefore),
        `${reversalExits.length} exit events; print ${printed.toFixed(2)} ${printed > entryFill ? 'above' : 'below'} entry ${entryFill.toFixed(2)}; ${reversalView.position?.quantity ?? 0}/${originalQty} sh open`
      );
      const stopsNow = (reversalView.position?.stops ?? []).filter((s) => s.active).map((s) => s.stopPrice).sort((a, b) => a - b);
      const stopsThen = this.initialStops.map((s) => s.stopPrice).sort((a, b) => a - b);
      expect(
        'Protective stops unchanged since entry (no manual mutation, no breakeven move)',
        stopsNow.length === stopsThen.length && stopsNow.every((v, i) => roundedEqual(v, stopsThen[i])),
        `entry [${stopsThen.map((v) => v.toFixed(2)).join(', ')}] → now [${stopsNow.map((v) => v.toFixed(2)).join(', ')}]`
      );
    }

    // ── STOP 1 ──────────────────────────────────────────────────────────────────────
    if (stop1View) {
      const partial = stop1View.events.find((e) => e.kind === 'PARTIAL_STOP');
      const legsBefore = (partial?.stopStructureBefore ?? []).filter((s) => s.active && s.quantity > 0);
      const nearest = [...legsBefore].sort((a, b) => a.stopPrice - b.stopPrice)[0];
      const legAfter = (partial?.stopStructureAfter ?? []).filter((s) => s.active && s.quantity > 0);
      expect(
        'First protective stop triggered at the nearest leg (PARTIAL_STOP)',
        !!partial &&
          partial.fillPrice !== undefined &&
          nearest !== undefined &&
          roundedEqual(partial.fillPrice, nearest.stopPrice) &&
          partial.hitStopKind === nearest.kind &&
          partial.quantity === nearest.quantity &&
          (partial.remainingAfter ?? 0) > 0,
        partial
          ? `${partial.hitStopKind} ${partial.quantity} sh @ ${(partial.fillPrice ?? 0).toFixed(2)} (nearest leg ${nearest?.stopPrice.toFixed(2)}); ${partial.remainingAfter} sh remain`
          : 'no PARTIAL_STOP event'
      );
      expect(
        'Remainder stayed protected by the second stop leg',
        !!partial &&
          stop1View.position !== null &&
          (stop1View.position?.quantity ?? 0) === (partial.remainingAfter ?? -1) &&
          legAfter.length === 1 &&
          roundedEqual(legAfter[0].stopPrice, this.initialStops.find((s) => s.kind !== partial.hitStopKind)?.stopPrice ?? NaN) &&
          legAfter[0].quantity === partial.remainingAfter,
        partial
          ? `${partial.remainingAfter} sh open on ${legAfter[0]?.kind ?? 'no leg'} @ ${legAfter[0]?.stopPrice.toFixed(2)} × ${legAfter[0]?.quantity}`
          : 'no PARTIAL_STOP event'
      );
      expect(
        'Risk accounting: initial stop risk + realized = remaining stop risk',
        Math.abs(stop1View.account.initialStopRiskUSD + stop1View.account.realizedPnL - stop1View.account.remainingStopRiskUSD) < 0.01,
        `initial stop risk $${stop1View.account.initialStopRiskUSD.toFixed(2)} + realized $${stop1View.account.realizedPnL.toFixed(2)} = $${(stop1View.account.initialStopRiskUSD + stop1View.account.realizedPnL).toFixed(2)} = remaining $${stop1View.account.remainingStopRiskUSD.toFixed(2)}`
      );
      expect('Add count still 0/2 after stop 1', stop1View.addCount === 0, `add count = ${stop1View.addCount}/2`);
    }

    // ── STOP 2 / FLAT ───────────────────────────────────────────────────────────────
    if (stopView) {
      const survivingLegPrice = (partialStop?.stopStructureAfter ?? []).filter((s) => s.active && s.quantity > 0)[0]?.stopPrice;
      expect(
        'Second protective stop closed the remainder to FLAT (FULL_STOP)',
        !!fullStop &&
          (fullStop.remainingAfter ?? 1) === 0 &&
          stopView.position === null &&
          (this.engine.getPosition(SYMBOL)?.quantity ?? 0) === 0,
        fullStop
          ? `${fullStop.kind} ${fullStop.quantity} sh @ ${(fullStop.fillPrice ?? 0).toFixed(2)}, remaining ${fullStop.remainingAfter}; position ${stopView.position === null ? 'FLAT' : 'open'}`
          : 'no FULL_STOP event'
      );
      expect(
        'Second stop filled at the surviving leg\'s own price',
        !!fullStop && survivingLegPrice !== undefined && roundedEqual(fullStop.fillPrice ?? NaN, survivingLegPrice),
        `fill ${(fullStop?.fillPrice ?? NaN).toFixed(2)} vs surviving leg ${(survivingLegPrice ?? NaN).toFixed(2)}`
      );

      const closes = allEvents.filter(
        (e) => e.fillPrice !== undefined && e.quantity !== undefined && (e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP')
      );
      const expected = closes.reduce((sum, e) => sum + (entryFill - (e.fillPrice as number)) * (e.quantity as number), 0);
      const engineRealized = this.getRealizedPnL();
      expect(
        'Realized loss reconciles with every engine fill',
        closes.length >= 2 && Math.abs(expected - engineRealized) < 0.01 && engineRealized < 0,
        `${closes.length} stop fills (no costs configured) = $${expected.toFixed(2)}; engine booked $${engineRealized.toFixed(2)}`
      );

      // The R denominator is the CURRENT dynamic 1R, never 4 ATR and never the entry budget.
      const realizedR = this.getRealizedR();
      const fourAtrR = rMultiple(account.fourAtrMoveUSD, dynamicR);
      // Use the R from the drift view's account (captured at that step), not the final dynamic R
      const driftR = driftView?.account?.rDenominatorUSD ?? dynamicR;
      const victim = driftView?.position;
      expect(
        'R uses the dynamic 1R denominator (4 ATR is not 4R)',
        dynamicR > 0 &&
          roundedEqual(realizedR, engineRealized / dynamicR) &&
          account.rDenominatorUSD === dynamicR &&
          (victim === undefined || victim === null || roundedEqual(victim.openR, victim.openPnL / driftR)),
        `R denominator = dynamic 1R $${dynamicR.toFixed(2)} (drift-time R $${driftR.toFixed(2)}); realized $${engineRealized.toFixed(2)} ÷ $${dynamicR.toFixed(2)} = ${realizedR.toFixed(4)}R; a ${FOUR_ATR_MULTIPLE} ATR move on ${originalQty} sh would be $${account.fourAtrMoveUSD.toFixed(2)} (= ${fourAtrR.toFixed(2)}R here, NOT ${FOUR_ATR_MULTIPLE}R); planned entry budget was $${plannedRiskUSD.toFixed(2)}`
      );

      expect(
        'No adds, doubles or VWAP adds anywhere (0/2)',
        adds.length === 0 && this.engine.getAddCount(SYMBOL) === 0 && account.addCount === 0,
        `${adds.length} add events, add count = ${this.engine.getAddCount(SYMBOL)}/2`
      );
      expect(
        'No automatic R-based profit target fired during the trade',
        profitTargets.length === 0,
        `${profitTargets.length} TAKE_PROFIT_4R/10R events (4R = $${(4 * dynamicR).toFixed(2)}, 10R = $${(10 * dynamicR).toFixed(2)})`
      );
      expect(
        'No manual close, flatten or stop mutation was used',
        manualExits.length === 0 &&
          this.initialStops.every((leg) => stopEvents.some((e) => e.hitStopKind === leg.kind)) &&
          this.initialStops.every((leg) => roundedEqual(leg.stopPrice, this.getAccount().initialStops.find((s) => s.kind === leg.kind)?.stopPrice ?? NaN)),
        `${manualExits.length} manual/flatten events; both protective legs fired naturally: ${this.getAccount().stopRows.map((r) => `${r.kind} ${r.price.toFixed(2)}×${r.quantity}${r.hit ? ' HIT' : ' open'}`).join(' · ')}`
      );
      expect(
        'No future candles appeared before their step',
        this.visibleBarCount === this.allBars.length && this.allBars.length === this.setup.length + (this.steps.length - 1),
        `revealed ${this.visibleBarCount} = ${this.setup.length} setup + ${this.steps.length - 1} progression candles`
      );
    }

    const complete = this.steps.length > 0 && views.length >= this.steps.length;
    const pass = complete && checks.length > 0 && checks.every((c) => c.pass);
    const status: Hammer02Status = views.length === 0 ? 'NOT_RUN' : complete ? (pass ? 'PASS' : 'FAIL') : 'IN_PROGRESS';
    const last = views[views.length - 1];

    return {
      status,
      checks,
      pass,
      addCountFinal: last?.addCount ?? 0,
      quantityFinal: last?.position?.quantity ?? 0,
      realizedPnL: this.getRealizedPnL(),
      realizedR: this.getRealizedR(),
      rDenominatorUSD: dynamicR,
      plannedRiskUSD,
      initialStopRiskUSD: account.initialStopRiskUSD,
      entryFill,
      entryAtr,
      originalQuantity: originalQty,
      flat: complete && (last?.position ?? null) === null && originalQty > 0,
      stopsFilled: stopEvents.length,
      profitTargetFired: profitTargets.length > 0,
    };
  }
}

/**
 * Translate an engine reason code into the sentence a trader should read.
 */
export function explainHammer02ReasonCode(code: string): string {
  switch (code) {
    case 'SIZE_ROUNDS_TO_ZERO':
      return 'No trade: the configured risk budget is smaller than one share at this ATR.';
    case 'STOP_STRUCTURE_UNBUILDABLE':
      return 'Rejected: the protective stop structure could not be built at a valid price.';
    case 'HAMMER_FAILED_ATTEMPTS_EXHAUSTED':
      return 'Blocked: this key level has already used its two failed Hammer attempts.';
    case 'QUOTE_STALE':
      return 'No action: the quote was stale, so the engine protected the position instead of trading.';
    case 'DUPLICATE_SIGNAL':
      return 'Ignored: this signal was already executed for the current sequence.';
    case 'EOD_FLATTEN':
      return 'Closed at the end of the trading session.';
    default:
      return 'Action refused by the engine.';
  }
}

/** Explain one EXECUTED step in plain language (refusals keep the code for the details pane). */
export function summarizeHammer02Step(view: Hammer02StepView): Hammer02StepSummary {
  const base = { index: view.index, label: view.label };

  const entry = view.events.find((e) => e.kind === 'ENTRY');
  if (entry) {
    const acct = view.account;
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — ${entry.direction ?? 'SHORT'} entry filled: ${entry.quantity ?? 0} shares @ ${(entry.fillPrice ?? 0).toFixed(2)}`,
      explanation:
        `The Hammer setup confirmed on the key level, so the engine opened the trade sequence ` +
        `and placed its TWO protective stops (half at entry + 1 ATR, half at HOD + 2 ticks). ` +
        `An initial entry is NOT an add, so the counter stays ${view.addCount}/2. ` +
        `Planned risk $${acct.plannedRiskUSD.toFixed(2)}; the stop structure actually risks ` +
        `$${acct.initialStopRiskUSD.toFixed(2)} from the entry. R is the configured $${acct.rDenominatorUSD.toFixed(2)}.`,
      code: entry.reasonCode,
      raw: entry.reason,
    };
  }

  const partial = view.events.find((e) => e.kind === 'PARTIAL_STOP');
  if (partial) {
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — first protective stop filled: ${partial.quantity ?? 0} shares @ ${(partial.fillPrice ?? 0).toFixed(2)}`,
      explanation:
        `The reversal reached the nearest protective leg (${partial.hitStopKind ?? 'stop'}) and the engine ` +
        `closed its shares at the leg's own price. The second leg is untouched and still protects the ` +
        `remaining ${view.position?.quantity ?? 0} shares. No take-profit was taken.`,
      code: partial.reasonCode,
      raw: partial.reason,
    };
  }

  const full = view.events.find((e) => e.kind === 'FULL_STOP');
  if (full) {
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — second protective stop filled: ${full.quantity ?? 0} shares @ ${(full.fillPrice ?? 0).toFixed(2)} · FLAT`,
      explanation:
        `The last protective leg was reached and the engine closed the remainder at its own price. ` +
        `The sequence is FLAT with realized ${view.account.realizedPnL < 0 ? 'a loss' : 'a profit'} of ` +
        `$${view.account.realizedPnL.toFixed(2)} (${view.account.realizedR.toFixed(2)}R at the configured ` +
        `$${view.account.rDenominatorUSD.toFixed(2)} risk).`,
      code: full.reasonCode,
      raw: full.reason,
    };
  }

  const refusal = view.events.find((e) => e.kind === 'NO_TRADE');
  if (refusal) {
    return {
      ...base,
      outcome: 'REFUSED',
      headline: explainHammer02ReasonCode(refusal.reasonCode ?? 'REFUSED'),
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
