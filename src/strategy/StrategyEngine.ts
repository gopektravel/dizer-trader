import { DecisionLog, DEFAULT_DECISION_LOG_LIMIT } from './DecisionLog';
import type {
  DataValidity,
  DecisionOutcome,
  DecisionRecord,
  EvaluationResult,
  RegisterResult,
  StrategyContext,
  StrategyDefinition,
  StrategyInput,
  StrategySignal,
} from './types';

/**
 * S1 strategy decision core.
 *
 * What this class is
 * ------------------
 * A deterministic dispatcher for pure strategy callbacks. It decides *whether*
 * a strategy should run and *records what happened*. It has no ability to place
 * an order: it holds no broker handle, no execution reference, no market-data
 * subscription and no timer. Its entire surface is registration, activation,
 * evaluation and inspection.
 *
 * Determinism
 * -----------
 * Given the same sequence of `register` / `activate` / `evaluate` calls with
 * the same arguments and the same strategy callbacks, this engine produces an
 * identical sequence of `DecisionRecord` values. It never reads the wall clock
 * for a record, never generates random values, and never embeds a measured
 * duration inside a record. Measured timing lives in `EvaluationTelemetry`,
 * which is returned alongside the record and never stored in the log.
 *
 * Fail-closed validation
 * ----------------------
 * `atMs`, `dataValidity` and the symbol are validated before any callback
 * runs. Anything missing, malformed or out-of-range is refused with a
 * `SKIPPED_INVALID` record and the strategy is never invoked. Note that
 * `FRESH` is a *caller assertion*: the engine cannot and does not verify that
 * the underlying market data is actually fresh.
 *
 * Input isolation
 * ---------------
 * Policy: `StrategyContext.input` is caller-owned. The engine does not copy it
 * and does not retain it after the call returns, so no reference escapes into
 * engine state. Before invoking a strategy the engine deep-freezes the input
 * graph in place. This prevents one strategy from *accidentally* mutating
 * input that a later or concurrent strategy might observe, and it does so with
 * a single traversal instead of one deep copy per strategy.
 *
 * Two consequences the caller must accept:
 *   1. The object graph passed as `input` is frozen and stays frozen after the
 *      call. Treat `input` as immutable data.
 *   2. Because ES modules run in strict mode, an accidental write to a frozen
 *      input throws `TypeError`. That throw is caught and recorded as
 *      `SKIPPED_ERROR`, so a mutation attempt surfaces as an explicit decision
 *      rather than as silent cross-strategy corruption.
 *
 * This is a safety net against *accidents*, not a security boundary. Code
 * running in the same JavaScript process can defeat `Object.freeze` through
 * reflection, and nothing here isolates strategies from one another against
 * hostile code. Do not treat this module as a sandbox.
 *
 * Error containment
 * -----------------
 * A strategy that throws is recorded as `SKIPPED_ERROR`; every other
 * (strategy, symbol) pair keeps working. There is no retry, no circuit breaker
 * and no automatic suspension in S1. A strategy that throws on every tick will
 * therefore produce one `SKIPPED_ERROR` record per evaluation, forever. A
 * future recovery policy (backoff, disable-after-N, quarantine) is deliberately
 * deferred.
 *
 * Out of scope for S1: mutable strategy scratch state, historical replay,
 * backtesting, universe/indicator/market-data wiring, risk and order routing.
 */

/** Longest accepted symbol string after normalisation. */
const SYMBOL_MAX_LENGTH = 32;

/** Every value the engine is willing to accept in `dataValidity`. */
const DATA_VALIDITIES: ReadonlySet<string> = new Set<DataValidity>(['FRESH', 'STALE', 'INVALID']);

interface RegisteredStrategy {
  readonly id: string;
  readonly description: string | undefined;
  readonly evaluate: (input: StrategyInput<never>) => StrategySignal | null;
}

/**
 * Local symbol normaliser.
 *
 * Deliberately duplicated rather than imported: `src/strategy/**` must have
 * zero dependencies outside itself so that its independence from React, Tauri,
 * market data and the legacy engine is mechanically checkable rather than a
 * convention. Mirrors the existing pattern in `src/indicators/IndicatorStore.ts`.
 */
function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toUpperCase();
  if (normalized.length === 0 || normalized.length > SYMBOL_MAX_LENGTH) return null;
  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);
    const isDigit = code >= 48 && code <= 57; // 0-9
    const isUpper = code >= 65 && code <= 90; // A-Z
    const isMark = code === 45 || code === 46 || code === 47 || code === 94; // - . / ^
    if (!isDigit && !isUpper && !isMark) return null;
  }
  return normalized;
}

/**
 * Deep-freezes an object graph in place.
 *
 * Uses `WeakSet` for cycle safety and skips accessor descriptors so that
 * reading a property can never trigger caller-defined getter side effects.
 * Returns the same reference; freezing is observable on the caller's object by
 * design (see the input-isolation policy above).
 */
function deepFreeze(value: unknown, seen: WeakSet<object>): void {
  if (value === null) return;
  const kind = typeof value;
  if (kind !== 'object' && kind !== 'function') return;

  const target = value as unknown as object;
  if (seen.has(target)) return;
  seen.add(target);

  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || !('value' in descriptor)) continue;
    deepFreeze(descriptor.value, seen);
  }

  Object.freeze(target);
}

/** Best-effort, side-effect-free description of an unknown thrown value. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (typeof error.message === 'string' && error.message.length > 0) return error.message;
    return error.name;
  }
  try {
    return Object.prototype.toString.call(error);
  } catch {
    return 'non-descriptible error';
  }
}

/** Side-effect-free description of a rejected value, for record detail. */
function describeValue(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'undefined') return 'undefined';
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return String(value);
  if (kind === 'symbol') return 'symbol';
  if (kind === 'function') return 'function';
  return describeError(value);
}

/** Monotonic-ish timer used only for telemetry, never for records. */
function monotonicNow(): number {
  const perf = globalThis.performance;
  if (perf !== undefined && typeof perf.now === 'function') return perf.now();
  return Date.now();
}

export class StrategyEngine {
  private readonly strategies = new Map<string, RegisteredStrategy>();

  /** Activation is keyed by strategy id, then normalised symbol. */
  private readonly active = new Map<string, Set<string>>();

  private readonly log: DecisionLog;

  private nextSequence = 1;

  constructor(limit: number = DEFAULT_DECISION_LOG_LIMIT) {
    this.log = new DecisionLog(limit);
  }

  /**
   * Register a strategy. Idempotency is by design: re-registering the same id
   * is rejected rather than silently replacing the callback, so a strategy
   * cannot be swapped mid-session while activations for it are live.
   */
  register<TInput>(definition: StrategyDefinition<TInput>): RegisterResult {
    if (definition === null || typeof definition !== 'object') {
      return { ok: false, reason: 'INVALID_ID' };
    }
    const { id, description, evaluate } = definition;
    if (typeof id !== 'string' || id.trim().length === 0) {
      return { ok: false, reason: 'INVALID_ID' };
    }
    if (typeof evaluate !== 'function') {
      return { ok: false, reason: 'INVALID_CALLBACK' };
    }
    if (this.strategies.has(id)) {
      return { ok: false, reason: 'DUPLICATE_ID' };
    }

    this.strategies.set(id, {
      id,
      description,
      evaluate: evaluate as unknown as (input: StrategyInput<never>) => StrategySignal | null,
    });
    return { ok: true };
  }

  /**
   * Activate one strategy for one symbol. Activation is fully independent per
   * (strategy, symbol) pair: enabling `a` for `AAPL` has no effect on `a` for
   * `MSFT` or on `b` for `AAPL`.
   *
   * Returns false (and changes nothing) if the strategy is unknown or the
   * symbol is not a valid symbol string.
   */
  activate(strategyId: string, symbol: string): boolean {
    if (!this.strategies.has(strategyId)) return false;
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return false;

    let symbols = this.active.get(strategyId);
    if (symbols === undefined) {
      symbols = new Set<string>();
      this.active.set(strategyId, symbols);
    }
    symbols.add(normalized);
    return true;
  }

  /** Deactivate one (strategy, symbol) pair. Returns true if it was active. */
  deactivate(strategyId: string, symbol: string): boolean {
    const symbols = this.active.get(strategyId);
    if (symbols === undefined) return false;
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return false;

    const wasActive = symbols.delete(normalized);
    if (symbols.size === 0) this.active.delete(strategyId);
    return wasActive;
  }

  /** Whether one (strategy, symbol) pair is active. */
  isActive(strategyId: string, symbol: string): boolean {
    const symbols = this.active.get(strategyId);
    if (symbols === undefined) return false;
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return false;
    return symbols.has(normalized);
  }

  /**
   * Active strategy ids in activation order.
   *
   * With `symbol`, returns only strategies active for that symbol, in the order
   * those strategies were first activated.
   */
  listActive(symbol?: string): string[] {
    if (symbol === undefined) {
      return Array.from(this.active.keys());
    }
    const normalized = normalizeSymbol(symbol);
    if (normalized === null) return [];
    const out: string[] = [];
    for (const [strategyId, symbols] of this.active) {
      if (symbols.has(normalized)) out.push(strategyId);
    }
    return out;
  }

  /** Read-only accessor for the bounded decision log. */
  getLog(): DecisionLog {
    return this.log;
  }

  /**
   * Evaluate one strategy against one symbol.
   *
   * Returns `undefined` — and writes no record — when the strategy is unknown
   * or the pair is inactive. Inactivity is a scope decision, not a data
   * decision, so it is not logged: otherwise the log would fill with
   * non-events for strategies the caller never enabled.
   *
   * An unusable symbol is different. Activation cannot even be determined for
   * it, so it is refused explicitly with a `SKIPPED_INVALID` record rather than
   * being silently ignored.
   *
   * The context is read exactly once, before the strategy runs. Its `input` is
   * deep-frozen in place before being handed over; see the input-isolation
   * policy on this class.
   */
  evaluate<TInput>(
    strategyId: string,
    context: StrategyContext<TInput>,
  ): EvaluationResult | undefined {
    const definition = this.strategies.get(strategyId);
    if (definition === undefined) return undefined;

    const startedAt = monotonicNow();
    const ctx: StrategyContext<TInput> =
      context !== null && typeof context === 'object' ? context : ({} as StrategyContext<TInput>);
    const finish = (signal: StrategySignal | null, record: DecisionRecord): EvaluationResult => ({
      signal,
      record,
      telemetry: { durationMs: Math.max(0, monotonicNow() - startedAt) },
    });

    // --- Fail-closed: symbol -------------------------------------------------
    const rawSymbol: unknown = ctx.symbol;
    const symbol = normalizeSymbol(rawSymbol);
    if (symbol === null) {
      const record = this.record(
        strategyId,
        StrategyEngine.safeSymbol(rawSymbol),
        0,
        'SKIPPED_INVALID',
        'INVALID_SYMBOL',
        `received ${describeValue(rawSymbol)}`,
      );
      return finish(null, record);
    }

    // --- Scope: activation ---------------------------------------------------
    if (!this.isActive(strategyId, symbol)) return undefined;

    // --- Fail-closed: timestamp ---------------------------------------------
    const atMs: unknown = ctx.atMs;
    if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
      const record = this.record(
        strategyId,
        symbol,
        0,
        'SKIPPED_INVALID',
        'INVALID_TIMESTAMP',
        `received ${describeValue(atMs)}`,
      );
      return finish(null, record);
    }

    // --- Fail-closed: data validity -----------------------------------------
    const validity: unknown = ctx.dataValidity;
    if (typeof validity !== 'string' || !DATA_VALIDITIES.has(validity)) {
      const record = this.record(
        strategyId,
        symbol,
        atMs,
        'SKIPPED_INVALID',
        'UNKNOWN_DATA_VALIDITY',
        `received ${describeValue(validity)}`,
      );
      return finish(null, record);
    }
    if (validity === 'INVALID') {
      const record = this.record(strategyId, symbol, atMs, 'SKIPPED_INVALID', 'DATA_INVALID');
      return finish(null, record);
    }
    if (validity === 'STALE') {
      const record = this.record(strategyId, symbol, atMs, 'SKIPPED_STALE', 'DATA_STALE');
      return finish(null, record);
    }

    // --- Invoke (contained) --------------------------------------------------
    try {
      deepFreeze(ctx.input, new WeakSet<object>());
    } catch (error) {
      const record = this.record(
        strategyId,
        symbol,
        atMs,
        'SKIPPED_ERROR',
        'INPUT_PREPARATION_FAILED',
        describeError(error),
      );
      return finish(null, record);
    }

    const strategyInput: StrategyInput<TInput> = Object.freeze({
      context: ctx,
      symbol,
      strategyId,
    });

    let signal: StrategySignal | null;
    try {
      const produced = definition.evaluate(strategyInput as unknown as StrategyInput<never>);
      // A strategy that returns `undefined` is treated as "no signal", the
      // same as returning `null`. Anything else that is not a signal object is
      // an error, not a silent no-op.
      if (produced === null || produced === undefined) {
        signal = null;
      } else if (typeof produced === 'object' && typeof produced.kind === 'string') {
        signal = produced;
      } else {
        throw new TypeError('strategy must return a StrategySignal or null');
      }
    } catch (error) {
      const record = this.record(
        strategyId,
        symbol,
        atMs,
        'SKIPPED_ERROR',
        'STRATEGY_THREW',
        describeError(error),
      );
      return finish(null, record);
    }

    const record =
      signal === null
        ? this.record(strategyId, symbol, atMs, 'NO_SIGNAL', 'NULL_SIGNAL_RETURNED')
        : this.record(strategyId, symbol, atMs, 'SIGNAL', 'SIGNAL_RETURNED');
    return finish(signal, record);
  }

  /**
   * Append a deterministic record and advance the sequence counter.
   *
   * The caller supplies already-sanitised `symbol` / `atMs` so that no record
   * can ever contain `NaN`, `undefined` or a non-serialisable value.
   */
  private record(
    strategyId: string,
    symbol: string,
    atMs: number,
    outcome: DecisionOutcome,
    reason?: string,
    detail?: string,
  ): DecisionRecord {
    const record: DecisionRecord = {
      sequence: this.nextSequence,
      strategyId,
      symbol,
      atMs,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(detail === undefined ? {} : { detail }),
    };
    this.nextSequence += 1;
    this.log.append(record);
    return record;
  }

  /** Best-effort symbol string for a record about an unusable symbol. */
  private static safeSymbol(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    return raw.trim().toUpperCase().slice(0, SYMBOL_MAX_LENGTH);
  }
}