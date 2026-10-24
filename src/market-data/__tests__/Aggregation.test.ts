/**
 * M6 — Pure bar aggregation tests (real 1m bars → honest 10-minute candles).
 *
 * The 10-minute chart MUST be derived from real 1m data (no separate subscription),
 * aggregating open/high/low/close/volume exactly, leaving gaps as gaps, and never
 * synthesizing a vwap.
 */

import { describe, expect, it } from 'vitest';
import { aggregateTo10m, aggregateToTimeframe, TEN_MINUTE_MS } from '../barAggregation';
import type { CandleBar } from '../../types/marketData';
import { etWallToMs } from '../../indicators/session';

function oneMinute(symbol: string, timestamp: number, o: number, h: number, l: number, c: number, v: number, source?: string): CandleBar {
  return { symbol, timeframe: '1m', timestamp, open: o, high: h, low: l, close: c, volume: v, source };
}

describe('aggregateTo10m', () => {
  it('builds one 10-minute candle per bucket from real 1m bars', () => {
    const base = Math.floor(Date.now() / TEN_MINUTE_MS) * TEN_MINUTE_MS;
    const bars = [
      oneMinute('AAPL', base, 100, 102, 99, 101, 1000),
      oneMinute('AAPL', base + 60_000, 101, 104, 100, 103, 1500),
      oneMinute('AAPL', base + 120_000, 103, 105, 102, 104, 2000),
      oneMinute('AAPL', base + 180_000, 104, 106, 103, 105, 2500),
    ];
    const out = aggregateTo10m(bars);
    expect(out).toHaveLength(1);
    const [candle] = out;
    expect(candle.timeframe).toBe('10m');
    expect(candle.timestamp).toBe(base);
    expect(candle.open).toBe(100); // first constituent open
    expect(candle.close).toBe(105); // last constituent close
    expect(candle.high).toBe(106);
    expect(candle.low).toBe(99);
    expect(candle.volume).toBe(7000);
    // vwap is never synthesized from aggregated candles.
    expect(candle.vwap).toBeUndefined();
  });

  it('keeps gaps: only buckets with real bars produce candles', () => {
    const base = Math.floor(Date.now() / TEN_MINUTE_MS) * TEN_MINUTE_MS;
    const bars = [
      oneMinute('AAPL', base, 100, 100, 100, 100, 10),
      oneMinute('AAPL', base + 10 * 60_000, 110, 110, 110, 110, 20),
    ];
    const out = aggregateTo10m(bars);
    expect(out).toHaveLength(2);
    expect(out[1].timestamp).toBe(base + TEN_MINUTE_MS);
  });

  it('handles a partial (still-forming) bucket honestly', () => {
    const base = Math.floor(Date.now() / TEN_MINUTE_MS) * TEN_MINUTE_MS;
    const out = aggregateTo10m([oneMinute('AAPL', base, 50, 55, 49, 52, 100)]);
    expect(out).toHaveLength(1);
    expect(out[0].open).toBe(50);
    expect(out[0].close).toBe(52);
  });

  it('returns an empty series for empty input', () => {
    expect(aggregateTo10m([])).toHaveLength(0);
  });

  it('is deterministic regardless of input order', () => {
    const base = Math.floor(Date.now() / TEN_MINUTE_MS) * TEN_MINUTE_MS;
    const a = oneMinute('AAPL', base, 100, 101, 99, 100, 500);
    const b = oneMinute('AAPL', base + 60_000, 100, 103, 100, 102, 700);
    const forward = aggregateToTimeframe([a, b], TEN_MINUTE_MS, '10m');
    const reversed = aggregateToTimeframe([b, a], TEN_MINUTE_MS, '10m');
    expect(forward).toEqual(reversed);
    expect(forward[0].close).toBe(102);
  });

  it('preserves provider provenance only when all source bars agree', () => {
    const base = Math.floor(Date.now() / TEN_MINUTE_MS) * TEN_MINUTE_MS;
    const a = oneMinute('AAPL', base, 100, 101, 99, 100, 500, 'Alpaca');
    const b = oneMinute('AAPL', base + 60_000, 100, 103, 100, 102, 700, 'Alpaca');
    expect(aggregateToTimeframe([a, b], TEN_MINUTE_MS, '10m')[0].source).toBe('Alpaca');
    expect(aggregateToTimeframe([a, { ...b, source: 'Moomoo/OpenD' }], TEN_MINUTE_MS, '10m')[0].source).toBeUndefined();
  });

  it('derives PRE/RTH/ATH 10m candles from a real extended 04:00–20:00 ET 1m session (no fabrication, no RTH-only filtering)', () => {
    // One dense extended hours session: 04:00–19:59 ET, 960 one-minute real bars.
    const bars: CandleBar[] = [];
    for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
      bars.push(
        oneMinute(
          'SPY',
          etWallToMs(2026, 9, 21, Math.floor(minute / 60), minute % 60, 'America/New_York'),
          100, 101, 99, 100.5, 500,
          'Moomoo/OpenD'
        )
      );
    }
    const out = aggregateTo10m(bars);
    expect(out).toHaveLength(96); // 33 PRE + 39 RTH + 24 AH
    expect(out[0].timeframe).toBe('10m');
    expect(out[0].timestamp).toBe(etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'));
    expect(out[out.length - 1].timestamp).toBe(etWallToMs(2026, 9, 21, 19, 50, 'America/New_York'));
    const preOpen = etWallToMs(2026, 9, 21, 9, 30, 'America/New_York');
    const rthOpen = etWallToMs(2026, 9, 21, 16, 0, 'America/New_York');
    expect(out.filter((c) => c.timestamp < preOpen)).toHaveLength(33);
    expect(out.filter((c) => c.timestamp >= preOpen && c.timestamp < rthOpen)).toHaveLength(39);
    expect(out.filter((c) => c.timestamp >= rthOpen)).toHaveLength(24);
    expect(out.every((c) => c.source === 'Moomoo/OpenD')).toBe(true);
  });
});
