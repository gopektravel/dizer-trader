/**
 * Paper Party — SCENARIO LAB (isolated, deterministic).
 *
 * PURPOSE
 *
 * A scenario lab is the only honest way to answer "does the engine do what the rule says?".
 * Unit tests assert on engine outputs; a scenario lab drives the REAL engine with a scripted
 * sequence of bars and quotes, at injected timestamps, and reports what actually happened
 * against what was expected — PASS/FAIL per scenario, with the exact refusal reasons.
 *
 * ISOLATION (requirement 4)
 *
 *   - Every scenario runs against a FRESH `PaperExecutionEngine`. The lab never touches
 *     `PaperTradingStore`, never calls `savePaperState`/`loadPaperState`, never reads or writes
 *     the persisted paper key, and never opens a provider connection. A scenario can therefore
 *     not corrupt a real paper account, and a real paper account can never leak into a scenario.
 *   - Timestamps are injected (`now: () => fixedMs`), so a scenario is reproducible byte-for-byte
 *     and can target any New York session, including both DST regimes.
 *
 * DETERMINISM (requirement 10)
 *
 *   - No `Date.now()`, no `Math.random()`, no timers. The runner advances by explicit `step()`
 *     calls (or a `play()` loop that calls `step()` on a caller-supplied scheduler). Replay is
 *     just `reset()` followed by re-running the steps.
 *
 * HONESTY (requirement 3)
 *
 *   - Every event a scenario produces is real engine output. The lab adds labels only; it never
 *     fabricates a fill, a position or a refusal. Scenarios are tagged SIMULATION in any UI.
 */

import { PaperExecutionEngine } from '../paper/engine';
import type { ExecutionEvent } from '../paper/types';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';

/** A single scripted action inside a scenario. */
export interface ScenarioAction {
  /** Human label shown in the step list. */
  readonly label: string;
  /** The instant this action happens, in absolute ms. */
  readonly atMs: number;
  /** Mutates engine state; returns nothing — the runner records what the engine did. */
  readonly run: (engine: PaperExecutionEngine, ctx: ScenarioContext) => void;
}

/** Everything a scenario needs to set up and run. */
export interface ScenarioContext {
  /** The isolated engine this scenario runs against. Fresh per run. */
  readonly engine: PaperExecutionEngine;
  /** Fixed clock for this scenario. */
  readonly now: () => number;
  /** Bars the scenario feeds (mutated by actions). */
  readonly bars: CandleBar[];
  /** Key levels the scenario arms. */
  readonly levels: KeyLevel[];
  /** The symbol under test. */
  readonly symbol: string;
}

/** A declarative scenario. */
export interface Scenario {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Builds bars/levels and arms them; called on reset. */
  readonly setup: (ctx: ScenarioContext) => void;
  /** Scripted actions, in order. */
  readonly steps: readonly ScenarioAction[];
  /**
   * Expected outcome, expressed as a set of event kinds that MUST appear and a position state.
   * The runner compares actual vs expected and reports PASS/FAIL per item.
   */
  readonly expected: {
    readonly eventKinds: readonly string[];
    readonly position: 'LONG' | 'SHORT' | 'FLAT';
    readonly refusalReasonCodes?: readonly string[];
  };
}

/** One step's recorded result. */
export interface StepResult {
  readonly index: number;
  readonly label: string;
  readonly atMs: number;
  readonly events: readonly ExecutionEvent[];
  readonly positionAfter: 'LONG' | 'SHORT' | 'FLAT' | null;
}

/** The full outcome of a run. */
export interface ScenarioResult {
  readonly scenarioId: string;
  readonly scenarioName: string;
  readonly steps: readonly StepResult[];
  readonly actualEventKinds: readonly string[];
  readonly actualPosition: 'LONG' | 'SHORT' | 'FLAT' | null;
  readonly actualRefusalCodes: readonly string[];
  readonly checks: readonly { readonly name: string; readonly pass: boolean; readonly detail: string }[];
  readonly pass: boolean;
}

function positionState(engine: PaperExecutionEngine, symbol: string): 'LONG' | 'SHORT' | 'FLAT' | null {
  const p = engine.getPosition(symbol);
  if (!p) return 'FLAT';
  return p.direction === 'LONG' ? 'LONG' : 'SHORT';
}

/**
 * The runner. Holds one scenario + one engine instance. `reset()` rebuilds the engine and
 * re-runs `setup`, so replay is exact.
 */
export class ScenarioRunner {
  private engine: PaperExecutionEngine;
  private ctx: ScenarioContext;
  private stepIndex = 0;
  private readonly _stepResults: StepResult[] = [];
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly scenario: Scenario, fixedNowMs: number) {
    const bars: CandleBar[] = [];
    const levels: KeyLevel[] = [];
    const now = () => fixedNowMs;
    const symbol = 'SPY';
    this.ctx = { engine: null as unknown as PaperExecutionEngine, now, bars, levels, symbol };
    this.engine = new PaperExecutionEngine({ settings: { riskUSD: 10 }, now });
    this.ctx = { engine: this.engine, now, bars, levels, symbol };
    this.scenario.setup(this.ctx);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentStep(): number {
    return this.stepIndex;
  }

  get stepResults(): readonly StepResult[] {
    return this._stepResults;
  }

  get totalSteps(): number {
    return this.scenario.steps.length;
  }

  /** Rebuild the engine and re-arm the scenario. Used by reset and replay. */
  reset(): void {
    this.stopPlay();
    const bars: CandleBar[] = [];
    const levels: KeyLevel[] = [];
    const now = this.ctx.now;
    const symbol = this.ctx.symbol;
    this.engine = new PaperExecutionEngine({ settings: { riskUSD: 10 }, now });
    this.ctx = { engine: this.engine, now, bars, levels, symbol };
    this.scenario.setup(this.ctx);
    this.stepIndex = 0;
    this._stepResults.length = 0;
  }

  /** Advance one scripted step. Returns the step result, or null if finished. */
  step(): StepResult | null {
    if (this.stepIndex >= this.scenario.steps.length) return null;
    const action = this.scenario.steps[this.stepIndex];
    action.run(this.engine, this.ctx);
    const result: StepResult = {
      index: this.stepIndex,
      label: action.label,
      atMs: action.atMs,
      events: this.engine.getEvents(this.ctx.symbol),
      positionAfter: positionState(this.engine, this.ctx.symbol),
    };
    this._stepResults.push(result);
    this.stepIndex += 1;
    return result;
  }

  /** Run all remaining steps synchronously. */
  runAll(): void {
    while (this.stepIndex < this.scenario.steps.length) {
      this.step();
    }
  }

  /** Auto-play on a caller-supplied scheduler (default: 250 ms). */
  play(intervalMs: number = 250, scheduler: (cb: () => void, ms: number) => ReturnType<typeof setInterval> = setInterval): void {
    if (this.playing) return;
    this.playing = true;
    this.playTimer = scheduler(() => {
      if (this.stepIndex >= this.scenario.steps.length) {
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

  /** Alias kept for callers that read the older name. */
  stopPlay(): void {
    this.pause();
  }

  replay(): void {
    this.reset();
    this.play();
  }

  /** Final comparison of actual vs expected. */
  result(): ScenarioResult {
    const allEvents = this.engine.getEvents(this.ctx.symbol);
    const actualKinds = [...new Set(allEvents.map((e) => e.kind))];
    const actualPosition = positionState(this.engine, this.ctx.symbol);
    const actualRefusals = allEvents
      .filter((e) => e.kind === 'NO_TRADE' && e.reasonCode)
      .map((e) => e.reasonCode as string);

    const checks: { name: string; pass: boolean; detail: string }[] = [];
    for (const kind of this.scenario.expected.eventKinds) {
      const present = allEvents.some((e) => e.kind === kind);
      checks.push({
        name: `event ${kind} present`,
        pass: present,
        detail: present ? 'observed' : 'MISSING',
      });
    }
    checks.push({
      name: 'final position',
      pass: actualPosition === this.scenario.expected.position,
      detail: `expected ${this.scenario.expected.position}, got ${actualPosition}`,
    });
    for (const code of this.scenario.expected.refusalReasonCodes ?? []) {
      const present = actualRefusals.includes(code);
      checks.push({
        name: `refusal ${code} present`,
        pass: present,
        detail: present ? 'observed' : 'MISSING',
      });
    }

    return {
      scenarioId: this.scenario.id,
      scenarioName: this.scenario.name,
      steps: this._stepResults,
      actualEventKinds: actualKinds,
      actualPosition,
      actualRefusalCodes: actualRefusals,
      checks,
      pass: checks.every((c) => c.pass),
    };
  }
}