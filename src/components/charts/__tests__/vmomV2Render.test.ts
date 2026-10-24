/// <reference types="node" />
/**
 * Beta 0.1.8 — the chart must render the PARTICIPATION TREND, not the old VMOM.
 *
 * The momentum pane geometry reads `volumeOverlay.participation`, plots `smoothedRatio - 1`
 * (symmetric around 0), and labels the STATE (INCREASING / FLAT / DECREASING) with an arrow.
 * Pinned at the source level because the chart is a large SVG component.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

describe('participation trend is the rendered indicator', () => {
  it('the momentum geometry reads the participation payload', () => {
    const start = code.indexOf('const vmomGeometry');
    expect(start).toBeGreaterThan(-1);
    const block = code.slice(start, start + 2400);
    expect(block).toContain('volumeOverlay.participation');
    // The removed VMOM payloads must not drive the geometry any more.
    expect(block).not.toContain('volumeOverlay.vmomV2');
    expect(block).not.toContain('volumeOverlay.vmom.points');
  });

  it('plots smoothedRatio - 1 (symmetric around 0)', () => {
    const start = code.indexOf('const vmomGeometry');
    const block = code.slice(start, start + 2400);
    expect(block).toContain('smoothedRatio - 1');
  });

  it('labels the STATE word with an arrow', () => {
    expect(code).toContain('VMOM_STATE_COLOR');
    expect(code).toContain('INCREASING');
    expect(code).toContain('DECREASING');
    expect(code).toContain('VOL TREND');
  });
});
