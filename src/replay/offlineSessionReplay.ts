/**
 * Dizer Trader — OFFLINE SESSION REPLAY (deterministic, paper-only).
 *
 * Reuses the REAL `PaperExecutionEngine` (no second trading engine, no Scenario Lab
 * duplication): a historical 1-minute series is stepped bar-by-bar, oldest first, with
 * the engine receiving ONLY information available at each step — exactly like the live
 * `Terminal.tsx` evaluate path (`price = close`, `atr = null` → canonical ATR(14) from
 * the window, `vwap` from the window only, `feed` empty).
 *
 * HONESTY CONTRACT
 * - Sequential delivery, no future-bar access: step `i` passes `bars.slice(0, i + 1)`.
 * - Indicators are window-pure: VWAP = `calculateVwap(window)`, ATR = engine canonical
 *   from the same window. Nothing is precomputed over the full series.
 * - No fabricated Level 2 / T&S: `feed` is always empty, so L2/T&S-gated confirmations
 *   stay inactive — same as a live session with no depth capability.
 * - Fills are the engine's own trigger fills (fill = trigger price, zero slippage, zero
 *   spread charged). Intrabar ambiguity is STATED: one evaluation per CLOSED bar at its
 *   close, so a stop beyond the close that the bar's high/low touched intrabar but closed
 *   back from is NOT modelled as a stop. Tighten with finer-grained data if needed.
 * - Market-session timestamps and time restrictions are real: `atMs = bar.timestamp`, so
 *   Volcano/Hammer/Floor cutoffs and EOD behave exactly as live.
 * - Isolation: fresh engine per run, injected clock, never touches `PaperTradingStore`,
 *   persistence, providers, or `localStorage`. Safe to run anywhere, including CI.
 * - UI labels: consumers must tag results REPLAY / SIMULATED. This module adds no fills,
 *   positions, or refusals of its own — every event is real engine output.
 */

import { PaperExecutionEngine } from '../paper/engine';
import type { PaperSettings } from '../paper/engine';
import type { ExecutionEvent } from '../paper/types';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel, KeyLevelDirection, KeyLevelId } from '../universe/keyLevels';
import { ALL_KEY_LEVEL_SETUPS } from '../universe/keyLevelSetupPermission';
import type { KeyLevelSetupId } from '../universe/keyLevelSetupPermission';
import { calculateVwap } from '../indicators/calculations';

export const REPLAY_LABEL = 'REPLAY · SIMULATED — not live, not a real fill';

export interface ReplayLevelSpec {
  readonly price: number;
  readonly direction?: KeyLevelDirection;
  readonly setupPermission?: readonly KeyLevelSetupId[];
  readonly label?: string;
}

export interface ReplayStep {
  /** The closed bar this step evaluated. */
  readonly barTimestamp: number;
  readonly close: number;
  /** VWAP computed from bars[0..i] ONLY (null when uncomputable). */
  readonly vwap: number | null;
  /** Signal kind produced by evaluate, if any. */
  readonly signalKind: string | null;
  /** Rejection reason codes from evaluate. */
  readonly rejectionCodes: readonly string[];
  /** Event kinds emitted by evaluate + onPrice at this step. */
  readonly eventKinds: readonly string[];
  /** Position state after this step. */
  readonly position: { readonly direction: string | null; readonly openQty: number };
}

export interface ReplayResult {
  readonly label: string;
  readonly symbol: string;
  readonly steps: readonly ReplayStep[];
  /** Every engine event in order (evaluate + management). */
  readonly events: readonly ExecutionEvent[];
  readonly finalDirection: string | null;
  readonly finalOpenQty: number;
  /** FNV-1a hash over (step, signal, rejections, events, position) — determinism check. */
  readonly determinismHash: string;
}

export interface ReplayRunOptions {
  readonly symbol?: string;
  /** 1-minute bars, oldest first. Must be non-empty and timestamp-ordered. */
  readonly bars: readonly CandleBar[];
  readonly levels: readonly ReplayLevelSpec[];
  readonly settings?: Partial<PaperSettings>;
  /**
   * First bar index to EVALUATE at (management via onPrice still runs every step once
   * a position exists). Defaults to 24 so the volume classifier has its trailing
   * window and ATR(14) is computable — mirroring honest warmup, not look-ahead.
   */
  readonly evaluateFromIndex?: number;
}

let replayLevelSeq = 0;

export function buildReplayLevels(symbol: string, specs: readonly ReplayLevelSpec[]): KeyLevel[] {
  replayLevelSeq += 1;
  const runTag = replayLevelSeq;
  return specs.map((spec, i) => ({
    id: `replay-${runTag}-${i}` as KeyLevelId,
    symbol,
    price: spec.price,
    label: spec.label ?? `replay ${spec.price}`,
    enabled: true,
    source: 'manual' as const,
    armed: true,
    monitoring: true,
    direction: spec.direction ?? 'BOTH',
    setupPermission: [...(spec.setupPermission ?? ALL_KEY_LEVEL_SETUPS)],
    createdAt: 1,
    updatedAt: 1,
  }));
}

function hashString(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Incremental historical replay: the REAL engine, one closed bar per `step()`. */
export class OfflineSessionPlayer {
  readonly symbol: string;
  readonly bars: readonly CandleBar[];
  readonly levels: readonly ReplayLevelSpec[];
  readonly evaluateFromIndex: number;
  private nowMs: number;
  private engine: PaperExecutionEngine;
  private armedLevels: KeyLevel[];
  private index = 0;
  private readonly steps: ReplayStep[] = [];
  private readonly events: ExecutionEvent[] = [];
  private readonly hashParts: string[] = [];

  constructor(private readonly options: ReplayRunOptions) {
    const { bars } = options;
    if (bars.length === 0) throw new Error('OfflineSessionPlayer: empty bars');
    this.bars = bars;
    this.symbol = (options.symbol ?? bars[0].symbol ?? 'SPY').trim().toUpperCase();
    this.levels = options.levels;
    this.evaluateFromIndex = options.evaluateFromIndex ?? 24;
    this.nowMs = bars[0].timestamp;
    this.engine = this.freshEngine();
    this.armedLevels = buildReplayLevels(this.symbol, this.levels);
  }

  private freshEngine(): PaperExecutionEngine {
    const self = this;
    return new PaperExecutionEngine({
      settings: { riskUSD: 10, ...(self.options.settings ?? {}) },
      now: () => self.nowMs,
    });
  }

  /** Bars revealed so far (chart progression). */
  get revealedBars(): CandleBar[] {
    return this.bars.slice(0, this.index) as CandleBar[];
  }

  get cursor(): number {
    return this.index;
  }

  get total(): number {
    return this.bars.length;
  }

  get done(): boolean {
    return this.index >= this.bars.length;
  }

  get completedSteps(): readonly ReplayStep[] {
    return this.steps;
  }

  get allEvents(): readonly ExecutionEvent[] {
    return this.events;
  }

  getPosition(): { readonly direction: string | null; readonly openQty: number } {
    const position = this.engine.getPosition(this.symbol);
    return { direction: position?.direction ?? null, openQty: position?.quantity ?? 0 };
  }

  /** Advance exactly one closed bar. Returns null when the session is exhausted. */
  step(): ReplayStep | null {
    const i = this.index;
    if (i >= this.bars.length) return null;
    const bar = this.bars[i];
    this.nowMs = bar.timestamp;
    const window = this.bars.slice(0, i + 1);
    const vwap = calculateVwap(window)?.value ?? null;

    let signalKind: string | null = null;
    let rejectionCodes: string[] = [];
    const stepEvents: ExecutionEvent[] = [];

    if (i >= this.evaluateFromIndex && this.armedLevels.length > 0) {
      const verdict = this.engine.evaluate({
        symbol: this.symbol,
        price: bar.close,
        atr: null,
        vwap,
        bars: window,
        armedLevels: this.armedLevels,
        atMs: bar.timestamp,
      });
      signalKind = verdict.signal ? `${verdict.signal.setup}:${verdict.signal.direction}` : null;
      rejectionCodes = verdict.rejections.map((r) => r.reasonCode);
      stepEvents.push(...verdict.events);
    }

    if (this.engine.getPosition(this.symbol)) {
      stepEvents.push(
        ...this.engine.onPrice({ symbol: this.symbol, price: bar.close, atMs: bar.timestamp, vwap: vwap ?? undefined })
      );
    }
    // EOD is clock-driven in production (`checkEodDue`); run it per step so a session
    // that extends to/past the close flattens exactly like the live app.
    stepEvents.push(...this.engine.checkEodDue(bar.timestamp));

    this.events.push(...stepEvents);
    const position = this.getPosition();
    const eventKinds = stepEvents.map((e) => e.kind);
    const step: ReplayStep = {
      barTimestamp: bar.timestamp,
      close: bar.close,
      vwap,
      signalKind,
      rejectionCodes,
      eventKinds,
      position,
    };
    this.steps.push(step);
    this.hashParts.push(
      `${i}|${signalKind ?? '-'}|${rejectionCodes.join('+')}|${eventKinds.join('+')}|${position.direction ?? 'FLAT'}:${position.openQty}`
    );
    this.index += 1;
    return step;
  }

  runAll(): ReplayResult {
    while (!this.done) this.step();
    return this.result();
  }

  result(): ReplayResult {
    const position = this.getPosition();
    return {
      label: REPLAY_LABEL,
      symbol: this.symbol,
      steps: [...this.steps],
      events: [...this.events],
      finalDirection: position.direction,
      finalOpenQty: position.openQty,
      determinismHash: hashString(this.hashParts.join('\n')),
    };
  }

  reset(): void {
    this.nowMs = this.bars[0].timestamp;
    this.engine = this.freshEngine();
    this.armedLevels = buildReplayLevels(this.symbol, this.levels);
    this.index = 0;
    this.steps.length = 0;
    this.events.length = 0;
    this.hashParts.length = 0;
  }
}

export function runOfflineSessionReplay(options: ReplayRunOptions): ReplayResult {
  return new OfflineSessionPlayer(options).runAll();
}
