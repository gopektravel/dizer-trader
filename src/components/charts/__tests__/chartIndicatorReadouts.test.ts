/**
 * Paper Party — VWAP readout removal (interface cleanup pass)
 *
 * The user's rule was explicit: the VWAP LINE is enough, the numeric badge is not wanted.
 * `CandleChart` cannot be mounted here (the project has no jsdom and the chart needs a real
 * measured size), so this pins the SOURCE contract instead — it is a guard against the
 * badge being silently reintroduced, and against the line being removed along with it:
 *
 *   - no `chart-indicator-readout vwap` is rendered any more,
 *   - the ATR readout is untouched,
 *   - the VWAP VALUE is still computed and still surfaced, in the indicator menu title,
 *   - the VWAP line/segments are still drawn.
 */

/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Vitest replaces `.css` imports with an empty module (even with `?raw`), so the
// stylesheet is read from disk instead.
const SOURCE = readFileSync(join(process.cwd(), 'src/components/charts/CandleChart.tsx'), 'utf8');

describe('CandleChart VWAP presentation', () => {
  it('no longer renders a permanent numeric VWAP badge', () => {
    expect(SOURCE).not.toContain('chart-indicator-readout vwap');
    expect(SOURCE).not.toContain('VWAP&nbsp;');
  });

  it('keeps the ATR readout', () => {
    expect(SOURCE).toContain('chart-indicator-readout atr');
  });

  it('keeps the VWAP value reachable (indicator menu), so nothing was lost', () => {
    expect(SOURCE).toContain('chart-indicator-menu-vwap-value');
    expect(SOURCE).toContain('visibleVwapValue');
  });

  it('keeps drawing the VWAP line', () => {
    expect(SOURCE).toContain('indicatorVwapSegments');
  });
});
