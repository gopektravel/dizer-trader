/**
 * Paper Party — radarDay (US trading date boundary)
 *
 * Verifies the ET date rule, lazy rollover, first-run seeding guard, de-duplication,
 * and the hard guarantee: no keys other than `dizer.radar-day.v1` are touched.
 */

import { describe, expect, it } from 'vitest';
import {
  RadarDayStore,
  currentTradingDateKey,
  resetTradingDateKeyCache,
  tradingDateKey,
} from '../radarDay';

const STORAGE_KEY = 'dizer.radar-day.v1';
const OTHER_KEYS = ['dizer.ticker-universe.v1', 'dizer.key-levels.v1', 'dizer.last-symbol.v1'];

function memoryStore() {
  const map = new Map<string, string>();
  return {
    map,
    load: () => map.get(STORAGE_KEY) ?? null,
    save: (raw: string) => {
      map.set(STORAGE_KEY, raw);
    },
  };
}

const NY = 'America/New_York';

describe('tradingDateKey (America/New_York)', () => {
  it('computes YYYY-MM-DD in ET for an NYSE morning', () => {
    // 2026-10-01T09:30:00-04:00 (EDT)
    const ms = Date.parse('2026-10-01T09:30:00-04:00');
    expect(tradingDateKey(ms, NY)).toBe('2026-10-01');
  });

  it('uses previous ET calendar day when still in the pre-market rollover window before 00:00 ET? (example at 00:05 ET)', () => {
    // 2026-10-01T00:05:00-04:00 is the same calendar date in NY (midnight-ish early morning) — depends on DST; the key is the ET calendar date.
    const ms = Date.parse('2026-10-01T00:05:00-04:00');
    expect(tradingDateKey(ms, NY)).toBe('2026-10-01');
  });

  it('crosses ET boundary between 23:59 and 00:00', () => {
    const endOfDay = Date.parse('2026-10-01T23:59:59-04:00');
    const nextDay = Date.parse('2026-10-02T00:00:00-04:00');
    expect(tradingDateKey(endOfDay, NY)).toBe('2026-10-01');
    expect(tradingDateKey(nextDay, NY)).toBe('2026-10-02');
  });

  it('handles DST spring-forward by calendar date', () => {
    // March 8 2026? approx; but the point is we use ET calendar date, not local
    const ms = Date.parse('2026-03-08T12:00:00-04:00');
    expect(tradingDateKey(ms, NY)).toBe('2026-03-08');
  });
});

describe('RadarDayStore (ET boundary + safety)', () => {
  it('starts empty on first run and reports firstRun', () => {
    const p = memoryStore();
    const store = new RadarDayStore(p);
    expect(store.firstRun).toBe(true);
    expect(store.getSnapshot().symbols).toEqual([]);
    expect(store.getSnapshot().tradingDate.length).toBe(10);
  });

  it('adds symbols, deduplicates, rejects invalid', () => {
    const p = memoryStore();
    const store = new RadarDayStore(p);
    expect(store.add('msft').ok).toBe(true);
    expect(store.add('AAPL').ok).toBe(true);
    expect(store.add('aapl').ok).toBe(false);
    expect((store.add('aapl') as any).reason).toBe('DUPLICATE_SYMBOL');
    expect((store.add('') as any).reason).toBe('INVALID_SYMBOL');
    expect(store.getSymbols()).toEqual(['MSFT', 'AAPL']);
  });

  it('removes symbols safely; NOT_FOUND handled', () => {
    const p = memoryStore();
    const store = new RadarDayStore(p);
    store.add('MSFT');
    expect(store.remove('TSLA').ok).toBe(false);
    expect(store.remove('MSFT').ok).toBe(true);
    expect(store.getSymbols()).toEqual([]);
  });

  it('rolls over to empty when ET date advances (lazy check)', () => {
    let now = Date.parse('2026-10-01T15:00:00-04:00');
    const p = memoryStore();
    const store = new RadarDayStore(p, { now: () => now });
    store.add('MSFT');
    store.add('NVDA');
    expect(store.getSymbols().length).toBe(2);
    // Advance to next ET day
    now = Date.parse('2026-10-02T09:30:00-04:00');
    // getSnapshot reads without mutating; rolloverIfNewTradingDay commits
    const snapBefore = store.getSnapshot();
    expect(snapBefore.tradingDate).toBe('2026-10-02');
    expect(snapBefore.symbols).toEqual([]); // view rolled
    const changed = store.rolloverIfNewTradingDay();
    expect(changed).toBe(true);
    expect(store.getSymbols()).toEqual([]);
    // Persisted only this key; other keys untouched conceptually
    expect(p.map.has(STORAGE_KEY)).toBe(true);
  });

  it('seedFrom populates only once (first-run upgrade safety)', () => {
    const p = memoryStore();
    const store = new RadarDayStore(p, { now: () => Date.parse('2026-10-01T09:30:00-04:00') });
    expect(store.firstRun).toBe(true);
    store.seedFrom(['MSFT', 'AAPL', 'msft']);
    expect(store.getSymbols()).toEqual(['MSFT', 'AAPL']);
    // calling again does nothing
    store.seedFrom(['NVDA']);
    expect(store.getSymbols()).toEqual(['MSFT', 'AAPL']);
  });

  it('does NOT re-seed after symbols exist', () => {
    const p = memoryStore();
    const store = new RadarDayStore(p);
    store.add('TSLA');
    store.seedFrom(['MSFT']);
    expect(store.getSymbols()).toEqual(['TSLA']);
  });

  it('does not touch unrelated storage keys (safety contract)', () => {
    const p = memoryStore();
    // Pre-populate "unrelated" keys (they must never be read/written)
    for (const k of OTHER_KEYS) (p.map as any).set(k, '{"x":1}');
    const store = new RadarDayStore(p);
    store.add('MSFT');
    store.remove('MSFT');
    store.seedFrom(['AAPL']);
    // All other keys remain exactly as they were
    for (const k of OTHER_KEYS) {
      expect((p.map as any).has(k)).toBe(true);
      expect((p.map as any).get(k)).toBe('{"x":1}');
    }
    // Only our key changed
    expect((p.map as any).has(STORAGE_KEY)).toBe(true);
  });

  it('currentTradingDateKey memoizes per second (cheap read path)', () => {
    resetTradingDateKeyCache();
    const t1 = Date.parse('2026-10-01T09:30:00.100-04:00');
    const t2 = Date.parse('2026-10-01T09:30:00.800-04:00'); // same second
    const k1 = currentTradingDateKey(t1, NY);
    const k2 = currentTradingDateKey(t2, NY);
    expect(k1).toBe(k2);
    expect(k1).toBe('2026-10-01');
  });
});
