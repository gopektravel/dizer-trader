/**
 * Paper Party — VISUAL "ENTRY → ADD → ADD → THIRD ADD REFUSED" SCENARIO (SIMULATION).
 *
 * A framework-agnostic runner (no React) that drives the REAL `PaperExecutionEngine` through
 * one Hammer short, two successful adds, and a refused third add — producing everything a
 * visual lab needs: candles that reveal one per step, entry/add/refusal markers at the real
 * execution prices, a live position snapshot (size, average entry, stops, risk, P&L), the add
 * counter, and expected-vs-actual PASS/FAIL checks.
 *
 * ISOLATION: a fresh engine per run, an injected clock, no `PaperTradingStore`, no providers,
 * no persisted paper key. Editing parameters rebuilds the engine with those settings — the
 * numbers shown come from real engine calculations, not from labels.
 *
 * HONESTY: every marker and every number is real engine output. The two adds use the engine's
 * own permitted add paths (manual DOUBLE, then a VWAP add on a measured cross below VWAP); the
 * third add is a real DOUBLE the engine refuses with `ADD_LIMIT_EXCEEDED`. Nothing is faked.
 */

import { PaperExecutionEngine } from '../paper/engine';
import type { PaperSettings } from '../paper/engine';
import type { ExecutionEvent, StopLeg, TickerPosition } from '../paper/types';
import { atEtMinute, BEARISH_CONFIRMATION, INTERESTING_VOLUME_CONFIRMATION, hammerBars, interestingCandleMinutes } from '../paper/__tests__/fixtures';
import { FIRST_CANDLE, hammerLevel, LEVEL_PRICE, TRADE_SYMBOL } from '../paper/__tests__/positionHelpers';
import type { CandleBar } from '../types/marketData';

/** Editable scenario inputs. Every one of these changes real engine math, not just a label. */
export interface VisualParams {
  /** Starting cash. Caps DOUBLE notional (1x) and seeds equity for auto risk sizing. */
  startingBalanceUSD: number;
  /** Percent of equity risked per NEW entry — drives the initial + VWAP-add share sizing. */
  riskPercent: number;
  /** Per-entry dollar risk budget read by the DOUBLE risk gate. Must be > 0 to enable the VWAP add. */
  riskUSD: number;
  /** Key level the Hammer rejects from. */
  levelPrice: number;
  /** Rejection close — the initial SHORT fill price. */
  entryPrice: number;
  /** Explicit ATR(14) override, so stops and risk are deterministic and reproducible. */
  atr: number;
  /** Price the manual DOUBLE fills at (a favourable drift for the short). */
  doublePrice: number;
  /** VWAP used for the second add; sits between doublePrice and vwapAddPrice. */
  vwap: number;
  /** Price that crosses BELOW vwap, triggering the VWAP add. */
  vwapAddPrice: number;
  /** Price of the refused third add (a real DOUBLE the engine rejects). */
  refusedPrice: number;
}

/**
 * Defaults chosen so BOTH real add paths succeed under the production gates and the THIRD is
 * refused purely by the 2-add limit (not by an unrelated risk cap):
 *
 *   - `riskPercent` 0.01% of $1M = $100 → initial 500 sh @ 0.2 ATR. Small notional, so the
 *     DOUBLE's 1x-notional and 4R gates have room.
 *   - `riskUSD` $100 ≥ the DOUBLE's incremental risk ($100) and > 0, so the VWAP add can size.
 *   - Prices drift DOWN (favourable for a short) and stay well below the ~100.0 protective
 *     stops, so no leg is triggered by the scripted path.
 */
export const DEFAULT_VISUAL_PARAMS: VisualParams = {
  startingBalanceUSD: 1_000_000,
  riskPercent: 0.01,
  riskUSD: 100,
  levelPrice: LEVEL_PRICE,
  entryPrice: 99.8,
  atr: 0.2,
  doublePrice: 99.75,
  vwap: 99.73,
  vwapAddPrice: 99.7,
  refusedPrice: 99.72,
};

/** A marker drawn on the chart at a real execution / refusal price. */
export interface LabMarker {
  readonly kind: 'ENTRY' | 'ADD' | 'REFUSED';
  readonly price: number;
  readonly atMs: number;
  /** Index of the candle this marker belongs to (for chart placement). */
  readonly barIndex: number;
  /** Add counter value AFTER this marker (0 for ENTRY). */
  readonly addCount: number;
  readonly label: string;
  /** Reason code for a refusal (e.g. ADD_LIMIT_EXCEEDED); undefined for fills. */
  readonly reasonCode?: string;
  readonly reason?: string;
}

/** A compact, renderable snapshot of the position at one step. */
export interface LabPosition {
  readonly direction: 'LONG' | 'SHORT';
  readonly quantity: number;
  readonly averageEntry: number;
  readonly currentPrice: number;
  readonly openPnL: number;
  readonly openR: number;
  readonly addCount: number;
  readonly lotCount: number;
  /** 1R risk in dollars for the current open quantity (shares × ATR). */
  readonly riskUSD: number;
  readonly stops: readonly StopLeg[];
}

/** One step's view: what the chart reveals and what the engine did. */
export interface LabStepView {
  readonly index: number;
  readonly label: string;
  readonly atMs: number;
  /** Number of candles revealed through this step (the chart never shows future bars). */
  readonly visibleBarCount: number;
  readonly markers: readonly LabMarker[];
  readonly position: LabPosition | null;
  readonly addCount: number;
  /** Events the engine produced during THIS step. */
  readonly events: readonly ExecutionEvent[];
  readonly refusalCodes: readonly string[];
}

/**
 * Scenario status. The lab NEVER shows a verdict before the relevant work has happened:
 * `NOT_RUN` until the first step, `IN_PROGRESS` while steps remain, and only then `PASS`/`FAIL`.
 */
export type LabStatus = 'NOT_RUN' | 'IN_PROGRESS' | 'PASS' | 'FAIL';

/** Did the engine accept the action of a step, refuse it, or do nothing? */
export type LabOutcome = 'NONE' | 'ACCEPTED' | 'REFUSED';

/** Final expected-vs-actual comparison. Only ever contains checks for steps that HAVE run. */
export interface LabResult {
  readonly status: LabStatus;
  readonly checks: readonly { readonly name: string; readonly pass: boolean; readonly detail: string }[];
  readonly pass: boolean;
  readonly addCountFinal: number;
  readonly quantityFinal: number;
  readonly refusalCodes: readonly string[];
}

/** A plain-language account of what ONE executed step did. */
export interface LabStepSummary {
  readonly index: number;
  readonly label: string;
  readonly outcome: LabOutcome;
  /** One short sentence the user reads first (accepted / refused). */
  readonly headline: string;
  /** The longer "why" behind the headline. */
  readonly explanation: string;
  /** Machine-readable code, kept for the expandable technical details. Undefined when accepted. */
  readonly code?: string;
  /** The engine's own reason sentence, shown only in expandable technical details. */
  readonly raw?: string;
}

/**
 * Translate an engine reason code into the sentence a trader should read.
 *
 * The raw codes stay available in the expandable details — they are useful for a bug report but
 * they are not an explanation. `ADD_LIMIT_EXCEEDED` in particular must read as the RULE, not as a
 * token.
 */
export function explainReasonCode(code: string): string {
  switch (code) {
    case 'ADD_LIMIT_EXCEEDED':
      return 'Third add rejected: maximum two adds per trade.';
    case 'DOUBLE_RISK_BUDGET_EXCEEDED':
      return 'Add rejected: the risk budget for this entry is too small to size it.';
    case 'DOUBLE_POSITION_EXPOSURE_EXCEEDED':
      return 'Add rejected: the position would exceed the 1x cash notional limit.';
    case 'DOUBLE_TOTAL_RISK_EXCEEDED':
      return 'Add rejected: total open risk would exceed the 4R cap.';
    case 'DOUBLE_NO_POSITION':
      return 'Add rejected: there is no open position to double.';
    case 'DOUBLE_ATR_UNAVAILABLE':
      return 'Add rejected: the ATR needed to size the add and place its stop is unavailable.';
    case 'DUPLICATE_SIGNAL':
      return 'Ignored: this add was already attempted for the current sequence.';
    case 'ADD_STOP_UNBUILDABLE':
      return 'Add rejected: the protective stop could not be built at a valid price.';
    case 'STOP_STRUCTURE_UNBUILDABLE':
      return 'Rejected: the protective stop structure could not be built at a valid price.';
    default:
      return 'Action refused by the engine.';
  }
}

/**
 * Explain one EXECUTED step in plain language. Refusals lead with the human sentence and keep the
 * technical code + the engine's raw reason for the expandable details, so the UI never shows a raw
 * token where an explanation belongs — and never invents an explanation for a step that did not run.
 */
export function summarizeStep(view: LabStepView): LabStepSummary {
  const fill = view.events.find(
    (e) => e.kind === 'ENTRY' || e.kind === 'ADD' || e.kind === 'VWAP_ADD' || e.kind === 'VWAP_REENTRY'
  );
  const refusal = view.events.find((e) => e.kind === 'NO_TRADE');
  const base = { index: view.index, label: view.label };

  if (fill?.kind === 'ENTRY') {
    const qty = fill.quantity ?? 0;
    const price = fill.fillPrice ?? fill.triggerPrice ?? 0;
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — ${fill.direction ?? 'SHORT'} entry filled: ${qty} shares @ ${price.toFixed(2)}`,
      explanation:
        `The Hammer setup confirmed on the key level, so the engine opened the trade sequence. ` +
        `An initial entry is NOT an add, so the counter stays ${view.addCount}/2.`,
      code: fill.reasonCode,
      raw: fill.reason,
    };
  }

  if (fill?.kind === 'ADD' || fill?.kind === 'VWAP_ADD' || fill?.kind === 'VWAP_REENTRY') {
    const qty = fill.quantity ?? 0;
    const price = fill.fillPrice ?? fill.triggerPrice ?? 0;
    return {
      ...base,
      outcome: 'ACCEPTED',
      headline: `Accepted — add ${view.addCount}/2 filled: ${qty} shares @ ${price.toFixed(2)}`,
      explanation:
        `The engine's own add path approved this position increase and counted it, moving the ` +
        `counter to ${view.addCount}/2. A trade sequence allows a maximum of two adds.`,
      code: fill.reasonCode,
      raw: fill.reason,
    };
  }

  if (refusal) {
    return {
      ...base,
      outcome: 'REFUSED',
      headline: explainReasonCode(refusal.reasonCode),
      explanation: refusal.reason,
      code: refusal.reasonCode,
      raw: refusal.reason,
    };
  }

  return {
    ...base,
    outcome: 'NONE',
    headline: 'No action taken',
    explanation: 'The engine produced no fill and no refusal during this step.',
  };
}

interface StepDef {
  readonly label: string;
  readonly atMs: number;
  /** How many candles this step reveals (cumulative target is tracked by the runner). */
  readonly revealBars: number;
  readonly run: (engine: PaperExecutionEngine, p: VisualParams, symbol: string) => readonly ExecutionEvent[];
}

const SYMBOL = TRADE_SYMBOL;

/** The setup portion: a real Hammer short, built by the shared fixture the engine tests use. */
function setupBars(p: VisualParams): CandleBar[] {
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

/** One simple 1-minute progression candle centred on `price`, for the chart after the setup. */
function progressCandle(minute: number, price: number, p: VisualParams): CandleBar {
  return {
    symbol: SYMBOL,
    timeframe: '1m',
    timestamp: atEtMinute(minute),
    open: price + 0.02,
    high: price + 0.05,
    low: price - 0.05,
    close: price,
    volume: 6000,
    vwap: p.vwap,
  };
}

/** The full progression candles (revealed one per step after the setup). */
function progressionBars(p: VisualParams): CandleBar[] {
  return [
    progressCandle(FIRST_CANDLE + 4, p.doublePrice, p),
    progressCandle(FIRST_CANDLE + 5, p.vwapAddPrice, p),
    progressCandle(FIRST_CANDLE + 6, p.refusedPrice, p),
  ];
}

/** The scripted steps, in order. Each drives real engine calls at a pinned timestamp. */
function stepsFor(p: VisualParams): StepDef[] {
  // Timestamps align to the candle minutes so the chart, the markers and the timeline all
  // agree: the entry closes the rejection candle, then one progression candle per add.
  const entryAt = atEtMinute(FIRST_CANDLE + 3); // rejection close
  const doubleAt = atEtMinute(FIRST_CANDLE + 4);
  const vwapAt = atEtMinute(FIRST_CANDLE + 5);
  const refusedAt = atEtMinute(FIRST_CANDLE + 6);
  const bars = setupBars(p);
  const confirmations = new Map([[ 'lvl-1', [BEARISH_CONFIRMATION] ]]);
  const levels = [hammerLevel('lvl-1', SYMBOL)];

  return [
    {
      label: `ENTRY — Hammer SHORT ${p.entryPrice.toFixed(2)} on the ${p.levelPrice} level`,
      atMs: entryAt,
      revealBars: bars.length,
      run: (engine) => {
        engine.onPrice({ symbol: SYMBOL, price: p.entryPrice, atMs: entryAt });
        const result = engine.evaluate({
          symbol: SYMBOL,
          price: p.entryPrice,
          atr: p.atr,
          vwap: null,
          bars,
          armedLevels: levels,
          extraConfirmationsByLevel: confirmations,
          atMs: entryAt,
        });
        return result.events;
      },
    },
    {
      label: `ADD 1/2 — manual DOUBLE at ${p.doublePrice.toFixed(2)}`,
      atMs: doubleAt,
      revealBars: 1,
      run: (engine) => {
        engine.onPrice({ symbol: SYMBOL, price: p.doublePrice, atMs: doubleAt });
        return engine.doublePosition(SYMBOL, doubleAt);
      },
    },
    {
      label: `ADD 2/2 — VWAP add on the cross below ${p.vwap.toFixed(2)} at ${p.vwapAddPrice.toFixed(2)}`,
      atMs: vwapAt,
      revealBars: 1,
      run: (engine) => {
        // onPrice moves lastPrice to the double fill, then this print crosses VWAP downward.
        engine.onPrice({ symbol: SYMBOL, price: p.vwapAddPrice, atMs: vwapAt });
        // Provide interesting_volume confirmation for the volume-confirmed VWAP add.
        return engine.evaluateVwapAdd({
          symbol: SYMBOL,
          price: p.vwapAddPrice,
          vwap: p.vwap,
          atr: p.atr,
          atrSource: 'INPUT_OVERRIDE',
          atMs: vwapAt,
          confirmations: [INTERESTING_VOLUME_CONFIRMATION],
        });
      },
    },
    {
      label: `THIRD ADD REFUSED — DOUBLE at ${p.refusedPrice.toFixed(2)} hits the 2/2 limit`,
      atMs: refusedAt,
      revealBars: 1,
      run: (engine) => {
        engine.onPrice({ symbol: SYMBOL, price: p.refusedPrice, atMs: refusedAt });
        return engine.doublePosition(SYMBOL, refusedAt, 'operator attempts a third add');
      },
    },
  ];
}

function settingsFor(p: VisualParams): Partial<PaperSettings> {
  return {
    startingBalanceUSD: p.startingBalanceUSD,
    riskPercent: p.riskPercent,
    riskUSD: p.riskUSD,
  };
}

function toPosition(pos: TickerPosition | null): LabPosition | null {
  if (!pos) return null;
  const risk = pos.stops
    .filter((s) => s.active)
    .reduce((a, s) => a + s.quantity * (s.atrAtStop ?? 0), 0);
  return {
    direction: pos.direction === 'LONG' ? 'LONG' : 'SHORT',
    quantity: pos.quantity,
    averageEntry: pos.averageEntry,
    currentPrice: pos.currentPrice,
    openPnL: pos.openPnL,
    openR: pos.openR,
    addCount: pos.addCount,
    lotCount: pos.lots.filter((l) => l.openQuantity > 0).length,
    riskUSD: risk,
    stops: pos.stops.map((s) => ({ ...s })),
  };
}

/** The runner. One scenario + one isolated engine. `reset()` rebuilds both for an exact replay. */
export class VisualAddLimitRunner {
  private engine: PaperExecutionEngine;
  private params: VisualParams;
  private steps: StepDef[];
  private allBars: CandleBar[];
  private stepIndex = 0;
  private visibleBarCount = 0;
  private readonly markers: LabMarker[] = [];
  private readonly stepViews: LabStepView[] = [];
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | null = null;

  constructor(params: VisualParams = DEFAULT_VISUAL_PARAMS, fixedNowMs: number = atEtMinute(680)) {
    this.params = { ...params };
    this.engine = new PaperExecutionEngine({ settings: settingsFor(this.params), now: () => fixedNowMs });
    this.steps = stepsFor(this.params);
    this.allBars = [...setupBars(this.params), ...progressionBars(this.params)];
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
  getParams(): VisualParams {
    return { ...this.params };
  }
  /** Every candle the scenario can ever show (the chart slices by visibleBarCount). */
  getBars(): readonly CandleBar[] {
    return this.allBars;
  }
  getLevelPrice(): number {
    return this.params.levelPrice;
  }
  getVwap(): number {
    return this.params.vwap;
  }

  /** Apply new parameters and restart from a clean engine (so edits change real outcomes). */
  setParams(params: VisualParams): void {
    this.params = { ...params };
    this.restart();
  }

  /** Rebuild the engine and re-arm the scenario. Used by reset, replay and setParams. */
  restart(): void {
    this.stopPlay();
    const now = () => atEtMinute(680);
    this.engine = new PaperExecutionEngine({ settings: settingsFor(this.params), now });
    this.steps = stepsFor(this.params);
    this.allBars = [...setupBars(this.params), ...progressionBars(this.params)];
    this.stepIndex = 0;
    this.visibleBarCount = 0;
    this.markers.length = 0;
    this.stepViews.length = 0;
  }

  /** Advance one scripted step. Returns the step view, or null when finished. */
  step(): LabStepView | null {
    if (this.stepIndex >= this.steps.length) return null;
    const def = this.steps[this.stepIndex];
    const beforeCount = this.engine.getEvents(SYMBOL).length;
    const produced = def.run(this.engine, this.params, SYMBOL);
    this.visibleBarCount = Math.min(this.allBars.length, this.visibleBarCount + def.revealBars);

    // Record markers from the real events this step produced.
    for (const e of produced) {
      if (e.kind === 'ENTRY') {
        this.markers.push({
          kind: 'ENTRY',
          price: e.fillPrice ?? e.triggerPrice ?? this.params.entryPrice,
          atMs: e.atMs,
          barIndex: this.visibleBarCount - 1,
          addCount: 0,
          label: `ENTRY ${e.direction ?? 'SHORT'} ${e.quantity ?? 0} @ ${(e.fillPrice ?? e.triggerPrice ?? 0).toFixed(2)}`,
        });
      } else if (e.kind === 'ADD' || e.kind === 'VWAP_ADD' || e.kind === 'VWAP_REENTRY') {
        this.markers.push({
          kind: 'ADD',
          price: e.fillPrice ?? e.triggerPrice ?? 0,
          atMs: e.atMs,
          barIndex: this.visibleBarCount - 1,
          addCount: this.engine.getAddCount(SYMBOL),
          label: `${e.kind === 'VWAP_REENTRY' ? 'VWAP RE-ENTRY' : e.kind === 'VWAP_ADD' ? 'VWAP ADD' : 'ADD'} ${this.engine.getAddCount(SYMBOL)}/2 ${e.quantity ?? 0} @ ${(e.fillPrice ?? 0).toFixed(2)}`,
        });
      } else if (e.kind === 'NO_TRADE' && e.reasonCode === 'ADD_LIMIT_EXCEEDED') {
        this.markers.push({
          kind: 'REFUSED',
          price: this.params.refusedPrice,
          atMs: e.atMs,
          barIndex: this.visibleBarCount - 1,
          addCount: this.engine.getAddCount(SYMBOL),
          label: `REFUSED ${e.reasonCode}`,
          reasonCode: e.reasonCode,
          reason: e.reason,
        });
      }
    }

    const events = this.engine.getEvents(SYMBOL).slice(beforeCount);
    const view: LabStepView = {
      index: this.stepIndex,
      label: def.label,
      atMs: def.atMs,
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(this.engine.getPosition(SYMBOL)),
      addCount: this.engine.getAddCount(SYMBOL),
      events,
      // A REFUSAL is a NO_TRADE. Successful fills also carry a reasonCode (ENTRY_HAMMER,
      // MANUAL_DOUBLE, VWAP_ADD …), and those must never be listed as refusals.
      refusalCodes: events.filter((e) => e.kind === 'NO_TRADE').map((e) => e.reasonCode),
    };
    this.stepViews.push(view);
    this.stepIndex += 1;
    return view;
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
  currentView(): LabStepView {
    const last = this.stepViews[this.stepViews.length - 1];
    return {
      index: Math.max(0, this.stepIndex - 1),
      label: last?.label ?? 'Ready — press STEP to run the entry.',
      atMs: atEtMinute(680),
      visibleBarCount: this.visibleBarCount,
      markers: [...this.markers],
      position: toPosition(this.engine.getPosition(SYMBOL)),
      addCount: this.engine.getAddCount(SYMBOL),
      events: last?.events ?? [],
      refusalCodes: last?.refusalCodes ?? [],
    };
  }

  /** Full step history for the timeline. */
  getStepViews(): readonly LabStepView[] {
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
   * `NOT_RUN` before the first step, `IN_PROGRESS` while steps remain, and only once every step
   * has executed does a real `PASS`/`FAIL` verdict exist.
   */
  status(): LabStatus {
    return this.result().status;
  }

  /**
   * Expected-vs-actual checks against the REAL engine state.
   *
   * HONESTY RULE: a check is only ever created for a step that HAS executed. Before the run there
   * are no checks at all (so nothing can show a red ✗ for work that has not happened, and no
   * `undefined` can leak into an "expected" value). Every detail string is built from a real
   * view, so the numbers are always concrete.
   */
  result(): LabResult {
    const checks: { name: string; pass: boolean; detail: string }[] = [];
    const views = this.stepViews;
    const entry = views[0];
    const add1 = views[1];
    const add2 = views[2];
    const refused = views[3];

    const expect = (name: string, cond: boolean, detail: string) => checks.push({ name, pass: cond, detail });

    if (entry) {
      expect(
        'Step 1 opened a SHORT position',
        entry.position?.direction === 'SHORT' && (entry.position?.quantity ?? 0) > 0,
        `direction=${entry.position?.direction ?? 'none'}, quantity=${entry.position?.quantity ?? 0}`
      );
      expect(
        'Entry did not count as an add (0/2)',
        entry.addCount === 0,
        `add count = ${entry.addCount}/2`
      );
    }

    if (add1) {
      expect('First add accepted (1/2)', add1.addCount === 1, `add count = ${add1.addCount}/2`);
      expect(
        'First add increased the quantity',
        (add1.position?.quantity ?? 0) > (entry?.position?.quantity ?? 0),
        `${entry?.position?.quantity ?? 0} -> ${add1.position?.quantity ?? 0} shares`
      );
    }

    if (add2) {
      expect('Second add accepted (2/2)', add2.addCount === 2, `add count = ${add2.addCount}/2`);
      expect(
        'Second add increased the quantity',
        (add2.position?.quantity ?? 0) > (add1?.position?.quantity ?? 0),
        `${add1?.position?.quantity ?? 0} -> ${add2.position?.quantity ?? 0} shares`
      );
    }

    if (refused) {
      expect(
        'Third add refused with ADD_LIMIT_EXCEEDED',
        refused.refusalCodes.includes('ADD_LIMIT_EXCEEDED'),
        `codes=[${refused.refusalCodes.join(', ')}]`
      );
      expect(
        'Refusal left the quantity unchanged',
        (refused.position?.quantity ?? -1) === (add2?.position?.quantity ?? -2),
        `${add2?.position?.quantity ?? -2} -> ${refused.position?.quantity ?? -1} shares`
      );
      expect('Refusal left the add count at 2/2', refused.addCount === 2, `add count = ${refused.addCount}/2`);
      expect(
        'Position still open after the refusal',
        refused.position?.direction === 'SHORT',
        `direction=${refused.position?.direction ?? 'none'}`
      );
    }

    const complete = this.steps.length > 0 && views.length >= this.steps.length;
    const pass = complete && checks.length > 0 && checks.every((c) => c.pass);
    const status: LabStatus =
      views.length === 0 ? 'NOT_RUN' : complete ? (pass ? 'PASS' : 'FAIL') : 'IN_PROGRESS';

    const last = views[views.length - 1];
    return {
      status,
      checks,
      pass,
      addCountFinal: last?.addCount ?? 0,
      quantityFinal: last?.position?.quantity ?? 0,
      refusalCodes: refused?.refusalCodes ?? [],
    };
  }
}
