/// <reference types="node" />
/**
 * Beta 0.1.27b — KEY-LEVEL PANE CLIP.
 *
 * Reported after native testing of 0.1.27: a yellow key level whose price falls outside the
 * visible scale (e.g. after the user zooms or pans) is drawn across the lower indicator panes.
 *
 * Root cause: the key-level `<g>` had NO `clipPath`, while candles, VWAP and volume are each
 * clipped to their own pane. `priceToY(price, lo, hi, plotH)` maps an out-of-range price to a y
 * beyond `axisY` (below the price pane), so the unclipped level line, contrast casing and label
 * bled into the volume / RVOL panes.
 *
 * Fix: key levels are rendered inside `priceBandClipId` — full-width horizontally (so the
 * right-side price labels, which sit at `LEFT_PAD + plotW` outside `priceClipId`, are not cut
 * off) but bounded vertically to the price pane (`CHART_TOP` .. `CHART_TOP + plotH`). An
 * out-of-range level is clipped at the pane edge instead of bleeding into another pane.
 *
 * These are source-level assertions because `CandleChart` is a large SVG component that is
 * impractical to mount (no jsdom / real ResizeObserver), the same convention
 * `volumeRawScale.test.ts` and `keyLevelUiPolish.test.ts` use.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { priceToY } from '../chartMath';

const source = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const code = strip(source);

describe('KEY-LEVEL PANE CLIP (0.1.27b)', () => {
  it('defines a full-width, price-pane-vertically-bounded clip for key levels', () => {
    expect(code).toMatch(/const priceBandClipId = `\$\{clipId\}-price-band`;/);
    expect(code).toContain('<clipPath id={priceBandClipId}>');
    // Full width so right-side price labels (outside priceClipId's x-range) are not cut off;
    // vertical extent is the price pane only, so levels cannot escape into volume/RVOL.
    expect(code).toMatch(/<rect x=\{0\} y=\{CHART_TOP\} width=\{width\} height=\{plotH\}\s*\/>/);
  });

  it('clips the key-level group so an out-of-range level cannot bleed into volume / RVOL', () => {
    const levelsStart = code.indexOf('{scale && keyLevels && keyLevels.length > 0 && (');
    expect(levelsStart).toBeGreaterThan(-1);
    const levelsBlock = code.slice(levelsStart, levelsStart + 3000);
    expect(levelsBlock).toContain('<g clipPath={`url(#${priceBandClipId})`}>');
    // The drag band, casing, rule and right-side price label all live inside this clipped group.
    expect(levelsBlock).toContain('className="kl-hitband"');
    expect(levelsBlock).toContain('className="kl-hitline-casing"');
    expect(levelsBlock).toContain('className="kl-hitline"');
  });

  it('findNearLevel rejects a pointer y outside the price pane, so an out-of-range level cannot be grabbed', () => {
    expect(code).toContain('if (ly < CHART_TOP - 2 || ly > CHART_TOP + plotH + 2) continue;');
  });

  it('paper stops are range-guarded too (parity with the level fix)', () => {
    expect(code).toContain('function findNearPaperStop(');
    expect(code).toContain('if (sy < CHART_TOP - 2 || sy > CHART_TOP + plotH + 2) continue;');
  });
});

describe('KEY-LEVEL GEOMETRY (why the clip is required)', () => {
  const CHART_TOP = 4;
  const plotH = 400;

  it('priceToY maps a price below the visible scale to below the price pane', () => {
    // price < lo  =>  y = CHART_TOP + ((hi - price)/(hi - lo)) * plotH > CHART_TOP + plotH.
    const y = priceToY(0.45, 1.0, 2.0, plotH);
    expect(y).toBeGreaterThan(CHART_TOP + plotH);
  });

  it('priceToY maps a price above the visible scale to above the price pane', () => {
    const y = priceToY(3.0, 1.0, 2.0, plotH);
    expect(y).toBeLessThan(CHART_TOP);
  });

  it('priceToY keeps an in-range price inside the price pane', () => {
    const y = priceToY(1.5, 1.0, 2.0, plotH);
    expect(y).toBeGreaterThanOrEqual(CHART_TOP);
    expect(y).toBeLessThanOrEqual(CHART_TOP + plotH);
  });
});
