/**
 * Paper Party — Feed eligibility enforcement (single-exchange vs consolidated)
 *
 * These tests pin the mandate that a single-exchange feed (Alpaca IEX) may supply
 * DAILY historical candles but must never become the canonical intraday chart, the primary
 * Time & Sales tape or the primary live price — while remaining available, clearly
 * labelled, as monitoring data.
 *
 * Every assertion here is about BEHAVIOUR (what routing returns, what reaches a canonical
 * buffer), never about a provider's name.
 */

import { describe, expect, it } from 'vitest';
import {
  eligibilityNote,
  feedEligibility,
  isIntradayTimeframe,
  isPrimaryEligible,
  isSingleExchangeFeed,
  normalizeFeed,
} from '../feedEligibility';
import { providerFeed } from '../MarketDataProvider';
import { CapabilityRoutingController, scoreAutoProvider } from '../CapabilityRouting';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar } from './FakeProvider';
import type {
  CandleBar,
  MarketDataCapability,
  MarketDataFeed,
  Timeframe,
} from '../../types/marketData';

// ---------------------------------------------------------------------------
// The pure predicate
// ---------------------------------------------------------------------------

describe('normalizeFeed', () => {
  it('classifies IEX single-exchange tokens', () => {
    expect(normalizeFeed('iex')).toBe('IEX');
    expect(normalizeFeed('IEX')).toBe('IEX');
    expect(normalizeFeed(' iex ')).toBe('IEX');
    expect(normalizeFeed('iex-only')).toBe('IEX');
  });

  it('treats every other feed as CONSOLIDATED, including unknown and missing', () => {
    // A future separately validated feed must NOT be excluded by omission.
    expect(normalizeFeed('sip')).toBe('CONSOLIDATED');
    expect(normalizeFeed('cta')).toBe('CONSOLIDATED');
    expect(normalizeFeed('utp')).toBe('CONSOLIDATED');
    expect(normalizeFeed('something-new')).toBe('CONSOLIDATED');
    expect(normalizeFeed(undefined)).toBe('CONSOLIDATED');
    expect(normalizeFeed(null)).toBe('CONSOLIDATED');
    expect(normalizeFeed('')).toBe('CONSOLIDATED');
  });

  it('exposes the single-exchange predicate', () => {
    expect(isSingleExchangeFeed('iex')).toBe(true);
    expect(isSingleExchangeFeed('sip')).toBe(false);
  });

  it('classifies intraday timeframes', () => {
    expect(isIntradayTimeframe('1m')).toBe(true);
    expect(isIntradayTimeframe('5m')).toBe(true);
    expect(isIntradayTimeframe('10m')).toBe(true);
    expect(isIntradayTimeframe('D')).toBe(false);
    expect(isIntradayTimeframe(undefined)).toBe(false);
  });
});

describe('feedEligibility', () => {
  /** Every capability the app routes; the consolidated feed must win all of them. */
  const ALL_CAPABILITIES: MarketDataCapability[] = [
    'quotes',
    'streamingBars',
    'trades',
    'depth',
    'historicalBars',
  ];
  /** The capabilities that may never be served canonically by a single-exchange feed. */
  const canonical: MarketDataCapability[] = ['quotes', 'streamingBars', 'trades', 'depth'];

  it('makes every consolidated feed PRIMARY for every capability', () => {
    for (const capability of ALL_CAPABILITIES) {
      expect(feedEligibility('CONSOLIDATED', capability)).toBe('PRIMARY');
      expect(feedEligibility('CONSOLIDATED', capability, '1m')).toBe('PRIMARY');
      expect(feedEligibility('CONSOLIDATED', capability, 'D')).toBe('PRIMARY');
    }
  });

  it('keeps DAILY historical candles PRIMARY on a single-exchange feed', () => {
    // Explicitly preserved requirement: Alpaca daily charts stay functional.
    expect(feedEligibility('IEX', 'historicalBars', 'D')).toBe('PRIMARY');
    expect(isPrimaryEligible('IEX', 'historicalBars', 'D')).toBe(true);
  });

  it('refuses INTRADAY historical candles on a single-exchange feed', () => {
    // 10m is derived from 1m, so it inherits the 1m restriction.
    for (const tf of ['1m', '5m', '10m', '15m', '1h'] as Timeframe[]) {
      expect(feedEligibility('IEX', 'historicalBars', tf)).toBe('MONITORING');
    }
  });

  it('treats an UNKNOWN timeframe conservatively as intraday', () => {
    expect(feedEligibility('IEX', 'historicalBars')).toBe('MONITORING');
    expect(feedEligibility('IEX', 'historicalBars', null)).toBe('MONITORING');
  });

  it('refuses intraday VWAP, primary T&S and primary live price on a single-exchange feed', () => {
    for (const capability of canonical) {
      expect(feedEligibility('IEX', capability)).toBe('MONITORING');
    }
  });

  it('produces an honest explanatory note only when not primary', () => {
    expect(eligibilityNote('CONSOLIDATED', 'quotes')).toBeUndefined();
    expect(eligibilityNote('IEX', 'historicalBars', 'D')).toBeUndefined();
    const note = eligibilityNote('IEX', 'quotes');
    expect(note).toMatch(/single-exchange/i);
    expect(note).toMatch(/monitoring/i);
  });
});

// ---------------------------------------------------------------------------
// Provider feed declaration
// ---------------------------------------------------------------------------

describe('providerFeed', () => {
  it('defaults a provider that declares no feed to CONSOLIDATED', () => {
    // FakeProvider (and any pre-existing provider) must keep working unchanged.
    expect(providerFeed(new FakeProvider('Fake'))).toBe('CONSOLIDATED');
  });

  it('reads a declared feed', () => {
    const provider = new FakeProvider('Single') as FakeProvider & {
      getFeed: () => MarketDataFeed;
    };
    provider.getFeed = (): MarketDataFeed => 'IEX';
    expect(providerFeed(provider)).toBe('IEX');
  });
});

// ---------------------------------------------------------------------------
// Routing enforcement: a single-exchange feed never WINS a canonical slot
// ---------------------------------------------------------------------------

/** A connected, capability-complete provider that declares its feed class. */
class SingleExchangeProvider extends FakeProvider {
  public getFeed: () => MarketDataFeed;

  constructor(name: string, seedBars: CandleBar[] = [], feed: MarketDataFeed = 'IEX') {
    super(name, seedBars);
    this.getFeed = (): MarketDataFeed => feed;
  }
}

describe('routing refuses a single-exchange feed the canonical slot', () => {
  it('scores an IEX provider -1 for every canonical capability, even when fresh', () => {
    const single = new SingleExchangeProvider('Single', [makeBar('NVDA', '1m', 1000)]);
    single.status = { ...single.status, connected: true, dataQuality: 'REALTIME' };
    const evidence = { symbolDataAgeMs: 0, providerDataAgeMs: 0, stalenessMs: 0 };

    // Freshness evidence that would otherwise win AUTO is irrelevant: eligibility is
    // checked FIRST and a non-eligible feed is not a candidate at all.
    for (const capability of ['quotes', 'streamingBars', 'trades', 'depth'] as const) {
      expect(scoreAutoProvider(single, capability, evidence)).toBe(-1);
    }
  });

  it('still scores a SIP-declared provider normally (a validated feed is NOT excluded)', () => {
    const sip = new SingleExchangeProvider('Sip', [makeBar('NVDA', '1m', 1000)], 'CONSOLIDATED');
    sip.status = { ...sip.status, connected: true, dataQuality: 'REALTIME' };
    const evidence = { symbolDataAgeMs: 0, providerDataAgeMs: 0, stalenessMs: 0 };
    for (const capability of ['quotes', 'streamingBars', 'trades', 'depth'] as const) {
      expect(scoreAutoProvider(sip, capability, evidence)).toBeGreaterThan(0);
    }
  });

  it('routes intraday history to the consolidated provider, never the single-exchange one', async () => {
    const registry = new MarketDataProviderRegistry();
    const consolidated = new FakeProvider('Consolidated', [makeBar('NVDA', '1m', 1_000)]);
    const single = new SingleExchangeProvider('Single', [makeBar('NVDA', '1m', 2_000)]);
    // Register the single-exchange provider FIRST so registration order alone would pick it.
    registry.register(single);
    registry.register(consolidated);

    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('NVDA');

    const resolved = manager.resolveCapabilityProvider('historicalBars', 'NVDA', '1m');
    expect(resolved?.name).toBe('Consolidated');
  });

  it('keeps DAILY history eligible on a single-exchange feed', () => {
    const routing = new CapabilityRoutingController();
    const registry = new MarketDataProviderRegistry();
    const single = new SingleExchangeProvider('Single', []);
    registry.register(single);

    // A manual pin to a single-exchange feed IS honoured for DAILY history.
    routing.setOverride('historicalBars', 'Single');
    expect(routing.getPinnedProvider(registry, 'historicalBars', 'D')?.name).toBe('Single');
    // ...and refused for INTRADAY history, with an honest reason.
    expect(routing.getPinnedProvider(registry, 'historicalBars', '1m')).toBeNull();
    expect(routing.explainUnhonouredPin(registry, 'historicalBars', '1m')).toMatch(
      /single-exchange/i
    );
  });

  it('refuses a manual pin of a single-exchange feed for quotes/trades/depth', () => {
    const routing = new CapabilityRoutingController();
    const registry = new MarketDataProviderRegistry();
    registry.register(new SingleExchangeProvider('Single', []));

    for (const capability of ['quotes', 'trades', 'depth', 'streamingBars'] as const) {
      routing.setOverride(capability, 'Single');
      expect(routing.getPinnedProvider(registry, capability)).toBeNull();
      expect(routing.explainUnhonouredPin(registry, capability)).toMatch(/single-exchange/i);
    }
  });

  it('refuses a single-exchange print entry to the primary tape, keeping it for monitoring', async () => {
    const registry = new MarketDataProviderRegistry();
    const single = new SingleExchangeProvider('Single', []);
    registry.register(single);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('NVDA');

    // The manager is subscribed to this provider, so the print travels the real path.
    single.emitTrade({
      symbol: 'NVDA',
      source: 'Single',
      price: 100,
      size: 10,
      timestamp: 1,
      feed: 'IEX',
    });

    // The print is real data, so it is kept — but ONLY on the clearly-labelled monitoring
    // surface, and never in the primary Time & Sales buffer the chart/tape reads.
    expect(manager.getTradePrints('NVDA')).toHaveLength(0);
    const monitoring = manager.getMonitoringPrints('NVDA');
    expect(monitoring).toHaveLength(1);
    expect(monitoring[0]?.feed).toBe('IEX');
    expect(manager.hasMonitoringPrints('NVDA')).toBe(true);
    expect(manager.getRejectedFeedRows().get('NVDA|trades')).toBe(1);
  });

  it('admits a consolidated print to the primary tape normally', async () => {
    const registry = new MarketDataProviderRegistry();
    const consolidated = new FakeProvider('Consolidated', []);
    registry.register(consolidated);
    const manager = new MarketDataSubscriptionManager(registry);
    // Select the symbol so prints are forwarded to listeners, matching the runtime shape
    // in which the displayed symbol's tape is live.
    await manager.watchSymbol('NVDA');
    await manager.activateSelection('NVDA');

    consolidated.emitTrade({
      symbol: 'NVDA',
      source: 'Consolidated',
      price: 100,
      size: 10,
      timestamp: 1,
      feed: 'CONSOLIDATED',
    });

    expect(manager.getTradePrints('NVDA')).toHaveLength(1);
    expect(manager.getMonitoringPrints('NVDA')).toHaveLength(0);
    expect(manager.getRejectedFeedRows().size).toBe(0);
  });

  it('never lets single-exchange bars reach the chart series', async () => {
    const registry = new MarketDataProviderRegistry();
    // A single-exchange provider is the ONLY one connected, and it has good intraday bars.
    const onlySingle = new SingleExchangeProvider('Single', [makeBar('NVDA', '1m', 1_000)]);
    registry.register(onlySingle);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('NVDA');
    await new Promise((r) => setTimeout(r, 60));

    // Whatever else happens, no IEX-sourced candle may appear in the canonical series.
    const series = manager.getBarSeries('NVDA', '1m');
    expect(series.filter((bar) => bar.source === 'Single')).toHaveLength(0);
  });

  it('reports the capability UNAVAILABLE rather than substituting single-exchange data', async () => {
    const registry = new MarketDataProviderRegistry();
    const onlySingle = new SingleExchangeProvider('Single', [makeBar('NVDA', '1m', 1_000)]);
    registry.register(onlySingle);

    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('NVDA');

    // No live quote subscription is opened for a non-eligible feed.
    const supply = manager.getSupplyStatus('NVDA').find((s) => s.capability === 'quotes');
    expect(supply?.supplier).toBeNull();
    expect(supply?.quality).toBe('UNAVAILABLE');
  });

  it('discloses the feed class and per-capability eligibility of every provider', async () => {
    const registry = new MarketDataProviderRegistry();
    registry.register(new SingleExchangeProvider('Single', []));
    registry.register(new FakeProvider('Consolidated', []));
    const manager = new MarketDataSubscriptionManager(registry);

    const matrix = manager.getFeedEligibilityMatrix();
    const single = matrix.find((row) => row.provider === 'Single');
    expect(single?.feed).toBe('IEX');
    expect(single?.quotes).toBe(false);
    expect(single?.trades).toBe(false);
    expect(single?.depth).toBe(false);
    expect(single?.streamingBars).toBe(false);
    // DAILY is the one capability a single-exchange feed retains.
    expect(single?.historicalBarsDaily).toBe(true);
    expect(single?.historicalBarsIntraday).toBe(false);

    const consolidated = matrix.find((row) => row.provider === 'Consolidated');
    expect(consolidated?.feed).toBe('CONSOLIDATED');
    expect(consolidated?.quotes).toBe(true);
    expect(consolidated?.historicalBarsIntraday).toBe(true);
  });
});