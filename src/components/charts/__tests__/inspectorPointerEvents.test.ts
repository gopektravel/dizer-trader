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

/** The `onPointerUp` handler body, sliced to the next handler declaration. */
function onPointerUpBlock(): string {
  const start = code.indexOf('const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {');
  expect(start).toBeGreaterThan(-1);
  const end = code.indexOf('const onPointerLeave = ', start);
  expect(end).toBeGreaterThan(start);
  return code.slice(start, end);
}

/** The shared floating-control predicate — ONE selector list for press and release. */
function floatingControlHelper(): string {
  const start = code.indexOf('const isFloatingControlTarget =');
  expect(start).toBeGreaterThan(-1);
  const end = code.indexOf('const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {', start);
  expect(end).toBeGreaterThan(start);
  return code.slice(start, end);
}

describe('Beta 0.1.18 — inspector presses must not claim the chart gesture', () => {
  it('returns early for a press that belongs to a floating control', () => {
    const block = onPointerDownBlock();
    expect(block).toContain('isFloatingControlTarget(e.target)');
    expect(block).toContain('if (onFloatingControl)');
    // The selector list lives in exactly one place (shared with the pointer-up guard).
    expect(floatingControlHelper()).toContain(
      "target.closest('.kl-inspector, .chart-indicator-menu, .chart-candle-inspect')"
    );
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

/**
 * D2 (Beta 0.1.13 native audit) — A MOUSE RELEASE ON THE INSPECTOR MUST NOT DESELECT.
 *
 * The inspector is a child of `.chart-svg-wrap`, so a real release on PRICE / STRATEGY /
 * ARM / DISARM / DELETE bubbles into the chart's `onPointerUp`. The empty-space branch
 * there called `selectLevel(null)` before the browser dispatched `click`, so the inspector
 * unmounted first and the control's handler never ran: ARM and STRATEGY were unreachable
 * by mouse and the level could never be armed. 0.1.18 fixed the pointer-DOWN half (capture)
 * but not the pointer-UP half, which is this guard.
 *
 * The behavioural proof is `interaction-test/native-keylevel.test.mjs` (real mouse events,
 * real store) plus the native Windows run recorded in `BETA_0.1.13_REPORT.md`.
 */
describe('D2 — a release on a floating control must not clear the selection', () => {
  it('the pointer-up guard runs BEFORE the empty-space deselect', () => {
    const up = onPointerUpBlock();
    const guardAt = up.indexOf('if (isFloatingControlTarget(e.target)) {');
    const deselectAt = up.indexOf('selectLevel(null)');
    expect(guardAt).toBeGreaterThan(-1);
    expect(deselectAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(deselectAt);
  });

  it('the guard RETURNS before any selection or drag state changes', () => {
    const up = onPointerUpBlock();
    const guardAt = up.indexOf('if (isFloatingControlTarget(e.target)) {');
    const returnAt = up.indexOf('return;', guardAt);
    const deselectAt = up.indexOf('selectLevel(null)', guardAt);
    expect(returnAt).toBeGreaterThan(guardAt);
    expect(returnAt).toBeLessThan(deselectAt);
  });

  it('press and release share ONE floating-control predicate', () => {
    expect(onPointerDownBlock()).toContain('isFloatingControlTarget(e.target)');
    expect(onPointerUpBlock()).toContain('isFloatingControlTarget(e.target)');
  });

  it('the guard covers the inspector, the indicator menu and the candle inspector', () => {
    const helper = floatingControlHelper();
    for (const sel of ['.kl-inspector', '.chart-indicator-menu', '.chart-candle-inspect']) {
      expect(helper).toContain(sel);
    }
  });
});
