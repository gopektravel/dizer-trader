/**
 * Paper Party — the ATR supplier for the paper execution engine.
 *
 * ── WHY THIS MODULE EXISTS ──────────────────────────────────────────────────────
 *
 * ATR(14) on 1-minute bars is a CANONICAL, ALREADY-SHIPPED CALCULATION in this codebase:
 * `calculateAtr` in `src/indicators/calculations.ts`, configured by
 * `DEFAULT_INDICATOR_SETTINGS.atr` as `{ period: 14, timeframe: '1m', smoothing: 'wilder' }`.
 *
 * §17 requires the production paper engine to use exactly that, and forbids implementing a
 * second competing ATR formula. So this module does not compute ATR. It is a thin, tested
 * ADAPTER that:
 *
 *   1. holds the canonical parameters as named constants, so the paper engine and the chart
 *      cannot drift apart by accident;
 *   2. delegates to `calculateAtr`, and
 *   3. refuses — returns `null` — rather than substituting a fallback.
 *
 * WHY REFUSING IS THE POINT: a paper engine that falls back to "the average of whatever bars
 * exist" when ATR is unavailable would size positions from a number no human ever agreed to.
 * §3 says the ATR is captured at the entry, and an absent ATR means the size is unknown. The
 * engine turns `null` into a refusal with a stated reason code.
 *
 * Pure module: no clock, no React, no market-data subscription. Bars are handed in.
 */

import { calculateAtr } from '../indicators/calculations';
import type { AtrSmoothing } from '../indicators/settings';
import type { CandleBar } from '../types/marketData';

/**
 * §3: ATR(14).
 *
 * Named here rather than passed around as a bare number so that a test can assert the engine
 * asked for the canonical period and nothing else.
 */
export const PAPER_ATR_PERIOD = 14;

/** §3: on 1-MINUTE bars. The paper engine evaluates on the 1-minute series, not a higher one. */
export const PAPER_ATR_TIMEFRAME = '1m' as const;

/**
 * Wilder smoothing — the value `DEFAULT_INDICATOR_SETTINGS.atr.smoothing` already carries.
 *
 * Reused rather than re-decided. Changing it here would make the paper engine disagree with
 * the chart's own ATR, which is exactly the two-sources-of-truth problem this module exists to
 * prevent.
 */
export const PAPER_ATR_SMOOTHING: AtrSmoothing = 'wilder';

/** A supplied ATR, with the provenance the journal needs to re-derive it. */
export interface PaperAtr {
  /** ATR in price units. Never negative. */
  readonly value: number;
  readonly period: number;
  readonly smoothing: AtrSmoothing;
  readonly timeframe: CandleBar['timeframe'];
  /** Timestamp of the newest bar the ATR was computed from. */
  readonly lastBarTs: number;
  readonly source: CandleBar['source'];
  /**
   * How many bars were supplied. Recorded so a reader can tell a warm ATR from a cold one:
   * `calculateAtr` needs `period + 1` bars and returns `null` below that.
   */
  readonly barCount: number;
}

/**
 * Canonical ATR(14) on 1-minute bars, or `null` when it cannot be computed.
 *
 * `null` is returned — never a substitute — when the bars are unusable, when there are fewer
 * than `period + 1` of them, or when the canonical calculation declines (a non-positive ATR,
 * which `calculateAtr` can legitimately produce on a degenerate series).
 */
export function computePaperAtr(bars: readonly CandleBar[]): PaperAtr | null {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const oneMinute = bars.filter((bar) => bar && bar.timeframe === PAPER_ATR_TIMEFRAME);
  if (oneMinute.length === 0) return null;

  const result = calculateAtr(
    oneMinute,
    PAPER_ATR_PERIOD,
    PAPER_ATR_SMOOTHING,
    PAPER_ATR_TIMEFRAME
  );
  if (!result) return null;
  if (!Number.isFinite(result.value) || result.value <= 0) return null;

  return {
    value: result.value,
    period: result.period,
    smoothing: result.smoothing,
    timeframe: PAPER_ATR_TIMEFRAME,
    lastBarTs: result.lastBarTs,
    source: result.source,
    barCount: oneMinute.length,
  };
}

/**
 * Why ATR was unavailable, as a reason code the engine can journal.
 *
 * Separated from the calculation so the refusal reason is a value with a name rather than a
 * string assembled at each call site.
 */
export type AtrUnavailableReason =
  | 'ATR_NO_BARS'
  | 'ATR_NO_1M_BARS'
  | 'ATR_WARMUP_INSUFFICIENT_BARS'
  | 'ATR_NOT_POSITIVE';

export interface AtrRefusal {
  readonly ok: false;
  readonly reasonCode: AtrUnavailableReason;
  readonly reason: string;
}

/** Explains an ATR that could not be produced, without inventing one. */
export function explainMissingAtr(bars: readonly CandleBar[]): AtrRefusal {
  if (!Array.isArray(bars) || bars.length === 0) {
    return {
      ok: false,
      reasonCode: 'ATR_NO_BARS',
      reason: 'No 1-minute bars were supplied, so ATR(14) is unavailable.',
    };
  }
  const oneMinute = bars.filter((bar) => bar && bar.timeframe === PAPER_ATR_TIMEFRAME);
  if (oneMinute.length === 0) {
    return {
      ok: false,
      reasonCode: 'ATR_NO_1M_BARS',
      reason: `No ${PAPER_ATR_TIMEFRAME} bars were supplied; ATR(${PAPER_ATR_PERIOD}) needs that timeframe.`,
    };
  }
  if (oneMinute.length < PAPER_ATR_PERIOD + 1) {
    return {
      ok: false,
      reasonCode: 'ATR_WARMUP_INSUFFICIENT_BARS',
      reason: `ATR(${PAPER_ATR_PERIOD}) needs at least ${PAPER_ATR_PERIOD + 1} 1-minute bars; ${oneMinute.length} supplied.`,
    };
  }
  return {
    ok: false,
    reasonCode: 'ATR_NOT_POSITIVE',
    reason: `ATR(${PAPER_ATR_PERIOD}) is not positive on the supplied bars; refusing to size from it.`,
  };
}