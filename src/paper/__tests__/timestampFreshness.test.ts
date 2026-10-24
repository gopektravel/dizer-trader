/**
 * Timestamp Freshness Regression Tests
 * Tests for the corrected provider event timestamp vs local receipt time separation.
 */

import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';

function openPos(eng: PaperExecutionEngine): void {
  eng.evaluate({
    symbol: 'SPY',
    price: 99.8,
    atr: 0.2,
    vwap: 100,
    bars: [
      { symbol: 'SPY', timeframe: '1m', timestamp: 35640000, open: 99.4, high: 100.5, low: 99.2, close: 100.2, volume: 1000 },
      { symbol: 'SPY', timeframe: '1m', timestamp: 35700000, open: 100.2, high: 100.45, low: 99.15, close: 99.8, volume: 5000 },
    ],
    armedLevels: [{ id: 'lvl-1', symbol: 'SPY', price: 100, enabled: true, armed: true, direction: 'BOTH', source: 'manual', monitoring: true, setupPermission: ['HAMMER'], createdAt: 34200000, updatedAt: 34200000 }],
    atMs: 40800000,
  });
}

describe('Timestamp freshness: provider event time vs local receipt time', () => {
  it('fresh provider event arriving now: DELAYED=0, FEED_SILENT=false', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    const atMs = 42000000;
    const receivedAtMs = atMs;

    eng.onPrice({ symbol: 'SPY', price: 100, atMs, receivedAtMs });

    const freshness = eng.getQuoteFreshness('SPY', atMs);
    expect(freshness.stale).toBe(false);
    expect(freshness.status).toBe('FRESH');
    expect(freshness.ageMs).toBe(0);
  });

  it('old provider event arriving now: flagged DELAYED, blocks entry', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    const atMs = 42000000;
    const receivedAtMs = atMs - 40_000;

    eng.onPrice({ symbol: 'SPY', price: 100, atMs, receivedAtMs });

    const freshness = eng.getQuoteFreshness('SPY', atMs);
    expect(freshness.stale).toBe(true);
    expect(freshness.status).toBe('FEED_SILENT');

    const result = eng.evaluate({
      symbol: 'SPY',
      price: 99.5,
      atr: 0.2,
      vwap: 99.5,
      bars: [],
      armedLevels: [{ id: 'lvl-2', symbol: 'SPY', price: 99.5, enabled: true, armed: true, direction: 'BOTH', source: 'manual', monitoring: true, setupPermission: ['HAMMER'], createdAt: 34200000, updatedAt: 34200000 }],
      atMs: 42000000,
      receivedAtMs: atMs - 40_000,
    });
    const refused = result.events.find(e => e.kind === 'NO_TRADE');
    expect(refused).toBeDefined();
    expect(refused?.reasonCode).toBe('QUOTE_STALE');
    expect(refused?.quoteStaleness).toBe('DELAYED');
    expect(refused?.quoteAgeMs).toBeGreaterThanOrEqual(30_000);
  });

  it('no new arrivals for 30+ seconds: FEED_SILENT via watchdog', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    eng.onPrice({ symbol: 'SPY', price: 100, atMs: 42000000, receivedAtMs: 42000000 });

    const freshness0 = eng.getQuoteFreshness('SPY', 42000000);
    expect(freshness0.stale).toBe(false);
    expect(freshness0.status).toBe('FRESH');

    const staleSymbols = eng.checkFeedFreshness(42035000);
    expect(staleSymbols).toContain('SPY');

    const freshness = eng.getQuoteFreshness('SPY', 42035000);
    expect(freshness.stale).toBe(true);
    expect(freshness.status).toBe('FEED_SILENT');
    expect(freshness.ageMs).toBeGreaterThanOrEqual(35_000);
  });

  it('fresh-feed recovery clears stale flag and allows entries', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    eng.onPrice({ symbol: 'SPY', price: 100, atMs: 42000000, receivedAtMs: 41960000 });
    const freshness1 = eng.getQuoteFreshness('SPY', 42000000);
    expect(freshness1.stale).toBe(true);

    eng.onPrice({ symbol: 'SPY', price: 100.5, atMs: 42060000, receivedAtMs: 42060000 });
    const freshness2 = eng.getQuoteFreshness('SPY', 42060000);
    expect(freshness2.stale).toBe(false);
    expect(freshness2.status).toBe('FRESH');

    const result = eng.evaluate({
      symbol: 'SPY',
      price: 100.5,
      atr: 0.2,
      vwap: 100.5,
      bars: [],
      armedLevels: [{ id: 'lvl-3', symbol: 'SPY', price: 100.5, enabled: true, armed: true, direction: 'BOTH', source: 'manual', monitoring: true, setupPermission: ['HAMMER'], createdAt: 34200000, updatedAt: 34200000 }],
      atMs: 42060000,
      receivedAtMs: 42060000,
    });
    const refused = result.events.find(e => e.kind === 'NO_TRADE' && e.reasonCode === 'QUOTE_STALE');
    expect(refused).toBeUndefined();
  });

  it('out-of-order provider timestamps do not cause false staleness', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    eng.onPrice({ symbol: 'SPY', price: 100, atMs: 42000000, receivedAtMs: 42000000 });
    expect(eng.getQuoteFreshness('SPY', 42000000).stale).toBe(false);

    eng.onPrice({ symbol: 'SPY', price: 100.1, atMs: 42001000, receivedAtMs: 41999000 });

    const freshness = eng.getQuoteFreshness('SPY', 42001000);
    expect(freshness.stale).toBe(false);
    expect(freshness.status).toBe('FRESH');
    expect(freshness.ageMs).toBeLessThan(1000);
  });

  it('evaluate uses receivedAtMs for DELAYED check, not local receipt', () => {
    const eng = new PaperExecutionEngine({
      settings: { riskUSD: 10, startingBalanceUSD: 1000 },
      now: () => 42000000,
    });
    openPos(eng);

    const atMs = 42000000;
    const receivedAtMs = atMs - 40_000;

    eng.onPrice({ symbol: 'SPY', price: 100, atMs, receivedAtMs });

    const result = eng.evaluate({
      symbol: 'SPY',
      price: 99.5,
      atr: 0.2,
      vwap: 99.5,
      bars: [],
      armedLevels: [{ id: 'lvl-2', symbol: 'SPY', price: 99.5, enabled: true, armed: true, direction: 'BOTH', source: 'manual', monitoring: true, setupPermission: ['HAMMER'], createdAt: 34200000, updatedAt: 34200000 }],
      atMs: 42000000,
      receivedAtMs: 42000000,
    });

    const refused = result.events.find(e => e.kind === 'NO_TRADE' && e.reasonCode === 'QUOTE_STALE');
    expect(refused).toBeUndefined();
  });
});