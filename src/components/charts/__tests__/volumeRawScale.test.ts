/**
 * RAW VOLUME: the histogram must show real volume, on one shared scale, readably.
 *
 * WHY THIS FILE IS SEPARATE FROM THE INDICATOR TESTS
 *
 * `volumeIndicators.test.ts` proves the Interesting-Volume classifier is right.
 * `volumeProjectionLive.test.ts` proves the live/projection contract is honest.
 *
 * Neither says anything about the thing that was actually broken. The complaint was that volume
 * was a hairline fringe at the bottom of the chart and individual bars could not be compared —
 * a failure of LAYOUT and of SCALE, upstream of any colouring. So this file pins the two
 * properties that make a volume pane usable:
 *
 *   1. THE PANE IS BIG ENOUGH TO READ, at any pane height. Proportional sizing with a floor and
 *      a ceiling, because a fixed pixel count is unreadable at both extremes.
 *   2. BARS SHARE ONE SCALE AND ARE PROPORTIONAL. 100k / 200k / 500k / 1M must come out
 *      monotonic and proportional on the SAME scale — that is the numeric proof the change was
 *      asked for, and it is asserted here rather than eyeballed.
 *
 * The "colour only" rule is pinned too, because that is the property most likely to leak into
 * geometry during a future edit: an Interesting bar must be exactly as tall as the same volume
 * would be without the highlight.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AXIS_H,
  CHART_TOP,
  LEFT_PAD,
  LEGACY_VOLUME_HEIGHT,
  MIN_PRICE_SHARE,
  PANE_GAP,
  paneBudget,
  RVOL_PANE_HARD_MIN,
  RVOL_PANE_MAX,
  RVOL_PANE_MIN,
  RVOL_PANE_SHARE,
  RVOL_REFERENCE_MARGIN,
  VOLUME_PANE_HARD_MIN,
  VOLUME_PANE_MAX,
  VOLUME_PANE_MIN,
  VOLUME_PANE_SHARE,
  VOLUME_MIN_VISIBLE_PX,
  rvolPaneDomain,
  stackedPanes,
  volumeBarHeightPx,
  volumePaneHeights,
} from '../chartMath';

// ---------------------------------------------------------------------------
// The four volumes the requirements name, verbatim.
// ---------------------------------------------------------------------------

const LADDER = [100_000, 200_000, 500_000, 1_000_000];

describe('volumeBarHeightPx — one shared scale, proportional heights', () => {
  const STRIP = 120;

  it('renders the four named volumes monotonically on ONE scale', () => {
    const scaleMax = 1_000_000;
    const heights = LADDER.map((volume) => volumeBarHeightPx(volume, scaleMax, STRIP));
    for (let i = 1; i < heights.length; i += 1) {
      expect(heights[i]).toBeGreaterThan(heights[i - 1]);
    }
    // Monotonic AND proportional: 2x the volume is 2x the height, to floating-point tolerance.
    expect(heights[1] / heights[0]).toBeCloseTo(2, 9);
    expect(heights[2] / heights[0]).toBeCloseTo(5, 9);
    expect(heights[3] / heights[0]).toBeCloseTo(10, 9);
    // The heaviest visible bar fills the strip; nothing overflows it.
    expect(heights[3]).toBeCloseTo(STRIP, 9);
    for (const height of heights) {
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThanOrEqual(STRIP + 1e-9);
    }
  });

  it('gives the exact expected pixel heights for 100k / 200k / 500k / 1M', () => {
    // Hand-computed, so a change to the scale maths cannot quietly redefine "proportional".
    expect(volumeBarHeightPx(100_000, 1_000_000, STRIP)).toBeCloseTo(12, 9);
    expect(volumeBarHeightPx(200_000, 1_000_000, STRIP)).toBeCloseTo(24, 9);
    expect(volumeBarHeightPx(500_000, 1_000_000, STRIP)).toBeCloseTo(60, 9);
    expect(volumeBarHeightPx(1_000_000, 1_000_000, STRIP)).toBeCloseTo(120, 9);
  });

  it('does NOT normalise each bar against itself', () => {
    // The failure this rules out: computing a bar's height from its own value and its own
    // neighbours, so every bar ends up full height and the histogram becomes a solid block.
    const volumes = [1_000, 50_000, 2_000_000];
    const heights = volumes.map((v) => volumeBarHeightPx(v, 2_000_000, STRIP));
    expect(new Set(heights.map((h) => h.toFixed(6))).size).toBe(3);
    expect(heights[0]).toBeLessThan(heights[1]);
    expect(heights[1]).toBeLessThan(heights[2]);
  });

  it('keeps relative meaning when an outlier enters the visible window', () => {
    // A single huge bar must tower over ordinary ones, and must not flatten them to nothing.
    const withOutlier = volumeBarHeightPx(100_000, 9_000_000, STRIP);
    const withoutOutlier = volumeBarHeightPx(100_000, 1_000_000, STRIP);
    expect(withOutlier).toBeGreaterThan(0);
    // Still the same share of the scale — 1/90 of the strip, honestly.
    expect(withOutlier / withoutOutlier).toBeCloseTo(1 / 9, 9);
  });

  it('renders zero and negative volume as an empty bar rather than NaN or a spike', () => {
    expect(volumeBarHeightPx(0, 1_000_000, STRIP)).toBe(0);
    expect(volumeBarHeightPx(-5, 1_000_000, STRIP)).toBe(0);
    expect(volumeBarHeightPx(Number.NaN, 1_000_000, STRIP)).toBe(0);
  });

  it('fills the strip rather than collapsing when the scale is not yet known', () => {
    // A zero scale would otherwise make every bar invisible and report "all quiet" for a bar
    // that is merely the first one measured.
    expect(volumeBarHeightPx(1_000, 0, STRIP)).toBe(STRIP);
    expect(volumeBarHeightPx(0, 0, STRIP)).toBe(0);
  });

  it('is a function of volume alone — the same volume always gets the same height', () => {
    for (const volume of [100_000, 200_000, 500_000, 1_000_000]) {
      expect(volumeBarHeightPx(volume, 1_000_000, STRIP)).toBe(volumeBarHeightPx(volume, 1_000_000, STRIP));
    }
  });
});

describe('volumePaneHeights — a pane that can be read', () => {
  it('gives volume about 14% of the pane at ordinary sizes', () => {
    // The pane-structure pass raised volume from a fixed 18px to a pane. The compactness pass then
    // measured the real app at its normal workspace size (a 618px stack) and cut it back: 20% spent
    // 124px on a histogram whose ordinary bars were 1px tall, so most of the pane was empty.
    // 14% keeps the pane genuinely compact and leaves the price plot clearly dominant. It is a
    // DEFAULT, not a law — the user drags it and the choice persists.
    for (const total of [300, 400, 600, 800]) {
      const { volume } = volumePaneHeights(total, true);
      // Against the budget, not the raw height: 0.14 of the space there is to divide up.
      const share = volume / paneBudget(total);
      expect(share).toBeGreaterThanOrEqual(0.13);
      expect(share).toBeLessThanOrEqual(0.15);
    }
  });

  it('matches the declared target shares at ordinary sizes', () => {
    // Pins the constants themselves, so changing a target has to be a deliberate edit here.
    // The share is a fraction of the DRAWABLE BUDGET (height less CHART_TOP, AXIS_H and the 4px
    // gap), not of the raw height — otherwise the chrome silently eats into the declared split.
    expect(VOLUME_PANE_SHARE).toBe(0.14);
    expect(RVOL_PANE_SHARE).toBe(0.1);
    expect(volumePaneHeights(600, true).volume).toBe(Math.round(577 * VOLUME_PANE_SHARE));
    expect(volumePaneHeights(600, true).rvol).toBe(Math.round(577 * RVOL_PANE_SHARE));
    expect(paneBudget(600)).toBe(577);
  });

  it('gives RVOL about 10% of the pane at ordinary sizes', () => {
    for (const total of [300, 400, 600, 800] ) {
      const { rvol } = volumePaneHeights(total, true);
      const share = rvol / paneBudget(total);
      expect(share).toBeGreaterThanOrEqual(0.09);
      expect(share).toBeLessThanOrEqual(0.11);
    }
  });

  it('keeps volume readable in a SHORT pane instead of collapsing it', () => {
    // 180px is a cramped dockview pane. At the old fixed 18px, volume was 10% of the pane and
    // unreadable; at 15% minimum it is a real strip.
    const { volume, rvol, plot } = volumePaneHeights(180, true);
    expect(volume).toBeGreaterThanOrEqual(VOLUME_PANE_MIN);
    expect(rvol).toBeGreaterThanOrEqual(RVOL_PANE_MIN);
    expect(plot).toBeGreaterThan(0);
  });

  it('does not hand the indicators a second chart in a very TALL pane', () => {
    // The ceiling is the other half of the fix: proportional sizing without a ceiling turns a
    // maximized 2000px pane into a 360px volume strip.
    const { volume, rvol } = volumePaneHeights(2400, true);
    expect(volume).toBeLessThanOrEqual(VOLUME_PANE_MAX);
    expect(rvol).toBeLessThanOrEqual(RVOL_PANE_MAX);
    expect(volume).toBeLessThan(2400 * 0.12);
  });

  it('always leaves the price plot a real share of the pane at ordinary sizes', () => {
    // 300px is where the floors stop biting, so this is the band where the proportions actually
    // rule. With volume at 14% and RVOL at 10%, the indicators take roughly a quarter and price
    // keeps the dominant majority — which is the whole point of the compactness pass.
    for (const total of [300, 500, 900, 1500, 2400]) {
      const { plot, volume, rvol } = volumePaneHeights(total, true);
      expect(plot).toBeGreaterThan(0);
      expect((volume + rvol) / total).toBeLessThanOrEqual(0.3);
      expect(plot / total).toBeGreaterThan(0.62);
    }
  });

  it('keeps both panes at their full size once the pane is big enough', () => {
    // Above ~180px there is room for the floors AND the price guarantee, so nothing scales and
    // the panes get exactly what they asked for.
    for (const total of [180, 220, 250, 300, 500, 900, 1500, 2400]) {
      const { plot, volume, rvol } = volumePaneHeights(total, true);
      expect(volume).toBeGreaterThanOrEqual(VOLUME_PANE_MIN);
      expect(rvol).toBeGreaterThanOrEqual(RVOL_PANE_MIN);
      // Price still keeps its guaranteed share of everything that is not chrome.
      const budget = total - CHART_TOP - AXIS_H - 4;
      expect(plot / budget).toBeGreaterThanOrEqual(MIN_PRICE_SHARE - 0.01);
    }
  });

  it('scales BOTH indicator panes down together in a cramped pane, never past their hard minimum', () => {
    // In a cramped pane the two floors and the price guarantee cannot all hold. The panes give way
    // — together and in proportion, because they are the same kind of object — and price keeps its
    // guaranteed share of the drawable budget.
    for (const total of [90, 110, 130, 150]) {
      const { plot, volume, rvol } = volumePaneHeights(total, true);
      const budget = total - CHART_TOP - AXIS_H - 4;
      expect(volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
      expect(plot).toBeGreaterThan(0);
      if (budget > 0) expect(plot / budget).toBeGreaterThanOrEqual(MIN_PRICE_SHARE - 0.02);
    }
  });

  it('keeps both panes at or above their readability floor at EVERY ordinary size', () => {
    // The cramped-pane path above is the only place the floors are allowed to be traded away, and
    // it is reached well below 300px. Above that the panes are exactly what they asked for.
    for (const total of [300, 500, 900, 1500, 2400]) {
      const { volume, rvol } = volumePaneHeights(total, true);
      expect(volume).toBeGreaterThanOrEqual(VOLUME_PANE_MIN);
      expect(rvol).toBeGreaterThanOrEqual(RVOL_PANE_MIN);
    }
  });

  it('keeps the volume pane larger than the RVOL pane, in proportion, however cramped it gets', () => {
    // They shrink in proportion, so the ratio between them survives the squeeze. If one pane
    // shrank alone, the stack would end up looking like two unrelated strips.
    //
    // The band is the DEFAULT ratio (0.14 / 0.10 = 1.4), deliberately narrower than the old
    // 0.20 / 0.12 = 1.67. A histogram needs more room than a single line — it has a baseline to
    // grow out of — but spending nearly twice the height on a pane that is mostly empty above the
    // bars is the specific thing this pass removed.
    //
    // The lower bound is loose on purpose. Down at the readability minimums both heights are small
    // integers, so the realised ratio wanders with the rounding: 39/28 = 1.393 at 300px, against an
    // exact 1.4 from the shares. What must hold is that neither pane overtakes the other and that
    // the band stays in the same neighbourhood — which is checked at BOTH ends.
    for (const total of [100, 150, 300, 600, 1000]) {
      const { volume, rvol } = volumePaneHeights(total, true);
      expect(volume / rvol).toBeGreaterThanOrEqual(1.2);
      expect(volume / rvol).toBeLessThanOrEqual(1.6);
    }
    // Where no clamp and no large-rounding is in play, the realised ratio IS the declared ratio.
    // The band stops at 900px: above it `RVOL_PANE_MAX` (96px) starts capping the RVOL pane and
    // the declared ratio is deliberately abandoned in favour of that ceiling — asserted separately.
    for (const total of [600, 700, 800, 900]) {
      const { volume, rvol } = volumePaneHeights(total, true);
      expect(volume / rvol).toBeCloseTo(VOLUME_PANE_SHARE / RVOL_PANE_SHARE, 1);
    }
  });

  it('is monotonically non-decreasing in pane height inside the proportional band', () => {
    let previous = 0;
    for (let total = 220; total <= 830; total += 20) {
      const { volume } = volumePaneHeights(total, true);
      expect(volume).toBeGreaterThanOrEqual(previous);
      previous = volume;
    }
  });

  it('survives nonsense heights without producing a negative plot', () => {
    for (const total of [0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { plot, volume, rvol } = volumePaneHeights(total, true);
      expect(plot).toBeGreaterThanOrEqual(1);
      expect(volume).toBeGreaterThanOrEqual(0);
      expect(rvol).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(plot)).toBe(true);
    }
  });

  it('keeps the axis and the price plot from ever overlapping the strips', () => {
    // The layout must add up: top inset + plot + strips + axis cannot exceed the pane.
    for (const total of [200, 420, 900, 1800]) {
      const { plot, reserved } = volumePaneHeights(total, true);
      expect(CHART_TOP + plot + reserved + AXIS_H).toBeLessThanOrEqual(total);
    }
  });
});

describe('daily and 10-minute are untouched', () => {
  it('keeps the legacy fixed 18px volume strip and no RVOL strip', () => {
    for (const total of [300, 600, 900, 1500, 2400]) {
      const layout = volumePaneHeights(total, false);
      expect(layout.volume).toBe(LEGACY_VOLUME_HEIGHT);
      expect(layout.rvol).toBe(0);
      // Byte-for-byte the same plot height as before this change.
      expect(layout.plot).toBe(Math.max(1, total - CHART_TOP - LEGACY_VOLUME_HEIGHT - AXIS_H - 4));
    }
  });

  it('does not let the 1m sizing leak into the unchanged panes', () => {
    expect(volumePaneHeights(600, false).volume).not.toBe(volumePaneHeights(600, true).volume);
  });
});

describe('Interesting Volume is colour only', () => {
  const source = readModuleCode('../CandleChart.tsx');

  it('derives bar height from actualVolume and scaleMax, never from the verdict', () => {
    // The height expression must be exactly the pure function. If a verdict ever entered it,
    // a highlight could make a bar look heavier than it traded.
    expect(source).toMatch(
      /const actualH = volumeBarHeightPx\(overlayBar\.actualVolume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX\);/
    );
  });

  it('uses the real volume for the solid bar and the projection only for the extension', () => {
    expect(source).toMatch(
      /const projectedH = volumeBarHeightPx\(overlayBar\.projectedVolume \?\? 0, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX\);/
    );
    // The extension is drawn only when it is genuinely taller than the solid bar, and its
    // height is the DIFFERENCE — so it can never shorten or overwrite the real part.
    expect(source).toMatch(/projectedH > actualH/);
    expect(source).toMatch(/height=\{projectedH - actualH\}/);
  });

  it('chooses fill from the verdict and geometry from the volume', () => {
    // Same rect: one attribute set from the state, one from the volume.
    expect(source).toMatch(/height=\{actualH\}\s*\n\s*fill=\{interesting \? VOLUME_FILL_INTERESTING : VOLUME_FILL_NORMAL\}/);
  });

  it('never references the projection when drawing a closed bar', () => {
    // `projectedVolume` is null for every completed bar, so the extension branch cannot fire
    // for one; the test asserts the guard is a strict comparison rather than a truthiness
    // check, which is what makes that guarantee structural.
    expect(source).not.toMatch(/overlayBar\.projectedVolume &&/);
  });
});

describe('the visible-window scale is the scale', () => {
  const source = readModuleCode('../CandleChart.tsx');

  it('takes scaleMax from the bars being drawn, not from a series-wide constant', () => {
    // `stats.maxVolume` is computed over `config.window`, which is the VISIBLE window. A
    // series-wide maximum would make every visible bar a fraction of its true share whenever a
    // heavier bar sits off-screen.
    const statsBlock = source.slice(source.indexOf('const stats = useMemo'), source.indexOf('const scale = useMemo'));
    expect(statsBlock).toMatch(/for \(const b of config\.window\)/);
    expect(statsBlock).toMatch(/if \(b\.volume > maxVolume\) maxVolume = b\.volume;/);
  });

  it('uses the same scale for the legacy plot and the indicator branch', () => {
    // One scale per BRANCH, one place each. Two independent maxima inside a branch would let the
    // price plot and that branch's histogram disagree about what "heaviest" means.
    //
    // The legacy (daily / 10-minute) strip keeps `stats.maxVolume` — the strict visible-window
    // maximum — because those panes are required to stay exactly as they were.
    //
    // The 1-minute branch uses the ROBUST display ceiling instead, computed by `volumeDisplayScale`
    // from the same visible bars' actual volumes. That is the whole point of the ceiling: the
    // production window held 2,433,585 shares against a median of 2,307, and the strict maximum
    // put the median bar at 0.12px while 61% of all bars sat on the 1px floor.
    const plotBlock = source.slice(source.indexOf('const points = useMemo'), source.indexOf('const indicatorVwapSegments'));
    const indicatorBlock = source.slice(
      source.indexOf('data-volume-mode'),
      source.indexOf("fill={c.up ? 'rgba(0,200,83,0.4)'")
    );
    expect(plotBlock).toMatch(/const maxVol = stats\?\.maxVolume \?\? 0;/);
    expect(indicatorBlock).toMatch(/const maxVol = volumeScale\?\.ceiling \?\? 0;/);
    // The 1-minute branch must NOT be reading the strict maximum any more.
    expect(indicatorBlock).not.toMatch(/stats\?\.maxVolume/);
    // No other maximum is computed anywhere in the render.
    expect(source).not.toMatch(/maxVol\s*=\s*Math\.max/);
    expect(source).not.toMatch(/scaleMax\s*=\s*Math\.max/);
  });

  it('derives the 1-minute ceiling from the visible bars and never from the retained series', () => {
    const ceilingBlock = source.slice(
      source.indexOf('const volumeScale = useMemo'),
      source.indexOf('const volumeRenderPlan = useMemo')
    );
    expect(ceilingBlock).toMatch(/for \(const b of config\.window\)/);
    expect(ceilingBlock).toMatch(/values\.push\(overlayBar\.actualVolume\)/);
    expect(ceilingBlock).toMatch(/volumeDisplayScale\(values, VOLUME_DISPLAY_PERCENTILE\)/);
    // Not the series-wide maximum, not the overlay's maximum, not the strict window maximum.
    expect(ceilingBlock).not.toMatch(/volumeOverlay\.maxVolume/);
    expect(ceilingBlock).not.toMatch(/stats/);
    // And never the projection: the ceiling describes real traded volume.
    expect(ceilingBlock).not.toMatch(/projectedVolume/);
  });

  it('never lets a SERIES-WIDE maximum set the scale', () => {
    // THE BUG THIS PASS FOUND. `volumeOverlay.maxVolume` is the maximum across the whole retained
    // series, including sessions scrolled off to the left. Using it inflated the scale by the
    // heaviest off-screen auction bar, so every VISIBLE bar was compressed. Caught in the
    // production log: scaleMax 8,418,803 while the heaviest visible bar was 2,433,585.
    expect(source).not.toMatch(/maxVolume = volumeOverlay\.maxVolume/);
    expect(source).not.toMatch(/volumeOverlay\.maxVolume > maxVolume/);
  });

  it('raises the scale only for PROJECTED bars that are actually on screen', () => {
    // A projection still must not be clipped by the scale, so a forming bar can grow past the
    // tallest visible bar without the strip shrinking it.
    const statsBlock = source.slice(source.indexOf('const stats = useMemo'), source.indexOf('const scale = useMemo'));
    expect(statsBlock).toMatch(/volumeBarByTs\.get\(b\.timestamp\)\?\.projectedVolume/);
  });
});

describe('a bar with real volume is never rendered as invisible', () => {
  it('keeps the exact proportional read when no floor is requested', () => {
    // The proportionality tests above pass minVisible = 0 and must stay exact, because that is
    // the number the data proof rests on.
    expect(volumeBarHeightPx(2_327, 8_418_803, 150, 0)).toBeLessThan(0.05);
  });

  it('applies the floor only above zero real volume', () => {
    const floor = VOLUME_MIN_VISIBLE_PX;
    // Real but tiny volume: held at the floor so the minute is visibly non-empty.
    expect(volumeBarHeightPx(2_327, 8_418_803, 150, floor)).toBe(floor);
    expect(volumeBarHeightPx(1, 8_418_803, 150, floor)).toBe(floor);
    // Genuinely no volume: still 0px. The floor never invents a bar.
    expect(volumeBarHeightPx(0, 8_418_803, 150, floor)).toBe(0);
    // Anything already above the floor is untouched by it.
    expect(volumeBarHeightPx(8_418_803, 8_418_803, 150, floor)).toBeCloseTo(150, 9);
    expect(volumeBarHeightPx(4_209_401, 8_418_803, 150, floor)).toBeCloseTo(75, 4);
  });

  it('never lets the floor push a bar past the strip it lives in', () => {
    // A 0-height strip must stay 0, or the floor would draw bars outside the pane.
    expect(volumeBarHeightPx(5_000, 8_418_803, 0, VOLUME_MIN_VISIBLE_PX)).toBe(0);
    expect(volumeBarHeightPx(5_000, 8_418_803, 0.5, VOLUME_MIN_VISIBLE_PX)).toBeLessThanOrEqual(0.5);
  });

  it('is used by the live render but not by the proportionality proof', () => {
    const source = readModuleCode('../CandleChart.tsx');
    // Both render paths pass the floor...
    expect(source).toMatch(/volumeBarHeightPx\(bar\.volume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX\)/);
    expect(source).toMatch(
      /volumeBarHeightPx\(overlayBar\.actualVolume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX\)/
    );
  });
});

describe('the measured production dynamic range is a data fact, not a bug', () => {
  /**
   * These constants are the numbers the production 1-minute chart actually produced for SPY.
   * They are recorded here so the floor above can never be "fixed" by someone who assumes the
   * range is small, and so the next person to see a quiet-looking volume pane knows why.
   */
  const PRODUCTION_AUCTION = 8_418_803;
  const PRODUCTION_HEAVY_VISIBLE = 2_433_585;
  const PRODUCTION_ORDINARY = 2_327;
  const PRODUCTION_LIGHTEST = 1;

  it('spans four orders of magnitude inside a single viewport', () => {
    expect(PRODUCTION_AUCTION / PRODUCTION_ORDINARY).toBeGreaterThan(1000);
    expect(PRODUCTION_ORDINARY / PRODUCTION_LIGHTEST).toBeCloseTo(2327, 0);
    // The heaviest VISIBLE bar is well below the series maximum, which is what proved the
    // scale was being set from off-screen data rather than from the viewport.
    expect(PRODUCTION_HEAVY_VISIBLE).toBeLessThan(PRODUCTION_AUCTION);
    expect(PRODUCTION_HEAVY_VISIBLE / PRODUCTION_ORDINARY).toBeGreaterThan(500);
  });

  it('would render ordinary bars at effectively zero pixels without the floor', () => {
    const strip = 150;
    const ordinaryPx = volumeBarHeightPx(PRODUCTION_ORDINARY, PRODUCTION_AUCTION, strip, 0);
    expect(ordinaryPx).toBeLessThan(0.05);
    expect(volumeBarHeightPx(PRODUCTION_ORDINARY, PRODUCTION_AUCTION, strip, VOLUME_MIN_VISIBLE_PX)).toBeGreaterThan(0);
  });

  it('still makes the auction bar tower, floor and all', () => {
    const strip = 150;
    expect(volumeBarHeightPx(PRODUCTION_AUCTION, PRODUCTION_AUCTION, strip, VOLUME_MIN_VISIBLE_PX)).toBeCloseTo(
      strip,
      9
    );
    // The tower is ~150x the ordinary bar's rendered height, which is the qualitative property
    // "a high-volume candle visibly towers over ordinary candles".
    const ratio =
      volumeBarHeightPx(PRODUCTION_AUCTION, PRODUCTION_AUCTION, strip, VOLUME_MIN_VISIBLE_PX) /
      volumeBarHeightPx(PRODUCTION_ORDINARY, PRODUCTION_AUCTION, strip, VOLUME_MIN_VISIBLE_PX);
    expect(ratio).toBeGreaterThan(100);
  });
});

describe('the render diagnostic exists so the claim is auditable', () => {
  const source = readModuleCode('../CandleChart.tsx');

  it('logs raw volume -> pixel height pairs for the visible window', () => {
    expect(source).toMatch(/boundary-9\.volume_scale/);
    // It logs the RAW volume of a sampled bar beside the PROPORTIONAL height that raw volume
    // produced, so the two can be checked against each other by eye without instrumenting
    // anything. `ceiling` is the p98 display ceiling — the number the pixels were divided by.
    expect(source).toMatch(/volumeBarHeightPx\(b\.volume, ceiling, volumeStripH\)/);
  });

  it('reports which bars the ceiling hid, rather than letting a capped bar read as heaviest', () => {
    // The diagnostic carries the sample's own height AND whether it was capped, plus a count of
    // capped bars in the window. Without the marker a capped bar is indistinguishable from one
    // that merely fills the pane, which is precisely the dishonesty a ceiling introduces.
    expect(source).toMatch(/volumeExceedsCeiling\(b\.volume, ceiling\) \? ',CAPPED' : ''/);
    expect(source).toMatch(/capped=\$\{volumeScale\.clippedCount\}/);
    expect(source).toMatch(/clipped=\$\{plan\?\.clipped \?\? 0\}/);
  });

  it('is bounded, so a live chart cannot spam the log every render', () => {
    expect(source).toMatch(/if \(key === volumeDiagnosticRef\.current\) return;/);
  });
});

// ---------------------------------------------------------------------------
// The pane STRUCTURE pass.
//
// The complaint these tests exist for was never "the numbers are wrong" — every earlier pass had
// the numbers right. It was that price, volume and RVOL still read as slices of one continuous
// chart, because nothing said they were separate things. A dotted 1.0 hairline was being asked
// to do a structural job, and a hairline cannot carry structure.
//
// So these tests assert the STRUCTURE, in numbers: three rectangles, three boundaries, three
// non-overlapping vertical extents, and a set of indicators that never crosses one.
// ---------------------------------------------------------------------------

const PANE_HEIGHTS = [90, 110, 150, 180, 300, 400, 600, 800, 1000, 1500, 2400];

describe('stackedPanes — three regions, not three slices', () => {
  it('gives the 1-minute chart three panes with distinct, non-overlapping vertical extents', () => {
    for (const h of PANE_HEIGHTS) {
      const p = stackedPanes(h, 600, true);
      expect(p.rvol).not.toBeNull();
      const rects = [p.price, p.volume, p.rvol!];
      // Each pane is a real rectangle with its own extent.
      for (const r of rects) {
        expect(r.width).toBe(600);
        expect(r.x).toBe(LEFT_PAD);
        expect(r.height).toBeGreaterThan(0);
      }
      // Strictly increasing tops: price, then volume, then RVOL, with no overlap and no gap
      // larger than the separator gutter itself.
      expect(p.price.y).toBeLessThan(p.volume.y);
      expect(p.volume.y).toBeLessThan(p.rvol!.y);
      for (let i = 1; i < rects.length; i += 1) {
        const previous = rects[i - 1];
        const current = rects[i];
        expect(previous.y + previous.height).toBeLessThanOrEqual(current.y);
        expect(current.y - (previous.y + previous.height)).toBeLessThanOrEqual(PANE_GAP);
      }
    }
  });

  it('never lets an indicator pane reach above the price pane or below the axis', () => {
    for (const h of PANE_HEIGHTS) {
      const p = stackedPanes(h, 600, true);
      // The volume pane starts BELOW price. This is the assertion that kills the old layout,
      // where the histogram was a strip inside the same continuous column of pixels.
      expect(p.volume.y).toBeGreaterThanOrEqual(p.price.y + p.price.height);
      expect(p.rvol!.y).toBeGreaterThanOrEqual(p.volume.y + p.volume.height);
      // And nothing runs past the time axis.
      expect(p.rvol!.y + p.rvol!.height).toBeLessThanOrEqual(p.axisY);
    }
  });

  it('puts the separators exactly on the boundary between panes', () => {
    // A separator must BE the edge, not sit near it. If it drifted even one pixel from the pane
    // top, the reader would see a line with content visible between it and the pane it names.
    for (const h of PANE_HEIGHTS) {
      const p = stackedPanes(h, 600, true);
      expect(p.separators).toHaveLength(2);
      expect(p.separators[0]).toBe(p.volume.y);
      expect(p.separators[1]).toBe(p.rvol!.y);
    }
  });

  it('gives one separator per boundary — never a box, never a border', () => {
    // Three panes have two internal boundaries. A third line would mean the top or the bottom
    // was being framed, which is the "giant borders and boxes" failure.
    for (const h of PANE_HEIGHTS) {
      expect(stackedPanes(h, 600, true).separators).toHaveLength(2);
    }
  });

  it('lands the axis where it landed before the panes existed', () => {
    // The whole point of building real panes had better not be to steal the time axis its space.
    for (const h of PANE_HEIGHTS) {
      const { plot, reserved } = volumePaneHeights(h, true);
      const p = stackedPanes(h, 600, true);
      expect(p.axisY).toBe(CHART_TOP + plot + reserved + 3);
      expect(p.axisY).toBeLessThanOrEqual(h);
    }
  });

  it('holds the declared pane shares at an ordinary size', () => {
    const h = 600;
    const p = stackedPanes(h, 600, true);
    // Shares are fractions of the drawable budget (600 less the named chrome = 577), so that a
    // dragged split cannot be quietly eaten by the axis.
    expect(p.volume.height / paneBudget(h)).toBeCloseTo(VOLUME_PANE_SHARE, 2);
    expect(p.rvol!.height / paneBudget(h)).toBeCloseTo(RVOL_PANE_SHARE, 2);
    // Price keeps the dominant majority: the indicators exist to serve the chart, not to replace it.
    expect(p.price.height).toBeGreaterThan(p.volume.height + p.rvol!.height);
    // And the price plot is genuinely dominant in the compactness terms this pass set out:
    // three quarters of the stack, against a quarter for the two panes together.
    expect(p.price.height / h).toBeGreaterThan(0.7);
  });

  it('survives degenerate inputs without producing a negative or NaN pane', () => {
    for (const h of [0, -50, NaN, 1]) {
      const p = stackedPanes(h, 600, true);
      for (const r of [p.price, p.volume, p.rvol!]) {
        expect(Number.isFinite(r.y)).toBe(true);
        expect(Number.isFinite(r.height)).toBe(true);
        expect(r.height).toBeGreaterThanOrEqual(0);
      }
      expect(p.rvol!.y).toBeGreaterThanOrEqual(p.volume.y + p.volume.height);
    }
  });

  it('treats a zero or negative width as an unmeasured width rather than as negative geometry', () => {
    for (const w of [0, -10, NaN]) {
      const p = stackedPanes(600, w, true);
      expect(p.price.width).toBe(0);
      expect(p.volume.width).toBe(0);
      expect(p.rvol!.width).toBe(0);
    }
  });
});

describe('stackedPanes — daily and 10m are untouched', () => {
  it('keeps the legacy fixed 18px strip, the legacy gap, no RVOL pane and no separators', () => {
    for (const h of PANE_HEIGHTS) {
      const p = stackedPanes(h, 600, false);
      expect(p.rvol).toBeNull();
      expect(p.separators).toEqual([]);
      expect(p.volume.height).toBe(LEGACY_VOLUME_HEIGHT);
      // The gap above it is the legacy 2px, not the 1px pane gutter: these panes have no
      // structure, so they keep the exact geometry they had before panes existed.
      expect(p.volume.y).toBe(CHART_TOP + p.price.height + 2);
    }
  });

  it('reproduces the pre-pane axis position exactly', () => {
    // Byte-identical daily/10m is a claim about pixels, so it is asserted in pixels.
    for (const h of PANE_HEIGHTS) {
      const { plot, volume } = volumePaneHeights(h, false);
      const p = stackedPanes(h, 600, false);
      expect(p.price.y).toBe(CHART_TOP);
      expect(p.price.height).toBe(plot);
      expect(p.volume.height).toBe(volume);
      expect(p.axisY).toBe(CHART_TOP + plot + 2 + volume + 1);
    }
  });

  it('is decided by the boolean alone, never by the pane height', () => {
    // A tall pane must not opt itself into the new layout: the ONLY thing that turns panes on is
    // the 1-minute indicator gate.
    expect(stackedPanes(2400, 600, false).rvol).toBeNull();
    expect(stackedPanes(90, 600, false).rvol).toBeNull();
    expect(stackedPanes(90, 600, true).rvol).not.toBeNull();
  });
});

describe('rvolPaneDomain — the RVOL pane uses its own full vertical range', () => {
  it('spreads a narrow real band across the whole pane instead of hugging an edge', () => {
    // The failure being replaced: RVOL between 0.95 and 1.08 mapped onto a fixed 0.6..1.5 band
    // rendered as a nearly flat line stuck at the bottom of the strip.
    const { lo, hi } = rvolPaneDomain(1, [0.95, 1.08], 40);
    const top = (hi - 1.08) / (hi - lo);
    const bottom = (hi - 0.95) / (hi - lo);
    // Peak near the top of the pane, trough near the bottom — i.e. the line actually travels.
    expect(top).toBeLessThan(0.1);
    expect(bottom).toBeGreaterThan(0.9);
  });

  it('puts the reference at a readable height and keeps it clear of both pane edges', () => {
    for (const values of [
      [1, 1, 1],
      [0.8, 0.9, 1.4],
      [1.2, 1.3, 1.4],
      [2, 2.4, 2.6],
      [0.05, 0.06, 0.07],
    ]) {
      for (const height of [30, 40, 72, 96]) {
        const { lo, hi } = rvolPaneDomain(1, values, height);
        const fraction = (hi - 1) / (hi - lo);
        expect(fraction).toBeGreaterThanOrEqual(RVOL_REFERENCE_MARGIN - 1e-9);
        expect(fraction).toBeLessThanOrEqual(1 - RVOL_REFERENCE_MARGIN + 1e-9);
      }
    }
  });

  it('keeps 1.0 on screen even when every visible value is far above it', () => {
    // RVOL genuinely at 2.5x normal must not silently push the baseline off the pane, and the
    // reference must not slide up against the top edge where it would read as a separator.
    const { lo, hi } = rvolPaneDomain(1, [2.2, 2.4, 2.6], 40);
    expect(lo).toBeLessThanOrEqual(1);
    expect(hi).toBeGreaterThanOrEqual(1);
    const fraction = (hi - 1) / (hi - lo);
    expect(fraction).toBeGreaterThanOrEqual(RVOL_REFERENCE_MARGIN - 1e-9);
  });

  it('keeps 1.0 on screen even when every visible value is far below it', () => {
    const { lo, hi } = rvolPaneDomain(1, [0.05, 0.07, 0.09], 40);
    expect(lo).toBeLessThanOrEqual(1);
    expect(hi).toBeGreaterThanOrEqual(1);
    const fraction = (hi - 1) / (hi - lo);
    expect(fraction).toBeLessThanOrEqual(1 - RVOL_REFERENCE_MARGIN + 1e-9);
  });

  it('still fits the data — a fitted domain that excluded the extremes would be a lie', () => {
    const values = [0.4, 1.1, 1.9, 2.2];
    const { lo, hi } = rvolPaneDomain(1, values, 40);
    expect(lo).toBeLessThanOrEqual(Math.min(...values));
    expect(hi).toBeGreaterThanOrEqual(Math.max(...values));
  });

  it('gives a flat window a readable band rather than a collapsed one', () => {
    const { lo, hi } = rvolPaneDomain(1, [1, 1, 1, 1], 40);
    expect(hi).toBeGreaterThan(lo);
    expect((hi - 1) / (hi - lo)).toBeCloseTo(0.5, 6);
  });

  it('gives an empty window a readable band rather than NaN', () => {
    for (const empty of [[], [NaN, Infinity, -1, 0]]) {
      const { lo, hi } = rvolPaneDomain(1, empty, 40);
      expect(Number.isFinite(lo)).toBe(true);
      expect(Number.isFinite(hi)).toBe(true);
      expect(hi).toBeGreaterThan(lo);
    }
  });

  it('falls back to a sane reference when the reference itself is unusable', () => {
    for (const reference of [0, NaN, -1, Infinity]) {
      const { lo, hi } = rvolPaneDomain(reference, [1.2, 1.4], 40);
      expect(Number.isFinite(lo)).toBe(true);
      expect(Number.isFinite(hi)).toBe(true);
      expect(lo).toBeLessThanOrEqual(1);
      expect(hi).toBeGreaterThanOrEqual(1);
    }
  });

  it('does not divide by a pane with no height', () => {
    for (const height of [0, -10, NaN]) {
      const { lo, hi } = rvolPaneDomain(1, [1.2, 1.4], height);
      expect(Number.isFinite(lo)).toBe(true);
      expect(Number.isFinite(hi)).toBe(true);
      expect(hi).toBeGreaterThan(lo);
    }
  });

  it('is presentation only — it never touches an RVOL value', () => {
    // Every input value must fall inside the returned window. A domain that reshaped the data to
    // suit the pane would be exactly the kind of change this pass is not allowed to make.
    const values = [0.7, 0.95, 1.0, 1.05, 1.33, 1.9];
    const { lo, hi } = rvolPaneDomain(1, values, 48);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(lo - 1e-9);
      expect(value).toBeLessThanOrEqual(hi + 1e-9);
    }
  });
});

describe('the chart wires three real clips, three real panes, and one shared baseline', () => {
  const source = readModuleCode('../CandleChart.tsx');

  it('clips each pane to ITS OWN rectangle', () => {
    // One clip spanning the whole stack enforces nothing: it would happily let a volume bar
    // reach up into price, or the RVOL line drop through the axis.
    expect(source).toMatch(/const priceClipId = `\$\{clipId\}-price`;/);
    expect(source).toMatch(/const volumeClipId = `\$\{clipId\}-volume`;/);
    expect(source).toMatch(/const rvolClipId = `\$\{clipId\}-rvol`;/);
    expect(source).toMatch(/data-volume-mode="confirm" data-pane="volume"/);
    expect(source).toMatch(/data-pane="rvol"/);
    // The price content is clipped to the price rectangle, not to the stack.
    expect(source).toMatch(/<g clipPath=\{`url\(#\$\{priceClipId\}\)`\}>\s*\{points\.map/);
    expect(source).toMatch(/<g clipPath=\{`url\(#\$\{volumeClipId\}\)`\} data-volume-mode/);
    expect(source).toMatch(/<g\s+clipPath=\{`url\(#\$\{rvolClipId\}\)`\}/);
  });

  it('grows every volume bar upward from the BOTTOM of the volume pane', () => {
    // `volumeBaseline - height` is what makes the origin non-negotiable: height 0 sits on the
    // pane floor, and the tallest possible bar reaches exactly the pane ceiling.
    expect(source).toMatch(/const volumeBaseline = volumePane\.y \+ volumePane\.height;/);
    expect(source).toMatch(/y=\{volumeBaseline - actualH\}/);
    expect(source).toMatch(/y=\{volumeBaseline - projectedH\}/);
    expect(source).not.toMatch(/volTop \+ \(volumeStripH - /);
  });

  it('maps RVOL from the RVOL pane\'s own top, with a 1px inset on both sides', () => {
    expect(source).toMatch(
      /const y = \(value: number\) => rvolPane\.y \+ inset \+ \(\(hi - value\) \/ \(hi - lo\)\) \* usable;/
    );
    expect(source).toMatch(/const inset = 1;/);
    expect(source).toMatch(/const usable = Math\.max\(1, rvolPane\.height - inset \* 2\);/);
  });

  it('fits the RVOL domain to the VISIBLE window, not to the whole overlay', () => {
    expect(source).toMatch(/rvolPaneDomain\(reference, visibleValues, rvolPane\.height\)/);
    expect(source).toMatch(/for \(const bar of config\.window\)/);
  });

  it('draws a structural separator per boundary, and keeps the 1.0 baseline a different thing', () => {
    // A separator says "a different pane starts here". A baseline says "1.0 is here". They must
    // never be confusable, so: separator is solid and its own colour, baseline is dashed and its
    // own colour, and they are defined as separate constants rather than one reused twice.
    expect(source).toMatch(/const PANE_SEPARATOR = 'rgba\(148, 163, 184, 0\.26\)';/);
    expect(source).toMatch(/const RVOL_REFERENCE = 'rgba\(125, 138, 165, 0\.34\)';/);
    expect(source).toMatch(/data-pane-separators="1m"/);
    expect(source).toMatch(/panes\.separators\.map\(\(y, index\) =>/);
    // The separator is solid; the baseline is dashed.
    expect(source).toMatch(/stroke=\{resizingPanes \? PANE_SEPARATOR_ACTIVE : PANE_SEPARATOR\}/);
    expect(source).toMatch(/stroke=\{RVOL_REFERENCE\}\s+strokeWidth="1"\s+strokeDasharray="2 3"/);
  });

  it('gives each pane its own barely-visible rectangular fill, 1m only', () => {
    expect(source).toMatch(/const PANE_FILL = 'rgba\(148, 163, 184, 0\.035\)';/);
    expect(source).toMatch(/data-pane-fills="1m"/);
  });

  it('labels the panes with tiny text, not headers', () => {
    expect(source).toMatch(/data-pane-label="VOL"/);
    expect(source).toMatch(/RVOL \$\{volumeOverlay\.rvol\.currentValue\.toFixed\(1\)\}/);
    // A pane label must not be a title bar: 8px in a pane that is often only 46px tall, and the
    // RVOL readout 8.5px in one that can be 30px. Anything larger starts eating the data.
    expect(source).toMatch(/fontSize="8"\s+fontFamily="var\(--font-mono\)"\s+data-pane-label="VOL"/);
    expect(source).toMatch(/fill=\{RVOL_LINE\}\s+fontSize="8\.5"/);
    // And they live inside their own pane's coordinates, not the chart's.
    expect(source).toMatch(/y=\{volumePane\.y \+ 9\}/);
    expect(source).toMatch(/y=\{rvolPane\.y \+ 9\}/);
  });

  it('leaves the daily / 10-minute legacy strip on its own whole-stack clip', () => {
    // These panes have no pane structure, so they keep the exact clip rectangle they had before
    // panes existed. That is what makes "unchanged" a fact about the render.
    expect(source).toMatch(/const stackClipId = `\$\{clipId\}-stack`;/);
    expect(source).toMatch(/<g clipPath=\{`url\(#\$\{stackClipId\}\)`\}>\s*\{points\.map/);
    expect(source).toMatch(/rgba\(0,200,83,0\.4\)/);
  });
});

function readModuleCode(relativePath: string): string {
  const raw = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), 'utf8');
  return raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}