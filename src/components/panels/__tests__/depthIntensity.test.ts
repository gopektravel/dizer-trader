/**
 * `depthIntensity` — the displayed-size ladder that the LEVEL 2 block and the TIME & SALES
 * block are both drawn from.
 *
 * THE TWO FAILURE MODES THIS FILE EXISTS TO RULE OUT
 *
 *   1. ONE EXTREME ORDER FLATTENS EVERYTHING. A book of 20 / 50 / 150 / 250 shares is
 *      legible; the same book plus one 10,000-share line must stay legible, and 10,000
 *      must be findable WITHOUT READING DIGITS. A linear "fraction of the maximum" fails
 *      this: 20/10000 = 0.002 collapses to a hairline and 20 stops being distinguishable
 *      from 50.
 *
 *   2. AN ORDINARY BOOK MANUFACTURES AN ALARM. If bands were absolute, a book where every
 *      level is 100 shares would grade its own largest level as "large" — which is a
 *      claim the data does not support. Bands are multiples of the visible MEDIAN, so a
 *      flat book grades as ordinary.
 *
 * Everything here is pure and deterministic: same input array, same output, no clock, no
 * randomness, no DOM, no store. That is what makes it safe to reason about separately from
 * any trading question — it is presentation arithmetic and nothing else.
 */

import { describe, expect, it } from 'vitest';
import {
  DEPTH_BAND_CLASS,
  DEPTH_BAND_NAME,
  DEPTH_INTENSITY,
  EMPTY_DEPTH_SCALE,
  depthSizeTooltip,
  visibleDepthIntensity,
  visibleDepthScale,
} from '../depthIntensity';
import { groupCount } from '../format';

// ---------------------------------------------------------------------------
// Fixtures — exactly the sizes §14 asks the fixtures to demonstrate.
// ---------------------------------------------------------------------------

/** Ordinary book: nothing remarkable anywhere. */
const NORMAL = [20, 50, 80, 100, 150, 250];

/** The requested ladder: ordinary through exceptional. */
const LADDER = [20, 50, 80, 100, 150, 250, 600, 1000, 3000, 10_000];

// ---------------------------------------------------------------------------
// The scale itself
// ---------------------------------------------------------------------------

describe('visibleDepthScale', () => {
  it('describes count / min / max / median of the usable sizes', () => {
    const scale = visibleDepthScale([100, 20, 250, 50, 80, 150]);
    expect(scale.count).toBe(6);
    expect(scale.min).toBe(20);
    expect(scale.max).toBe(250);
    expect(scale.median).toBe(80);
  });

  it('returns the empty scale for no usable size at all', () => {
    expect(visibleDepthScale([])).toEqual(EMPTY_DEPTH_SCALE);
    expect(visibleDepthScale([0, -5, Number.NaN, Number.POSITIVE_INFINITY])).toEqual(EMPTY_DEPTH_SCALE);
  });

  it('DROPS an unusable value instead of clamping it, so one bad feed value cannot flatten a book', () => {
    const clean = visibleDepthScale(NORMAL);
    const dirty = visibleDepthScale([...NORMAL, 0, -100, Number.NaN]);
    expect(dirty).toEqual(clean);
  });

  it('takes the LOWER median, so a huge line cannot pull the reference up', () => {
    // 20 / 100_000: the mean of the middle pair would be 50_010. The lower median is 20.
    const scale = visibleDepthScale([20, 100_000]);
    expect(scale.median).toBe(20);
  });

  it('floors the ladder anchor so a single odd-lot cannot redefine the whole scale', () => {
    // 1 / 5000 = 0.0002, four times wider than the ladder will resolve, so the floor applies.
    const scale = visibleDepthScale([1, 5_000]);
    expect(scale.min / scale.max).toBeLessThan(1 / DEPTH_INTENSITY.maxSpanRatio);
    expect(scale.anchorRatio).toBeCloseTo(1 / DEPTH_INTENSITY.maxSpanRatio, 12);
  });

  it('leaves the anchor alone when the visible range fits inside the cap', () => {
    // 1 / 250 = 0.004 is inside the 1/2000 floor, so nothing is clamped.
    expect(visibleDepthScale([1, 250]).anchorRatio).toBeCloseTo(0.004, 12);
  });

  it('leaves the anchor unclamped when the visible range is narrow', () => {
    const scale = visibleDepthScale([100, 200]);
    expect(scale.anchorRatio).toBeCloseTo(0.5, 12);
  });

  it('is a pure function of its input, independent of order', () => {
    const a = visibleDepthScale(LADDER);
    const b = visibleDepthScale([...LADDER].reverse());
    expect(b).toEqual(a);
  });
});

// ---------------------------------------------------------------------------
// §4 — width is the visual block, and it grows with size
// ---------------------------------------------------------------------------

describe('visibleDepthIntensity width', () => {
  it('is strictly increasing in size across the whole requested ladder', () => {
    const scale = visibleDepthScale(LADDER);
    const widths = LADDER.map((size) => visibleDepthIntensity(size, scale).width);
    for (let i = 1; i < widths.length; i += 1) {
      expect(widths[i]).toBeGreaterThan(widths[i - 1]);
    }
  });

  it('is monotone for ANY ascending book, not just the fixture', () => {
    const sizes = [5, 9, 17, 33, 64, 129, 255, 511, 1023, 2047, 4095, 8191, 16_383];
    const scale = visibleDepthScale(sizes);
    for (let i = 1; i < sizes.length; i += 1) {
      expect(visibleDepthIntensity(sizes[i], scale).width).toBeGreaterThan(
        visibleDepthIntensity(sizes[i - 1], scale).width
      );
    }
  });

  it('stays inside [minWidth, 1] for every size', () => {
    const scale = visibleDepthScale(LADDER);
    for (const size of [...LADDER, 1, 999_999]) {
      const { width } = visibleDepthIntensity(size, scale);
      expect(width).toBeGreaterThanOrEqual(DEPTH_INTENSITY.minWidth);
      expect(width).toBeLessThanOrEqual(1);
    }
  });

  it('gives the visible maximum the full width and nothing more', () => {
    const scale = visibleDepthScale(NORMAL);
    expect(visibleDepthIntensity(250, scale).width).toBe(1);
  });

  it('resolves the whole half for the largest order, so an exceptional order IS a large block', () => {
    const scale = visibleDepthScale([...NORMAL, 10_000]);
    expect(visibleDepthIntensity(10_000, scale).width).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// §6 — one outlier must not erase the ordinary rows
// ---------------------------------------------------------------------------

describe('one extreme outlier does not destroy the scale', () => {
  const book = [...NORMAL, 10_000];
  const scale = visibleDepthScale(book);
  const width = (size: number) => visibleDepthIntensity(size, scale).width;

  it('still separates the ordinary orders from EACH OTHER (linear scaling would not)', () => {
    // A linear fraction of 10,000: 20 -> 0.20%, 50 -> 0.50%. Every ordinary row would be a
    // sub-pixel sliver and none of them would be distinguishable from the others.
    expect(width(20)).toBeGreaterThanOrEqual(DEPTH_INTENSITY.minWidth);
    expect(width(50)).toBeGreaterThan(width(20));
    expect(width(80)).toBeGreaterThan(width(50));
    expect(width(150)).toBeGreaterThan(width(80));
    expect(width(250)).toBeGreaterThan(width(150));
  });

  it('keeps meaningful differences among the ordinary orders rather than a flat floor', () => {
    // Spread across the ordinary range must be visible, not noise-level.
    expect(width(250) - width(20)).toBeGreaterThan(0.15);
  });

  it('leaves a linear-ratio reading of the same book entirely unusable, which is the point', () => {
    // Documented contrast: the raw ratio the naive bar would have used.
    expect(20 / 10_000).toBeLessThan(0.01);
    // The ladder's own ratio fact is preserved for the tooltip even though width is not
    // proportional to it.
    expect(visibleDepthIntensity(20, scale).ratio).toBeCloseTo(0.002, 6);
  });
});

// ---------------------------------------------------------------------------
// §4 — four bands, and they grade the book, not the instrument
// ---------------------------------------------------------------------------

describe('bands', () => {
  it('grades a flat book as ordinary at every level, so nothing looks like an event', () => {
    const scale = visibleDepthScale([100, 100, 100, 100, 100, 100]);
    for (const size of [100, 100, 100]) {
      expect(visibleDepthIntensity(size, scale).band).toBe(0);
    }
  });

  it('grades the requested ladder across all four steps, in order', () => {
    const scale = visibleDepthScale(LADDER);
    const bands = LADDER.map((size) => visibleDepthIntensity(size, scale).band);
    // ordinary / elevated / large / exceptional, never decreasing as size grows.
    expect(bands[0]).toBe(0); // 20
    expect(bands[bands.length - 1]).toBe(3); // 10,000
    for (let i = 1; i < bands.length; i += 1) {
      expect(bands[i]).toBeGreaterThanOrEqual(bands[i - 1]);
    }
    expect(new Set(bands)).toEqual(new Set([0, 1, 2, 3]));
  });

  it('gives the STRONGEST band only to genuinely exceptional liquidity', () => {
    const book = [...NORMAL, 10_000, 12_000];
    const scale = visibleDepthScale(book);
    const bands = book.map((size) => visibleDepthIntensity(size, scale).band);
    // 10,000 and 12,000 are the only EXCEPTIONAL levels; 250 is merely elevated at 2.5x the
    // median, and the four smallest stay ordinary.
    expect(bands.filter((b) => b === 3)).toHaveLength(2);
    expect(bands.slice(0, 4)).toEqual([0, 0, 0, 0]);
    expect(bands[NORMAL.length - 1]).toBe(1); // 250 shares -> elevated, not exceptional
  });

  it('bands monotonically with size for every ordinary book shape', () => {
    const shapes = [
      [10, 20, 30, 40, 50, 60],
      [1, 3, 9, 27, 81, 243],
      [500, 500, 500, 1_000, 1_000, 1_000, 1_000],
    ];
    for (const shape of shapes) {
      const scale = visibleDepthScale(shape);
      const bands = shape.map((size) => visibleDepthIntensity(size, scale).band);
      for (let i = 1; i < shape.length; i += 1) {
        if (shape[i] >= shape[i - 1]) expect(bands[i]).toBeGreaterThanOrEqual(bands[i - 1]);
      }
    }
  });

  it('maps each band to exactly one CSS class suffix, and never to an intent word', () => {
    for (const band of [0, 1, 2, 3] as const) {
      expect(DEPTH_BAND_CLASS[band]).toBe(`band-${band}`);
      expect(DEPTH_BAND_NAME[band]).toMatch(/^(ordinary|elevated|large|exceptional)$/);
      expect(DEPTH_BAND_NAME[band]).not.toMatch(/support|resistance|buy|sell|bull|bear/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Degenerate and hostile inputs
// ---------------------------------------------------------------------------

describe('degenerate input', () => {
  it('draws nothing for a non-positive or non-finite size', () => {
    for (const size of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(visibleDepthIntensity(size, visibleDepthScale(NORMAL))).toEqual({
        band: 0,
        width: 0,
        ratio: 0,
        multiple: 0,
      });
    }
  });

  it('draws nothing against an empty book', () => {
    expect(visibleDepthIntensity(100, EMPTY_DEPTH_SCALE).width).toBe(0);
  });

  it('fills the half when every visible size is identical (no structure to resolve)', () => {
    const scale = visibleDepthScale([250, 250, 250]);
    expect(scale.anchorRatio).toBe(1);
    expect(visibleDepthIntensity(250, scale).width).toBe(1);
  });

  it('falls back to the visible maximum when the median is unavailable', () => {
    const scale = { count: 1, min: 40, max: 40, median: 0, anchorRatio: 1 };
    expect(visibleDepthIntensity(40, scale).multiple).toBe(1);
  });

  it('accepts any iterable, not only arrays', () => {
    expect(visibleDepthScale(new Set(NORMAL))).toEqual(visibleDepthScale(NORMAL));
    expect(visibleDepthScale(NORMAL.values())).toEqual(visibleDepthScale(NORMAL));
  });

  it('is deterministic: the same call repeated returns the same numbers', () => {
    const scale = visibleDepthScale(LADDER);
    const first = LADDER.map((s) => visibleDepthIntensity(s, scale));
    const second = LADDER.map((s) => visibleDepthIntensity(s, scale));
    expect(second).toEqual(first);
  });

  it('never mutates the caller\'s array', () => {
    const input = [...LADDER];
    visibleDepthScale(input);
    expect(input).toEqual(LADDER);
  });

  it('honours an explicit option override without touching the frozen config', () => {
    const scale = visibleDepthScale(NORMAL);
    // The anchor level resolves to exactly `minWidth` (t = 0) and the visible maximum to 1
    // (t = 1), so those are the two levels at which the floor is provably applied.
    expect(visibleDepthIntensity(20, scale, { minWidth: 0.5 }).width).toBeCloseTo(0.5, 10);
    expect(visibleDepthIntensity(250, scale, { minWidth: 0.5 }).width).toBe(1);
    const relaxed = visibleDepthIntensity(80, scale, { minWidth: 0.5 });
    expect(relaxed.width).toBeGreaterThan(visibleDepthIntensity(80, scale).width);
    expect(DEPTH_INTENSITY.minWidth).toBe(0.07);
    expect(Object.isFrozen(DEPTH_INTENSITY)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The honest raw facts
// ---------------------------------------------------------------------------

describe('raw facts are preserved', () => {
  it('reports ratio and multiple uncompressed, for the tooltip and for any future consumer', () => {
    const scale = visibleDepthScale([20, 50, 80, 100, 150, 250, 10_000]);
    const big = visibleDepthIntensity(10_000, scale);
    expect(big.ratio).toBe(1);
    // 10,000 / 100 (the lower median of seven) = 100x, reported exactly.
    expect(big.multiple).toBe(100);
    const small = visibleDepthIntensity(20, scale);
    expect(small.multiple).toBeCloseTo(0.2, 10);
  });

  it('names the band and states the cancellation caveat, with no intent language', () => {
    const scale = visibleDepthScale([20, 50, 80, 100, 150, 250, 10_000]);
    const tooltip = depthSizeTooltip(10_000, visibleDepthIntensity(10_000, scale), groupCount, { side: 'bid' });
    expect(tooltip).toContain('Bid 10,000');
    expect(tooltip).toContain('exceptional');
    expect(tooltip).toContain('can be cancelled at any time');
    for (const forbidden of ['SUPPORT', 'RESISTANCE', 'BUYING', 'SELLING', 'BUYER', 'SELLER']) {
      expect(tooltip.toUpperCase()).not.toContain(forbidden);
    }
  });

  it('uses a different subject word per side so a tooltip is never ambiguous', () => {
    const scale = visibleDepthScale(NORMAL);
    const intensity = visibleDepthIntensity(250, scale);
    expect(depthSizeTooltip(250, intensity, groupCount, { side: 'ask' })).toContain('Ask 250');
    expect(depthSizeTooltip(250, intensity, groupCount, { side: 'print' })).toContain('Print 250');
    expect(depthSizeTooltip(250, intensity, groupCount)).toContain('Level 250');
  });
});