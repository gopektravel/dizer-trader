/**
 * S1 strategy decision core — type definitions.
 *
 * This module is intentionally dependency-free. It imports nothing (not even
 * another module in this folder) so that `src/strategy/**` can be proven at
 * build time to have no relationship to React, Tauri, brokers, market data or
 * the legacy `src/engine/**` code.
 *
 * Scope (S1):
 *   - Strategies are pure functions of an injected context.
 *   - No market-data wiring, no broker access, no order execution.
 *   - No mutable strategy scratch state (deferred to S2).
 *   - No historical replay / backtesting (deferred).
 */

/**
 * Outcome of a single strategy evaluation.
 *
 * Every outcome the engine can emit is listed here. There is no implicit or
 * "default" path: an evaluation either produces one of these or produces no
 * record at all (an inactive or unregistered pair).
 *
 * Fail-closed semantics: anything the engine cannot positively validate maps
 * to a `SKIPPED_*` outcome and the strategy callback is never invoked.
 */
export type DecisionOutcome =
  | 'SIGNAL'
  | 'NO_SIGNAL'
  | 'SKIPPED_STALE'
  | 'SKIPPED_INVALID'
  | 'SKIPPED_ERROR';

/**
 * Freshness assertion supplied by the caller for the symbol being evaluated.
 *
 * IMPORTANT: `FRESH` is a *caller-supplied assertion*. The strategy decision
 * core never reads a market-data feed, never queries a cache and never
 * verifies freshness itself. It trusts the caller. A caller that reports
 * `FRESH` for data it has not actually validated will produce decisions built
 * on stale or absent data, and nothing in this module can detect that.
 */
export type DataValidity = 'FRESH' | 'STALE' | 'INVALID';

/**
 * Caller-supplied evaluation context.
 *
 * The context is the single source of truth for one evaluation: the symbol is
 * carried here rather than as a second argument to `evaluate`, so a decision
 * can never be recorded against a symbol the strategy did not actually see.
 */
export interface StrategyContext<TInput = unknown> {
  /** Symbol under evaluation. Normalised (trimmed, upper-cased) by the engine. */
  readonly symbol: string;
  /** Opaque, caller-owned payload. Never copied, never retained after the call. */
  readonly input: TInput;
  /** Caller-supplied freshness assertion. See `DataValidity`. */
  readonly dataValidity: DataValidity;
  /** Injectable clock reading in epoch milliseconds. Never read from the wall clock. */
  readonly atMs: number;
}

/**
 * A decision emitted by a strategy.
 *
 * `payload` is intentionally unconstrained: the engine never serialises,
 * clones, inspects or logs it. It is returned to the caller by reference, so
 * non-serialisable values (functions, symbols, cycles, class instances) are
 * perfectly legal. Determinism guarantees cover the *record*, never the
 * payload.
 */
export interface StrategySignal {
  readonly kind: string;
  readonly payload?: unknown;
}

/** Input to a strategy callback. */
export interface StrategyInput<TInput = unknown> {
  readonly context: StrategyContext<TInput>;
  readonly symbol: string;
  readonly strategyId: string;
}

/** A strategy: a pure function from context to signal-or-null. */
export type StrategyFn<TInput = unknown> = (
  input: StrategyInput<TInput>,
) => StrategySignal | null;

/** Registration payload for one strategy. */
export interface StrategyDefinition<TInput = unknown> {
  readonly id: string;
  readonly description?: string;
  readonly evaluate: StrategyFn<TInput>;
}

/** Result of `register`. */
export type RegisterResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'DUPLICATE_ID' | 'INVALID_ID' | 'INVALID_CALLBACK' };

/**
 * The deterministic part of an evaluation.
 *
 * Everything here is a function of (sequence, strategyId, symbol, atMs,
 * outcome, reason, detail). It contains no timing samples, no random values
 * and no wall-clock reads, so identical evaluation sequences produce identical
 * records.
 */
export interface DecisionRecord {
  /** Monotonic per-engine counter; defines log ordering. */
  readonly sequence: number;
  readonly strategyId: string;
  readonly symbol: string;
  readonly atMs: number;
  readonly outcome: DecisionOutcome;
  /** Stable machine-readable reason code. Never free text unless from an error. */
  readonly reason?: string;
  /** Short human-readable detail. Only populated for SKIPPED_ERROR. */
  readonly detail?: string;
}

/**
 * Nondeterministic telemetry, deliberately kept *outside* `DecisionRecord`.
 *
 * Contains a measured wall-clock duration and is therefore never persisted,
 * hashed or compared for determinism.
 */
export interface EvaluationTelemetry {
  readonly durationMs: number;
}

/**
 * Return value of a successful or skipped evaluation.
 *
 * Deliberately not generic: the signal payload is `unknown` by design, and the
 * caller-supplied input type is recovered from the `evaluate` signature rather
 * than threaded through the result.
 */
export interface EvaluationResult {
  readonly signal: StrategySignal | null;
  readonly record: DecisionRecord;
  readonly telemetry: EvaluationTelemetry;
}

/** Filter accepted by `DecisionLog.filterBy`. */
export interface DecisionFilter {
  readonly strategyId?: string;
  readonly symbol?: string;
  readonly outcome?: DecisionOutcome;
}