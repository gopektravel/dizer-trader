/**
 * M6 — MarketDataSubscriptionManager multi-ticker lifecycle tests.
 *
 * Focused on the M6 contract: decoupled DISPLAY selection vs. BACKGROUND monitoring,
 * idempotent watch (no duplicate subscriptions), diff-reconciled sync without churn,
 * per-symbol buffering accessible outside the UI, and reconnect re-subscription.
 * Uses the honest closest-to-contract `FakeProvider` (real interface, real counters).
 */

import { describe, expect, it } from 'vitest';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar, makeDepth, makeQuote, makeTrade } from './FakeProvider';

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
});