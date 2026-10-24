/**
 * RADAR day-range position — regression cover.
 *
 * The guarantee under test is NEGATIVE, which is the important one: there must be no
 * input, however hostile or partial, for which this module produces a position without a
 * real quote behind it. A fabricated HOD/LOD would be worse than a blank cell, so every
 * degenerate input is pinned to an explicit unavailable state.
 *
 * Pure functions over already-normalized `Level1Quote` fields — no provider, no clock.
 */

import { describe, expect, it } from 'vitest';
import { radarRange, rangePercent, rangeTone, rangeTooltip, zoneLabel } from '../radarRange';
import type { Level1Quote } from '../../../types/marketData';

const quote = (partial: Partial<Level1Quote>): Level1Quote => ({
  symbol: 'AAPL',
  bid: 100,
  ask: 100.1,
  bidSize: 1,
  askSize: 1,
  last: 100,
  lastSize: 1,
  spread: 0.1,
  volumeToday: 1,
  dayHigh: 100,
  dayLow: 100,
  dayOpen: 100,
  previousClose: 100,
  changeAmount: 0,
  changePercent: 0,
  timestamp: 0,
  ...partial,
});

describe('radarRange — real inputs', () => {
  it('places LAST exactly on the day low', () => {
    const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 10 }));
    expect(range.status).toBe('OK');
    expect(range.position).toBe(0);
    expect(rangePercent(range)).toBe(0);
    expect(range.zone).toBe('AT LOD');
  });

  it('places LAST exactly on the day high', () => {
    const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 20 }));
    expect(range.position).toBe(1);
    expect(range.zone).toBe('AT HOD');
  });

  it('places LAST halfway through the range', () => {
    const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 15 }));
    expect(range.position).toBe(0.5);
    expect(rangePercent(range)).toBe(50);
    expect(range.zone).toBe('MID RANGE');
  });

  it('reads a realistic range as a clean ratio', () => {
    // LOD 598.10, HOD 612.40, LAST 609.75 -> (609.75 - 598.10) / 14.30
    const range = radarRange(quote({ dayLow: 598.1, dayHigh: 612.4, last: 609.75 }));
    expect(range.position).toBeCloseTo(11.65 / 14.3, 10);
    expect(range.zone).toBe('NEAR HOD');
    expect(rangeTone(range)).toBe('high');
  });

  it('reports the four zone bands across the range', () => {
    expect(zoneLabel(0)).toBe('AT LOD');
    expect(zoneLabel(0.1)).toBe('NEAR LOD');
    expect(zoneLabel(0.5)).toBe('MID RANGE');
    expect(zoneLabel(0.9)).toBe('NEAR HOD');
    expect(zoneLabel(1)).toBe('AT HOD');
  });

  it('tones the band neutrally so range never doubles as an up/down signal', () => {
    const high = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 19 }));
    const mid = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 15 }));
    const low = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 11 }));
    expect(rangeTone(high)).toBe('high');
    expect(rangeTone(mid)).toBe('mid');
    expect(rangeTone(low)).toBe('low');
    // None of these are market direction.
    expect(['up', 'down']).not.toContain(rangeTone(high));
  });
});

describe('radarRange — outside the supplied range stays honest', () => {
  it('flags a LAST above the supplied day high instead of silently clamping', () => {
    const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 25 }));
    expect(range.status).toBe('OK');
    expect(range.position).toBe(1);
    expect(range.beyond).toBe('ABOVE_HOD');
    expect(rangeTooltip(range)).toContain('above the supplied day high');
  });

  it('flags a LAST below the supplied day low', () => {
    const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: 5 }));
    expect(range.position).toBe(0);
    expect(range.beyond).toBe('BELOW_LOD');
  });
});

describe('radarRange — never fabricates', () => {
  it('reports NO_QUOTE for a missing quote', () => {
    for (const source of [null, undefined]) {
      const range = radarRange(source);
      expect(range.status).toBe('NO_QUOTE');
      expect(range.position).toBeNull();
      expect(range.last).toBeNull();
      expect(range.low).toBeNull();
      expect(range.high).toBeNull();
      expect(range.unavailableReason).toBeTruthy();
    }
  });

  it('reports NO_RANGE when the day high or low was never supplied', () => {
    const noHigh = radarRange(quote({ dayLow: 10, dayHigh: 0, last: 12 }));
    expect(noHigh.status).toBe('NO_RANGE');
    expect(noHigh.position).toBeNull();
    const noLow = radarRange(quote({ dayLow: 0, dayHigh: 20, last: 12 }));
    expect(noLow.status).toBe('NO_RANGE');
    expect(noLow.position).toBeNull();
  });

  it('reports NO_RANGE for a non-finite or non-positive field rather than coercing it', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      expect(radarRange(quote({ dayLow: bad, dayHigh: 20, last: 12 })).status).toBe('NO_RANGE');
      expect(radarRange(quote({ dayLow: 10, dayHigh: bad, last: 12 })).status).toBe('NO_RANGE');
    }
  });

  it('reports NO_RANGE when the quote carries no usable LAST', () => {
    for (const bad of [0, -5, Number.NaN]) {
      const range = radarRange(quote({ dayLow: 10, dayHigh: 20, last: bad }));
      expect(range.status).toBe('NO_RANGE');
      expect(range.position).toBeNull();
      expect(range.zone).toBe('NO LAST');
    }
  });

  it('reports NO_RANGE for a degenerate range (high <= low) instead of a fake 0%/100%', () => {
    const flat = radarRange(quote({ dayLow: 20, dayHigh: 20, last: 20 }));
    expect(flat.status).toBe('NO_RANGE');
    expect(flat.position).toBeNull();
    expect(flat.unavailableReason).toContain('not above');

    const inverted = radarRange(quote({ dayLow: 30, dayHigh: 20, last: 25 }));
    expect(inverted.status).toBe('NO_RANGE');
    expect(inverted.position).toBeNull();
  });

  it('never emits a percentage or a tone for an unavailable range', () => {
    const range = radarRange(null);
    expect(rangePercent(range)).toBeNull();
    expect(rangeTone(range)).toBe('none');
    expect(rangeTooltip(range)).toBe(range.unavailableReason);
  });
});