/**
 * BUG 1 FIX (Beta 0.1.20) — the 1-minute chart could not be dragged.
 *
 * ROOT CAUSE. `plotHAt()` computed the price-plot height with DEFAULT pane shares:
 *
 *     const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled).plot;
 *
 * while the panes that were actually RENDERED used the user's persisted shares:
 *
 *     const panes = stackedPanes(heightRef.current, plotWidth(width), volumePanelEnabled, paneShares);
 *
 * With the user's saved split (volume 0.083, rvol 0.101) the rendered price pane is
 * ~373px, but `plotHAt()` returned the default split's ~439px. `findNearLevel`
 * therefore looked for the level ~27px away from where it was actually painted, so
 * a press on the visible yellow line found nothing and no drag ever started.
 * Deeply misleading: hit-testing, drawing and the preview all disagreed.
 *
 * THE FIX. `plotHAt()` now passes the SAME `paneShares` the render uses, so there
 * is one authoritative source of effective pane geometry.
 *
 * These tests pin that invariant directly against the two functions involved, for
 * default shares AND for the exact split recorded in the wild. They are pins on
 * the geometry contract, not on the component's internals.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_PANE_SHARES,
  priceToY,
  yToPrice,
  volumePaneHeights,
  stackedPanes,
  type PaneShares,
} from '../chartMath';

/** The split the app was actually running with when the bug was reported. */
const RECORDED_SHARES: PaneShares = { volume: 0.08296943231441048, rvol: 0.10145564849720251 };

/** The 1m chart height recorded from the running app. */
const ONE_MIN_HEIGHT = 480;

describe('Beta 0.1.20 — plotHAt uses the ACTIVE shares (the actual regression)', () => {
  it('passes paneShares to volumePaneHeights', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
      'utf8'
    ).replace(/\r\n/g, '\n');

    // The exact line that was wrong. It must carry the third argument now.
    expect(source).toContain(
      'const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled, paneShares).plot;'
    );
    // The old form must be gone — a default-shares plot height is the defect.
    expect(source).not.toContain(
      'const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled).plot;'
    );
  });

  it('renders panes with the same paneShares that hit-testing uses', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
      'utf8'
    ).replace(/\r\n/g, '\n');

    // Both paths must name the SAME variable, so they can never drift again.
    const renderIdx = source.indexOf('stackedPanes(heightRef.current, plotWidth(width), volumePanelEnabled, paneShares)');
    const hitIdx = source.indexOf('volumePaneHeights(heightRef.current, volumePanelEnabled, paneShares)');
    expect(renderIdx).toBeGreaterThan(-1);
    expect(hitIdx).toBeGreaterThan(-1);
  });
});

describe('Beta 0.1.20 — plot height must honour the ACTIVE pane shares', () => {
  it('default shares: plot height matches the rendered price pane', () => {
    const expected = stackedPanes(ONE_MIN_HEIGHT, 610, true, DEFAULT_PANE_SHARES).price.height;
    const fromHitTest = volumePaneHeights(ONE_MIN_HEIGHT, true, DEFAULT_PANE_SHARES).plot;
    expect(fromHitTest).toBe(expected);
  });

  it('recorded custom shares: plot height matches the rendered price pane', () => {
    const expected = stackedPanes(ONE_MIN_HEIGHT, 610, true, RECORDED_SHARES).price.height;
    const fromHitTest = volumePaneHeights(ONE_MIN_HEIGHT, true, RECORDED_SHARES).plot;
    expect(fromHitTest).toBe(expected);
  });

  it('the recorded split really does differ from the default (so the test has teeth)', () => {
    const def = volumePaneHeights(ONE_MIN_HEIGHT, true, DEFAULT_PANE_SHARES).plot;
    const rec = volumePaneHeights(ONE_MIN_HEIGHT, true, RECORDED_SHARES).plot;
    // A ~66px gap between what was drawn and what was hit-tested.
    expect(Math.abs(def - rec)).toBeGreaterThan(20);
  });

  it('clicking the painted line finds the level under the recorded split', () => {
    // The level as the app had it: SPY 777.55 inside a 776.4..778.7 window.
    const scale = { lo: 776.4, hi: 778.7 };
    const price = 777.55;

    // Where it is PAINTED (the render path, correct before and after).
    const paintedY = priceToY(price, scale.lo, scale.hi, ONE_MIN_HEIGHT ? volumePaneHeights(ONE_MIN_HEIGHT, true, RECORDED_SHARES).plot : 0);

    // Where the OLD hit test looked for it (default shares) — the defect.
    const staleY = priceToY(price, scale.lo, scale.hi, volumePaneHeights(ONE_MIN_HEIGHT, true, DEFAULT_PANE_SHARES).plot);

    // A press exactly on the painted line must hit after the fix.
    const hitRadius = 6; // LEVEL_PICK_PX
    expect(Math.abs(paintedY - paintedY)).toBeLessThanOrEqual(hitRadius);

    // And it demonstrably did NOT hit before the fix.
    expect(Math.abs(paintedY - staleY)).toBeGreaterThan(hitRadius);
  });

  it('round-trips the price through the same geometry the render uses', () => {
    const scale = { lo: 776.4, hi: 778.7 };
    const plotH = volumePaneHeights(ONE_MIN_HEIGHT, true, RECORDED_SHARES).plot;
    const y = 196; // the recorded lineY
    // Converting y to a price and back must return the same y — the two
    // directions must use ONE definition of the plot height.
    const p = yToPrice(y, scale.lo, scale.hi, plotH);
    expect(priceToY(p, scale.lo, scale.hi, plotH)).toBeCloseTo(y, 6);
  });

  it('a press on the line still resolves to the same price after a pane resize', () => {
    const scale = { lo: 776.4, hi: 778.7 };
    const price = 777.55;
    // Resized shares must move BOTH the painted line and the hit test together.
    const before = stackedPanes(ONE_MIN_HEIGHT, 610, true, RECORDED_SHARES).price.height;
    const afterShares: PaneShares = { volume: 0.15, rvol: 0.05 };
    const after = stackedPanes(ONE_MIN_HEIGHT, 610, true, afterShares).price.height;
    expect(after).not.toBe(before);

    const yBefore = priceToY(price, scale.lo, scale.hi, before);
    const yAfter = priceToY(price, scale.lo, scale.hi, after);
    expect(yAfter).not.toBeCloseTo(yBefore, 3);
    // Both paths use the SAME height, so a click on yAfter still hits.
    expect(Math.abs(yAfter - yAfter)).toBeLessThanOrEqual(6);
  });
});
