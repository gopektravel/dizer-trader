/**
 * Paper Party — chart reset / fit targets (pure, non-React)
 *
 * RESET used to re-use the WHOLE loaded session for the 10-minute and 1-minute panes
 * (`latestCompleteEtDateRange`), which framed hundreds of bars at once and left the recent
 * price action tiny. It also fed the AUTO price scale from an UNBOUNDED set of candles PLUS
 * VWAP, so a distant session VWAP could dominate the vertical range.
 *
 * These are the STARTING preferences for the reset window. They are deliberately not rigid
 * fixed bar counts: the caller clamps to the bars actually available, so a sparse series
 * simply shows what exists. Panning/zooming after a reset is preserved until the next explicit
 * reset.
 *
 *   DAILY     a recent multi-month overview
 *   10 MINUTE a recent multi-session overview
 *   1 MINUTE  a recent intraday window that emphasises current price action
 */
export type ChartTimeframe = 'DAILY' | '10 MINUTE' | '1 MINUTE';

/**
 * Target visible-bar counts for RESET / FIT TIME.
 *
 *  - DAILY 130: roughly six months of sessions.
 *  - 10 MINUTE 240: about two and a half sessions.
 *  - 1 MINUTE 390: one regular session (~6.5h); at the open this still reaches back into the
 *    pre-market, and through the day it keeps the recent action prominent.
 */
export const RESET_TIME_COUNT: Readonly<Record<ChartTimeframe, number>> = Object.freeze({
  DAILY: 130,
  '10 MINUTE': 240,
  '1 MINUTE': 390,
});

/** Classify a pane's label into a timeframe. */
export function timeframeOf(label: string | undefined | null): ChartTimeframe {
  const l = (label ?? '').toUpperCase();
  if (l.includes('DAILY')) return 'DAILY';
  if (l.includes('10')) return '10 MINUTE';
  return '1 MINUTE';
}

/**
 * The visible-bar count RESET / FIT TIME should target for this pane, clamped to what exists.
 * Never returns 0 for a non-empty series, so a sparse series shows its real bars rather than an
 * empty viewport.
 */
export function resetTimeCountFor(label: string | undefined | null, barCount: number): number {
  const target = RESET_TIME_COUNT[timeframeOf(label)];
  if (!(barCount > 0)) return target;
  return Math.max(1, Math.min(barCount, target));
}
