/// <reference types="node" />
/**
 * Beta 0.1.27 — KEY-LEVEL VISIBILITY + SELECTION OVER INDICATORS.
 *
 * Reported after native testing of 0.1.26: "yellow key levels can overlap indicators and
 * become difficult to see or select". Two independent causes were found in `CandleChart`:
 *
 *  A. VISIBILITY. The level was already painted ON TOP of the indicators (z-order was
 *     never the defect), but it is a bare 1px rule. Over the brighter VWAP /
 *     participation-trend rules, the volume bars or a candle body it simply blended in.
 *     The fix is a CONTRAST CASING: the same line is drawn once more, a few pixels wider,
 *     in the chart background colour, so the setup colour reads against any backdrop.
 *
 *  B. SELECTION. The pane separators render LAST so they are the topmost hit target on
 *     their 10px strip (a deliberate guarantee). That made a key level — or a paper stop —
 *     lying ON a pane boundary ungrabbable: the separator handler claimed the press and
 *     started a resize. The fix gives USER CONTENT priority: the separator now defers when
 *     a level/stop is within pick distance. Decorative indicators are additionally made
 *     structurally unable to intercept, by making the whole SVG drawing layer
 *     `pointerEvents="none"` and re-asserting `auto` on the three interactive surfaces.
 *
 * These are SOURCE-LEVEL assertions because `CandleChart` is a large SVG component that is
 * impractical to mount (no jsdom / real ResizeObserver), the same convention
 * `dragCommitPerf.test.ts` and `keyLevelUiPolish.test.ts` use.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);
const code = source
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

/** Slice of stripped source from a marker up to a later marker. */
function slice(startMarker: string, endMarker: string): string {
  const s = code.indexOf(startMarker);
  expect(s, `${startMarker} not found`).toBeGreaterThan(-1);
  const e = code.indexOf(endMarker, s + startMarker.length);
  expect(e, `${endMarker} not found after ${startMarker}`).toBeGreaterThan(-1);
  return code.slice(s, e);
}

// The key-levels map's rendered block (starts at the map, ends where the paper-stop
// block begins). Both markers are CODE, not comments, so comment stripping is safe.
const levelsBlock = slice(
  '{keyLevels.map((level) => {',
  '{scale && paperStopLegs && paperStopLegs.length > 0 && ('
);

// The shared armed/disarmed dash expression. Both the casing and the coloured rule must
// carry EXACTLY this, so the casing can never hide or contradict the armed signal.
const DASH = "strokeDasharray={level.armed ? (level.enabled ? (selected ? undefined : '8 3') : '3 3') : 'none'}";

describe('A. VISIBILITY — the contrast casing separates a level from what is beneath it', () => {
  it('defines a background-coloured casing and its width as named constants', () => {
    expect(code).toContain("const LEVEL_CASING = '#0b0c11';");
    expect(code).toContain('const LEVEL_CASING_PX = 3;');
  });

  it('renders a casing line BEFORE the setup-coloured line', () => {
    const casingIdx = levelsBlock.indexOf('className="kl-hitline-casing"');
    const lineIdx = levelsBlock.indexOf('className="kl-hitline"');
    expect(casingIdx, 'casing line not found').toBeGreaterThan(-1);
    expect(lineIdx, 'coloured line not found').toBeGreaterThan(-1);
    // Painted first, so the coloured rule sits on top of its own casing.
    expect(casingIdx).toBeLessThan(lineIdx);
  });

  it('the casing is a WIDER stroke in the chart background colour, never a setup colour', () => {
    // The casing is the chart-background tone...
    expect(levelsBlock).toContain('stroke={LEVEL_CASING}');
    // ...and it is wider than the coloured rule both at rest and when selected.
    expect(levelsBlock).toContain('strokeWidth={selected ? LEVEL_CASING_PX + 1 : LEVEL_CASING_PX}');
    // The coloured rule keeps its own setup colour and its own width, unchanged.
    expect(levelsBlock).toContain('stroke={getLevelColor(level)}');
    expect(levelsBlock).toContain('strokeWidth={selected ? 1.4 : 1}');
  });

  it('casing and coloured rule share the SAME dash (armed/disarmed stays the only dash signal)', () => {
    const uses = levelsBlock.split(DASH).length - 1;
    expect(uses, 'casing and coloured line must both use the shared dash expression').toBe(2);
  });

  it('the casing is pointer-transparent — the drag band stays the sole hit surface', () => {
    const casing = slice('className="kl-hitline-casing"', 'className="kl-hitline"');
    expect(casing).toContain('pointerEvents="none"');
  });

  it('the drag preview moves the casing with the line (no stale rule during a drag)', () => {
    const preview = slice('const applyLevelDragPreview = useCallback(', 'const restoreLevelGeometry = useCallback(');
    expect(preview).toContain("querySelector<SVGLineElement>('.kl-hitline')");
    expect(preview).toContain("querySelector<SVGLineElement>('.kl-hitline-casing')");
    const restore = slice('const restoreLevelGeometry = useCallback(', 'const resetLevelDrag = useCallback(');
    expect(restore).toContain("querySelector<SVGLineElement>('.kl-hitline-casing')");
  });
});

describe('B. DECORATIVE INDICATORS CANNOT INTERCEPT A LEVEL PRESS', () => {
  it('the SVG drawing layer is pointer-transparent at the root', () => {
    expect(code).toContain('<svg width={width} height={height} pointerEvents="none"');
  });

  it('only the three intended surfaces re-assert pointerEvents="auto"', () => {
    // level drag band, paper-stop hit line, pane-separator hit strip — and NOTHING else.
    const auto = code.split('pointerEvents="auto"').length - 1;
    expect(auto, 'a decorative indicator may have re-asserted pointer events').toBe(3);
    expect(code).toContain('className="kl-hitband"');
  });
});

describe('C. RENDERING ORDER — levels sit above indicator lines, below the separators', () => {
  it('key levels are painted AFTER VWAP / participation-trend / RVOL', () => {
    const vwap = code.indexOf('indicatorVwapSegments.map(');
    const vmom = code.indexOf('data-pane="vmom"');
    const rvol = code.indexOf('data-pane="rvol"');
    const levels = code.indexOf('{keyLevels.map((level) => {');
    expect(vwap).toBeGreaterThan(-1);
    expect(vmom).toBeGreaterThan(-1);
    expect(rvol).toBeGreaterThan(-1);
    expect(levels).toBeGreaterThan(vwap);
    expect(levels).toBeGreaterThan(vmom);
    expect(levels).toBeGreaterThan(rvol);
  });

  it('the pane separators still render last (their own topmost guarantee is preserved)', () => {
    const levels = code.indexOf('{keyLevels.map((level) => {');
    const sep = code.indexOf('data-pane-separator-hit={target}');
    expect(sep).toBeGreaterThan(levels);
  });
});

describe('D. SELECTION PRIORITY — user content wins over the boundary furniture', () => {
  const sepDown = slice('const onSeparatorPointerDown = useCallback(', 'const onSeparatorPointerMove = useCallback(');

  it('the separator defers when a level or stop is within pick distance', () => {
    expect(sepDown).toContain('findNearPaperStop(paperStopLegs ?? []');
    expect(sepDown).toContain('findNearLevel(keyLevels ?? []');
    expect(sepDown).toContain('if (nearStop || nearLevel) return;');
  });

  it('the deferral happens BEFORE the separator claims the gesture (no stopPropagation)', () => {
    const defer = sepDown.indexOf('if (nearStop || nearLevel) return;');
    const claim = sepDown.indexOf('event.stopPropagation()');
    expect(defer).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(-1);
    expect(defer).toBeLessThan(claim);
  });

  it('a level already selected wins a near-tie so it stays re-grabbable', () => {
    expect(code).toContain('preferId?: KeyLevelId | null');
    expect(code).toContain('const rank = preferId != null && level.id === preferId ? d - 1 : d;');
    // The chart's own press hit test passes the selected level id.
    expect(code).toContain(
      'findNearLevel(keyLevels ?? [], pt.y, scaleRef.current ?? { lo: 0, hi: 1 }, plotHAt(), selectedLevelId)'
    );
  });

  it('the paper-stop hit test is a single module-scope pure helper (shared by both handlers)', () => {
    expect(code).toContain('function findNearPaperStop(');
    // Not declared inside the component among the inline consts.
    expect(code).not.toContain('const findNearPaperStop = (');
  });
});
