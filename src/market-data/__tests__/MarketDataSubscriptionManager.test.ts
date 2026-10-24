/**
 * M6 — MarketDataSubscriptionManager multi-ticker lifecycle tests.
 *
 * Focused on the M6 contract: decoupled DISPLAY selection vs. BACKGROUND monitoring,
 * idempotent watch (no duplicate subscriptions), diff-reconciled sync without churn,
 * per-symbol buffering accessible outside the UI, and reconnect re-subscription.
 * Uses the honest closest-to-contract `FakeProvider` (real interface, real counters).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar, makeDepth, makeQuote, makeTrade } from './FakeProvider';

afterEach(() => vi.useRealTimers());

function newManager(): { manager: MarketDataSubscriptionManager; fake: FakeProvider } {
  const registry = new MarketDataProviderRegistry();
  const fake = new FakeProvider('FakeFeed', [
    makeBar('AAPL', '1m', 1000),
    makeBar('AAPL', '1m', 2000),
  ]);
  registry.register(fake);
  const manager = new MarketDataSubscriptionManager(registry);
  return { manager, fake };
}

describe('watchSymbol', () => {
  it('subscribes each live capability exactly once', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.subscribeBarsCount.get('AAPL')?.['1m']).toBe(1);
    // No 5-minute stream: the required set is {D, 10m, 1m} and 10m derives from 1m.
    expect(fake.subscribeBarsCount.get('AAPL')?.['5m']).toBeUndefined();
    expect(fake.subscribeDepthCount.get('AAPL')).toBe(1);
    expect(fake.openQuotes.has('AAPL')).toBe(true);
    expect(fake.openDepth.has('AAPL')).toBe(true);
  });

  it('is idempotent — watching twice never duplicates subscriptions', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('AAPL');
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.subscribeDepthCount.get('AAPL')).toBe(1);
    expect(fake.subscribeBarsCount.get('AAPL')?.['1m']).toBe(1);
  });

  it('seeds 1m + day-context buffers by the time watch resolves', async () => {
    const { manager } = newManager();
    await manager.watchSymbol('AAPL');
    expect(manager.getBarSeries('AAPL', '1m')).toHaveLength(2);
    expect(manager.getBarSeries('AAPL', '5m')).toHaveLength(0);
  });
});

describe('selectSymbol (M6 decoupling)', () => {
  it('is a pure display retarget — never deactivates other watched symbols', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');

    manager.selectSymbol('AAPL');
    expect(fake.openQuotes.has('MSFT')).toBe(true);
    expect(fake.unsubscribeQuotesCount.get('MSFT') ?? 0).toBe(0);
    expect(fake.subscribeQuotesCount.get('MSFT')).toBe(1);

    manager.selectSymbol('MSFT');
    expect(fake.openQuotes.has('AAPL')).toBe(true);
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
  });

  it('does not auto-watch a never-watched symbol (honest UNAVAILABLE)', async () => {
    const { manager, fake } = newManager();
    manager.selectSymbol('TSLA');
    expect(fake.subscribeQuotesCount.has('TSLA')).toBe(false);
    expect(manager.getSupplyStatus().every((item) => item.quality === 'UNAVAILABLE')).toBe(true);
  });
});

describe('synchronizeWatchedSymbols', () => {
  it('diff-reconciles without churn on unchanged input', async () => {
    const { manager, fake } = newManager();
    manager.synchronizeWatchedSymbols(['AAPL', 'MSFT']);
    manager.synchronizeWatchedSymbols(['AAPL', 'MSFT']);
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.subscribeQuotesCount.get('MSFT')).toBe(1);
    expect(manager.getWatchedSymbols().sort()).toEqual(['AAPL', 'MSFT']);
  });

  it('unwatches removed symbols and watches newly added ones', async () => {
    const { manager, fake } = newManager();
    manager.synchronizeWatchedSymbols(['AAPL', 'MSFT']);
    manager.synchronizeWatchedSymbols(['AAPL', 'TSLA']);
    expect(fake.openQuotes.has('MSFT')).toBe(false);
    expect(fake.unsubscribeQuotesCount.get('MSFT')).toBe(1);
    expect(fake.openQuotes.has('TSLA')).toBe(true);
    expect(fake.openQuotes.has('AAPL')).toBe(true);
    expect(manager.getWatchedSymbols().sort()).toEqual(['AAPL', 'TSLA']);
  });
});

describe('unwatchSymbol', () => {
  it('releases subscriptions and clears per-symbol buffers', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    fake.emitQuote(makeQuote('AAPL', 100));
    expect(manager.getLatestQuote('AAPL')).not.toBeNull();

    await manager.unwatchSymbol('AAPL');
    expect(fake.unsubscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.unsubscribeDepthCount.get('AAPL')).toBe(1);
    expect(fake.openQuotes.has('AAPL')).toBe(false);
    expect(manager.getLatestQuote('AAPL')).toBeNull();
    expect(manager.getBarSeries('AAPL', '1m')).toHaveLength(0);
  });
});

describe('per-symbol normalized buffers (multi-ticker, non-React accessible)', () => {
  it('buffers quotes/bars/trades/depth for EVERY watched symbol, not just the selected one', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');
    manager.selectSymbol('AAPL');

    fake.emitQuote(makeQuote('AAPL', 100));
    fake.emitQuote(makeQuote('MSFT', 50));
    fake.emitBar(makeBar('MSFT', '1m', 3000));
    fake.emitTrade(makeTrade('MSFT', 49.5));
    fake.emitDepth(makeDepth('MSFT'));

    // Selected symbol fanned out to UI listeners AND buffered.
    expect(manager.getLatestQuote('AAPL')?.last).toBe(100);
    // Non-selected watched symbols still retain normalized data for the future engine.
    expect(manager.getLatestQuote('MSFT')?.last).toBe(50);
    expect(manager.getBarSeries('MSFT', '1m').some((b) => b.timestamp === 3000)).toBe(true);
    expect(manager.getTradePrints('MSFT').length).toBeGreaterThan(0);
    expect(manager.getLatestDepth('MSFT')?.bids.length).toBeGreaterThan(0);
  });

  it('only emits UI events for the displayed symbol — no cross-contamination', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');
    manager.selectSymbol('AAPL');

    const seen: string[] = [];
    manager.onQuote((q) => seen.push(q.symbol));
    fake.emitQuote(makeQuote('MSFT', 50));
    fake.emitQuote(makeQuote('AAPL', 100));
    expect(seen).toEqual(['AAPL']);
  });

  it('emits the dedicated monitoring bar stream for off-screen watched symbols', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');
    manager.selectSymbol('AAPL');

    const uiSeen: string[] = [];
    const monitoringSeen: string[] = [];
    manager.onBar((bar) => uiSeen.push(bar.symbol));
    manager.onWatchedBar((bar) => monitoringSeen.push(bar.symbol));
    fake.emitBar(makeBar('MSFT', '1m', 3000));
    fake.emitBar(makeBar('AAPL', '1m', 4000));

    expect(uiSeen).toEqual(['AAPL']);
    expect(monitoringSeen).toEqual(['MSFT', 'AAPL']);
  });
});

describe('reconnect robustness', () => {
  it('re-opens every routed live subscription when the provider reconnects', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');

    fake.setConnected(false);
    expect(manager.getSupplyStatus('AAPL').every((item) => !item.connected)).toBe(true);

    fake.setConnected(true);
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(2);
    expect(fake.subscribeQuotesCount.get('MSFT')).toBe(2);
    expect(fake.openQuotes.has('AAPL')).toBe(true);
    expect(fake.openQuotes.has('MSFT')).toBe(true);
  });
});

describe('supply status honesty', () => {
  it('reports UNAVAILABLE for unwatched symbols and REALTIME for watched ones', async () => {
    const { manager } = newManager();
    await manager.watchSymbol('AAPL');
    const watched = manager.getSupplyStatus('AAPL');
    expect(watched.every((item) => item.connected && item.quality === 'REALTIME')).toBe(true);

    const unwatched = manager.getSupplyStatus('MSFT');
    expect(unwatched.every((item) => !item.connected && item.quality === 'UNAVAILABLE')).toBe(true);
  });

  it('tracks the selected symbol for the no-argument supply read', async () => {
    const { manager } = newManager();
    await manager.watchSymbol('AAPL');
    manager.selectSymbol('AAPL');
    expect(manager.getSupplyStatus().length).toBeGreaterThan(0);
    expect(manager.getSupplyStatus().every((item) => item.supplier === 'FakeFeed')).toBe(true);
  });

  it('surfaces a LIVE depth subscription REQUEST failure honestly as L2 ERROR', async () => {
    // A provider that implements the optional getDepthError duck type must have its
    // depth subscription failure reflected in the supply surface — an endless
    // "WAITING FOR BOOK" is never honest when the request itself failed.
    const registry = new MarketDataProviderRegistry();
    const fake = new FakeProvider('FakeFeed', [makeBar('AAPL', '1m', 1000)]);
    const depthError = new Map<string, string>([['AAPL', 'No Moomoo entitlement for level 2 depth']]);
    const getDepthError = (s: string): string | undefined => depthError.get(s);
    (fake as unknown as { getDepthError: (s: string) => string | undefined }).getDepthError = getDepthError;
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');

    const depth = manager.getSupplyStatus('AAPL').find((item) => item.capability === 'depth');
    expect(depth).toBeDefined();
    expect(depth?.errorMessage).toContain('No Moomoo entitlement');
    expect(depth?.note).toContain('No Moomoo entitlement');

    // The moment real ORDER_BOOK data arrives the provider clears its error and the
    // ladder goes LIVE (mirrors MoomooMarketDataProvider.clearDepthError on moomoo:depth).
    depthError.delete('AAPL');
    fake.emitDepth(makeDepth('AAPL'));
    const depthAfter = manager.getSupplyStatus('AAPL').find((item) => item.capability === 'depth');
    expect(depthAfter?.errorMessage).toBeUndefined();
    expect(manager.getLatestDepth('AAPL')?.bids.length).toBeGreaterThan(0);
  });
});

describe('activateSelection (generic display activation — SELECTED ≠ MONITORED)', () => {
  it('fully loads a never-universe ticker for display without marking it monitored', async () => {
    const { manager, fake } = newManager();
    // The universe monitors NOTHING; AAPL does not exist in any monitored set.
    manager.synchronizeWatchedSymbols([]);
    await manager.activateSelection('AAPL');

    // Display-activated: watched + subscribed + seeded for the workspace.
    expect(manager.getSelectedSymbol()).toBe('AAPL');
    expect(manager.getWatchedSymbols()).toEqual(['AAPL']);
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.subscribeBarsCount.get('AAPL')?.['1m']).toBe(1);
    expect(fake.subscribeDepthCount.get('AAPL')).toBe(1);
    expect(manager.getBarSeries('AAPL', '1m')).toHaveLength(2);

    // A later universe reconcile must NOT kill the display-only symbol.
    manager.synchronizeWatchedSymbols(['MSFT']);
    expect(manager.getWatchedSymbols().sort()).toEqual(['AAPL', 'MSFT']);
    expect(fake.openQuotes.has('AAPL')).toBe(true);
    expect(fake.unsubscribeQuotesCount.get('AAPL') ?? 0).toBe(0);
  });

  it('releases the previous display-only symbol on a switch; a monitored one stays', async () => {
    const { manager, fake } = newManager();
    manager.synchronizeWatchedSymbols(['NVDA']); // NVDA is MONITORED.
    await manager.activateSelection('NVDA');
    await manager.activateSelection('MSFT');

    // NVDA monitored → stays watched; MSFT became display-only.
    expect(fake.openQuotes.has('NVDA')).toBe(true);
    expect(manager.getWatchedSymbols().sort()).toEqual(['MSFT', 'NVDA']);
    expect(fake.unsubscribeQuotesCount.get('NVDA') ?? 0).toBe(0);

    await manager.activateSelection('PLTR');
    // MSFT was display-only and is no longer displayed → cleanly released.
    expect(fake.openQuotes.has('MSFT')).toBe(false);
    expect(fake.unsubscribeQuotesCount.get('MSFT')).toBe(1);
    expect(fake.openQuotes.has('NVDA')).toBe(true);
    expect(manager.getWatchedSymbols().sort()).toEqual(['NVDA', 'PLTR']);
  });

  it('is idempotent on repeat selection and never marks anything monitored', async () => {
    const { manager, fake } = newManager();
    await manager.activateSelection('AAPL');
    await manager.activateSelection('AAPL');
    await manager.activateSelection('AAPL');
    expect(fake.subscribeQuotesCount.get('AAPL')).toBe(1);
    expect(fake.subscribeBarsCount.get('AAPL')?.['1m']).toBe(1);
    expect(manager.getWatchedSymbols()).toEqual(['AAPL']);
    expect(manager.getWatchedSymbols()).not.toContain('MSFT');
  });

  it('honestly resolves EMPTY when the provider delivers nothing (never hangs LOADING)', async () => {
    const registry = new MarketDataProviderRegistry();
    const empty = new FakeProvider('EmptyFeed', []);
    registry.register(empty);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.activateSelection('XYZ');

    const supply = manager.getSupplyStatus('XYZ');
    expect(supply.length).toBeGreaterThan(0);
    expect(supply.every((item) => item.connected)).toBe(true);
    expect(supply.every((item) => item.emptyResolved)).toBe(true);

    // Genuine data arrival clears the flag for that capability (NO DATA → live).
    empty.emitQuote(makeQuote('XYZ', 10));
    const quotes = manager.getSupplyStatus('XYZ').find((s) => s.capability === 'quotes')!;
    expect(quotes.emptyResolved).toBe(false);
    expect(quotes.lastDataAtMs).not.toBeUndefined();
  });

  it('includes historicalBars in the supply surface so DAILY loading tracks the backfill', async () => {
    const { manager } = newManager();
    await manager.activateSelection('AAPL');
    const supply = manager.getSupplyStatus('AAPL');
    const history = supply.find((s) => s.capability === 'historicalBars')!;
    expect(history).toBeDefined();
    expect(history.supplier).toBe('FakeFeed');
    expect(history.connected).toBe(true);
  });
});

describe('trades (Time & Sales) buffer integrity', () => {
  it('keeps prints ordered by timestamp and capped at the bounded buffer', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    manager.selectSymbol('AAPL');
    const received: string[] = [];
    manager.onTrade((t) => received.push(`t${t.timestamp}`));

    for (let i = 0; i < 410; i++) {
      fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 100, size: 1, timestamp: i });
    }
    expect(received).toHaveLength(410);

    const buffered = manager.getTradePrints('AAPL');
    // Bounded buffer: newest 400 are retained, none lost to the UI path.
    expect(buffered).toHaveLength(400);
    expect(buffered[0].timestamp).toBe(10);
    expect(buffered[buffered.length - 1].timestamp).toBe(409);
    const ts = buffered.map((t) => t.timestamp);
    expect([...ts].sort((a, b) => a - b)).toEqual(ts);
  });

  it('touches trades staleness and reports REALTIME while prints flow', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    manager.selectSymbol('AAPL');
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 100.5, size: 200, timestamp: Date.now() });
    const trades = manager.getSupplyStatus('AAPL').find((s) => s.capability === 'trades')!;
    expect(trades.connected).toBe(true);
    expect(trades.lastDataAtMs).toBeDefined();
  });

  it('builds the forming 1m candle only from real prints, then lets the official provider bar replace it', async () => {
    // Keep this fixture inside a genuine market session. Using wall-clock "now" makes
    // the history-retention gate correctly discard it whenever the suite runs overnight.
    vi.useFakeTimers();
    vi.setSystemTime(etWallToMs(2026, 9, 29, 10, 15, 'America/New_York'));
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const registry = new MarketDataProviderRegistry();
    const prior = {
      ...makeBar('AAPL', '1m', minute - 60_000),
      source: 'FakeFeed',
    };
    const fake = new FakeProvider('FakeFeed', [prior]);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    manager.selectSymbol('AAPL');

    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 101, size: 20, timestamp: minute + 1_000 });
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 103, size: 30, timestamp: minute + 2_000 });
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 100, size: 10, timestamp: minute + 3_000 });

    const formingSeries = manager.getBarSeries('AAPL', '1m');
    const forming = formingSeries[formingSeries.length - 1]!;
    expect(forming).toMatchObject({
      timestamp: minute,
      open: 101,
      high: 103,
      low: 100,
      close: 100,
      volume: 60,
      source: 'FakeFeed',
    });

    // Official bars remain authoritative and replace the provisional print-built minute.
    fake.emitBar({
      symbol: 'AAPL', timeframe: '1m', timestamp: minute,
      open: 100.5, high: 104, low: 99.5, close: 102, volume: 1_000, source: 'FakeFeed',
    });
    const officialSeries = manager.getBarSeries('AAPL', '1m');
    expect(officialSeries[officialSeries.length - 1]).toMatchObject({
      timestamp: minute,
      open: 100.5,
      high: 104,
      low: 99.5,
      close: 102,
      volume: 1_000,
      source: 'FakeFeed',
    });

    // A delayed print cannot mutate a minute the provider has already finalized.
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 110, size: 500, timestamp: minute + 59_000 });
    const afterDelayed = manager.getBarSeries('AAPL', '1m');
    expect(afterDelayed[afterDelayed.length - 1]).toMatchObject({
      timestamp: minute,
      high: 104,
      close: 102,
      volume: 1_000,
    });

    // The next genuine minute appends and starts its own real-print OHLC/volume.
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 105, size: 7, timestamp: minute + 61_000 });
    const nextMinute = manager.getBarSeries('AAPL', '1m');
    expect(nextMinute[nextMinute.length - 1]).toMatchObject({
      timestamp: minute + 60_000,
      open: 105,
      high: 105,
      low: 105,
      close: 105,
      volume: 7,
      source: 'FakeFeed',
    });

    // A differently sourced print cannot contaminate the selected provider series.
    fake.emitTrade({ symbol: 'AAPL', source: 'OtherFeed', price: 999, size: 1, timestamp: minute + 62_000 });
    const afterOtherSource = manager.getBarSeries('AAPL', '1m');
    expect(afterOtherSource[afterOtherSource.length - 1].close).toBe(105);
  });

  it('clears the trade prints buffer on unwatch (no stale prints after cleanup)', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    manager.selectSymbol('AAPL');
    fake.emitTrade({ symbol: 'AAPL', source: 'FakeFeed', price: 100, size: 5, timestamp: Date.now() });
    expect(manager.getTradePrints('AAPL')).toHaveLength(1);

    await manager.unwatchSymbol('AAPL');
    expect(manager.getTradePrints('AAPL')).toHaveLength(0);
  });

  it('keeps per-symbol print buffers isolated across a symbol switch (no stale/mixed prints)', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    await manager.watchSymbol('MSFT');
    manager.selectSymbol('AAPL');

    const seen: string[] = [];
    manager.onTrade((t) => seen.push(`${t.symbol}:${t.timestamp}`));

    // Non-displayed symbol's prints buffer but never reach the UI tape.
    fake.emitTrade({ symbol: 'MSFT', source: 'FakeFeed', price: 49.5, size: 10, timestamp: 1 });
    expect(seen).toEqual([]);
    expect(manager.getTradePrints('MSFT')).toHaveLength(1);

    // Switching to MSFT repaints from ITS OWN buffer — no AAPL contamination.
    manager.selectSymbol('MSFT');
    fake.emitTrade({ symbol: 'MSFT', source: 'FakeFeed', price: 49.6, size: 20, timestamp: 2 });
    expect(seen).toEqual(['MSFT:2']);
    expect(manager.getTradePrints('MSFT')).toHaveLength(2);
    expect(manager.getTradePrints('AAPL')).toHaveLength(0);
  });

  it('preserves genuine provider print metadata through the buffer', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('NVDA');
    manager.selectSymbol('NVDA');
    fake.emitTrade({
      symbol: 'NVDA',
      source: 'Moomoo/OpenD',
      price: 225.02,
      size: 350,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestamp: 1234_600,
    });
    const prints = manager.getTradePrints('NVDA');
    expect(prints).toHaveLength(1);
    expect(prints[0]).toMatchObject({
      symbol: 'NVDA',
      source: 'Moomoo/OpenD',
      price: 225.02,
      size: 350,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestamp: 1234_600,
    });
  });
});
