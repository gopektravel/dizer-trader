/**
 * M6 — CapabilityRoutingController + deterministic AUTO scoring tests.
 *
 * Covers the routing surface the Data Sources control depends on: AUTO default,
 * manual override pinning, evidence-driven stale failover (a producing alternative
 * beats a stale holder), unsupported-capability exclusion, and honest re-application
 * signals. Pure — no React.
 */

import { describe, expect, it } from 'vitest';
import {
  AUTO_OVERRIDE,
  CapabilityRoutingController,
  scoreAutoProvider,
} from '../CapabilityRouting';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar } from './FakeProvider';

describe('CapabilityRoutingController', () => {
  it('defaults every capability to AUTO', () => {
    const routing = new CapabilityRoutingController();
    expect(routing.getOverride('quotes')).toBe(AUTO_OVERRIDE);
    expect(routing.isAuto('quotes')).toBe(true);
    expect(Object.keys(routing.getOverrides())).toHaveLength(0);
  });

  it('pins a provider and removes the pin back to AUTO', () => {
    const routing = new CapabilityRoutingController();
    routing.setOverride('quotes', 'Alpaca');
    expect(routing.getOverride('quotes')).toBe('Alpaca');
    expect(routing.getOverrides().quotes).toBe('Alpaca');
    routing.setOverride('quotes', AUTO_OVERRIDE);
    expect(routing.isAuto('quotes')).toBe(true);
    expect(routing.getOverrides().quotes).toBeUndefined();
  });

  it('ignores an empty pin (stays AUTO) and fires onChange', () => {
    const routing = new CapabilityRoutingController();
    const changes: string[] = [];
    const unsub = routing.onChange(() => changes.push('change'));
    routing.setOverride('depth', '   ');
    expect(routing.isAuto('depth')).toBe(true);
    routing.setOverride('trades', 'Moomoo/OpenD');
    routing.setOverride('trades', AUTO_OVERRIDE);
    expect(changes).toEqual(['change', 'change']);
    unsub();
    routing.setOverride('quotes', 'Webull');
    expect(changes).toHaveLength(2);
  });
});

function staleEvidence(extra: Partial<Parameters<typeof scoreAutoProvider>[2]> = {}) {
  return { symbolDataAgeMs: null, providerDataAgeMs: null, stalenessMs: 10_000, ...extra };
}

describe('scoreAutoProvider (evidence-driven AUTO)', () => {
  const holder = new FakeProvider('Holder', [makeBar('NVDA', '1m', 1000)]);
  const alternative = new FakeProvider('Alternative', []);

  it('scores -1 for a disconnect/undeclared candidate (never selected)', () => {
    const offline = new FakeProvider('Offline', []);
    offline.setConnected(false);
    expect(scoreAutoProvider(offline, 'quotes', staleEvidence())).toBe(-1);
  });

  it('scores 1000 base + freshness bonuses for a healthy holder', () => {
    const score = scoreAutoProvider(holder, 'quotes', staleEvidence());
    expect(score).toBe(1000);
    const producing = scoreAutoProvider(
      holder,
      'quotes',
      staleEvidence({ symbolDataAgeMs: 5_000, providerDataAgeMs: 5_000 })
    );
    // +400 symbol data +500 provider producing fresh = 1900.
    expect(producing).toBe(1900);
  });

  it('demotes a STALE holder so a producing alternative wins (failover)', () => {
    const holderStale = scoreAutoProvider(
      holder,
      'quotes',
      staleEvidence({
        symbolDataAgeMs: 60_000, // beyond the 10s window → -800
        providerDataAgeMs: 60_000,
      })
    );
    expect(holderStale).toBe(1000 + 400 - 800); // 600
    const alternativeFresh = scoreAutoProvider(
      alternative,
      'quotes',
      staleEvidence({ symbolDataAgeMs: 500, providerDataAgeMs: 500 })
    );
    expect(alternativeFresh).toBe(1000 + 400 + 500); // 1900
    expect(alternativeFresh).toBeGreaterThan(holderStale);
  });

  it('penalizes a degraded feed reporting an error', () => {
    const degraded = new FakeProvider('Degraded', []);
    degraded.status = { ...degraded.status, connected: true, errorMessage: 'feed degraded' };
    expect(scoreAutoProvider(degraded, 'quotes', staleEvidence())).toBe(1000 - 500);
  });
});

describe('manager routing: unsupported capability resolves to nothing', () => {
  /** A FakeProvider that honestly declares NO trade prints (like a pure L1 feed). */
  class NoTradesProvider extends FakeProvider {
    override getCapabilities() {
      return { ...super.getCapabilities(), trades: false };
    }
  }

  it('reports trades UNAVAILABLE when the only candidate does not declare it', async () => {
    const registry = new MarketDataProviderRegistry();
    const l1 = new NoTradesProvider('L1Only', []);
    registry.register(l1);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('NVDA');

    const health = manager.getProviderHealth();
    expect(health.effective.trades).toBeNull();
    expect(health.effective.quotes).toBe('L1Only');

    // No live subscription is opened for the unsupported capability.
    const supply = manager.getSupplyStatus('NVDA').find((s) => s.capability === 'trades');
    expect(supply?.supplier).toBeNull();
    expect(supply?.quality).toBe('UNAVAILABLE');
  });
});