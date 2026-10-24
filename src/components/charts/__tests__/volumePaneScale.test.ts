/**
 * PASS 11 — the display scale, the resizable panes, and the raw-data / RVOL contracts they rest on.
 *
 * WHY THIS FILE IS SEPARATE
 *
 * `volumeRawScale.test.ts` proves the STRUCTURE (three panes, three clips, one baseline) and that
 * bars are proportional. `volumeProjectionLive.test.ts` proves the live/projection split. This file
 * covers what this pass actually changed, and it covers it in the order the work was done: the raw
 * data was audited before the scale was touched, the scale was measured before it was chosen, and
 * the panes were made resizable last.
 *
 * The five things asserted here:
 *
 *   1. RAW DATA. A bar's volume survives the overlay untouched; a CLOSED bar never shows a
 *      projection; the forming bar keeps actual and projected in separate fields.
 *   2. DISPLAY SCALE. The ceiling is a percentile of the VISIBLE window, proportional below it,
 *      capped-and-marked above it, deterministic, and it cannot touch a single raw number.
 *   3. PANES. Defaults, minimums, both drags, both bounds, and persistence across a restart.
 *   4. RVOL. Manual time-of-day reconstructions, session boundaries, no leakage, missing minutes,
 *      and an honest fallback.
 *   5. TIMEFRAME ISOLATION. Daily and 10-minute are byte-identical to before this pass.
 *
 * THE REAL NUMBERS ARE IN THE TESTS
 *
 * Where a constant encodes a production measurement (a percentile, a share, a floor), the test says
 * which measurement and why, so the next person to see an odd-looking constant knows it is evidence
 * rather than taste.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CandleBar, MarketDataTrade } from '../../../types/marketData';
import { etWallToMs } from '../../../indicators/session';
import {
  AXIS_H,
  CHART_TOP,
  DEFAULT_PANE_SHARES,
  LEGACY_VOLUME_HEIGHT,
  MIN_PRICE_SHARE,
  PANE_SEPARATOR_HIT_PX,
  RVOL_PANE_HARD_MIN,
  RVOL_PANE_MAX,
  RVOL_PANE_MIN,
  RVOL_PANE_SHARE,
  VOLUME_DISPLAY_PERCENTILE,
  VOLUME_MIN_VISIBLE_PX,
  VOLUME_PANE_HARD_MIN,
  VOLUME_PANE_MAX,
  VOLUME_PANE_MIN,
  VOLUME_PANE_SHARE,
  dragPaneSeparator,
  normalizePaneShares,
  paneBudget,
  paneSharesFromLayout,
  percentileOf,
  stackedPanes,
  volumeBarHeightPx,
  volumeDisplayScale,
  volumeExceedsCeiling,
  volumePaneHeights,
  type PaneDragTarget,
  type PaneShares,
} from '../chartMath';
import {
  PANE_SIZES_STORAGE_KEY,
  clearPaneShares,
  loadPaneShares,
  resolvePaneShares,
  sanitizePaneShares,
  savePaneShares,
  type PaneStorage,
} from '../panePreferences';
import { buildVolume1mOverlay, shouldRenderVolumeIndicators } from '../volume1mOverlay';
import { confirmationSettings, type VolumeConfirmationSettings } from '../volumeConfirmation';
import { calculateRvol, rvolSettings, type RvolSettings } from '../rvol';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

const et = (y: number, m: number, d: number, h: number, min: number): number =>
  etWallToMs(y, m, d, h, min, 'America/New_York');

const bar = (spec: {
  timestamp: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume: number;
}): CandleBar => {
  const open = spec.open ?? 100;
  const close = spec.close ?? open;
  return {
    symbol: 'TEST',
    timeframe: '1m',
    timestamp: spec.timestamp,
    open,
    high: spec.high ?? Math.max(open, close),
    low: spec.low ?? Math.min(open, close),
    close,
    volume: spec.volume,
  };
};

/**
 * A session's worth of 1-minute bars, with a flat volume so the RVOL maths is checkable by hand.
 *
 * Starts at 09:30 ET and runs `count` minutes, skipping nothing. `volume(i)` returns the volume of
 * bar `i` within the session.
 */
const session = (
  day: { y: number; m: number; d: number },
  count: number,
  volume: (i: number) => number
): CandleBar[] =>
  Array.from({ length: count }, (_, i) =>
    bar({ timestamp: et(day.y, day.m, day.d, 9, 30 + i), volume: volume(i) })
  );

/** In-memory `localStorage` stand-in. Records what was written so writes can be asserted. */
function memoryStorage(initial: Record<string, string> = {}): PaneStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. RAW DATA — the values the pixels are made of
// ---------------------------------------------------------------------------

describe('raw volume survives the overlay, and only the forming bar is ever estimated', () => {
  it('echoes every closed bar\'s own volume as its actual volume', () => {
    // 4 sessions so RVOL has prior sessions to compare against, and a deliberate spread of volumes
    // including a zero and a very large value, because those are the two ends of the real range.
    const days = [
      { y: 2026, m: 9, d: 29 },
      { y: 2026, m: 9, d: 30 },
      { y: 2026, m: 10, d: 1 },
      { y: 2026, m: 10, d: 2 },
    ];
    const shapes = [0, 1, 2_433_585, 59, 1_000_000, 2_307, 7, 999];
    const bars: CandleBar[] = [];
    for (const day of days) {
      for (let i = 0; i < shapes.length; i += 1) {
        bars.push(bar({ timestamp: et(day.y, day.m, day.d, 9, 30 + i), volume: shapes[i] }));
      }
    }

    const overlay = buildVolume1mOverlay(bars);
    expect(overlay).not.toBeNull();
    expect(overlay!.bars.length).toBe(bars.length);
    for (const source of bars) {
      const rendered = overlay!.bars.find((b) => b.timestamp === source.timestamp);
      expect(rendered).toBeDefined();
      // THE core audit assertion, expressed as a test: what is drawn is what traded.
      expect(rendered!.actualVolume).toBe(source.volume);
    }
  });

  it('gives a closed bar no projection at all, however heavy it is', () => {
    const bars = session({ y: 2026, m: 10, d: 2 }, 30, (i) => (i === 20 ? 5_000_000 : 1_000));
    const overlay = buildVolume1mOverlay(bars)!;
    for (const b of overlay.bars) {
      expect(b.isForming).toBe(false);
      // Null, not "equal to actual" — an estimate that happens to match would still be an estimate.
      expect(b.projectedVolume).toBeNull();
      expect(b.projectedAdditionalVolume).toBe(0);
      expect(b.projectionQuality).toBeNull();
      expect(b.projectedInteresting).toBeNull();
    }
    expect(overlay.projection).toBeNull();
    expect(overlay.projectedCount).toBe(0);
  });

  it('keeps the forming bar\'s actual and projected volumes in separate fields', () => {
    const start = et(2026, 10, 2, 9, 30);
    const bars = Array.from({ length: 20 }, (_, i) =>
      bar({ timestamp: start + i * 60_000, volume: 1_000 })
    );
    const formingStart = start + 19 * 60_000;
    const prints: MarketDataTrade[] = Array.from({ length: 4 }, (_, i) => ({
      symbol: 'TEST',
      source: 'TEST',
      price: 100,
      size: 100,
      timestamp: formingStart + i * 5_000,
    }));
    const overlay = buildVolume1mOverlay(bars, {
      live: { prints, nowMs: formingStart + 20_000 },
    })!;
    const forming = overlay.bars[overlay.bars.length - 1];

    expect(forming.isForming).toBe(true);
    // Real: the bar's own volume, which the provider has not finalised yet.
    expect(forming.actualVolume).toBe(1_000);
    // Estimate: larger, and in its own field.
    expect(forming.projectedVolume).not.toBeNull();
    expect(forming.projectedVolume!).toBeGreaterThan(forming.actualVolume);
    expect(forming.projectedAdditionalVolume).toBe(forming.projectedVolume! - forming.actualVolume);
    // And the two never collapse into each other.
    expect(forming.actualVolume).toBe(1_000);
    // Every earlier bar is untouched by the presence of a forming bar at all.
    for (const b of overlay.bars.slice(0, -1)) {
      expect(b.projectedVolume).toBeNull();
      expect(b.actualVolume).toBe(1_000);
    }
  });

  it('reports the trailing median a ratio was measured against, so the verdict is auditable', () => {
    const bars = session({ y: 2026, m: 10, d: 2 }, 60, (i) => (i < 30 ? 10_000 : 20_000));
    const overlay = buildVolume1mOverlay(bars)!;
    const late = overlay.bars[55];
    // The window is trailing, so by bar 55 the median is entirely past the step change.
    expect(late.medianVolume).toBeGreaterThan(0);
    expect(late.volumeRatio).toBeCloseTo(20_000 / late.medianVolume, 6);
  });
});

// ---------------------------------------------------------------------------
// 2. DISPLAY SCALE
// ---------------------------------------------------------------------------

describe('percentileOf — a deterministic, order-independent sample quantile', () => {
  it('interpolates linearly between the two straddling order statistics', () => {
    const values = [1, 2, 3, 4];
    expect(percentileOf(values, 0)).toBe(1);
    expect(percentileOf(values, 1)).toBe(4);
    expect(percentileOf(values, 0.5)).toBe(2.5);
  });

  it('gives the same answer whatever order the window arrives in', () => {
    const values = Array.from({ length: 137 }, (_, i) => (i * 7919) % 1000);
    const shuffled = [...values].reverse();
    expect(percentileOf(shuffled, 0.98)).toBe(percentileOf(values, 0.98));
    // And it does not reorder the caller's array.
    const original = [...values];
    percentileOf(values, 0.98);
    expect(values).toEqual(original);
  });

  it('ignores non-finite and negative samples rather than producing NaN', () => {
    expect(percentileOf([Number.NaN, 5, 10, Number.POSITIVE_INFINITY], 0.5)).toBe(7.5);
    expect(percentileOf([-1, -2, 3, 4], 1)).toBe(4);
    expect(percentileOf([], 0.98)).toBe(0);
    expect(percentileOf([7], 0.98)).toBe(7);
  });

  it('clamps a nonsense percentile instead of indexing off the end', () => {
    expect(percentileOf([1, 2, 3], -5)).toBe(1);
    expect(percentileOf([1, 2, 3], 5)).toBe(3);
  });
});

describe('volumeDisplayScale — a robust ceiling over the VISIBLE window', () => {
  /**
   * The measured production window: 1,128 real SPY 1-minute bars spanning 1 share to 2,433,585.
   * Reproduced here as a synthetic shape with the same quantiles, because the property under test
   * is "a 2.4-million-fold spread still leaves the median bar readable", and that property is about
   * the DISTRIBUTION rather than about any particular bar.
   */
  const outlierWindow = (count: number): number[] => {
    const values: number[] = [];
    for (let i = 0; i < count; i += 1) {
      // Most bars around a few thousand; a long thin tail up to ~320k; three absurd outliers.
      values.push(Math.round(1_000 + 8_000 * ((i * 37) % 100) / 100));
    }
    values[10] = 253_586;
    values[200] = 324_360;
    values[500] = 2_433_585;
    values[900] = 1_500_000;
    return values;
  };

  it('puts the ceiling at the declared percentile, not at the maximum', () => {
    const values = outlierWindow(1128);
    const scale = volumeDisplayScale(values, VOLUME_DISPLAY_PERCENTILE);
    expect(scale.percentile).toBe(0.98);
    expect(scale.ceiling).toBeCloseTo(percentileOf(values, 0.98), 9);
    // The whole point: the ceiling is far BELOW the heaviest visible bar.
    expect(scale.visibleMax).toBe(2_433_585);
    expect(scale.ceiling).toBeLessThan(scale.visibleMax / 4);
  });

  it('lifts an ordinary bar off the visibility floor, which is the defect it exists to fix', () => {
    // Measured on the real window: under the strict maximum the median bar was 0.12px and 61% of
    // bars sat on the 1px floor. Under p98 the median is a readable share of the pane.
    const values = outlierWindow(1128);
    const scale = volumeDisplayScale(values, VOLUME_DISPLAY_PERCENTILE);
    const pane = 86; // the new default volume pane height at a 618px stack, ~14%
    const sorted = [...values].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];

    const strictMedianPx = volumeBarHeightPx(median, scale.visibleMax, pane, VOLUME_MIN_VISIBLE_PX);
    const ceilingMedianPx = volumeBarHeightPx(median, scale.ceiling, pane, VOLUME_MIN_VISIBLE_PX);
    expect(strictMedianPx).toBe(VOLUME_MIN_VISIBLE_PX);
    expect(ceilingMedianPx).toBeGreaterThan(pane * 0.1);
    expect(ceilingMedianPx).toBeGreaterThan(strictMedianPx * 5);

    // And the bars-on-the-floor count collapses. Under the strict maximum most of the window was
    // indistinguishable from a 1-share bar; under the ceiling it is a handful.
    const atFloor = (ceiling: number): number =>
      values.filter((v) => volumeBarHeightPx(v, ceiling, pane, VOLUME_MIN_VISIBLE_PX) === VOLUME_MIN_VISIBLE_PX)
        .length;
    expect(atFloor(scale.visibleMax)).toBeGreaterThan(values.length * 0.5);
    expect(atFloor(scale.ceiling)).toBeLessThan(values.length * 0.2);
  });

  it('keeps the mapping EXACTLY proportional below the ceiling', () => {
    // This is the invariant a log or sqrt scale would destroy, and it is why the ceiling was
    // preferred to them. Twice the volume is twice the height, to the last bit.
    const scale = volumeDisplayScale(outlierWindow(400), VOLUME_DISPLAY_PERCENTILE);
    const pane = 86;
    const a = volumeBarHeightPx(1_000, scale.ceiling, pane, 0);
    const b = volumeBarHeightPx(2_000, scale.ceiling, pane, 0);
    const c = volumeBarHeightPx(3_000, scale.ceiling, pane, 0);
    expect(b).toBeCloseTo(a * 2, 9);
    expect(c).toBeCloseTo(a * 3, 9);
  });

  it('caps an above-ceiling bar at the pane and flags exactly those bars', () => {
    const scale = volumeDisplayScale(outlierWindow(1128), VOLUME_DISPLAY_PERCENTILE);
    const pane = 86;
    for (const value of [scale.ceiling * 2, scale.visibleMax, 1e12]) {
      const height = volumeBarHeightPx(value, scale.ceiling, pane, VOLUME_MIN_VISIBLE_PX);
      expect(height).toBe(pane);
      expect(volumeExceedsCeiling(value, scale.ceiling)).toBe(true);
    }
    // A bar exactly AT the ceiling is not capped — it is the ceiling.
    expect(volumeExceedsCeiling(scale.ceiling, scale.ceiling)).toBe(false);
    expect(volumeBarHeightPx(scale.ceiling, scale.ceiling, pane, 0)).toBeCloseTo(pane, 9);
    expect(scale.clippedCount).toBeGreaterThan(0);
    expect(scale.clippedCount).toBeLessThan(outlierWindow(1128).length * 0.05);
  });

  it('is a presentation decision only: it never returns a replacement for a bar\'s volume', () => {
    const values = outlierWindow(200);
    const before = [...values];
    const scale = volumeDisplayScale(values, VOLUME_DISPLAY_PERCENTILE);
    expect(values).toEqual(before);
    // There is deliberately no `scale`/`normalised` array to leak: the return type carries one
    // number plus three counts, and nothing that could be mistaken for a bar's volume.
    expect(Object.keys(scale).sort()).toEqual(
      ['ceiling', 'clippedCount', 'percentile', 'usable', 'visibleMax'].sort()
    );
    // The scale cannot alter a raw number, because it has no way to return one.
    for (const value of values) {
      expect(volumeExceedsCeiling(value, scale.ceiling)).toBe(value > scale.ceiling);
    }
  });

  it('degrades to something usable rather than dividing by zero', () => {
    expect(volumeDisplayScale([])).toEqual({
      ceiling: 0,
      visibleMax: 0,
      clippedCount: 0,
      percentile: VOLUME_DISPLAY_PERCENTILE,
      usable: false,
    });
    // 100 bars, only ONE of which traded. p98 of that window is exactly 0, and a ceiling of 0
    // would make every bar either invisible or full-height. It falls back to the maximum instead.
    const almostEmpty = [...Array.from({ length: 99 }, () => 0), 500];
    expect(percentileOf(almostEmpty, VOLUME_DISPLAY_PERCENTILE)).toBe(0);
    const scale = volumeDisplayScale(almostEmpty, VOLUME_DISPLAY_PERCENTILE);
    expect(scale.ceiling).toBe(500);
    expect(scale.usable).toBe(true);
    expect(scale.clippedCount).toBe(0);
    expect(scale.visibleMax).toBe(500);
  });

  it('is unchanged by window resize in its RULE, though not in its numbers', () => {
    // A resize re-derives the ceiling from the new visible set — which is correct and required —
    // but the rule (linear, proportional, capped-and-marked) is identical at every size. If a
    // resize switched the mapping, the same bars would change apparent size for no reason.
    // `minVisible` is 0 here: this asserts the RULE, and the 1px floor is deliberately allowed to
    // override proportionality for near-empty bars.
    for (const width of [40, 120, 400, 1128]) {
      const values = outlierWindow(width);
      const scale = volumeDisplayScale(values, VOLUME_DISPLAY_PERCENTILE);
      const pane = 86;
      const median = [...values].sort((a, b) => a - b)[Math.floor(width / 2)];
      const height = volumeBarHeightPx(median, scale.ceiling, pane, 0);
      expect(height).toBeCloseTo(pane * (median / scale.ceiling), 6);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. PANES — shares, drags, bounds, persistence
// ---------------------------------------------------------------------------

describe('pane shares — defaults, and the units they are in', () => {
  it('defines the drawable budget once, as the height less the named chrome', () => {
    // `paneBudget` exists because this subtraction used to be written out by hand in three places
    // that must agree — the sizing, the drag and the share recovery — and one pass already shipped a
    // unit bug from that duplication. Pinning the chrome here means a future change to CHART_TOP or
    // AXIS_H cannot silently disagree with itself.
    expect(paneBudget(618)).toBe(618 - CHART_TOP - AXIS_H - 4);
    expect(paneBudget(618)).toBeGreaterThan(0);
    // It is a budget, so it cannot go negative however small the chart is.
    for (const tiny of [0, 1, 5, CHART_TOP + AXIS_H + 3, CHART_TOP + AXIS_H + 4, -100, Number.NaN]) {
      expect(paneBudget(tiny)).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(paneBudget(tiny))).toBe(true);
    }
    // Exactly at the chrome the budget is zero and nothing can be divided up.
    expect(paneBudget(CHART_TOP + AXIS_H + 4)).toBe(0);
  });

  it('ships at 14% volume / 10% RVOL, leaving price clearly dominant', () => {
    expect(DEFAULT_PANE_SHARES).toEqual({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE });
    expect(VOLUME_PANE_SHARE).toBe(0.14);
    expect(RVOL_PANE_SHARE).toBe(0.1);
    // The two panes together take under a third of the chart...
    expect(VOLUME_PANE_SHARE + RVOL_PANE_SHARE).toBeLessThan(0.3);
    // ...so price keeps about three quarters, comfortably clear of its MIN_PRICE_SHARE guarantee
    // of 0.45. The guarantee is a floor for a dragged layout; the default is far above it.
    expect(1 - (VOLUME_PANE_SHARE + RVOL_PANE_SHARE)).toBeGreaterThan(MIN_PRICE_SHARE);
    expect(1 - (VOLUME_PANE_SHARE + RVOL_PANE_SHARE)).toBeCloseTo(0.76, 9);
  });

  it('keeps the indicators under MIN_PRICE_SHARE in total, however they are asked for', () => {
    for (const candidate of [
      { volume: 0.5, rvol: 0.35 },
      { volume: 1, rvol: 1 },
      { volume: 10, rvol: 10 },
      { volume: -5, rvol: -5 },
    ]) {
      const safe = normalizePaneShares(candidate);
      expect(safe.volume).toBeGreaterThanOrEqual(0);
      expect(safe.rvol).toBeGreaterThanOrEqual(0);
      expect(safe.volume + safe.rvol).toBeLessThanOrEqual(1 - MIN_PRICE_SHARE + 1e-9);
    }
  });

  it('does NOT mix pixels into fractions — the bug this pass found in its own new code', () => {
    // `VOLUME_PANE_HARD_MIN` is 18 PIXELS. Applying it to a share clamps the share to "at least
    // 1800%", which the price guarantee then scales back down — producing a volume share of 0.30 on
    // an ordinary 300px pane instead of the declared 0.14. The floor belongs to the function that
    // knows the height.
    expect(normalizePaneShares({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE })).toEqual({
      volume: VOLUME_PANE_SHARE,
      rvol: RVOL_PANE_SHARE,
    });
    for (const total of [300, 600, 900]) {
      const { volume, rvol } = volumePaneHeights(total, true);
      // Shares are fractions of the drawable budget, not of the raw chart height — asserted
      // against `paneBudget` rather than a hand-written chrome subtraction, so this test cannot
      // drift out of step with the implementation the way a copied constant would.
      const budget = paneBudget(total);
      expect(volume / budget).toBeCloseTo(VOLUME_PANE_SHARE, 2);
      expect(rvol / budget).toBeCloseTo(RVOL_PANE_SHARE, 2);
    }
  });

  it('falls back to the declared defaults for junk, without throwing', () => {
    // Note what is NOT here: a HALF pair such as `{ volume: 1 }`. `normalizePaneShares` is a pure
    // range-clamp and has no business rejecting one — refusing a partial payload is
    // `sanitizePaneShares`' job, because that is the function standing between untrusted storage and
    // the renderer.
    for (const junk of [null, undefined, {}, 'nope', 42, { volume: 'x' }]) {
      expect(normalizePaneShares(junk)).toEqual({
        volume: VOLUME_PANE_SHARE,
        rvol: RVOL_PANE_SHARE,
      });
    }
    // NaN and Infinity are not numbers as far as the renderer is concerned.
    expect(normalizePaneShares({ volume: Number.NaN, rvol: Number.POSITIVE_INFINITY })).toEqual({
      volume: VOLUME_PANE_SHARE,
      rvol: RVOL_PANE_SHARE,
    });
  });

  it('survives a persisted share pair that no longer describes a renderable layout', () => {
    // A schema change, or a hand-edit, must not be able to produce a chart with no price plot.
    for (const stored of [
      { volume: 0.9, rvol: 0.9 },
      { volume: -0.5, rvol: 0.5 },
      { volume: 0, rvol: 0 },
      { volume: Number.NaN, rvol: 0.2 },
    ]) {
      const layout = volumePaneHeights(600, true, sanitizePaneShares(stored) ?? DEFAULT_PANE_SHARES);
      expect(layout.plot).toBeGreaterThan(0);
      expect(layout.plot).toBeGreaterThanOrEqual(paneBudget(600) * MIN_PRICE_SHARE - 1);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
    }
  });

  it('holds the minimums at every ordinary size, and keeps a pane alive in a cramped one', () => {
    for (const total of [300, 400, 600, 800, 1200, 2400]) {
      const layout = volumePaneHeights(total, true);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_MIN);
      expect(layout.plot).toBeGreaterThan(0);
    }
    for (const total of [60, 90, 120, 180]) {
      const layout = volumePaneHeights(total, true);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
    }
  });
});

describe('dragPaneSeparator — both separators move, in the direction the pixels move', () => {
  const TOTAL = 618; // the measured normal workspace stack
  const budget = paneBudget(TOTAL);

  it('gives a pixel-for-pixel response to the drag', () => {
    // Upwards (negative deltaY) grows the pane below the boundary, by exactly that many pixels'
    // worth of the drawable budget.
    const start = { ...DEFAULT_PANE_SHARES };
    const moved = dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', -20);
    expect(moved.volume).toBeCloseTo(start.volume + 20 / budget, 9);
    expect(moved.rvol).toBeCloseTo(start.rvol, 9);
    const shrunk = dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', 20);
    expect(shrunk.volume).toBeCloseTo(start.volume - 20 / budget, 9);
  });

  it('shrinks the indicator pane on a downward drag, because that is the way the boundary goes', () => {
    const start = { ...DEFAULT_PANE_SHARES };
    const shrunk = dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', 40);
    expect(shrunk.volume).toBeLessThan(start.volume);
    const grown = dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', -40);
    expect(grown.volume).toBeGreaterThan(start.volume);
  });

  it('moves the volume pane with the first separator and ONLY the volume pane', () => {
    const start = { ...DEFAULT_PANE_SHARES };
    const after = dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', 30);
    expect(after.volume).not.toBeCloseTo(start.volume, 6);
    expect(after.rvol).toBeCloseTo(start.rvol, 9);
  });

  it('moves the RVOL pane with the second separator and ONLY the RVOL pane', () => {
    const start = { ...DEFAULT_PANE_SHARES };
    const after = dragPaneSeparator(start, TOTAL, 'VOLUME_RVOL', -30);
    expect(after.rvol).not.toBeCloseTo(start.rvol, 6);
    expect(after.volume).toBeCloseTo(start.volume, 9);
  });

  it('cannot collapse volume or RVOL away, or starve the price plot', () => {
    const targets: PaneDragTarget[] = ['PRICE_VOLUME', 'VOLUME_RVOL'];
    for (const target of targets) {
      // A very long drag in each direction, which is what a user mashing the mouse produces.
      for (const delta of [10_000, 1_000, 120, 60, -60, -120, -1_000, -10_000]) {
        const dragged = dragPaneSeparator({ volume: 0.14, rvol: 0.1 }, TOTAL, target, delta);
        const layout = volumePaneHeights(TOTAL, true, dragged);
        expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
        expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
        expect(layout.plot).toBeGreaterThan(0);
        expect(layout.plot / budget).toBeGreaterThanOrEqual(MIN_PRICE_SHARE - 0.02);
        // And the stack still adds up exactly: no pixel created or lost by dragging. Price takes
        // whatever is left, so plot + volume + rvol is the whole drawable budget.
        expect(layout.plot + layout.volume + layout.rvol).toBe(budget);
      }
    }
  });

  it('stops at the pixel floor instead of accumulating past the end of the track', () => {
    // The clamp lives where the height is known, so a held drag cannot keep writing smaller and
    // smaller shares that the renderer would silently floor back up — which is what made a dragged
    // pane look like it kept "shrinking" past its minimum and then snap.
    let shares: PaneShares = { volume: 0.3, rvol: 0.2 };
    for (let i = 0; i < 60; i += 1) shares = dragPaneSeparator(shares, TOTAL, 'PRICE_VOLUME', 25);
    // It stops at the READABILITY floor, which is where `volumePaneHeights` also stops — not at the
    // hard minimum, which the renderer would immediately raise back to the readability floor and
    // make the pane look frozen while the pointer kept moving.
    expect(shares.volume * budget).toBeCloseTo(VOLUME_PANE_MIN, 6);
    expect(dragPaneSeparator(shares, TOTAL, 'PRICE_VOLUME', 25)).toEqual(shares);
    // The value written to storage is one the renderer honours exactly.
    expect(volumePaneHeights(TOTAL, true, shares).volume).toBe(VOLUME_PANE_MIN);

    // Same in the other direction, at the sanity ceiling.
    let grown: PaneShares = { volume: 0.3, rvol: 0.2 };
    for (let i = 0; i < 60; i += 1) grown = dragPaneSeparator(grown, TOTAL, 'VOLUME_RVOL', -25);
    expect(grown.rvol * budget).toBeCloseTo(RVOL_PANE_MAX, 6);
    expect(dragPaneSeparator(grown, TOTAL, 'VOLUME_RVOL', -25)).toEqual(grown);
    expect(volumePaneHeights(TOTAL, true, grown).rvol).toBe(RVOL_PANE_MAX);
  });

  it('ignores a zero, non-finite or impossible-height drag rather than producing NaN', () => {
    const start = { ...DEFAULT_PANE_SHARES };
    expect(dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', 0)).toEqual(start);
    expect(dragPaneSeparator(start, TOTAL, 'PRICE_VOLUME', Number.NaN)).toEqual(start);
    expect(dragPaneSeparator(start, 0, 'PRICE_VOLUME', 30)).toEqual(start);
    expect(dragPaneSeparator(start, -100, 'PRICE_VOLUME', 30)).toEqual(start);
    const out = dragPaneSeparator(start, 8, 'PRICE_VOLUME', 3);
    expect(Number.isFinite(out.volume)).toBe(true);
    expect(Number.isFinite(out.rvol)).toBe(true);
  });

  it('keeps the separators inside the plot at every drag position', () => {
    // A separator that walked outside its own panes would be the visible failure: content would
    // appear between the line and the pane it names.
    for (const target of ['PRICE_VOLUME', 'VOLUME_RVOL'] as PaneDragTarget[]) {
      for (let delta = -400; delta <= 400; delta += 7) {
        const shares = dragPaneSeparator(DEFAULT_PANE_SHARES, TOTAL, target, delta);
        const panes = stackedPanes(TOTAL, 600, true, shares);
        expect(panes.rvol).not.toBeNull();
        expect(panes.separators).toHaveLength(2);
        expect(panes.separators[0]).toBe(panes.volume.y);
        expect(panes.separators[1]).toBe(panes.rvol!.y);
        expect(panes.price.height).toBeGreaterThan(0);
        expect(panes.volume.height).toBeGreaterThan(0);
        expect(panes.rvol!.height).toBeGreaterThan(0);
        // Nothing runs past the time axis.
        expect(panes.rvol!.y + panes.rvol!.height).toBeLessThanOrEqual(panes.axisY);
      }
    }
  });

  it('re-applies the same PROPORTION after a window resize, up to the sanity ceiling', () => {
    // Shares, not pixels — that is the whole reason for persisting shares. The choice made at
    // 618px must still mean the same thing at 420px and at 900px.
    //
    // The band stops at 900px deliberately: above it `VOLUME_PANE_MAX` / `RVOL_PANE_MAX` take over
    // and the pane stops growing. That is a separate, explicit behaviour, asserted next.
    const dragged = dragPaneSeparator(DEFAULT_PANE_SHARES, 618, 'PRICE_VOLUME', -30);
    for (const total of [420, 618, 900]) {
      const { volume, rvol } = volumePaneHeights(total, true, dragged);
      // Within the rounding of a pixel, the dragged PROPORTION is what renders.
      expect(volume / paneBudget(total)).toBeCloseTo(dragged.volume, 2);
      expect(rvol / paneBudget(total)).toBeCloseTo(dragged.rvol, 2);
    }
  });

  it('stops a pane at its sanity ceiling on a very tall chart, rather than letting it swallow it', () => {
    // Past this height the share is deliberately abandoned in favour of a fixed maximum: a volume
    // pane that grows linearly with a maximised window would eventually be taller than the price
    // plot, which is the layout the guarantee exists to prevent.
    const { volume, rvol, plot } = volumePaneHeights(4000, true);
    expect(volume).toBe(VOLUME_PANE_MAX);
    expect(rvol).toBe(RVOL_PANE_MAX);
    expect(plot).toBeGreaterThan(volume + rvol);
  });

  it('recovers the shares a layout actually rendered', () => {
    const dragged = dragPaneSeparator(DEFAULT_PANE_SHARES, TOTAL, 'VOLUME_RVOL', -25);
    const layout = stackedPanes(TOTAL, 600, true, dragged);
    const recovered = paneSharesFromLayout(layout);
    // To two decimal places, i.e. within the rounding of a pixel — the level at which a restored
    // drag is invisible. Anything coarser would make the first frame after a restart jump.
    expect(recovered.volume).toBeCloseTo(dragged.volume, 2);
    expect(recovered.rvol).toBeCloseTo(dragged.rvol, 2);
    // And a legacy layout has no user-chosen split to recover.
    expect(paneSharesFromLayout(stackedPanes(TOTAL, 600, false))).toEqual({
      volume: VOLUME_PANE_SHARE,
      rvol: RVOL_PANE_SHARE,
    });
  });

  it('has a hit band wide enough to grab, and keeps the visible rule at one pixel', () => {
    // A 1px line is not a mouse target. The band is invisible, so this is not a "thick visible
    // bar" — the requirement was both a usable target AND a restrained boundary.
    expect(PANE_SEPARATOR_HIT_PX).toBeGreaterThanOrEqual(5);
    expect(PANE_SEPARATOR_HIT_PX).toBeLessThanOrEqual(12);
  });
});

describe('panePreferences — persistence across a restart, with a safe default', () => {
  it('has its own key, so a pane drag never rewrites the workspace layout', () => {
    expect(PANE_SIZES_STORAGE_KEY).toBe('dizer.pane-sizes.v1');
    expect(PANE_SIZES_STORAGE_KEY).not.toBe('dizer.workspace-layout.v1');
  });

  it('round-trips a dragged split', () => {
    const storage = memoryStorage();
    const dragged = dragPaneSeparator(DEFAULT_PANE_SHARES, 618, 'PRICE_VOLUME', 28);
    expect(savePaneShares(dragged, storage)).toBe(true);
    // A restart is exactly this: a fresh component reading the same storage.
    const afterRestart = resolvePaneShares(storage);
    expect(afterRestart.volume).toBeCloseTo(dragged.volume, 9);
    expect(afterRestart.rvol).toBeCloseTo(dragged.rvol, 9);
  });

  it('persists BOTH panes, so resizing one does not silently reset the other', () => {
    const storage = memoryStorage();
    const both = { volume: 0.19, rvol: 0.13 };
    savePaneShares(both, storage);
    expect(loadPaneShares(storage)).toEqual(normalizePaneShares(both));
  });

  it('uses the shipped defaults when nothing has ever been saved', () => {
    expect(loadPaneShares(memoryStorage())).toBeNull();
    expect(resolvePaneShares(memoryStorage())).toEqual({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE });
  });

  it('falls back to the defaults on every kind of corruption', () => {
    // A pair that is recognisably a pair but is out of range is NOT corruption — it is repaired, in
    // the next test. What is listed here cannot be understood at all.
    const unreadable: Record<string, string> = {
      'not json at all': '{{{',
      'an empty string': '',
      'a JSON array': '[1,2,3]',
      'a JSON null': 'null',
      'a JSON string': '"0.14"',
      'a half-written pair': '{"volume":0.19}',
      'a stringly pair': '{"volume":"0.19","rvol":"0.13"}',
      'a null pair': '{"volume":null,"rvol":0.13}',
      'a future-schema pair': '{"price":0.7,"volumePane":0.2,"rvolPane":0.1}',
      'a nested-object pair': '{"volume":{"share":0.19},"rvol":0.13}',
    };
    for (const [name, payload] of Object.entries(unreadable)) {
      const storage = memoryStorage({ [PANE_SIZES_STORAGE_KEY]: payload });
      expect(loadPaneShares(storage), name).toBeNull();
      expect(resolvePaneShares(storage), name).toEqual({
        volume: VOLUME_PANE_SHARE,
        rvol: RVOL_PANE_SHARE,
      });
    }
  });

  it('repairs an out-of-range pair instead of discarding it, and still renders', () => {
    for (const payload of ['{"volume":99,"rvol":99}', '{"volume":-4,"rvol":-4}', '{"volume":0.9,"rvol":0.9}']) {
      const storage = memoryStorage({ [PANE_SIZES_STORAGE_KEY]: payload });
      const repaired = resolvePaneShares(storage);
      expect(repaired.volume).toBeGreaterThanOrEqual(0);
      expect(repaired.rvol).toBeGreaterThanOrEqual(0);
      expect(repaired.volume + repaired.rvol).toBeLessThanOrEqual(1 - MIN_PRICE_SHARE + 1e-9);
      const layout = volumePaneHeights(618, true, repaired);
      expect(layout.plot).toBeGreaterThan(0);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
    }
  });

  it('never throws, whatever storage does', () => {
    const hostile: PaneStorage = {
      getItem: () => {
        throw new Error('SecurityError: storage is disabled');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('nope');
      },
    };
    expect(loadPaneShares(hostile)).toBeNull();
    expect(resolvePaneShares(hostile)).toEqual({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE });
    expect(savePaneShares(DEFAULT_PANE_SHARES, hostile)).toBe(false);
    expect(clearPaneShares(hostile)).toBe(false);
    // And "no storage at all" (tests, SSR, a locked-down webview) is not an error.
    expect(loadPaneShares(null)).toBeNull();
    expect(resolvePaneShares(null)).toEqual({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE });
    expect(savePaneShares(DEFAULT_PANE_SHARES, null)).toBe(false);
  });

  it('forgets a split on request, so the next render is the default again', () => {
    const storage = memoryStorage();
    savePaneShares({ volume: 0.3, rvol: 0.2 }, storage);
    expect(clearPaneShares(storage)).toBe(true);
    expect(resolvePaneShares(storage)).toEqual({ volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE });
  });

  it('normalises before writing, so the file on disk is always renderable', () => {
    const storage = memoryStorage();
    savePaneShares({ volume: 99, rvol: 99 }, storage);
    const raw = JSON.parse(storage.data.get(PANE_SIZES_STORAGE_KEY)!);
    expect(raw.volume).toBeLessThanOrEqual(0.5);
    expect(raw.rvol).toBeLessThanOrEqual(0.35);
    expect(raw.volume + raw.rvol).toBeLessThanOrEqual(1 - MIN_PRICE_SHARE + 1e-9);
  });

  it('sanitises only what is recognisably a pair', () => {
    expect(sanitizePaneShares(null)).toBeNull();
    expect(sanitizePaneShares([0.14, 0.1])).toBeNull();
    expect(sanitizePaneShares({ volume: 0.14 })).toBeNull();
    expect(sanitizePaneShares({ rvol: 0.1 })).toBeNull();
    expect(sanitizePaneShares({ volume: 0.14, rvol: 0.1 })).toEqual({ volume: 0.14, rvol: 0.1 });
  });
});

// ---------------------------------------------------------------------------
// 4. RVOL — hand-checkable reconstructions and honest boundaries
// ---------------------------------------------------------------------------

describe('rvol — a time-of-day reconstruction a human can do on paper', () => {
  const settings = (over: Partial<RvolSettings> = {}): RvolSettings => ({ ...rvolSettings(), ...over });
  const MIN = rvolSettings().minTodSessions;

  /**
   * Six sessions of the same shape with DIFFERENT total volume per session, so a genuine
   * time-of-day comparison is distinguishable from a within-session trend. Bar `i` of the session
   * with multiplier `m` carries `SHAPE[i] * m`, which makes each session's cumulative curve a known
   * multiple of one canonical curve and therefore hand-checkable.
   *
   * The multipliers are deliberately ASYMMETRIC — [1, 2, 3, 4, 40] behind a target of 5. The 40 is
   * the outlier that separates a median from a mean, and [1..5] with a target of 6 would not: its
   * median and mean are both 3, so a mean implementation would pass a mean-blind test.
   */
  const SHAPE = [100, 200, 300, 400, 500, 600];
  const TARGET_MULT = 5;
  const DAYS = [
    { y: 2026, m: 9, d: 29 },
    { y: 2026, m: 9, d: 30 },
    { y: 2026, m: 10, d: 1 },
    { y: 2026, m: 10, d: 2 },
    { y: 2026, m: 10, d: 5 },
    { y: 2026, m: 10, d: 6 },
  ];
  /** Multiplier per session, in order. The last entry is the session being probed. */
  const MULT = [1, 2, 3, 4, 40, TARGET_MULT];
  /** The ET trading-day key of a day literal, for lookups and holiday assertions. */
  const key = (day: { y: number; m: number; d: number }): string =>
    `${day.y}-${String(day.m).padStart(2, '0')}-${String(day.d).padStart(2, '0')}`;

  const scaledSessions = (): CandleBar[] => {
    const bars: CandleBar[] = [];
    for (let s = 0; s < DAYS.length; s += 1) {
      const day = DAYS[s];
      for (let i = 0; i < SHAPE.length; i += 1) {
        bars.push(bar({ timestamp: et(day.y, day.m, day.d, 9, 30 + i), volume: SHAPE[i] * MULT[s] }));
      }
    }
    return bars;
  };

  /** The cumulative volume of one session through minute `i`, by hand. */
  const cumulativeThrough = (mult: number, i: number): number =>
    SHAPE.slice(0, i + 1).reduce((sum, v) => sum + v * mult, 0);

  const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };

  it('divides the cumulative volume so far by the MEDIAN of the same minute across PRIOR sessions', () => {
    const series = calculateRvol(scaledSessions(), settings());
    expect(series.method).toBe('TIME_OF_DAY');
    expect(series.priorSessions).toBe(MULT.length - 1);

    const lastDay = DAYS[DAYS.length - 1];
    for (let i = 0; i < SHAPE.length; i += 1) {
      const point = series.points.find((p) => p.timestamp === et(lastDay.y, lastDay.m, lastDay.d, 9, 30 + i));
      expect(point, `point ${i}`).toBeDefined();

      const numerator = cumulativeThrough(TARGET_MULT, i);
      const baseline = median(MULT.slice(0, -1).map((m) => cumulativeThrough(m, i)));
      expect(point!.baseline).toBeCloseTo(baseline, 9);
      expect(point!.baselineSamples).toBe(MULT.length - 1);
      expect(point!.rvol).toBeCloseTo(numerator / baseline, 9);
      expect(point!.status).toBe('OK');
      expect(point!.referenceAvailable).toBe(true);
    }
  });

  it('uses the median, not the mean — proven on a baseline where they disagree', () => {
    const series = calculateRvol(scaledSessions(), settings());
    const lastDay = DAYS[DAYS.length - 1];
    const probe = series.points.find((p) => p.timestamp === et(lastDay.y, lastDay.m, lastDay.d, 9, 35))!;
    const priors = MULT.slice(0, -1).map((m) => cumulativeThrough(m, SHAPE.length - 1));
    const mean = priors.reduce((s, v) => s + v, 0) / priors.length;
    // The pre-condition: a mean implementation would produce a DIFFERENT number here, so this test
    // cannot pass by accident.
    expect(probe.baseline).not.toBeCloseTo(mean, 3);
    expect(probe.baseline).toBeCloseTo(median(priors), 9);
    expect(probe.rvol).toBeCloseTo(cumulativeThrough(TARGET_MULT, SHAPE.length - 1) / median(priors), 9);
  });

  it('never uses the CURRENT session in its own baseline', () => {
    // Leakage check: inflating the final session by 50x must leave every earlier point untouched,
    // and may only move the final session's own readings.
    const base = scaledSessions();
    const lastKey = key(DAYS[DAYS.length - 1]);
    const inflated = base.map((b) => (etDayKey(b.timestamp) === lastKey ? { ...b, volume: b.volume * 50 } : b));
    const a = calculateRvol(base, settings());
    const b = calculateRvol(inflated, settings());

    for (const point of a.points) {
      if (etDayKey(point.timestamp) === lastKey) continue;
      const other = b.points.find((p) => p.timestamp === point.timestamp)!;
      expect(other.rvol).toBe(point.rvol);
      expect(other.baseline).toBe(point.baseline);
      expect(other.baselineSamples).toBe(point.baselineSamples);
    }
  });

  it('excludes a holiday day from the prior-session pool', () => {
    // 2026-09-28 carries 999,999 shares per bar. If it were treated as a session it would swamp
    // every baseline in the series.
    const holiday = { y: 2026, m: 9, d: 28 };
    const holidayBars = session(holiday, SHAPE.length, () => 999_999);
    const withHoliday = calculateRvol([...holidayBars, ...scaledSessions()], settings(), {
      holidays: new Set([key(holiday)]),
    });
    const withoutHoliday = calculateRvol(scaledSessions(), settings());
    expect(withHoliday.points.length).toBe(withoutHoliday.points.length);
    expect(withHoliday.sessionsFound).toBe(DAYS.length);
    const lastDay = DAYS[DAYS.length - 1];
    const probe = withHoliday.points.find((p) => p.timestamp === et(lastDay.y, lastDay.m, lastDay.d, 9, 30))!;
    expect(probe.baselineSamples).toBe(MULT.length - 1);
    expect(probe.baseline).toBeCloseTo(median(MULT.slice(0, -1).map((m) => cumulativeThrough(m, 0))), 9);
  });

  it('starts each session fresh: the EMA never carries a previous close into an open', () => {
    // Measured on the production series, 9 of 11 sessions opened on a smoothed value different
    // from their own raw value, with invented opening changes up to ±0.39 on a line whose whole
    // job is to say whether participation is expanding or contracting.
    const series = calculateRvol(scaledSessions(), settings({ smoothingAlpha: 0.3 }));
    const keys = [...new Set(series.points.map((p) => p.tradingDayKey))];
    expect(keys.length).toBe(DAYS.length);
    for (const dayKey of keys) {
      const index = series.points.findIndex((p) => p.tradingDayKey === dayKey);
      const first = series.points[index];
      // Seeded from its OWN raw value, and reported as no change, because there is no previous
      // point inside this session to differ from.
      expect(first.smoothedRvol).toBeCloseTo(first.rvol, 9);
      expect(first.change).toBe(0);
      // And the slope restarts too: a fit at a session's first point has one sample, so it is 0.
      expect(first.slope).toBe(0);
    }
  });

  it('reports a real change from the second point of a session onward', () => {
    // The fixture sessions are exact multiples of one shape, so their RVOL curve is FLAT — which is
    // what makes the baseline checkable, and what makes it useless for testing an EMA. This test
    // therefore uses a session whose participation genuinely rises, so the smoothing has something
    // to smooth.
    const priors = DAYS.map((_, s) => session(DAYS[s], SHAPE.length, (i) => SHAPE[i] * MULT[s]));
    const targetDay = { y: 2026, m: 10, d: 7 };
    const rising = SHAPE.map((_, i) => SHAPE[i] * TARGET_MULT * (1 + i));
    const bars = [...priors.flat(), ...session(targetDay, SHAPE.length, (i) => rising[i])];

    const series = calculateRvol(bars, settings());
    const inLast = series.points.filter((p) => p.tradingDayKey === key(targetDay));
    expect(inLast.length).toBe(SHAPE.length);
    expect(inLast[0].change).toBe(0);
    expect(inLast[1].change).toBeCloseTo(inLast[1].smoothedRvol - inLast[0].smoothedRvol, 6);
    // The raw reading is genuinely rising...
    expect(inLast[SHAPE.length - 1].rvol).toBeGreaterThan(inLast[1].rvol);
    // ...and the smoothed line sits strictly between the seed and the raw value, which is what an
    // EMA over the raw line is for. A smoothed value equal to the raw one would mean no smoothing
    // is happening; equal to the previous one would mean it is a copy.
    expect(inLast[1].smoothedRvol).toBeGreaterThan(inLast[0].smoothedRvol);
    expect(inLast[1].smoothedRvol).toBeLessThan(inLast[1].rvol);
  });

  it('identifies the fallback by name and never presents it as a time-of-day comparison', () => {
    const bars = session({ y: 2026, m: 10, d: 2 }, 40, () => 5_000);
    const series = calculateRvol(bars, settings());
    expect(series.method).toBe('FALLBACK_LOCAL_TREND');
    expect(series.status).toBe('WARMUP');
    expect(series.limitation).toMatch(/local volume trend/i);
    // The limitation NAMES the threshold, so a reader can check it by counting sessions rather
    // than taking the chart's word for it.
    expect(series.limitation).toContain(String(MIN));
    for (const point of series.points) {
      expect(point.referenceAvailable).toBe(false);
      expect(point.status).not.toBe('OK');
    }
  });

  it('switches to the real method the moment enough sessions exist', () => {
    // Six sessions of 40 bars: the last has five prior sessions, exactly `minTodSessions`.
    const days = [
      { y: 2026, m: 9, d: 28 },
      { y: 2026, m: 9, d: 29 },
      { y: 2026, m: 9, d: 30 },
      { y: 2026, m: 10, d: 1 },
      { y: 2026, m: 10, d: 2 },
      { y: 2026, m: 10, d: 5 },
    ];
    const series = calculateRvol(
      days.flatMap((day, i) => session(day, 40, () => 5_000 + i * 100)),
      settings()
    );
    expect(series.sessionsFound).toBe(MIN + 1);
    expect(series.method).toBe('TIME_OF_DAY');
    expect(series.status).toBe('OK');
    expect(series.limitation).toBeNull();
    // Points that individually lack `minTodSessions` samples still say so.
    expect(series.points[0].referenceAvailable).toBe(false);
    expect(series.points[0].limitation).toContain(String(MIN));
    // The last point has all five behind it.
    const last = series.points[series.points.length - 1];
    expect(last.baselineSamples).toBe(MIN);
    expect(last.referenceAvailable).toBe(true);
    expect(last.limitation).toBeNull();
  });

  it('handles a MISSING minute in a prior session without inventing a value', () => {
    // Five prior sessions, one of which is missing minute 09:33. At that minute the median must be
    // over the four that DID have it — not over five, and not interpolated across the gap.
    const priorDays = [
      { y: 2026, m: 9, d: 29 },
      { y: 2026, m: 9, d: 30 },
      { y: 2026, m: 10, d: 1 },
      { y: 2026, m: 10, d: 2 },
      { y: 2026, m: 10, d: 5 },
    ];
    const priorMults = [1, 2, 3, 4, 40];
    const GONE = 3; // the minute the fifth session is missing
    const targetDay = { y: 2026, m: 10, d: 6 };
    const bars: CandleBar[] = [];
    for (let s = 0; s < priorDays.length; s += 1) {
      const day = priorDays[s];
      for (let i = 0; i < SHAPE.length; i += 1) {
        if (s === priorDays.length - 1 && i === GONE) continue; // the hole
        bars.push(bar({ timestamp: et(day.y, day.m, day.d, 9, 30 + i), volume: SHAPE[i] * priorMults[s] }));
      }
    }
    for (let i = 0; i < SHAPE.length; i += 1) {
      bars.push(bar({ timestamp: et(targetDay.y, targetDay.m, targetDay.d, 9, 30 + i), volume: SHAPE[i] * TARGET_MULT }));
    }

    const series = calculateRvol(bars, settings());
    const target = series.points.filter((p) => p.tradingDayKey === key(targetDay));
    expect(target.length).toBe(SHAPE.length);
    const atHole = target[GONE];
    expect(atHole.minuteOfDay).toBe(9 * 60 + 33);
    // Four, not five. The sample count is the honest one.
    expect(atHole.baselineSamples).toBe(priorMults.length - 1);
    const withHole = median(
      priorMults.slice(0, -1).map((m) => SHAPE.slice(0, GONE + 1).reduce((s, v) => s + v * m, 0))
    );
    const ifItHadBeenFilled = median(priorMults.map((m) => SHAPE.slice(0, GONE + 1).reduce((s, v) => s + v * m, 0)));
    expect(withHole).not.toBeCloseTo(ifItHadBeenFilled, 3);
    expect(atHole.baseline).toBeCloseTo(withHole, 9);
    expect(atHole.rvol).toBeCloseTo(cumulativeThrough(TARGET_MULT, GONE) / withHole, 9);
    // The other minutes are unaffected by the hole.
    expect(target[0].baselineSamples).toBe(priorMults.length);
    expect(target[GONE + 1].baselineSamples).toBe(priorMults.length);
  });

  it('reports per-point honesty where a point has too few prior samples, without poisoning its neighbours', () => {
    const series = calculateRvol(scaledSessions(), settings());
    const first = series.points[0];
    // The very first point of the whole series has no prior session at its minute at all.
    expect(first.baseline).toBe(0);
    expect(first.baselineSamples).toBe(0);
    expect(first.status).toBe('WARMUP');
    expect(first.referenceAvailable).toBe(false);
    expect(first.limitation).toMatch(/prior sessions/i);
    // The number is still finite, because a line needs one — it is simply not claimed as true.
    expect(Number.isFinite(first.rvol)).toBe(true);
    // And the last point is clean.
    const last = series.points[series.points.length - 1];
    expect(last.referenceAvailable).toBe(true);
    expect(last.status).toBe('OK');
    expect(last.limitation).toBeNull();
  });

  it('never emits a non-finite RVOL, whatever it is handed', () => {
    const junk: CandleBar[] = [
      { ...bar({ timestamp: et(2026, 10, 2, 9, 30), volume: 0 }), volume: Number.NaN },
      bar({ timestamp: et(2026, 10, 2, 9, 31), volume: 0 }),
      bar({ timestamp: et(2026, 10, 2, 9, 32), volume: 1_000 }),
    ];
    const series = calculateRvol(junk, settings());
    for (const point of series.points) {
      expect(Number.isFinite(point.rvol)).toBe(true);
      expect(Number.isFinite(point.smoothedRvol)).toBe(true);
      expect(Number.isFinite(point.slope)).toBe(true);
      expect(Number.isFinite(point.change)).toBe(true);
    }
    expect(calculateRvol([], settings()).points).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. TIMEFRAME ISOLATION
// ---------------------------------------------------------------------------

describe('timeframe isolation — daily and 10-minute are untouched', () => {
  const chartSource = (): string =>
    readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../CandleChart.tsx'), 'utf8');

  it('gates every new feature behind the 1-minute boolean, at the wiring level', () => {
    expect(shouldRenderVolumeIndicators('1m')).toBe(true);
    for (const other of ['5m', '10m', '15m', '1h', 'D', undefined, null, 'nonsense', '']) {
      expect(shouldRenderVolumeIndicators(other)).toBe(false);
    }
  });

  it('reserves nothing for RVOL and draws no separator when the gate is closed', () => {
    for (const total of [300, 618, 900, 1500]) {
      const panes = stackedPanes(total, 600, false);
      expect(panes.rvol).toBeNull();
      expect(panes.separators).toEqual([]);
      // The legacy fixed strip, unchanged.
      expect(panes.volume.height).toBe(LEGACY_VOLUME_HEIGHT);
      // And the legacy layout ignores any share at all.
      for (const shares of [DEFAULT_PANE_SHARES, { volume: 0.5, rvol: 0.35 }, { volume: 0, rvol: 0 }]) {
        const layout = volumePaneHeights(total, false, shares);
        expect(layout.rvol).toBe(0);
        expect(layout.volume).toBe(LEGACY_VOLUME_HEIGHT);
        expect(layout.reserved).toBe(LEGACY_VOLUME_HEIGHT);
      }
    }
  });

  it('is byte-identical on the daily / 10-minute path whatever the user has dragged', () => {
    // The strongest form of "unchanged": passing an absurd split cannot alter a legacy pane,
    // because the legacy branch never consults it.
    const base = stackedPanes(618, 600, false);
    for (const shares of [
      DEFAULT_PANE_SHARES,
      { volume: 0.5, rvol: 0.35 },
      { volume: 0, rvol: 0 },
      { volume: -1, rvol: -1 },
    ]) {
      expect(stackedPanes(618, 600, false, shares)).toEqual(base);
    }
  });

  it('does not draw the pane furniture, the ceiling marker or the inspector outside 1m', () => {
    const source = chartSource();
    // Every new element exists, and every one of them is inside a `volumePanelEnabled` guard — which
    // is false for daily and 10-minute. Rather than assert on a brace count, the checks below pin
    // the two things that actually decide visibility: the boolean, and which scale each branch reads.
    for (const marker of [
      'data-pane-separators',
      'data-pane-fills',
      'data-pane-separator-hit',
      'data-volume-capped',
      'chart-candle-inspect',
      'volumeScale',
    ]) {
      expect(source, marker).toContain(marker);
    }
    // The pane furniture is guarded by the 1-minute boolean: the grab rects are INSIDE the same
    // block as the separator lines, not merely present somewhere in the file.
    const guardIndex = source.indexOf('{volumePanelEnabled && panes.separators.length > 0 && (');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(source.indexOf('data-pane-separator-hit')).toBeGreaterThan(guardIndex);
    // ...and the guard is the very thing that switches on the 1-minute chart alone.
    expect(source).toContain('volumePanelEnabled');
    // The 1-minute indicator branch reads the CEILING; the legacy strip reads the strict maximum.
    const indicatorBlock = source.slice(
      source.indexOf('data-volume-mode'),
      source.indexOf("fill={c.up ? 'rgba(0,200,83,0.4)'")
    );
    expect(indicatorBlock).toContain('volumeScale?.ceiling');
    expect(indicatorBlock).not.toContain('stats?.maxVolume');
    const legacyBlock = source.slice(source.indexOf('const points = useMemo'), source.indexOf('const indicatorVwapSegments'));
    expect(legacyBlock).toContain('stats?.maxVolume');
    expect(legacyBlock).not.toContain('volumeScale');
  });

  // -------------------------------------------------------------------------
  // REGRESSION: the separator element must survive its own movement.
  //
  // This is a real bug that was found by driving the REAL application with a real mouse, not by a
  // unit test. Measured in the live app with trusted CDP mouse input, on a 486px chart (budget 463):
  //
  //   requested  60px drag down -> separator moved 4px   (437 -> 441)
  //   pointer events: 17 pointermove, only 2 reached the separator; lostpointercapture fired MID-drag
  //
  // Cause: the separator group was keyed by its own coordinate, `key={`psep${y}`}`. The first
  // pointermove changes `y`, so React unmounts the node that holds the pointer capture taken in
  // `onSeparatorPointerDown`. Losing capture fires `onLostPointerCapture`, which runs
  // `endSeparatorDrag`, which clears `dragStateRef`. The drag therefore ended after one frame and
  // every later move was delivered to whatever lay under the cursor.
  //
  // Why no unit test caught it: synthetic `PointerEvent`s dispatched onto the freshly re-queried
  // element never reproduce a capture being lost to an unmount. Only real hit-testing does.
  //
  // The project has no jsdom, so the contract is pinned at the source. It is precise about the one
  // thing that matters: the element's identity must not be a function of its position.
  // -------------------------------------------------------------------------
  it('keys the separator group by INDEX, never by its own coordinate', () => {
    const source = chartSource();
    const block = source.slice(source.indexOf('panes.separators.map('));
    expect(block.length).toBeGreaterThan(0);

    const separatorKeys = [...block.matchAll(/<g key=\{`([^`]*)`\}>/g)].map((m) => m[1]);
    expect(separatorKeys.length).toBeGreaterThan(0);
    for (const key of separatorKeys) {
      // A `y` in the key means the identity changes the moment the boundary moves.
      expect(key, `separator key "${key}" must not be derived from its position`).not.toMatch(/\by\b|\bsepY\b|separator/i);
      // The list is positional and top-down, so the index is the stable identity.
      expect(key).toMatch(/index/i);
    }

    // And the historical form is gone outright, so it cannot creep back in a second place. Comments
    // are stripped first, because the fix documents the old form by name and the comment is not code.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    expect(code).not.toContain('key={`psep${y}`}');
    expect(code).not.toMatch(/<g key=\{`psep\$\{y\}`\}>/);
  });

  it('keeps the pointer READOUTS from eating a click meant for a grab band', () => {
    // Second real bug, same root cause family, found in the running app with a real mouse.
    //
    // The vertical crosshair runs the FULL chart height, so it crosses BOTH pane separators. SVG
    // hit-testing takes the topmost PAINTED element, so with the default `pointer-events: auto` it
    // sat over the 7px invisible grab band and swallowed the pointerdown. The separator's handler
    // never ran; the chart container's pan handler caught the event and captured the pointer on its
    // own DIV. Measured consequence: a 60px drag moved the boundary 0px, and all 21 pointermoves
    // were delivered to the container DIV.
    //
    // It hid from testing because the FIRST drag after a page load works (no crosshair exists until
    // the cursor enters the chart) and every subsequent one fails. That asymmetry is the tell.
    //
    // The crosshair is now rendered imperatively via rAF — the SVG elements
    // exist in the initial render but are positioned via setAttribute on every
    // frame. The group has pointerEvents="none" so nothing in it can capture.
    const source = chartSource();
    // The file is CRLF on Windows; every pattern below is written against \n.
    const code = source.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    // The crosshair group: always rendered, imperatively updated, pointerEvents="none"
    const crosshairGroup = code.slice(code.indexOf('ref={crosshairGRef}'), code.indexOf('ref={crosshairGRef}') + 400);
    expect(crosshairGroup, 'crosshair group not found').toContain('pointerEvents="none"');

    // The crosshair lines: vertical and horizontal, inside the group
    const crossLines = [...code.matchAll(/<line[^>]*className="ch-(vline|hline)"[^>]*\/>/g)].map((m) => m[0]);
    expect(crossLines.length, 'expected two crosshair lines (vline + hline)').toBe(2);

    // The ghost price line and the key-level rules are the same kind of readout.
    // 0.1.28: it also carries the price-band clip, because `snapPrice` does not clamp to the
    // visible scale — with the H-LINE tool on, a pointer resting on an indicator pane used to
    // paint this preview straight across the volume / RVOL panes.
    expect(code).toContain(
      '{ghostY !== null && (\n              <g clipPath={`url(#${priceBandClipId})`} pointerEvents="none">'
    );

  });

  it('renders the separator group as the LAST child of the svg', () => {
    // Belt to the braces of the pointer-events fix. SVG has no z-index: paint order alone decides
    // what is on top, so "drawn last" has to be literally true rather than merely intended in a
    // comment. Anything appended to this svg later silently kills separator drags wherever it
    // crosses them, and nothing would say so.
    const source = chartSource();
    const code = source.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    expect((code.match(/data-pane-separators="1m"/g) || []).length).toBe(1);

    const sepIdx = code.indexOf('data-pane-separators="1m"');
    const svgOpen = code.lastIndexOf('<svg', sepIdx);
    const svgClose = code.indexOf('</svg>', sepIdx);
    expect(svgOpen).toBeGreaterThan(-1);
    expect(svgClose).toBeGreaterThan(sepIdx);

    // Everything else that can be drawn over a separator must come BEFORE it.
    for (const marker of ['data-pane-fills="1m"', 'data-pane="volume"', 'data-pane="rvol"']) {
      const at = code.indexOf(marker);
      expect(at, `${marker} should be inside the same svg`).toBeGreaterThan(-1);
      expect(at, `${marker} must be painted before the separators`).toBeLessThan(sepIdx);
    }
    // The crosshair is the specific offender; it must not be after the separators either.
    expect(code.indexOf('{cross && (')).toBeLessThan(sepIdx);

    // And the separators are the final painted thing. From the group's own opening tag to the end
    // of the svg, the ONLY closing tokens are the group's own — no sibling can follow it.
    // (The tail is `})}` closing `separators.map(...)`, then `</g>`, then `)}` closing the
    // `{volumePanelEnabled && ( ... )}` guard.)
    const tail = code.slice(code.lastIndexOf('<g', sepIdx), svgClose);
    expect(tail, 'the separator group must run to the end of the svg').toMatch(
      /^<g data-pane-separators="1m">[\s\S]*\}\)\}\s*<\/g>\s*\)\}\s*$/
    );
  });

  it('keeps the pointer-capture handlers that make the separator draggable at all', () => {
    const source = chartSource();
    // Stable keying only pays off if capture is still taken, still moved on, and still released.
    expect(source).toContain('setPointerCapture(event.pointerId)');
    expect(source).toContain('onPointerDown={(event) => onSeparatorPointerDown(event, target)}');
    expect(source).toContain('onPointerMove={onSeparatorPointerMove}');
    expect(source).toContain('onPointerUp={endSeparatorDrag}');
    expect(source).toContain('onLostPointerCapture={endSeparatorDrag}');
    // The drag is measured from the pointerdown position, not accumulated per event, so a lost
    // frame cannot leave the pane stranded part-way to where the pointer actually is.
    expect(source).toContain('const deltaY = event.clientY - drag.startY;');
  });

  it('keeps the pane-share and ceiling features out of the overlay builder itself', () => {
    // The overlay is a pure data product. If it knew about pixels or pane geometry, the classifier
    // and RVOL would be able to depend on layout, and the audit's separation would be gone.
    const overlay = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../volume1mOverlay.ts'),
      'utf8'
    );
    for (const forbidden of ['volumeDisplayScale', 'PANE_SEPARATOR_HIT_PX', 'volumePaneHeights', 'PaneShares']) {
      expect(overlay, forbidden).not.toContain(forbidden);
    }
  });

  it('does not let the display ceiling change a classification or an RVOL', () => {
    // The end-to-end version of the separation: build the overlay twice, once over a window whose
    // distribution has no outlier and once over one where a single bar is 8,000x the rest, and
    // assert every classification and every RVOL value is identical. Presentation is downstream of
    // these numbers, so this is the proof that they cannot be downstream of presentation.
    //
    // 100 monotonically rising bars, so the top of the distribution is unique and one extreme bar
    // genuinely lands inside the p98 interpolation. With a repeating pattern instead the max is
    // duplicated a dozen times and p98 never reaches it — the check would be vacuously true.
    const base: CandleBar[] = session({ y: 2026, m: 10, d: 2 }, 100, (i) => 1_000 + i * 10);
    const withOutlier: CandleBar[] = base.map((b, i) => (i === 50 ? { ...b, volume: 8_000_000 } : b));

    const plain = buildVolume1mOverlay(base)!;
    const outlier = buildVolume1mOverlay(withOutlier)!;
    const scalePlain = volumeDisplayScale(plain.bars.map((b) => b.actualVolume), VOLUME_DISPLAY_PERCENTILE);
    const scaleOutlier = volumeDisplayScale(outlier.bars.map((b) => b.actualVolume), VOLUME_DISPLAY_PERCENTILE);
    // The ceiling genuinely differs — so this is not a vacuous comparison. It moves UP, because a
    // percentile ceiling is a property of the window's distribution and one enormous bar genuinely
    // is part of it. What must not move is anything downstream of the pixels.
    expect(scaleOutlier.ceiling).not.toBe(scalePlain.ceiling);
    expect(scaleOutlier.ceiling).toBeGreaterThan(scalePlain.ceiling);
    // `clippedCount` is derived from the ceiling and the raw volumes, never estimated, so it is
    // checked against its own definition rather than a hand-typed number that could drift.
    const clipped = (bars: readonly { actualVolume: number }[], ceiling: number) =>
      bars.filter((b) => b.actualVolume > ceiling).map((b) => b.actualVolume);
    expect(clipped(plain.bars, scalePlain.ceiling)).toHaveLength(scalePlain.clippedCount);
    expect(clipped(outlier.bars, scaleOutlier.ceiling)).toHaveLength(scaleOutlier.clippedCount);
    // Two bars: the injected outlier and the largest ordinary one, which the raised ceiling now
    // also covers. Both keep their raw volume in the data regardless — see below.

    const plainByTs = new Map(plain.bars.map((b) => [b.timestamp, b]));
    const outlierTs = withOutlier[50].timestamp;
    // Every bar from the outlier onwards is EXCLUDED, and the reason matters: its own raw volume
    // changed, and it also enters the trailing window of the bars after it. Both of those are the
    // classifier working correctly on raw data — a trailing median is SUPPOSED to be moved by a
    // spike. Comparing there would be asserting that a real feature does not exist.
    let compared = 0;
    for (const b of outlier.bars) {
      if (b.timestamp >= outlierTs) break;
      const other = plainByTs.get(b.timestamp)!;
      compared += 1;
      expect(b.interesting).toBe(other.interesting);
      expect(b.reason).toBe(other.reason);
      expect(b.status).toBe(other.status);
      expect(b.climaxRatio).toBeCloseTo(other.climaxRatio, 12);
      expect(b.churnRatio).toBeCloseTo(other.churnRatio, 12);
      expect(b.medianVolume).toBeCloseTo(other.medianVolume, 12);
      // And the raw number the pixels are derived from is byte-identical too.
      expect(b.actualVolume).toBe(other.actualVolume);
    }
    expect(compared).toBe(50); // so the check cannot be vacuously true

    // The spike's own verdict comes from its OWN raw volume, against a median of ordinary bars.
    // Nothing about it comes from the ceiling: 8,000,000 is what the classifier divided.
    const spike = outlier.bars.find((b) => b.timestamp === outlierTs)!;
    expect(spike.actualVolume).toBe(8_000_000);
    expect(spike.interesting).toBe(true);
    expect(spike.reason).not.toBe('NONE');
    expect(spike.volumeRatio).toBeGreaterThan(confirmationSettings('1m').heavyVolumeRatio);
    expect(spike.medianVolume).toBeGreaterThanOrEqual(confirmationSettings('1m').minBaselineVolume);

    // RVOL is built from raw volumes and knows nothing about the ceiling. It IS allowed to move on
    // and after the outlier bar — its own cumulative volume changed there — so the points strictly
    // BEFORE it are the ones that could betray a leak, and there must be some of them.
    const plainRvol = new Map(plain.rvol.points.map((p) => [p.timestamp, p]));
    let comparedRvol = 0;
    for (const p of outlier.rvol.points) {
      if (p.timestamp >= outlierTs) break;
      const other = plainRvol.get(p.timestamp);
      if (!other) continue;
      comparedRvol += 1;
      expect(p.rvol).toBeCloseTo(other.rvol, 9);
      expect(p.smoothedRvol).toBeCloseTo(other.smoothedRvol, 9);
    }
    expect(comparedRvol).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// 6. THE INTERESTING-VERDICT GATE
// ---------------------------------------------------------------------------

describe('interesting volume — the ratios are always reported, only the verdict is gated', () => {
  const settings = (over: Partial<VolumeConfirmationSettings> = {}): VolumeConfirmationSettings => ({
    ...confirmationSettings('1m'),
    ...over,
  });

  it('names the gate settings and their shipped values', () => {
    const defaults = confirmationSettings('1m');
    expect(defaults.heavyVolumeRatio).toBe(2.5);
    expect(defaults.minBaselineVolume).toBe(1_000);
    // The classification THRESHOLDS are untouched: 2.5 on both ratios, as before this pass.
    expect(defaults.climaxRatio).toBe(2.5);
    expect(defaults.churnRatio).toBe(2.5);
  });

  it('still computes and reports the ratios on a bar it declines to flag', () => {
    // The measured production defect: a 59-share zero-range after-hours minute was flagged CHURN,
    // and the median volume behind a CHURN flag was 167 shares. A ratio of 40 against a baseline of
    // 167 shares is arithmetically true and practically meaningless. So the ratio is kept and the
    // verdict is withheld.
    const bars = session({ y: 2026, m: 10, d: 2 }, 60, () => 60).map((b) => ({
      ...b,
      high: b.close,
      low: b.close,
      open: b.close,
    }));
    const overlay = buildVolume1mOverlay(bars, { confirmation: settings() })!;
    const flagged = overlay.bars.filter((b) => b.state !== 'NONE');
    const thin = overlay.bars.filter((b) => b.status === 'THIN_BASELINE');
    expect(thin.length).toBeGreaterThan(0);
    for (const b of thin) {
      expect(b.interesting).toBe(false);
      expect(b.reason).toBe('NONE');
      // Still measurable and still reported.
      expect(Number.isFinite(b.climaxRatio)).toBe(true);
      expect(Number.isFinite(b.churnRatio)).toBe(true);
      expect(b.medianVolume).toBeGreaterThan(0);
      expect(b.medianVolume).toBeLessThan(settings().minBaselineVolume);
    }
    expect(flagged.length).toBe(0);
  });

  it('flags a genuinely heavy bar on a thick baseline, with the reason attached', () => {
    // 2,000,000 shares against a 10,000-share trailing median: 200x. This must be flagged.
    const volumes = Array.from({ length: 60 }, (_, i) => (i === 55 ? 2_000_000 : 10_000));
    const bars = session({ y: 2026, m: 10, d: 2 }, volumes.length, (i) => volumes[i]);
    const overlay = buildVolume1mOverlay(bars, { confirmation: settings() })!;
    const spike = overlay.bars[55];
    expect(spike.interesting).toBe(true);
    expect(spike.state).toBe('CONFIRMED_INTERESTING');
    expect(spike.reason).not.toBe('NONE');
    expect(spike.reasonLabel.length).toBeGreaterThan(0);
    expect(spike.volumeRatio).toBeGreaterThan(settings().heavyVolumeRatio);
    expect(spike.medianVolume).toBeGreaterThanOrEqual(settings().minBaselineVolume);
    // Direction-free wording: "unusual", never bullish or bearish.
    expect(spike.reasonLabel).not.toMatch(/bull|bear|buy|sell|support|resistance|long|short/i);
  });

  it('uses exactly two visual states, and the verdict is the only thing that selects one', () => {
    const volumes = Array.from({ length: 60 }, (_, i) => (i === 55 ? 2_000_000 : 10_000));
    const bars = session({ y: 2026, m: 10, d: 2 }, volumes.length, (i) => volumes[i]);
    const overlay = buildVolume1mOverlay(bars, { confirmation: settings() })!;
    const states = new Set(overlay.bars.map((b) => (b.interesting ? 'INTERESTING' : 'NORMAL')));
    expect(states.size).toBeLessThanOrEqual(2);
    expect(states.has('INTERESTING')).toBe(true);

    // THE SAME RAW VOLUME GETS THE SAME HEIGHT WHATEVER THE VERDICT. At the data level this is
    // provable by the absence of any pixel quantity in the overlay at all: it carries volume, and
    // the render is the only place pixels exist, so the highlight cannot have reached the geometry.
    for (const b of overlay.bars) {
      for (const [name, value] of Object.entries(b)) {
        expect(name, `overlay bar carries a pixel quantity: ${name}`).not.toMatch(/px|height|width|top|clip|scale|percentile|ceiling/i);
        expect(value === null || typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean').toBe(true);
      }
    }
    // And the same bar twice, once flagged and once not, produces the same height from the raw
    // volume alone — because the height function is not given the verdict at all.
    const raw = 2_000_000;
    expect(volumeBarHeightPx(raw, 2_500_000, 86, VOLUME_MIN_VISIBLE_PX)).toBeCloseTo(86 * (raw / 2_500_000), 9);
  });
});

// ---------------------------------------------------------------------------
// helpers used above
// ---------------------------------------------------------------------------

/** The ET trading-day key of a timestamp, matching `rvol.ts`'s own grouping key. */
function etDayKey(timestamp: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
