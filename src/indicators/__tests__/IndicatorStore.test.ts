import { describe, expect, it } from 'vitest';
import type { CandleBar, Level1Quote, Timeframe } from '../../types/marketData';
import { IndicatorStore, type IndicatorDataSource } from '../IndicatorStore';
import { etWallToMs } from '../session';

const at = (day: number, hour: number, minute: number) =>
  etWallToMs(2026, 9, day, hour, minute, 'America/New_York');

function makeBar(symbol: string, timestamp: number, volume = 100): CandleBar {
  return { symbol, timeframe: '1m', timestamp, open: 10, high: 12, low: 9, close: 11, volume };
}

function makeQuote(symbol: string, timestamp: number): Level1Quote {
  return {
    symbol, bid: 10, ask: 11, bidSize: 1, askSize: 1, last: 10.5, lastSize: 1,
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

describe('IndicatorStore', () => {
  it('is non-React, caches snapshots, and isolates symbols', () => {
    const source = new MemorySource();
    source.bars.set('AAA', [makeBar('AAA', at(25, 9, 30), 100)]);
    source.bars.set('BBB', [makeBar('BBB', at(25, 9, 30), 300)]);
    const store = new IndicatorStore(source);
    const aaa = store.getIndicatorState('aaa', at(25, 9, 31));
    const bbb = store.getIndicatorState('BBB', at(25, 9, 31));
    expect(aaa.symbol).toBe('AAA');
    expect(aaa.values.sessionVolume).toBe(100);
    expect(bbb.values.sessionVolume).toBe(300);
    expect(store.getIndicatorState('AAA', at(25, 9, 31))).toBe(aaa);
  });

  it('marks stale data, reports missing values, and refreshes on invalidation', () => {
    const source = new MemorySource();
    source.bars.set('AAA', [makeBar('AAA', at(25, 9, 30))]);
    const store = new IndicatorStore(source);
    const stale = store.getIndicatorState('AAA', at(25, 10, 0));
    expect(stale.stale).toBe(true);
    expect(stale.values.atr).toBeNull();
    expect(stale.values.rvol).toBeNull();
    expect(stale.unavailableReasons.atr).toContain('Requires at least');

    let notifications = 0;
    const unsubscribe = store.subscribe(() => { notifications += 1; });
    source.quotes.set('AAA', makeQuote('AAA', at(25, 9, 59)));
    store.invalidate('AAA');
    const refreshed = store.getIndicatorState('AAA', at(25, 10, 0));
    expect(notifications).toBe(1);
    expect(refreshed).not.toBe(stale);
    expect(refreshed.stale).toBe(false);
    expect(refreshed.dataRecency.quoteTimestampMs).toBe(at(25, 9, 59));
    unsubscribe();
  });

  it('supports runtime setting updates and invalidates cached values', () => {
    const source = new MemorySource();
    source.bars.set('AAA', [makeBar('AAA', at(25, 8, 0)), makeBar('AAA', at(25, 9, 30))]);
    const store = new IndicatorStore(source, { vwap: { sessionWindow: 'regular' } });
    const before = store.getIndicatorState('AAA', at(25, 10, 0));
    expect(before.values.sessionVolume).toBe(100);
    store.updateSettings({ vwap: { sessionWindow: 'extended' } });
    const after = store.getIndicatorState('AAA', at(25, 10, 0));
    expect(after).not.toBe(before);
    expect(after.values.vwap?.volume).toBe(200);
    expect(store.getSettings().vwap.sessionWindow).toBe('extended');
  });

  it('detects buffered changes for non-selected symbols even without UI events', () => {
    const source = new MemorySource();
    source.bars.set('BBB', [makeBar('BBB', at(25, 9, 30), 100)]);
    const store = new IndicatorStore(source);
    const first = store.getIndicatorState('BBB', at(25, 9, 31));
    source.bars.set('BBB', [makeBar('BBB', at(25, 9, 30), 250)]);
    const refreshed = store.getIndicatorState('BBB', at(25, 9, 31));
    expect(refreshed).not.toBe(first);
    expect(refreshed.values.sessionVolume).toBe(250);
  });

  it('returns honest empty state for an unselected symbol', () => {
    const store = new IndicatorStore(new MemorySource());
    expect(store.getIndicatorState('  ')).toBe(store.getIndicatorState(''));
    expect(store.getIndicatorState('').stale).toBe(true);
  });
});
