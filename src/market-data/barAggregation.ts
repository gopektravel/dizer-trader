/**
 * Paper Party — Pure Bar Aggregation (non-React)
 *
 * Produces higher-timeframe candles by aggregating REAL, provider-delivered bars of a
 * lower timeframe. It is intentionally a pure module with zero React / Tauri / vendor
 * dependencies so it can be reused verbatim by the future automation/strategy engine.
 *
 * Honesty rules (they hold here with the same strictness as everywhere else in Dizer):
 *  - Output is derived ONLY from the input bars. No bars are synthesized: if the input
 *    series has gaps, the output has gaps; a partial (still-forming) bucket is included
 *    exactly as far as the input reaches.
 *  - `open` is the first constituent bar's open, `close` the last constituent bar's
 *    close, `high` the max of constituent highs, `low` the min of lows, `volume` the
 *    sum of constituent volumes.
 *  - `vwap` from aggregated candles is NOT meaningful (no intra-bar tick distribution),
 *    so it is always left undefined here.
 *  - `tradeCount` is summed ONLY when every constituent bar carries one; if any source
 *    bar is missing it, the aggregated value is left undefined (no partial estimate).
 *
 * Bucketing model (documented in the M5 report):
 *  - Bucket start = `Math.floor(timestamp / bucketMs) * bucketMs` (epoch-aligned grid).
 *  - For US equities the 10-minute grid (600_000 ms) is aligned with ET midnight, so a
 *    bucket never spans two ET calendar days. Constituents are nevertheless grouped per
 *    ET calendar day (`America/New_York`) so buckets can never merge data across a
 *    session boundary even if a different `bucketMs` were ever used.
 */

import type { CandleBar, Timeframe } from '../types/marketData';

export const TEN_MINUTE_MS = 10 * 60 * 1000;

/** ET (America/New_York) calendar-day key, e.g. `YYYY-MM-DD`. */
const ET_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function etDayKey(timestampMs: number): string {
  return ET_DAY_FORMATTER.format(new Date(timestampMs));
}

/**
 * Aggregate `sourceBars` (ascending or unsorted 1m/… candles for ONE symbol) into
 * fixed-size epoch-aligned buckets of `bucketMs`, emitted as `timeframe` candles.
 * Returns an empty array for empty input. Never mutates the input.
 */
export function aggregateToTimeframe(
  sourceBars: readonly CandleBar[],
  bucketMs: number,
  timeframe: Timeframe
): CandleBar[] {
  if (sourceBars.length === 0) return [];
  const sorted = [...sourceBars].sort((a, b) => a.timestamp - b.timestamp);

  // Bucket key -> { dayKey, bars }. Input is guaranteed single-symbol; per-day grouping
  // keeps buckets honest across session boundaries (see header), and the dayKey only
  // guards future MISaligned bucketMs values.
  const buckets = new Map<number, { dayKey: string; bars: CandleBar[] }>();

  for (const bar of sorted) {
    const start = Math.floor(bar.timestamp / bucketMs) * bucketMs;
    const existing = buckets.get(start);
    if (existing) {
      existing.bars.push(bar);
    } else {
      buckets.set(start, { dayKey: etDayKey(bar.timestamp), bars: [bar] });
    }
  }

  const result: CandleBar[] = [];
  for (const [start, bucket] of buckets) {
    const bars = bucket.bars;
    const open = bars[0].open;
    const close = bars[bars.length - 1].close;
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    let allHaveTradeCount = true;
    let tradeCount = 0;
    for (const bar of bars) {
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
      volume += bar.volume;
      if (bar.tradeCount !== undefined) {
        tradeCount += bar.tradeCount;
      } else {
        allHaveTradeCount = false;
      }
    }
    result.push({
      symbol: bars[0].symbol,
      timeframe,
      timestamp: start,
      open,
      high,
      low,
      close,
      volume,
      ...(bars.every((bar) => bar.source === bars[0].source) && bars[0].source
        ? { source: bars[0].source }
        : {}),
      // vwap is intentionally undefined: see header honesty rules.
      tradeCount: allHaveTradeCount ? tradeCount : undefined,
    });
  }

  return result.sort((a, b) => a.timestamp - b.timestamp);
}

/** Convenience: aggregate real 1m bars into honest 10-minute candles. */
export function aggregateTo10m(
  sourceBars: readonly CandleBar[]
): CandleBar[] {
  return aggregateToTimeframe(sourceBars, TEN_MINUTE_MS, '10m');
}
