/**
 * M6 — MarketDataSubscriptionManager AUTO-routing integration tests.
 *
 * Pure AutoDataRouter transitions are unit-tested separately (fake clock, synthetic
 * evidence). These tests prove the MANAGER drives the router correctly through its real
 * public surface (watch, overrides, supplier lifecycle, buffered reads):
 *  - AUTO health-fails over a capability when the owner provider DISCONNECTS;
 *  - a reconnecting home is recovered to AFTER the dwell (no instant bounce);
 *  - AUTO never routes L2/depth to a provider that does not declare it;
 *  - a MANUAL override stays pinned even when the pinned provider drops (no silent
 *    fallback to AUTO), honestly reporting the outage;
 *  - a request FAILURE demotes the owner so the backfill falls through to a live supplier;
 *  - a superseded seed (late async response from the OLD supplier) can never overwrite
 *    the NEW supplier's routed data (generation-guarded).
 */

import { describe, expect, it } from 'vitest';
import { AutoDataRouter } from '../AutoDataRouter';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import type { CandleBar, MarketDataCapabilities, Timeframe } from '../../types/marketData';
import { FakeProvider, makeBar } from './FakeProvider';

const AAPL = 'AAPL';

function newHub(): {
  manager: MarketDataSubscriptionManager;
  a: FakeProvider;
  b: FakeProvider;
  registry: MarketDataProviderRegistry;
} {
  const registry = new MarketDataProviderRegistry();
  const a = new FakeProvider('FakeA', [makeBar(AAPL, '1m', 1000), makeBar(AAPL, '1m', 2000)]);
  const b = new FakeProvider('FakeB', [makeBar(AAPL, '1m', 3000), makeBar(AAPL, '1m', 4000)]);
  registry.register(a);
  registry.register(b);
  const manager = new MarketDataSubscriptionManager(registry);
  return { manager, a, b, registry };
}

/** L2-incapable provider so tests can assert depth routing honesty. */
class NoDepthProvider extends FakeProvider {
  override getCapabilities(): MarketDataCapabilities {
    return { ...super.getCapabilities(), depth: false };
  }
}

/** Bars provider that fails its DAILY backfill ONCE, then recovers. */
class FlakyBarsProvider extends FakeProvider {
  failDailyCount = 1;

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number
  ): Promise<CandleBar[]> {
    if (timeframe === 'D' && this.failDailyCount > 0) {
      this.failDailyCount -= 1;
      throw new Error('daily backfill exploded');
    }
    return super.getHistoricalBars(_symbol, timeframe, _limit);
  }
}

describe('AUTO failover + recovery (manager-driven)', () => {
  it('fails over a LIVE capability when the owner provider disconnects', async () => {
    const { manager, a, b } = newHub();
    await manager.watchSymbol(AAPL);
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeA');
    expect(a.openQuotes.has(AAPL)).toBe(true);

    // Provider disconnects → AUTO must move the capability (not leave a corpse as supplier).
    a.setConnected(false);
    manager.reapplyCapability('quotes');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeB');
    expect(
      manager.getSupplyStatus(AAPL).find((s) => s.capability === 'quotes')?.supplier
    ).toBe('FakeB');
    expect(b.openQuotes.has(AAPL)).toBe(true);

    // The shared Level-1 tape stays on `a` only because `trades` still needs it; once
    // trades also leaves, nothing keeps the tape → it closes.
    manager.setCapabilityOverride('trades', 'FakeB');
    manager.setCapabilityOverride('quotes', 'AUTO');
    manager.reapplyCapability('quotes');
    expect(a.openQuotes.has(AAPL)).toBe(false);
  });

  it('recovers to the reconnected home only after the dwell window', async () => {
    let now = 0;
    const registry = new MarketDataProviderRegistry();
    const a = new FakeProvider('FakeA', [makeBar(AAPL, '1m', 1000)]);
    const b = new FakeProvider('FakeB', [makeBar(AAPL, '1m', 3000)]);
    registry.register(a);
    registry.register(b);
    const router = new AutoDataRouter({ recoveryDwellMs: 5_000, now: () => now });
    const manager = new MarketDataSubscriptionManager(registry, undefined, router);

    await manager.watchSymbol(AAPL);
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeA');
    a.setConnected(false);
    manager.reapplyCapability('quotes');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeB');

    // Reconnect but dwell has NOT elapsed → no instant bounce back.
    a.setConnected(true);
    now = 1_000;
    manager.reapplyCapability('quotes');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeB');
    expect(
      manager.getSupplyStatus(AAPL).find((s) => s.capability === 'quotes')?.supplier
    ).toBe('FakeB');

    // Dwell elapsed → healed home earned its return.
    now = 6_000;
    manager.reapplyCapability('quotes');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeA');
    expect(
      manager.getSupplyStatus(AAPL).find((s) => s.capability === 'quotes')?.supplier
    ).toBe('FakeA');
  });
});

describe('AUTO L2/depth honesty', () => {
  it('never routes depth to a provider that does not declare it (registered FIRST)', async () => {
    const registry = new MarketDataProviderRegistry();
    const noDepth = new NoDepthProvider('NoDepth', [makeBar(AAPL, '1m', 1000)]);
    const full = new FakeProvider('FullDepth', [makeBar(AAPL, '1m', 2000)]);
    registry.register(noDepth); // preferred registration order
    registry.register(full);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol(AAPL);

    expect(manager.getProviderHealth().effective.depth).toBe('FullDepth');
    expect(noDepth.openDepth.has(AAPL)).toBe(false);
    expect(full.openDepth.has(AAPL)).toBe(true);
  });
});

describe('manual override honesty (no silent fallback)', () => {
  it('a pinned provider that goes offline STAYS pinned and reports the outage honestly', async () => {
    const { manager, a } = newHub();
    await manager.watchSymbol(AAPL);
    manager.setCapabilityOverride('quotes', 'FakeA'); // pin to a

    // The pinned provider now disconnects (e.g. Webull socket drop during a session).
    a.setConnected(false);
    manager.reapplyCapability('quotes');

    // NO silent fallback: effective supplier remains the pinned one, honestly UNAVAILABLE.
    const health = manager.getProviderHealth();
    expect(health.effective.quotes).toBe('FakeA');
    const supply = manager.getSupplyStatus(AAPL).find((s) => s.capability === 'quotes')!;
    expect(supply.supplier).toBe('FakeA');
    expect(supply.connected).toBe(false);
    expect(supply.quality).toBe('UNAVAILABLE');

    // AUTO is untouched and would route differently — the override must still hold.
    manager.setCapabilityOverride('quotes', 'AUTO');
    manager.reapplyCapability('quotes');
    expect(manager.getProviderHealth().effective.quotes).toBe('FakeB');
  });
});

describe('request-failure demotion (AUTO backfill falls through)', () => {
  it('a DAILY backfill REQUEST failure demotes the owner and reseeds from the next supplier', async () => {
    const registry = new MarketDataProviderRegistry();
    const flaky = new FlakyBarsProvider('Flaky', [makeBar(AAPL, '1m', 100)]);
    const solid = new FakeProvider('Solid', [makeBar(AAPL, '1m', 3000), makeBar(AAPL, '1m', 4000)]);
    registry.register(flaky); // preferred registration order
    registry.register(solid);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(AAPL);
    // The DAILY backfill request on the owner FAILED → historicalBars requestError →
    // AUTO fell through to `solid`. Settle the coalesced re-seed (public surface) and
    // then the symbol's 1m history comes from `solid`, not the request-broken owner.
    await manager.setBarsOverride('AUTO');
    const series = manager.getBarSeries(AAPL, '1m').map((bar) => bar.timestamp);
    expect(series).toContain(3000);
    expect(series).toContain(4000);
    expect(manager.getProviderHealth().effective.historicalBars).toBe('Solid');
  });
});

describe('generation guard (late async never overwrites the new route)', () => {
  it('a superseded suppliers late 1m response is dropped after routing moved on', async () => {
    const registry = new MarketDataProviderRegistry();
    const old = new FakeProvider('OldVendor', [makeBar(AAPL, '1m', 7000), makeBar(AAPL, '1m', 8000)]);
    const next = new FakeProvider('NextVendor', [makeBar(AAPL, '1m', 3000), makeBar(AAPL, '1m', 4000)]);
    registry.register(old); // preferred registration order
    registry.register(next);
    const manager = new MarketDataSubscriptionManager(registry);

    // Instrument the OLD provider: freeze its next 1m response until we release it.
    let releaseOld: (bars: CandleBar[]) => void = () => {};
    const oldGate = new Promise<CandleBar[]>((resolve) => {
      releaseOld = resolve;
    });
    const origGet = old.getHistoricalBars.bind(old);
    old.getHistoricalBars = (_sym: string, timeframe: Timeframe, _limit?: number) =>
      timeframe === '1m'
        ? oldGate
        : origGet(_sym, timeframe, _limit);

    // Kick off the watch WITHOUT awaiting the seed (its 1m fetch is stuck on the gate).
    const watchPromise = manager.watchSymbol(AAPL);
    // Flight in progress on the old supplier (the seed is pending on its gate).
    expect(manager.getProviderHealth().effective.historicalBars).toBe('OldVendor');

    // User routes bars to the next vendor while the old fetch is still in flight.
    await manager.setBarsOverride('NextVendor');
    expect(manager.getProviderHealth().effective.historicalBars).toBe('NextVendor');

    // Now the OLD request finally succeeds — but its route is superseded.
    releaseOld([makeBar(AAPL, '1m', 7000), makeBar(AAPL, '1m', 8000)]);
    await watchPromise;

    // The routed (NextVendor) bars are intact; the superseded OldVendor bars were dropped.
    const series = manager.getBarSeries(AAPL, '1m').map((bar) => bar.timestamp);
    expect(series).toContain(3000);
    expect(series).toContain(4000);
    expect(series).not.toContain(7000);
    expect(series).not.toContain(8000);
  });
});