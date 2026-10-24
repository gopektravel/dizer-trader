/// <reference types="node" />
/**
 * Beta 0.1.18 — native-failure regression pins.
 *
 * Two defects were confirmed in native testing of 0.1.18 and reproduced in a
 * browser harness that mirrors the real three-chart workspace:
 *
 *  1. A key level could not be DELETED. The inspector is an HTML child of the
 *     chart container, so a press on DELETE bubbled to the container's
 *     `onPointerDown`, which called `setPointerCapture`. Pointer capture
 *     retargets the following `click` to the CAPTURING element, so the button's
 *     own `onClick` never fired and `remove()` was never reached.
 *
 *  2. On a short panel the inspector's bottom row (ARM / DISARM and DELETE) was
 *     clipped away by `.chart-svg-wrap { overflow: hidden }`.
 *
 * These pins are deliberately narrow: they assert the mechanism, not a whole
 * render. The behavioural proof lives in
 * `interaction-test/native-keylevel.test.mjs`, which drives the real
 * `TfChartPane` with a real `KeyLevelStore`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const code = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
).replace(/\r\n/g, '\n');
const css = readFileSync(
  join(process.cwd(), 'src', 'styles', 'terminal.css'),
  'utf8'
).replace(/\r\n/g, '\n');

/** The `onPointerDown` handler body, sliced to the next handler declaration. */
function onPointerDownBlock(): string {
  const start = code.indexOf('const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {');
  expect(start).toBeGreaterThan(-1);
  const end = code.indexOf('const onPointerMove = ', start);
  expect(end).toBeGreaterThan(start);
  return code.slice(start, end);
}

describe('Beta 0.1.18 — inspector presses must not claim the chart gesture', () => {
  it('returns early for a press that belongs to a floating control', () => {
    const block = onPointerDownBlock();
    expect(block).toContain("e.target.closest('.kl-inspector, .chart-indicator-menu, .chart-candle-inspect')");
    expect(block).toContain('if (onFloatingControl)');
  });

  it('the early return happens BEFORE setPointerCapture', () => {
    const block = onPointerDownBlock();
    const guardAt = block.indexOf('if (onFloatingControl)');
    // The real call, not the mention of it in the explanatory comment.
    const captureAt = block.indexOf('e.currentTarget.setPointerCapture(e.pointerId)');
    expect(guardAt).toBeGreaterThan(-1);
    expect(captureAt).toBeGreaterThan(-1);
    // This ordering is the whole fix: capture must never be taken for a control.
    expect(guardAt).toBeLessThan(captureAt);
  });

  it('never captures for a control, so a control click still reaches its onClick', () => {
    const block = onPointerDownBlock();
    const guardAt = block.indexOf('if (onFloatingControl)');
    const captureAt = block.indexOf('e.currentTarget.setPointerCapture(e.pointerId)');
    // Everything between the guard and the capture must contain the guard's own
    // `return` — i.e. the capture is unreachable for a control press.
    expect(block.slice(guardAt, captureAt)).toMatch(/\breturn\b/);
    expect(block.slice(guardAt, captureAt)).toContain("recordDragEvent('pointerdown-ignored-overlay'");
  });

  it('the inspector root no longer blanket-stops chart pointer events', () => {
    // Root-level stopPropagation is what made the overlay swallow every press.
    expect(code).not.toMatch(/className="kl-inspector"[\s\S]{0,400}?onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/);
  });
});

describe('Beta 0.1.18 — inspector is not clipped by a short panel', () => {
  it('caps its own height and scrolls instead of overflowing the plot', () => {
    expect(css).toMatch(/\.kl-inspector\s*\{[^}]*max-height:\s*calc\(100% - 8px\)/);
    expect(css).toMatch(/\.kl-inspector\s*\{[^}]*overflow-y:\s*auto/);
  });

  it('only real controls opt back into pointer events', () => {
    // Background / rows / title must stay transparent so a level hitband
    // underneath remains draggable.
    expect(css).toMatch(/\.kl-inspector button,[\s\S]{0,120}?pointer-events:\s*auto/);
    expect(css).not.toMatch(/\.kl-inspector\s+>\s+\*\s*\{[^}]*pointer-events:\s*auto/);
  });
});

describe('Beta 0.1.18 — delete path reaches the store', () => {
  it('records a delete-click before calling through to the workspace', () => {
    const start = code.indexOf('const deleteLevel = () => {');
    expect(start).toBeGreaterThan(-1);
    const block = code.slice(start, code.indexOf('};', start));
    expect(block).toContain("recordDragEvent('delete-click'");
    expect(block).toContain('onDeleteLevel?.(selectedLevel.id)');
    // The diagnostic must come first: an absent log entry while the user
    // pressed DELETE proves the click never reached the handler.
    expect(block.indexOf("recordDragEvent('delete-click'")).toBeLessThan(block.indexOf('onDeleteLevel'));
  });
});
