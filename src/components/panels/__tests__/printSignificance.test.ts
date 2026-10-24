/// <reference types="node" />
/**
 * REGRESSION COVER — Time & Sales significance (the neutral-tape rebuild).
 *
 * The reported defect: almost every row was red or green, so the panel was visual noise and
 * genuine aggressive bursts did not stand out. Significance is now a SEPARATE, adaptive
 * measure from quote-side classification, and it is the ONLY thing that may colour a row.
 *
 * These tests pin: adaptive burst detection, robust size z-scores, no fabricated direction
 * for neutral prints, the print-count floor, sensitivity presets, and determinism.
 */

import { describe, expect, it } from 'vitest';
import type { QuoteSide } from '../printMetrics';
import {
  analyzeTapeSignificance,
  percentileOf,
  type SignificancePrint,
} from '../printSignificance';

const print = (price: number, size: number, timestamp: number): SignificancePrint => ({ price, size, timestamp });

/** A tape of `count` prints at `stepMs`, alternating sides, identical size. */
function flatTape(count: number, size: number, stepMs: number, startMs = 0): { prints: SignificancePrint[]; sides: QuoteSide[] } {
  const prints: SignificancePrint[] = [];
  const sides: QuoteSide[] = [];
  for (let i = 0; i < count; i += 1) {
    prints.push(print(100, size, startMs + i * stepMs));
    sides.push(i % 2 === 0 ? 'AT_ASK' : 'AT_BID');
  }
  return { prints, sides };
}

describe('percentileOf', () => {
  it('nearest-rank, deterministic, empty-safe', () => {
    expect(percentileOf([], 95)).toBe(0);
    expect(percentileOf([1, 2, 3, 4, 5], 100)).toBe(5);
    expect(percentileOf([1, 2, 3, 4, 5], 0)).toBe(1);
    expect(percentileOf([5, 1, 3, 2, 4], 60)).toBe(3);
  });
});

describe('analyzeTapeSignificance — baseline behaviour', () => {
  it('empty tape -> empty result', () => {
    expect(analyzeTapeSignificance([], [])).toEqual([]);
  });

  it('a single print is NORMAL (no baseline, no window)', () => {
    const out = analyzeTapeSignificance([print(100, 500, 0)], ['AT_ASK']);
    expect(out[0].level).toBe('NORMAL');
    expect(out[0].tone).toBe('NEUTRAL');
  });

  it('an ordinary flat tape is all NORMAL and NEUTRAL (no red/green noise)', () => {
    const { prints, sides } = flatTape(60, 100, 400);
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.every((r) => r.level === 'NORMAL')).toBe(true);
    expect(out.every((r) => r.tone === 'NEUTRAL')).toBe(true);
  });

  it('is deterministic', () => {
    const { prints, sides } = flatTape(40, 100, 400);
    expect(analyzeTapeSignificance(prints, sides)).toEqual(analyzeTapeSignificance(prints, sides));
  });
});

describe('analyzeTapeSignificance — individual significance (robust size)', () => {
  it('one unusually large at-ask print is SIGNIFICANT and BUY', () => {
    const { prints, sides } = flatTape(20, 100, 1000);
    prints.push(print(101, 100_000, 20_000));
    sides.push('AT_ASK');
    const out = analyzeTapeSignificance(prints, sides);
    const last = out[out.length - 1];
    expect(last.level).toBe('SIGNIFICANT');
    expect(last.tone).toBe('BUY');
  });

  it('one unusually large at-bid print is SIGNIFICANT and SELL', () => {
    const { prints, sides } = flatTape(20, 100, 1000);
    prints.push(print(99, 100_000, 20_000));
    sides.push('AT_BID');
    const out = analyzeTapeSignificance(prints, sides);
    expect(out[out.length - 1].tone).toBe('SELL');
  });

  it('a large NEUTRAL print is SIGNIFICANT but NEVER given a direction', () => {
    const { prints, sides } = flatTape(20, 100, 1000);
    prints.push(print(100, 100_000, 20_000));
    sides.push('BETWEEN');
    const out = analyzeTapeSignificance(prints, sides);
    const last = out[out.length - 1];
    expect(last.level).toBe('SIGNIFICANT');
    expect(last.tone).toBe('NEUTRAL');
  });

  it('a single huge print does NOT make subsequent ordinary prints significant', () => {
    const { prints, sides } = flatTape(12, 100, 1000);
    prints.push(print(100, 1_000_000, 12_000));
    sides.push('AT_ASK');
    for (let i = 0; i < 12; i += 1) {
      prints.push(print(100, 100, 13_000 + i * 1000));
      sides.push('AT_BID');
    }
    const out = analyzeTapeSignificance(prints, sides);
    const afterHuge = out.slice(13);
    expect(afterHuge.every((r) => r.level === 'NORMAL')).toBe(true);
  });
});

describe('analyzeTapeSignificance — bursts', () => {
  /** A long mixed tape, then a tight run of large same-side prints. */
  function burstTape(side: QuoteSide): { prints: SignificancePrint[]; sides: QuoteSide[] } {
    const { prints, sides } = flatTape(80, 100, 400);
    const t0 = 80 * 400 + 1000;
    for (let i = 0; i < 8; i += 1) {
      prints.push(print(side === 'AT_ASK' ? 101 : 99, 8_000, t0 + i * 50));
      sides.push(side);
    }
    return { prints, sides };
  }

  it('a fast run of large at-bid prints becomes a SELL burst', () => {
    const { prints, sides } = burstTape('AT_BID');
    const out = analyzeTapeSignificance(prints, sides);
    const directional = out.filter((r) => r.burst === 'DIRECTIONAL');
    expect(directional.length).toBeGreaterThan(0);
    expect(directional.every((r) => r.tone === 'SELL')).toBe(true);
  });

  it('a fast run of large at-ask prints becomes a BUY burst', () => {
    const { prints, sides } = burstTape('AT_ASK');
    const out = analyzeTapeSignificance(prints, sides);
    const directional = out.filter((r) => r.burst === 'DIRECTIONAL');
    expect(directional.length).toBeGreaterThan(0);
    expect(directional.every((r) => r.tone === 'BUY')).toBe(true);
  });

  it('a run of NEUTRAL prints never produces a DIRECTIONAL burst (no fabricated direction)', () => {
    const { prints, sides } = flatTape(80, 100, 400);
    const t0 = 80 * 400 + 1000;
    for (let i = 0; i < 8; i += 1) {
      prints.push(print(100, 8_000, t0 + i * 50));
      sides.push('BETWEEN');
    }
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.burst === 'DIRECTIONAL')).toBe(false);
    expect(out.every((r) => r.tone === 'NEUTRAL')).toBe(true);
  });

  it('a single stray large print is NOT a burst (print-count floor)', () => {
    const { prints, sides } = flatTape(80, 100, 400);
    prints.push(print(99, 500_000, 40_000));
    sides.push('AT_BID');
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.level === 'BURST')).toBe(false);
    // It is still SIGNIFICANT (an unusually large individual print).
    expect(out[out.length - 1].level).toBe('SIGNIFICANT');
  });
});

describe('analyzeTapeSignificance — sensitivity presets', () => {
  it('HIGH flags at least as many prints as NORMAL, which flags at least as many as LOW', () => {
    const { prints, sides } = flatTape(80, 100, 400);
    const t0 = 80 * 400 + 1000;
    // A moderate run: enough to sit between LOW and HIGH thresholds.
    for (let i = 0; i < 6; i += 1) {
      prints.push(print(99, 1_500, t0 + i * 100));
      sides.push('AT_BID');
    }
    const low = analyzeTapeSignificance(prints, sides, { burstPercentile: 98, sizeZThreshold: 5 });
    const normal = analyzeTapeSignificance(prints, sides, { burstPercentile: 95, sizeZThreshold: 3.5 });
    const high = analyzeTapeSignificance(prints, sides, { burstPercentile: 90, sizeZThreshold: 2.5 });
    const flagged = (out: ReturnType<typeof analyzeTapeSignificance>) => out.filter((r) => r.level !== 'NORMAL').length;
    expect(flagged(high)).toBeGreaterThanOrEqual(flagged(normal));
    expect(flagged(normal)).toBeGreaterThanOrEqual(flagged(low));
  });
});

/** A quiet baseline, then a run DETACHED in time (> windowMs later) so its window is clean. */
function tapeWithDetachedRun(run: Array<{ price: number; size: number; side: QuoteSide }>) {
  const { prints, sides } = flatTape(80, 100, 400); // ends at 31_600 ms
  const startMs = 40_000;
  run.forEach((r, i) => {
    prints.push(print(r.price, r.size, startMs + i * 50));
    sides.push(r.side);
  });
  return { prints, sides };
}

describe('analyzeTapeSignificance — burst kinds', () => {
  it('DIRECTIONAL: a fast one-sided run', () => {
    const { prints, sides } = tapeWithDetachedRun(
      Array.from({ length: 8 }, () => ({ price: 99, size: 8_000, side: 'AT_BID' as QuoteSide }))
    );
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.burst === 'DIRECTIONAL' && r.tone === 'SELL')).toBe(true);
  });

  it('MIXED: a fast run with substantial buy AND sell volume', () => {
    const { prints, sides } = tapeWithDetachedRun(
      Array.from({ length: 8 }, (_, i) => ({
        price: i % 2 === 0 ? 101 : 99,
        size: 8_000,
        side: (i % 2 === 0 ? 'AT_ASK' : 'AT_BID') as QuoteSide,
      }))
    );
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.burst === 'MIXED')).toBe(true);
    expect(out.filter((r) => r.burst === 'MIXED').every((r) => r.tone === 'NEUTRAL')).toBe(true);
  });

  it('UNCLASSIFIED: a fast run with no reliable quote', () => {
    const { prints, sides } = tapeWithDetachedRun(
      Array.from({ length: 8 }, () => ({ price: 100, size: 8_000, side: 'INDETERMINATE' as QuoteSide }))
    );
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.burst === 'UNCLASSIFIED')).toBe(true);
    expect(out.filter((r) => r.burst === 'UNCLASSIFIED').every((r) => r.tone === 'NEUTRAL')).toBe(true);
  });

  it('HIGH_FREQUENCY: busy but below the directional count floor', () => {
    const { prints, sides } = tapeWithDetachedRun([
      { price: 101, size: 8_000, side: 'AT_ASK' },
      { price: 101, size: 8_000, side: 'AT_ASK' },
      { price: 101, size: 8_000, side: 'AT_ASK' },
      { price: 99, size: 500, side: 'AT_BID' },
    ]);
    const out = analyzeTapeSignificance(prints, sides);
    expect(out.some((r) => r.burst === 'HIGH_FREQUENCY')).toBe(true);
  });

  it('a LARGE ISOLATED print is SIGNIFICANT, never a burst', () => {
    const { prints, sides } = flatTape(80, 100, 400);
    prints.push(print(99, 500_000, 40_000));
    sides.push('AT_BID');
    const out = analyzeTapeSignificance(prints, sides);
    expect(out[out.length - 1].level).toBe('SIGNIFICANT');
    expect(out[out.length - 1].burst).toBe('NONE');
  });
});

describe('analyzeTapeSignificance — classification layer', () => {
  it('maps quote side to a print class independent of significance', () => {
    const out = analyzeTapeSignificance(
      [print(101, 100, 0), print(99, 100, 1000), print(100, 100, 2000), print(100, 100, 3000)],
      ['AT_ASK', 'AT_BID', 'BETWEEN', 'INDETERMINATE']
    );
    expect(out.map((r) => r.printClass)).toEqual(['BUY_SIDE', 'SELL_SIDE', 'NEUTRAL', 'UNRELIABLE']);
    // All four are NORMAL (no baseline) yet their classification is still recorded.
    expect(out.every((r) => r.level === 'NORMAL')).toBe(true);
  });
});

describe('analyzeTapeSignificance — robustness', () => {
  it('handles duplicate prints without crashing and stays finite', () => {
    const { prints, sides } = flatTape(20, 100, 400);
    const dup = { ...prints[19] };
    prints.push(dup, dup); // identical timestamp/size
    sides.push('AT_BID', 'AT_BID');
    const out = analyzeTapeSignificance(prints, sides);
    expect(out).toHaveLength(22);
    expect(out.every((r) => Number.isFinite(r.sizeZ) && Number.isFinite(r.windowSignedVolume))).toBe(true);
  });

  it('handles out-of-order timestamps without going backwards or crashing', () => {
    const prints = [
      print(100, 100, 5000),
      print(100, 100, 1000), // out of order
      print(100, 100, 9000),
      print(100, 100, 3000),
    ];
    const sides: QuoteSide[] = ['AT_ASK', 'AT_BID', 'AT_ASK', 'AT_BID'];
    const out = analyzeTapeSignificance(prints, sides);
    expect(out).toHaveLength(4);
    expect(out.every((r) => r.windowPrints >= 1)).toBe(true);
  });

  it('a thin tape (small sizes) and a liquid tape (large sizes) both judge RELATIVELY', () => {
    const thin = flatTape(20, 10, 1000);
    thin.prints.push(print(100, 500, 20_000)); // 50x the thin baseline
    thin.sides.push('AT_ASK');
    const liquid = flatTape(20, 10_000, 1000);
    liquid.prints.push(print(100, 500_000, 20_000)); // 50x the liquid baseline
    liquid.sides.push('AT_ASK');
    const thinOut = analyzeTapeSignificance(thin.prints, thin.sides);
    const liquidOut = analyzeTapeSignificance(liquid.prints, liquid.sides);
    expect(thinOut[thinOut.length - 1].level).toBe('SIGNIFICANT');
    expect(liquidOut[liquidOut.length - 1].level).toBe('SIGNIFICANT');
  });
});

describe('analyzeTapeSignificance — window evaluation (1s / 3s / 5s)', () => {
  it('detects a directional burst at each window and stays deterministic', () => {
    const { prints, sides } = tapeWithDetachedRun(
      Array.from({ length: 6 }, () => ({ price: 99, size: 6_000, side: 'AT_BID' as QuoteSide }))
    );
    for (const windowMs of [1000, 3000, 5000]) {
      const out = analyzeTapeSignificance(prints, sides, { windowMs });
      expect(out.some((r) => r.burst === 'DIRECTIONAL')).toBe(true);
      expect(analyzeTapeSignificance(prints, sides, { windowMs })).toEqual(out);
    }
  });
});
