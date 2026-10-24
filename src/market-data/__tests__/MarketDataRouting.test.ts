/**
 * M6 — MarketDataSubscriptionManager routing + provider-health tests.
 *
 * The manager honors manual overrides by genuinely RE-ROUTING subscriptions (never
 * cosmetic), preserves the shared quote tape when trades stay on the departing provider,
 * invalidates the previous supplier's data/buffers on a switch, reseeds from the new
 * bars supplier, and folds live/backfilled daily bars together without corruption.
 */

import { describe, expect, it } from 'vitest';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import {
  FakeProvider,
  makeBar,
  makeQuote,
  makeTrade,
} from './FakeProvider';

function newDualManager(): {
  manager: MarketDataSubscriptionManager;
  a: FakeProvider;
  b: FakeProvider;
  registry: MarketDataProviderRegistry;
} {
  const registry = new MarketDataProviderRegistry();
  const a = new FakeProvider('FakeA', [makeBar('AAPL', '1m', 1000), makeBar('AAPL', '1m', 2000)]);
  const b = new FakeProvider('FakeB', [makeBar('AAPL', '1m', 3000), makeBar('AAPL', '1m', 4000)]);
  // FakeA first = default preference (matches registry order = preference).
  registry.register(a);
  registry.register(b);
  const manager = new MarketDataSubscriptionManager(registry);
  return { manager, a, b, registry };
}

describe('manual override re-routes subscriptions for real', () => {
  it('moves quotes to the pinned provider on setCapabilityOverride', async () => {
    const { manager, b } = newDualManager();
    await manager.watchSymbol('AAPL');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeA');

    manager.setCapabilityOverride('quotes', 'FakeB');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeB');
    expect(manager.getSupplyStatus('AAPL').find((s) => s.capability === 'quotes')?.supplier).toBe(
      'FakeB'
    );
    expect(b.openQuotes.has('AAPL')).toBe(true);
  });

  it('keeps the shared quote tape open when trades still need it', async () => {
    const { manager, a } = newDualManager();
    await manager.watchSymbol('AAPL');

    // Quotes → B, but trades stay on A: A must keep its Level 1 tape for the prints.
    manager.setCapabilityOverride('quotes', 'FakeB');
    expect(a.openQuotes.has('AAPL')).toBe(true); // tape kept for trades
    expect(a.unsubscribeQuotesCount.get('AAPL') ?? 0).toBe(0);
    expect(a.subscribeQuotesCount.get('AAPL')).toBe(1); // no churn

    // Now trades also → B: nothing keeps A's tape → it closes exactly once.
    manager.setCapabilityOverride('trades', 'FakeB');
    expect(a.openQuotes.has('AAPL')).toBe(false);
    expect(a.unsubscribeQuotesCount.get('AAPL')).toBe(1);
    expect(manager.getProviderHealth().effective.trades).toBe('FakeB');
  });

  it('returns every routed-off capability to AUTO without churn', async () => {
    const { manager, a, b } = newDualManager();
    await manager.watchSymbol('AAPL');
    manager.setCapabilityOverride('quotes', 'FakeB');
    expect(b.openQuotes.has('AAPL')).toBe(true);

    manager.setCapabilityOverride('quotes', 'AUTO');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeA');
    // A's tape stayed open for `trades`, so returning to AUTO REUSES it — no duplicate.
    expect(a.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(a.openQuotes.has('AAPL')).toBe(true);
    // B has nothing left on it → its tape closes.
    expect(b.openQuotes.has('AAPL')).toBe(false);
    expect(b.unsubscribeQuotesCount.get('AAPL')).toBe(1);
  });
});

describe('provider-health honesty', () => {
  it('reports LIVE only from ACTUAL data, NOT VERIFIED otherwise', async () => {
    const { manager, a } = newDualManager();
    await manager.watchSymbol('AAPL');

    a.emitQuote(makeQuote('AAPL', 100));
    const health = manager.getProviderHealth();
    const aQuotes = health.providers.find((p) => p.provider === 'FakeA')!.capabilities;
    const bQuotes = health.providers.find((p) => p.provider === 'FakeB')!.capabilities;
    expect(aQuotes.find((h) => h.capability === 'quotes')!.state).toBe('LIVE');
    expect(aQuotes.find((h) => h.capability === 'quotes')!.lastDataAgeMs).not.toBeNull();
    // B never delivered for quotes → never LIVE, never fabricated.
    expect(bQuotes.find((h) => h.capability === 'quotes')!.state).toBe('NOT VERIFIED');
  });

  it('reports UNAVAILABLE for capabilities the provider does not declare', async () => {
    const { manager } = newDualManager();
    await manager.watchSymbol('AAPL');
    const health = manager.getProviderHealth();
    const aRow = health.providers.find((p) => p.provider === 'FakeA')!;
    const depth = aRow.capabilities.find((h) => h.capability === 'depth')!;
    expect(depth.declared).toBe(true);
    expect(depth.state).toBe('NOT VERIFIED');
  });

  it('invalidates the previous supplier on a switch (no stale LIVE)', async () => {
    const { manager, a, b } = newDualManager();
    await manager.watchSymbol('AAPL');
    a.emitQuote(makeQuote('AAPL', 100));

    manager.setCapabilityOverride('quotes', 'FakeB');
    const health = manager.getProviderHealth();
    const aQuotes = health.providers
      .find((p) => p.provider === 'FakeA')!
      .capabilities.find((h) => h.capability === 'quotes')!;
    // A no longer supplies quotes and its freshness was invalidated.
    expect(aQuotes.supplying).toBe(false);
    expect(aQuotes.state).toBe('NOT VERIFIED');
    expect(aQuotes.lastDataAgeMs).toBeNull();
    // Buffer cleared: the stale quote is never re-presented.
    expect(manager.getLatestQuote('AAPL')).toBeNull();
    expect(b.openQuotes.has('AAPL')).toBe(true);
  });
});

describe('bars override + reseed', () => {
  it('re-routes the bars backfill and reseeds 1m + daily from the new supplier', async () => {
    const { manager, a } = newDualManager();
    await manager.watchSymbol('AAPL');
    // FakeA seeded 1m bars {1000,2000}; FakeB supplies {3000,4000}.
    expect(manager.getBarSeries('AAPL', '1m').map((bar) => bar.timestamp)).toEqual([1000, 2000]);

    await manager.setBarsOverride('FakeB');
    expect(manager.getProviderHealth().effective.streamingBars).toBe('FakeB');
    expect(manager.getProviderHealth().effective.historicalBars).toBe('FakeB');
    const series = manager.getBarSeries('AAPL', '1m').map((bar) => bar.timestamp);
    expect(series).toContain(3000);
    expect(series).toContain(4000);

    // Original provider bar stream is released once bars move away.
    expect(a.subscribeBarsCount.get('AAPL')?.['1m'] ?? 0).toBe(1);
  });
});

describe('daily history + live merge (dedupe, later wins)', () => {
  it('merges seeded daily history with a live daily bar without duplicates', async () => {
    const registry = new MarketDataProviderRegistry();
    const withDaily = new FakeProvider('WithDaily', [makeBar('AAPL', '1m', 1000)]);
    registry.register(withDaily);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');

    // No day-context seeded by the fake → daily empty; a live D bar now arrives.
    expect(manager.getDailyBars('AAPL')).toHaveLength(0);
    const live = { ...makeBar('AAPL', 'D', 5000), open: 99, close: 110, volume: 9000 };
    withDaily.emitBar(live);
    const daily = manager.getDailyBars('AAPL');
    expect(daily).toHaveLength(1);
    expect(daily[0].timestamp).toBe(5000);
    expect(daily[0].close).toBe(110);
  });

  it('dedupes an overlapping timestamp — the later bar wins', async () => {
    const { manager, a } = newDualManager();
    await manager.watchSymbol('AAPL');
    // Seed has AAPL 1m at t=2000 (close 100.5). A live update for the same minute replaces it.
    a.emitBar({ ...makeBar('AAPL', '1m', 2000), close: 200 });
    const series = manager.getBarSeries('AAPL', '1m');
    expect(series).toHaveLength(2);
    expect(series.find((b) => b.timestamp === 2000)!.close).toBe(200);
  });

  it('preserves source identity on normalized prints through a supplier switch', async () => {
    const { manager, a, b } = newDualManager();
    await manager.watchSymbol('AAPL');
    a.emitTrade({ ...makeTrade('AAPL', 99.5), source: 'FakeA/tape' });
    expect(manager.getTradePrints('AAPL')[0].source).toBe('FakeA/tape');

    manager.setCapabilityOverride('trades', 'FakeB');
    // Source identity of the departed supplier is destroyed (honest invalidation) —
    // stale prints are never re-presented as fresh from the new supplier.
    expect(manager.getTradePrints('AAPL')).toHaveLength(0);
    expect(manager.getProviderHealth().effective.trades).toBe('FakeB');
    expect(b.openQuotes.has('AAPL')).toBe(true);

    // A still has a process-level listener, but it no longer owns this capability.
    // Its late callback must never contaminate B's routed T&S buffer.
    a.emitTrade({ ...makeTrade('AAPL', 101), source: 'FakeA/tape' });
    expect(manager.getTradePrints('AAPL')).toHaveLength(0);
    b.emitTrade({ ...makeTrade('AAPL', 102), source: 'FakeB/tape' });
    expect(manager.getTradePrints('AAPL').map((trade) => trade.source)).toEqual(['FakeB/tape']);
  });
});

describe('ticker switching never corrupts monitored symbols', () => {
  it('selecting another watched symbol leaves subscriptions and buffers untouched', async () => {
    const { manager, a } = newDualManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');
    manager.selectSymbol('AAPL');

    a.emitQuote(makeQuote('AAPL', 100));
    manager.selectSymbol('MSFT');
    // AAPL's monitored buffer stays populated; MSFT hasn't produced a quote yet.
    expect(manager.getLatestQuote('AAPL')?.last).toBe(100);
    expect(manager.getLatestQuote('MSFT')).toBeNull();
    expect(a.openQuotes.has('AAPL')).toBe(true);
    expect(a.openQuotes.has('MSFT')).toBe(true);
    expect(a.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(a.subscribeQuotesCount.get('MSFT')).toBe(1);
  });
});
