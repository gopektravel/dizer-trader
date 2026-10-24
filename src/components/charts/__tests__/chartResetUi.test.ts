/// <reference types="node" />
/**
 * REGRESSION COVER — Stage 4 chart-reset UI and VWAP scaling.
 *
 * Source-level because the chart cannot be mounted here (no jsdom, real ResizeObserver).
 * These pin two audit fixes: the price scale is candle-only (a distant VWAP can no longer
 * dominate it), and reset is split into FIT TIME / FIT PRICE / RESET VIEW.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);

describe('Stage 4 chart reset', () => {
  it('splits reset into fitTime / fitPrice / resetView', () => {
    expect(SOURCE).toContain('const fitTime = useCallback');
    expect(SOURCE).toContain('const fitPrice = useCallback');
    expect(SOURCE).toContain('const resetView = useCallback');
    // RESET stays a one-click primary action; the two axis-specific fits move into the
    // compact FIT menu but remain wired to their own handlers (Beta 0.1.29 toolbar cleanup).
    expect(SOURCE).toContain('onClick={resetView}');
    expect(SOURCE).toContain("runFit('time')");
    expect(SOURCE).toContain("runFit('price')");
  });

  it('double-click on the price axis resets the VERTICAL scale only (Beta 0.1.11)', () => {
    // SUPERSEDES the Stage-4 "combined RESET VIEW" behavior: Beta 0.1.11 restricted the
    // double-click to fitPrice-only (price-axis gate, never the horizontal view), and
    // `dragCommitPerf.test.ts` ("DOUBLE-CLICK resets ONLY from the price axis") pins the
    // same slice. This assertion mirrors that intent here so the two suites agree:
    // the combined resetView stays on the explicit RESET button only.
    const onDouble = SOURCE.slice(SOURCE.indexOf('const onDoubleClick'), SOURCE.indexOf('const onChartKeyDown'));
    expect(onDouble).toContain('fitPrice()');
    expect(onDouble).not.toContain('resetView()');
  });

  it('the price scale is CANDLE-ONLY — VWAP no longer expands it', () => {
    // The stats memo feeds the AUTO price range; it must not read vwapPoints.
    const stats = SOURCE.slice(SOURCE.indexOf('const stats = useMemo'), SOURCE.indexOf('const volumeScale = useMemo'));
    expect(stats).not.toContain('vwapPoints');
    expect(stats).not.toContain('indicatorOverlay');
  });

  it('does not use whole-session FIT any more', () => {
    expect(SOURCE).not.toContain('latestCompleteEtDateRange');
    expect(SOURCE).not.toContain('fitLatestLoadedSession');
  });
});
