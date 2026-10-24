/**
 * Phase 3 (0.1.15 improvement session) — market-data freshness audit wiring.
 *
 * PROVEN DEFECT this pins: the Copy Report ships two audit channels — the candle
 * pipeline (`livePipelineAudit`) and the T&S counters (`tsPipelineAudit`) — whose
 * recorders had NO call sites anywhere in `src/`. They always reported empty, so a
 * native "bars/trades STALE" report could never say whether rows arrive and die in
 * routing/admission or never arrive at all. These tests drive the manager with the
 * honest `FakeProvider` and assert every stage is recorded; the implementation wires
 * the recorders in `handleBar` / `handleTrade` / `watchSymbol` / `unwatchSymbol`, the
 * rAF flush (`useTradingWorkspaceData`) and the T&S paint (`TimeAndSalesPanel`).
 *
 * Also pinned: a live row from a provider that is NOT the routed supplier for
 * (symbol, capability) used to vanish without a trace (bare `return` in `handleBar`
 * / `handleQuote`). It is now counted in `getWrongOriginDrops()`, so a STALE
 * capability with a climbing drop count points at routing/ownership, not at the feed.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar, makeTrade } from './FakeProvider';
import { auditSnapshot, setAuditEnabled } from '../livePipelineAudit';
import { setTsAuditEnabled, tsAuditSnapshot } from '../tsPipelineAudit';

afterEach(() => {
  setAuditEnabled(false);
  setTsAuditEnabled(false);
});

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

describe('candle pipeline audit wiring', () => {
  it('records provider → subscription → store stages for an admitted live bar', async () => {
    const { manager, fake } = newManager();
    setAuditEnabled(true);
    await manager.watchSymbol('AAPL');
    expect(auditSnapshot().storeUpdateMs).toBeNull();

    const ts = Math.floor(Date.now() / 60_000) * 60_000;
    fake.emitBar({ ...makeBar('AAPL', '1m', ts), close: 101.25 });

    const snap = auditSnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.providerEventMs).not.toBeNull();
    expect(snap.subscriptionMs).not.toBeNull();
    expect(snap.storeUpdateMs).not.toBeNull();
    expect(snap.lastCandleClose).toBe(101.25);
    expect(snap.lastCandleTs).toBe(ts);
  });

  it('records nothing while disabled (zero hot-path cost)', async () => {
    const { manager, fake } = newManager();
    await manager.watchSymbol('AAPL');
    fake.emitBar({ ...makeBar('AAPL', '1m', 3000), close: 102 });
    const snap = auditSnapshot();
    expect(snap.providerEventMs).toBeNull();
    expect(snap.storeUpdateMs).toBeNull();
  });
});

describe('T&S audit wiring', () => {
  it('counts incoming/accepted and stamps status on a canonical print', async () => {
    const { manager, fake } = newManager();
    setTsAuditEnabled(true);
    await manager.watchSymbol('AAPL');
    // watchSymbol baselines the subscription state even before any print flows.
    expect(tsAuditSnapshot().subActive).toBe(true);
    expect(tsAuditSnapshot().ticker).toBe('AAPL');

    fake.emitTrade(makeTrade('AAPL', 100));

    const snap = tsAuditSnapshot();
    expect(snap.incoming).toBe(1);
    expect(snap.accepted).toBe(1);
    expect(snap.rejected).toBe(0);
    expect(snap.subActive).toBe(true);
    expect(snap.ticker).toBe('AAPL');
    expect(snap.lastTradeTsMs).not.toBeNull();
    expect(snap.feedAgeMs).not.toBeNull();
    expect(manager.getTradePrints('AAPL')).toHaveLength(1);
  });

  it('counts a single-exchange print as rejected and keeps it out of the canonical tape', async () => {
    const { manager, fake } = newManager();
    setTsAuditEnabled(true);
    await manager.watchSymbol('AAPL');

    fake.emitTrade({ ...makeTrade('AAPL', 100), feed: 'IEX' });

    const snap = tsAuditSnapshot();
    expect(snap.incoming).toBe(1);
    expect(snap.accepted).toBe(0);
    expect(snap.rejected).toBe(1);
    // The canonical buffer is untouched; the print survives on the monitoring surface only.
    expect(manager.getTradePrints('AAPL')).toHaveLength(0);
    expect(manager.getMonitoringPrints('AAPL')).toHaveLength(1);
  });
});

describe('wrong-origin drops', () => {
  it('counts a bar from the non-routed supplier instead of dropping it silently', async () => {
    const registry = new MarketDataProviderRegistry();
    const fake1 = new FakeProvider('Fake1', [makeBar('AAPL', '1m', 1000)]);
    const fake2 = new FakeProvider('Fake2', [makeBar('AAPL', '1m', 1000)]);
    registry.register(fake1);
    registry.register(fake2);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    // Route trades to Fake2 so it is BOUND (its bar listener is wired) while
    // streamingBars stays on Fake1: a bar from Fake2 is then genuinely wrong-origin.
    manager.setCapabilityOverride('trades', 'Fake2');

    // A Monday 15:30 ET minute: inside the 04:00–20:00 retained trading window, so the
    // admitted bar survives `retainRecentTradingDays` and lands on the series tail.
    // (A wall-clock `Date.now()` stamp would be dropped by that filter outside the
    // window — correctly, by design — which is why the fixture is fixed here.)
    const ts = etWallToMs(2026, 9, 21, 15, 30, 'America/New_York');
    fake2.emitBar(makeBar('AAPL', '1m', ts));
    expect(manager.getWrongOriginDrops().get('AAPL|streamingBars')).toBe(1);

    // The routed supplier's bar still lands; the drop count does not move.
    fake1.emitBar({ ...makeBar('AAPL', '1m', ts), close: 103 });
    expect(manager.getWrongOriginDrops().get('AAPL|streamingBars')).toBe(1);
    const series = manager.getBarSeries('AAPL', '1m');
    expect(series[series.length - 1].close).toBe(103);
  });
});
