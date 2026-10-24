/// <reference types="node" />
/**
 * Beta 0.1.8 — MARKET-DATA STATUS projection.
 *
 * Pins the two rules that matter: OLD DATA IS NEVER LIVE, and A CLOSED MARKET IS NOT A
 * DISCONNECTION. Every branch reads real provider fields.
 */
import { describe, expect, it } from 'vitest';
import type { CapabilitySupply } from '../../../types/marketData';
import { formatAge, marketDataStatus, type MarketDataStatusLevel } from '../marketDataStatus';

const NOW = 1_700_000_000_000;

function supply(over: Partial<CapabilitySupply>): CapabilitySupply {
  return {
    capability: 'quotes',
    supplier: 'Alpaca',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    lastDataAtMs: NOW - 1_000,
    ...over,
  } as CapabilitySupply;
}

const levelOf = (items: CapabilitySupply[], marketOpen = true): MarketDataStatusLevel =>
  marketDataStatus({ supply: items, marketOpen, nowMs: NOW }).level;

describe('marketDataStatus', () => {
  it('fresh realtime data is LIVE', () => {
    expect(levelOf([supply({ lastDataAtMs: NOW - 1_000 })])).toBe('LIVE');
  });

  it('OLD data is never LIVE — it is CACHED', () => {
    expect(levelOf([supply({ lastDataAtMs: NOW - 5 * 60_000 })])).toBe('CACHED');
  });

  it('a delayed feed is DELAYED', () => {
    expect(levelOf([supply({ quality: 'DELAYED' })])).toBe('DELAYED');
  });

  it('the stale flag is STALE', () => {
    expect(levelOf([supply({ stale: true })])).toBe('STALE');
  });

  it('a provider error is STALE with the error surfaced', () => {
    const status = marketDataStatus({ supply: [supply({ errorMessage: 'boom' })], marketOpen: true, nowMs: NOW });
    expect(status.level).toBe('STALE');
    expect(status.capabilities[0].note).toBe('boom');
  });

  it('a disconnected provider while the market is open is DISCONNECTED', () => {
    expect(levelOf([supply({ connected: false })], true)).toBe('DISCONNECTED');
  });

  it('a disconnected provider with held data while the market is CLOSED is CACHED, not a failure', () => {
    expect(levelOf([supply({ connected: false, lastDataAtMs: NOW - 3_600_000 })], false)).toBe('CACHED');
  });

  it('the headline is the WORST capability', () => {
    const status = marketDataStatus({
      supply: [
        supply({ capability: 'quotes', lastDataAtMs: NOW - 500 }),
        supply({ capability: 'historicalBars', stale: true }),
      ],
      marketOpen: true,
      nowMs: NOW,
    });
    expect(status.level).toBe('STALE');
  });

  it('no capabilities at all is DISCONNECTED', () => {
    expect(marketDataStatus({ supply: [], marketOpen: true, nowMs: NOW }).level).toBe('DISCONNECTED');
  });

  it('reports the newest real timestamp and its age', () => {
    const status = marketDataStatus({
      supply: [supply({ lastDataAtMs: NOW - 4_000 }), supply({ capability: 'trades', lastDataAtMs: NOW - 1_000 })],
      marketOpen: true,
      nowMs: NOW,
    });
    expect(status.lastDataAtMs).toBe(NOW - 1_000);
    expect(status.ageMs).toBe(1_000);
  });
});

describe('formatAge', () => {
  it('formats seconds, minutes and hours, null-safely', () => {
    expect(formatAge(3_000)).toBe('3s');
    expect(formatAge(120_000)).toBe('2m');
    expect(formatAge(3_600_000)).toBe('1h');
    expect(formatAge(null)).toBe('—');
    expect(formatAge(-5)).toBe('—');
  });
});
