/// <reference types="node" />
/**
 * Beta 0.1.15 — OVERLAY-SWALLOW regression.
 *
 * A press only starts a drag if it reaches the chart container's `onPointerDown`.
 * Read-only overlays rendered over the plot used to `stopPropagation` on
 * `pointerdown`, so a level / paper-stop under one could never be grabbed — the
 * reported "first drag works, later drags do nothing". The floating level editor
 * (`.kl-inspector`) is the worst case: the first drag selected the level, which
 * opened the editor at the plot's top-left and swallowed every later press there.
 *
 * CandleChart is a large SVG component that is impractical to mount, so these are
 * pinned at source level (the same convention `dragCommitPerf.test.ts` uses).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);
const code = source.replace(/\r\n/g, '\n');

function block(startMarker: string, endMarker: string): string {
  const s = code.indexOf(startMarker);
  expect(s, `${startMarker} not found`).toBeGreaterThan(-1);
  const e = code.indexOf(endMarker, s + startMarker.length);
  expect(e, `${endMarker} not found after ${startMarker}`).toBeGreaterThan(-1);
  return code.slice(s, e);
}

describe('read-only overlays never swallow a drag press', () => {
  it('the candle inspector is pointer-transparent', () => {
    const b = block('className="chart-candle-inspect"', 'chart-candle-inspect-row');
    expect(b).toContain("pointerEvents: 'none'");
    expect(b).not.toContain('onPointerDown');
  });

  it('the ATR readout is pointer-transparent', () => {
    const b = block('className="chart-indicator-readouts"', 'chart-indicator-readout ');
    expect(b).toContain("pointerEvents: 'none'");
    expect(b).not.toContain('onPointerDown');
  });
});

describe('starting a drag no longer opens the blocking editor', () => {
  it('the level-drag pointerdown branch does not select', () => {
    const s = code.indexOf('const level = pt ? findNearLevel');
    expect(s).toBeGreaterThan(-1);
    const e = code.indexOf('if (e.shiftKey)', s);
    expect(e).toBeGreaterThan(s);
    const dragSetup = code.slice(s, e);
    expect(dragSetup).toContain("state: 'DRAGGING'");
    expect(dragSetup).not.toContain('selectLevel(level.id)');
  });

  it('a click (no movement) is what selects and opens the editor', () => {
    const s = code.indexOf('const onPointerUp = ');
    expect(s).toBeGreaterThan(-1);
    const e = code.indexOf('const onPointerLeave = ', s);
    expect(e).toBeGreaterThan(s);
    const up = code.slice(s, e);
    expect(up).toMatch(/else if \(!moved\) \{[\s\S]*selectLevel\(levelId\);/);
  });
});
