/// <reference types="node" />
/**
 * REGRESSION COVER — provider trade de-duplication.
 *
 * The rule: drop a print ONLY when its provider-native id was seen recently. NEVER treat
 * "same price/size/timestamp" as a duplicate, and PRESERVE an event whose id is missing (the
 * Moomoo case, and any provider that cannot supply one).
 */

import { describe, expect, it } from 'vitest';
import { createTradeIdDeduper, DEFAULT_DEDUP_CAPACITY } from '../tradeDedup';

describe('createTradeIdDeduper', () => {
  it('admits a new id and rejects a repeat', () => {
    const d = createTradeIdDeduper();
    expect(d.admit('AAPL', 1001)).toBe(true);
    expect(d.admit('AAPL', 1002)).toBe(true);
    expect(d.admit('AAPL', 1001)).toBe(false); // replay
    expect(d.admit('AAPL', 1002)).toBe(false); // replay
  });

  it('is per-symbol: the same id on another symbol is a different trade', () => {
    const d = createTradeIdDeduper();
    expect(d.admit('AAPL', 1)).toBe(true);
    expect(d.admit('MSFT', 1)).toBe(true);
  });

  it('normalizes the symbol (case/whitespace)', () => {
    const d = createTradeIdDeduper();
    expect(d.admit(' aapl ', 7)).toBe(true);
    expect(d.admit('AAPL', 7)).toBe(false);
  });

  it('PRESERVES events with no usable id (never deletes legitimate volume)', () => {
    const d = createTradeIdDeduper();
    expect(d.admit('AAPL', null)).toBe(true);
    expect(d.admit('AAPL', null)).toBe(true);
    expect(d.admit('AAPL', undefined)).toBe(true);
    expect(d.admit('AAPL', Number.NaN)).toBe(true);
    expect(d.admit('AAPL', Number.POSITIVE_INFINITY)).toBe(true);
  });

  it('does NOT treat identical price/size/time as identity (only ids matter)', () => {
    // Two distinct ids with the same shape are both admitted; the deduper never sees the
    // price/size/time at all.
    const d = createTradeIdDeduper();
    expect(d.admit('AAPL', 10)).toBe(true);
    expect(d.admit('AAPL', 11)).toBe(true);
  });

  it('bounds memory: the oldest id is evicted past capacity', () => {
    const d = createTradeIdDeduper(3);
    expect(d.admit('AAPL', 1)).toBe(true);
    expect(d.admit('AAPL', 2)).toBe(true);
    expect(d.admit('AAPL', 3)).toBe(true);
    expect(d.admit('AAPL', 4)).toBe(true); // evicts 1
    // id 1 has been evicted, so it is admitted again (a bounded window, not an unbounded set).
    expect(d.admit('AAPL', 1)).toBe(true);
    // A still-recent id is still rejected.
    expect(d.admit('AAPL', 3)).toBe(false);
  });

  it('exposes a sane default capacity', () => {
    expect(DEFAULT_DEDUP_CAPACITY).toBeGreaterThan(1_000);
  });

  it('reset(symbol) forgets one symbol; reset() forgets everything', () => {
    const d = createTradeIdDeduper();
    d.admit('AAPL', 1);
    d.reset('AAPL');
    expect(d.admit('AAPL', 1)).toBe(true); // forgotten
    d.admit('MSFT', 1);
    d.reset();
    expect(d.admit('MSFT', 1)).toBe(true);
  });
});
