/**
 * Beta 0.1.13 — QUOTE-TICK FAST PATH REGRESSION GUARD.
 *
 * Every quote used to invalidate the indicator cache and recompute the full series
 * (~13 ms at 10k bars, hundreds of times per second in a storm). Values are a pure
 * function of (bars, session, settings) — never of the quote — so quote-only ticks
 * must reuse the IDENTICAL values object while freshness still advances per call.
 * A bar revision must recompute. Identical inputs, identical outputs; only the
 * redundant work is gone.
 */
import { describe, expect, it } from 'vitest';
import type { CandleBar, Level1Quote, Timeframe } from '../../types/marketData';
import { IndicatorStore, type IndicatorDataSource } from '../IndicatorStore';
import { etWallToMs } from '../session';

const at = (day: number, hour: number, minute: number) =>
  etWallToMs(2026, 9, day, hour, minute, 'America/New_York');

function makeBar(symbol: string, timestamp: number, close = 11, volume = 5000): CandleBar {
  return { symbol, timeframe: '1m', timestamp, open: 10, high: 12, low: 9, close, volume };
}

function makeQuote(symbol: string, timestamp: number, last = 10.5): Level1Quote {
  return {
    symbol, bid: 10, ask: 11, bidSize: 1, askSize: 1, last, lastSize: 1,
    spread: 1, volumeToday: 100, dayHigh: 12, dayLow: 9, dayOpen: 10,
    previousClose: 9, changeAmount: 1.5, changePercent: 1, timestamp,
  };
}

class MemorySource implements IndicatorDataSource {
  readonly bars = new Map<string, CandleBar[]>();
  readonly daily = new Map<string, CandleBar[]>();
  readonly quotes = new Map<string, Level1Quote>();
  getBarSeries(symbol: string, _timeframe: Timeframe): CandleBar[] { return [...(this.bars.get(symbol) ?? [])]; }
  getDailyBars(symbol: string): CandleBar[] { return [...(this.daily.get(symbol) ?? [])]; }
  getLatestQuote(symbol: string): Level1Quote | null { return this.quotes.get(symbol) ?? null; }
}

function series(symbol: string, day: number, n: number): CandleBar[] {
  const out: CandleBar[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(makeBar(symbol, at(day, 9, 30) + i * 60_000));
  }
  return out;
}

describe('indicator quote-tick fast path', () => {
  it('reuses the identical values object across quote-only ticks', () => {
    const source = new MemorySource();
    source.bars.set('SPY', series('SPY', 21, 300));
    source.quotes.set('SPY', makeQuote('SPY', at(21, 14, 0)));
    const store = new IndicatorStore(source);

    const first = store.getIndicatorState('SPY', at(21, 14, 0));
    store.invalidate('SPY');
    source.quotes.set('SPY', makeQuote('SPY', at(21, 14, 0) + 5_000, 10.6));
    const second = store.getIndicatorState('SPY', at(21, 14, 0) + 5_000);

    expect(second).not.toBe(first);
    expect(second.values).toBe(first.values);
    expect(second.values.vwap?.value).toBe(first.values.vwap?.value);
    // Freshness still advances per call.
    expect(second.dataRecency.quoteTimestampMs).toBe(at(21, 14, 0) + 5_000);
  });

  it('recomputes when the bars actually change', () => {
    const source = new MemorySource();
    source.bars.set('SPY', series('SPY', 21, 300));
    const store = new IndicatorStore(source);
    const first = store.getIndicatorState('SPY', at(21, 14, 0));

    const extended = [...source.bars.get('SPY')!, makeBar('SPY', at(21, 9, 30) + 300 * 60_000, 12)];
    source.bars.set('SPY', extended);
    store.invalidate('SPY');
    const second = store.getIndicatorState('SPY', at(21, 14, 1));

    expect(second.values).not.toBe(first.values);
    expect(second.values.sessionVolume).toBeGreaterThan(first.values.sessionVolume);
  });

  it('recomputes when settings change', () => {
    const source = new MemorySource();
    source.bars.set('SPY', series('SPY', 21, 300));
    const store = new IndicatorStore(source);
    const first = store.getIndicatorState('SPY', at(21, 14, 0));
    store.updateSettings({ vwap: { sessionWindow: 'extended' } });
    const second = store.getIndicatorState('SPY', at(21, 14, 0));
    expect(second.values).not.toBe(first.values);
  });
});
