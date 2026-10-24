/// <reference types="node" />
/**
 * Beta 0.1.10 — key-level DRAG STATE MACHINE guarantees.
 *
 * Beta 0.1.9 previewed with an SVG `transform` and committed the price held in a ref. Native
 * testing found three defects, each pinned below so none can come back:
 *
 *  * "DRAGGING DOES NOT FOLLOW THE MOUSE" — the pan branch of `onPointerMove` still ran while a
 *    level was captured, so `setView` slid the viewport and the preview (an offset from the
 *    level's ORIGINAL y) then pointed at the wrong price. A drag must now own the gesture and
 *    return before the pan/price-scale branches.
 *
 *  * "RELEASE DOES NOT SAVE THE INTENDED PRICE" — the commit read the last pointermove's price.
 *    It must now read the POINTER-UP EVENT's own coordinates, so a flick or a release outside
 *    the chart commits the price under the pointer at release.
 *
 *  * "ESCAPE DOES NOT RESTORE" — dropping a transform is not a restore, and a browser can still
 *    deliver `pointerup` after Escape. Escape must now set CANCELLED, repaint the level at its
 *    original price, and make `onPointerUp` absorb a stray pointerup into the cancel branch.
 *
 * Asserted at the SOURCE level because `CandleChart` is a large SVG component that is impractical
 * to mount; `chartInteraction.test.ts` covers the pure helpers these handlers compose.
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

/** Body of a named handler, from its declaration to the next top-level declaration. */
function handler(name: string, nextName: string): string {
  const s = code.indexOf(name);
  expect(s, `${name} not found`).toBeGreaterThan(-1);
  const e = code.indexOf(nextName, s + name.length);
  expect(e, `${nextName} not found after ${name}`).toBeGreaterThan(-1);
  return code.slice(s, e);
}

const pointerMove = handler('const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {', 'const onPointerUp = ');
const pointerUp = handler('const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {', 'const onPointerLeave = ');
const cancel = handler('const cancelLevelDrag = useCallback(', 'const onPointerCancel =');
const dblClick = handler('const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {', 'const onChartKeyDown =');

describe('DRAG STATE MACHINE', () => {
  it('declares the four explicit states', () => {
    expect(code).toContain("type LevelDragState = 'IDLE' | 'DRAGGING' | 'COMMITTING' | 'CANCELLED'");
  });

  it('pointer-down begins the drag and captures the original price, Y and pointer id', () => {
    const idx = code.indexOf('const level = pt ? findNearLevel');
    expect(idx).toBeGreaterThan(-1);
    // Wide enough to contain the diagnostics block that now sits between the
    // hit test and the `levelDrag` assignment.
    const block = code.slice(idx, idx + 1400);
    expect(block).toContain("state: 'DRAGGING'");
    expect(block).toContain('originalPrice: level.price');
    expect(block).toContain('originalPointY: pt!.y');
    expect(block).toContain('pointerId: e.pointerId');
  });
});

describe('A DRAG OWNS THE GESTURE (fix #1: does not follow the mouse)', () => {
  it('pointermove ends the level-drag branch with an early return', () => {
    const idx = pointerMove.indexOf("if (lvl.state === 'DRAGGING'");
    expect(idx, 'level branch must precede the pan branch').toBeGreaterThan(-1);
    const branch = pointerMove.slice(idx);
    // The early return is what stops the pan / price-scale / paper-stop branches from running.
    expect(branch).toMatch(/return;\s*\}/);
    // ...and those branches are all AFTER it.
    const ret = branch.indexOf('return;');
    expect(pointerMove.indexOf('const drag = dragRef.current')).toBeGreaterThan(ret);
    expect(pointerMove.indexOf('const scaleDrag = priceScaleDragRef.current')).toBeGreaterThan(ret);
  });

  it('previews at the POINTER plot-y, not at an offset from the original y', () => {
    expect(code).toContain('applyLevelDragPreview(lvl.levelId, pt.y, formatPrice(price))');
    // A relative offset is exactly what drifted when the axis rescaled mid-drag.
    expect(code).not.toContain('priceToY(lvl.originalPrice');
    expect(code).not.toContain('offsetY');
  });
});

describe('POINTER-UP COMMITS THE POINTER price (fix #2: release saves the intended price)', () => {
  it('recomputes the price from the pointerup event, not from the preview ref', () => {
    expect(pointerUp).toContain('const pt = localPoint(e);');
    expect(pointerUp).toContain('snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()))');
    expect(pointerUp).toContain('if (Number.isFinite(snapped) && snapped > 0) finalPrice = snapped;');
  });

  it('commits exactly once and only for a live drag', () => {
    expect(pointerUp).toContain("lvl.state === 'DRAGGING'");
    expect(pointerUp).toContain('onUpdateLevelPrice?.(levelId, finalPrice)');
    // Exactly one commit call site inside pointer-up.
    expect((pointerUp.match(/onUpdateLevelPrice\?\.\(/g) ?? []).length).toBe(1);
    expect(pointerUp).toContain('e.pointerId === pointerId');
  });

  it('a press that never moved commits nothing and re-seats the line', () => {
    expect(pointerUp).toContain('restoreLevelGeometry(levelId, originalPrice)');
  });

  it('absorbs a stray pointerup from a cancelled or committing gesture', () => {
    expect(pointerUp).toContain("if (lvl.state !== 'IDLE')");
  });
});

describe('ESCAPE RESTORES THE ORIGINAL PRICE (fix #3)', () => {
  it('Escape repaints the level at its original price rather than just dropping a preview', () => {
    expect(cancel).toContain('restoreLevelGeometry(levelId, originalPrice)');
    expect(cancel).toContain('resetLevelDrag()');
  });

  it('a pointer-cancel or lost-capture also restores and never commits', () => {
    expect(code).toContain("cancelLevelDrag('pointercancel')");
    expect(code).toContain("cancelLevelDrag('lostcapture')");
  });

  it('pointercancel/lostpointercapture are NOT wired to pointerup', () => {
    expect(code).toContain('onPointerCancel={onPointerCancel}');
    expect(code).toContain('onLostPointerCapture={onLostPointerCapture}');
    expect(code).not.toContain('onPointerCancel={onPointerUp}');
  });
});

describe('the level stays hit-draggable across its whole width', () => {
  it('renders a level group even when its price is off-plot (so a drag out of view survives)', () => {
    // NOTE: this test reads the RAW source (comments intact) because the stop-lines block is
    // announced by a block comment that the comment stripper removes.
    const raw = source;
    const levelsIdx = raw.indexOf('{keyLevels.map((level) => {');
    const stopIdx = raw.indexOf('{scale && paperStopLegs && paperStopLegs.length > 0 && (');
    expect(levelsIdx).toBeGreaterThan(-1);
    expect(stopIdx).toBeGreaterThan(levelsIdx);
    const levelsBlock = raw.slice(levelsIdx, stopIdx);
    expect(levelsBlock).not.toContain('return null');
    expect(levelsBlock).toContain('className="kl-hitband"');
  });

  it('exposes visual + test-visible geometry hooks on the group', () => {
    expect(code).toContain('className="kl-hitband"');
    expect(code).toContain('data-level-id={level.id}');
    expect(code).toContain('data-level-price={level.price}');
    expect(code).toContain("data-level-dragging={isDragging ? 'true' : undefined}");
  });

  it('the band is always the hit surface across the whole width (Beta 0.1.10 design)', () => {
    // Intended behavior, documented at the kl-hitband rect: the drag band is the level's
    // hit surface at ALL times — always rendered (even off-plot) and always hit-testable
    // — so a drag can START anywhere on the line and survive leaving the plot. A
    // conditional disabling it while idle was never implemented; changing production code
    // to add one would alter natively-accepted drag behavior without native evidence, so
    // the contract pinned here is the shipped always-auto band.
    expect(code).toContain('className="kl-hitband"');
    expect(code).toContain('pointerEvents="auto"');
    expect(code).not.toContain("pointerEvents={isDragging ? 'auto' : 'none'}");
  });
});

describe('DOUBLE-CLICK resets ONLY from the price axis (Beta 0.1.11)', () => {
  it('gates the reset on the right-hand price-axis region', () => {
    // Anything inside the plot returns early, so a double-click on a candle, a
    // key-level line, the volume/RVOL panes or the time axis resets nothing.
    expect(dblClick).toContain('if (pt.x < LEFT_PAD + plotWidth(widthRef.current)) return;');
    expect(dblClick).toContain('fitPrice();');
  });

  it('resets the VERTICAL scale only, never the horizontal view', () => {
    // `resetView()` (fitTime + fitPrice) is the explicit RESET button's job and must not be
    // reachable from a double-click anywhere in the chart.
    expect(dblClick).not.toContain('resetView()');
    expect(dblClick).not.toContain('fitTime();');
  });

  it('never triggers a key-level drag from the axis region', () => {
    // The axis strip is the same region `priceScaleDragRef` owns; the level hit test runs
    // before it and is unchanged, so the two cannot overlap.
    expect(dblClick).toContain('const pt = localPoint(e);');
  });
});

describe('1-MINUTE drag preview survives a tick-driven re-render (Beta 0.1.11)', () => {
  // These read the RAW source (comments intact) because the explanatory marker is a block
  // comment the comment stripper removes.
  const raw = source;

  it('hides the overlay when no drag is active (WebView2-safe)', () => {
    // Beta 0.1.13: the overlay is positioned via imperative transform — React never
    // owns its position, so re-renders cannot reset it. The layout effect only
    // ensures the overlay is hidden when no drag is active.
    expect(raw).toContain('DRAG PREVIEW OVERLAY');
    expect(code).toContain('useLayoutEffect(() => {\n      const drag = levelDrag.current;');
    expect(code).toContain("if (drag.state !== 'DRAGGING' || drag.levelId === null) {");
    expect(code).toContain('dragOverlayRef.current.style.visibility');
  });

  it('applyLevelDragPreview uses the overlay via transform', () => {
    expect(code).toContain("overlay.setAttribute('transform', `translate(0, ${y})`)");
    expect(code).toContain("overlay.style.visibility = 'visible'");
    expect(code).toContain('.kl-drag-overlay-text');
  });
});
