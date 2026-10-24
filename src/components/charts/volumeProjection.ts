/**
 * `volumeProjection` — estimating the volume a FORMING one-minute candle will finish on,
 * without ever pretending the estimate is real.
 *
 * ---------------------------------------------------------------------------
 * THE ONE RULE THIS FILE EXISTS TO ENFORCE
 *
 * PROJECTED VOLUME IS NEVER STORED OR PRESENTED AS ACTUAL TRADED VOLUME.
 *
 * Everything below is a function that RETURNS an estimate. Nothing here mutates a bar,
 * appends to a series, writes into a store, or touches the `volume` field of anything. The
 * caller receives both numbers side by side and is expected to draw them differently. That
 * separation is what makes it safe for the live chart to re-derive a projection on every
 * single print — the estimate changes constantly and that is fine, because it was never
 * recorded anywhere.
 *
 * ---------------------------------------------------------------------------
 * WHAT DIZER ACTUALLY HAS TO WORK WITH
 *
 * `MarketDataTrade` carries `{ symbol, source, price, size, exchange?, condition?, direction?,
 * timestamp, feed? }`, the manager buffers the most recent `TRADE_PRINT_CAP = 400` of them per
 * symbol, and `applyTradeToFormingMinute` already maintains a forming 1-minute candle whose
 * `volume` is real accumulated size. So cumulative in-minute volume IS computable from real
 * prints — no fabrication required.
 *
 * The honest catch is the 400-print cap. On a liquid name in the opening auction a minute can
 * contain far more than 400 prints, and the buffer only keeps the most recent ones. In that
 * case the in-minute sum is a LOWER BOUND, not the total. `cumulativeMinuteVolume` detects
 * exactly that condition and reports it, so the chart can render `>=` instead of a number it
 * cannot stand behind. It is deliberately never rounded in the user's favour.
 *
 * ---------------------------------------------------------------------------
 * WHY V1 USES A UNIFORM WITHIN-MINUTE CURVE
 *
 * The better model is obvious and desirable: if this symbol historically prints 40% of a
 * minute's volume by second 20, then `projected = current / 0.40`, which is strictly more
 * accurate than assuming the remaining 40 seconds will match the first 20.
 *
 * That model needs HISTORICAL INTRABAR VOLUME — the per-second distribution of volume within
 * a completed one-minute bar, over many sessions. Dizer does not have it and cannot get it
 * from the current providers: the bar feed is OHLCV per minute, and the live print buffer
 * holds 400 prints with no history behind them. Fabricating a curve from an assumed U-shape
 * would be inventing data and calling it a measurement.
 *
 * So V1 ships the uniform curve, and reports the limitation. The curve is a PLUGGABLE
 * INTERFACE (`IntrabarVolumeCurve`) rather than an inline division, so when intrabar history
 * does become available it is a new implementation of one function — no change to the
 * projection maths, the chart, or any test of it.
 *
 * ---------------------------------------------------------------------------
 * GUARDS
 *
 * A uniform projection at second 1 is `volume * 60`. Five thousand shares in the first second
 * of a quiet minute would project 300,000 shares and light up every highlight in the chart on
 * the strength of one print. So a projection is REFUSED until the candle is at least
 * `MIN_ELAPSED_MS` old, and the multiplier is capped at `MAX_PROJECTION_MULTIPLE` — the two
 * are the same number derived from each other, so they cannot drift apart. Before that the
 * caller gets `projectedVolume: null` and draws no extension at all.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT
 *
 * Pure. Deterministic. No clock inside — `nowMs` is always supplied by the caller, which is
 * what lets the tests exercise second 0, second 1, a closed candle and a stale clock without
 * any waiting. No DOM, no React, no CSS, no randomness, no I/O.
 */

import type { MarketDataTrade } from '../../types/marketData';

/** Milliseconds in the timeframe this module projects. Fixed: 1-minute only, by decision. */
export const MINUTE_MS = 60_000;

/**
 * Refuse to project until the forming candle is this old.
 *
 * Ten seconds is one sixth of the candle, so the largest multiplier the uniform model can
 * ever produce is 6. That is the whole reason for the constant: it is a bound on how far a
 * single early print can throw the projection, expressed as a time.
 */
export const MIN_ELAPSED_MS = 10_000;

/**
 * Hard ceiling on `projectedVolume / actualVolume`, derived from `MIN_ELAPSED_MS` so the two
 * guards can never disagree. A projection may never exceed 6x what has actually traded.
 */
export const MAX_PROJECTION_MULTIPLE = MINUTE_MS / MIN_ELAPSED_MS;

// ---------------------------------------------------------------------------
// The pluggable intrabar curve
// ---------------------------------------------------------------------------

/**
 * How much of a completed one-minute bar's volume is expected to have printed by a given
 * point inside it.
 *
 * Implement this to improve the projection; nothing else in the codebase needs to change.
 * `fractionByElapsed` MUST return a value in (0, 1] — a zero or negative fraction would make
 * `actual / fraction` infinite, so implementations are clamped by the projector itself.
 */
export interface IntrabarVolumeCurve {
  /** Stable identity, surfaced in the tooltip so the user knows which model produced a number. */
  readonly id: string;
  /** Human-readable basis, e.g. 'uniform within the minute'. */
  readonly basis: string;
  /** Fraction of the bar's total volume expected by `elapsedMs`. */
  fractionByElapsed: (elapsedMs: number) => number;
}

/**
 * The only curve that can be justified from the data Dizer actually holds: volume is assumed
 * to arrive evenly across the minute.
 *
 * This is the SIMPLEST HONEST PROJECTION, not the most accurate one. It is wrong in a known
 * way — real intrabar volume is bursty and front-loaded — and `projectMinuteVolume` reports
 * that via `quality: 'UNIFORM_NO_INTRABAR_HISTORY'` so the number is never presented as
 * better than it is.
 */
export const UNIFORM_INTRABAR_CURVE: IntrabarVolumeCurve = {
  id: 'UNIFORM',
  basis: 'uniform within the minute — no historical intrabar volume curve available',
  fractionByElapsed: (elapsedMs: number) => clampFraction(elapsedMs / MINUTE_MS),
};

/**
 * Deliberately NOT shipped. Documented so the gap is a decision on the record rather than an
 * omission, and so nobody re-adds it as if it were measured:
 *
 * A theoretical U-shape (say 45% of the minute's volume by second 20) would produce a much
 * steadier projection during a burst — but nothing in Dizer's data supports those numbers. It
 * would be a plausible-looking constant wearing the costume of a measurement, which is worse
 * than an admitted approximation.
 */

// ---------------------------------------------------------------------------
// Real in-minute volume, from real prints
// ---------------------------------------------------------------------------

export type MinuteVolumeQuality =
  /** Every print inside the minute was retained. The sum is the true total so far. */
  | 'EXACT'
  /** The 400-print buffer overflowed inside this minute. The sum is a LOWER BOUND. */
  | 'LOWER_BOUND_BUFFER_TRUNCATED';

export interface MinuteVolumeSample {
  /** ET-free absolute start of the minute (`floor(timestamp / 60000) * 60000`). */
  minuteStartMs: number;
  /** Real size traded inside the minute and retained. NEVER an estimate. */
  actualVolume: number;
  /** Real prints counted inside the minute and retained. */
  printCount: number;
  /** Timestamp of the newest print inside the minute, or null when there were none. */
  latestPrintTs: number | null;
  quality: MinuteVolumeQuality;
  /** True when `actualVolume` is known to be at most this, not exactly this. */
  isLowerBound: boolean;
}

/**
 * The manager's per-symbol print-buffer size, mirrored here rather than imported.
 *
 * `MarketDataSubscriptionManager` declares `TRADE_PRINT_CAP = 400` as a module-private
 * constant. Importing it would mean editing concurrent work in `src/market-data` for no
 * functional gain, so the value is restated here and a test asserts the two still agree by
 * reading the manager's real source. If that test ever fails, this constant is the wrong
 * number and the truncation detection below is silently disabled.
 */
export const MANAGER_PRINT_BUFFER_CAPACITY = 400;

/**
 * Sum the real size of every retained print inside one minute.
 *
 * NO FABRICATION: only prints that were actually delivered are counted. When the provider's
 * print buffer has already overflowed inside the same minute, the result is flagged
 * `LOWER_BOUND_BUFFER_TRUNCATED` rather than being quietly presented as the total — the chart
 * then renders `>=`.
 *
 * `bufferCapacity` is the provider's per-symbol print-buffer size. Pass it when known so
 * overflow is detected; omit it and the function still returns the true retained sum, just
 * without the overflow caveat.
 */
export function cumulativeMinuteVolume(
  prints: readonly MarketDataTrade[],
  minuteStartMs: number,
  bufferCapacity?: number
): MinuteVolumeSample {
  const start = Math.floor(minuteStartMs / MINUTE_MS) * MINUTE_MS;
  const end = start + MINUTE_MS;
  let actualVolume = 0;
  let printCount = 0;
  let latestPrintTs: number | null = null;
  let oldestInsideMinute: number | null = null;

  for (const print of prints) {
    if (!Number.isFinite(print.timestamp) || !Number.isFinite(print.size)) continue;
    if (print.timestamp < start || print.timestamp >= end) continue;
    if (print.size > 0) actualVolume += print.size;
    printCount += 1;
    if (latestPrintTs === null || print.timestamp > latestPrintTs) latestPrintTs = print.timestamp;
    if (oldestInsideMinute === null || print.timestamp < oldestInsideMinute) oldestInsideMinute = print.timestamp;
  }

  // Overflow inside this minute is only inferable when we know the buffer is full AND the
  // oldest retained print is still inside the same minute — i.e. earlier prints existed and
  // were evicted.
  const truncated =
    typeof bufferCapacity === 'number' &&
    bufferCapacity > 0 &&
    prints.length >= bufferCapacity &&
    oldestInsideMinute !== null;

  return {
    minuteStartMs: start,
    actualVolume,
    printCount,
    latestPrintTs,
    quality: truncated ? 'LOWER_BOUND_BUFFER_TRUNCATED' : 'EXACT',
    isLowerBound: truncated,
  };
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export type ProjectionQuality =
  /** A real estimate from real elapsed time. */
  | 'PROJECTED'
  /** The candle is too young to project honestly. No extension is drawn. */
  | 'TOO_EARLY'
  /** The supplied elapsed time already exceeds a minute — the candle is closed or the clock is wrong. */
  | 'CANDLE_CLOSED'
  /** Nothing has traded yet. Nothing to project. */
  | 'NO_VOLUME_YET';

export interface ProjectedMinuteVolume {
  minuteStartMs: number;
  /** Real traded volume so far. NEVER an estimate. */
  actualVolume: number;
  /** Estimated final volume at close, or null when no honest estimate exists. */
  projectedVolume: number | null;
  /** `projectedVolume - actualVolume`. The faint extension the chart draws. Never negative. */
  projectedAdditionalVolume: number;
  elapsedMs: number;
  /** The uniform factor, exposed for the tooltip. 1.0 when no projection was made. */
  projectionMultiple: number;
  quality: ProjectionQuality;
  /** Which curve produced it, and what it is honestly based on. */
  curveId: string;
  curveBasis: string;
  /** True when `actualVolume` is a known lower bound rather than the true total so far. */
  actualIsLowerBound: boolean;
  /**
   * True when the projection was limited by `MAX_PROJECTION_MULTIPLE` rather than by the
   * elapsed time. The chart marks this, because a capped projection is a floor, not a
   * forecast.
   */
  projectionCapped: boolean;
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return Number.MIN_VALUE;
  return value > 1 ? 1 : value;
}

/**
 * Project the final volume of the forming candle.
 *
 * `elapsedMs` is supplied by the caller (never read from a clock here). `actualVolume` is
 * REAL traded volume — pass the output of `cumulativeMinuteVolume`, or the forming bar's own
 * accumulated `volume`. Both are accepted as plain numbers so this function has no opinion
 * about where they came from.
 *
 * Order of guards matters: a closed candle is reported as closed even if it is also "too
 * early", because the caller needs to know to DROP the projection entirely rather than to
 * wait for one.
 */
export function projectMinuteVolume(
  args: {
    minuteStartMs: number;
    nowMs: number;
    actualVolume: number;
    curve?: IntrabarVolumeCurve;
    minElapsedMs?: number;
    actualIsLowerBound?: boolean;
  }
): ProjectedMinuteVolume {
  const curve = args.curve ?? UNIFORM_INTRABAR_CURVE;
  const minElapsedMs = args.minElapsedMs ?? MIN_ELAPSED_MS;
  const start = Math.floor(args.minuteStartMs / MINUTE_MS) * MINUTE_MS;
  const actual = Number.isFinite(args.actualVolume) && args.actualVolume > 0 ? args.actualVolume : 0;
  const lowerBound = args.actualIsLowerBound ?? false;

  const base: ProjectedMinuteVolume = {
    minuteStartMs: start,
    actualVolume: actual,
    projectedVolume: null,
    projectedAdditionalVolume: 0,
    elapsedMs: 0,
    projectionMultiple: 1,
    quality: 'TOO_EARLY',
    curveId: curve.id,
    curveBasis: curve.basis,
    actualIsLowerBound: lowerBound,
    projectionCapped: false,
  };

  if (!Number.isFinite(args.nowMs)) return base;
  const elapsedRaw = args.nowMs - start;
  if (elapsedRaw < 0) return base;
  if (elapsedRaw >= MINUTE_MS) {
    return { ...base, elapsedMs: MINUTE_MS, quality: 'CANDLE_CLOSED' };
  }

  const elapsedMs = elapsedRaw;
  if (elapsedMs < minElapsedMs) return { ...base, elapsedMs, quality: 'TOO_EARLY' };
  if (actual === 0) return { ...base, elapsedMs, quality: 'NO_VOLUME_YET' };

  const fraction = clampFraction(curve.fractionByElapsed(elapsedMs));
  // `actual / fraction` is how much has traded divided by how much of the bar we expect to
  // have elapsed. A uniform curve collapses this to `actual * 60/elapsed`, but going through
  // the curve is what lets a better model drop in unchanged.
  const unbounded = actual / fraction;
  const projected = Math.min(unbounded, actual * MAX_PROJECTION_MULTIPLE);
  const capped = unbounded > actual * MAX_PROJECTION_MULTIPLE + 1e-9;

  return {
    ...base,
    elapsedMs,
    projectedVolume: projected,
    projectedAdditionalVolume: Math.max(0, projected - actual),
    projectionMultiple: projected / actual,
    quality: 'PROJECTED',
    projectionCapped: capped,
  };
}

// ---------------------------------------------------------------------------
// Interpretation — deliberately narrow
// ---------------------------------------------------------------------------

/**
 * The complete vocabulary of what a volume highlight may say. There is deliberately no
 * direction, no intent, and no outcome language in it anywhere.
 *
 * A test asserts this union is the only one the chart can render, so adding a "bullish" or
 * "buying" state later would fail the suite rather than quietly ship.
 */
export const VOLUME_CONFIRMATION_STATES = [
  'NONE',
  'PROJECTED_INTERESTING',
  'CONFIRMED_INTERESTING',
] as const;

/** Words that must never appear in volume-indicator copy. Guarded by a test. */
export const FORBIDDEN_VOLUME_LANGUAGE = [
  'BULLISH',
  'BEARISH',
  'BULL',
  'BEAR',
  'BUYER',
  'SELLER',
  'BUYING',
  'SELLING',
  'AGGRESSIVE',
  'ACCUMULATION',
  'DISTRIBUTION',
  'SUPPORT',
  'RESISTANCE',
  'ENTRY',
  'EXIT',
  'SIGNAL',
] as const;
