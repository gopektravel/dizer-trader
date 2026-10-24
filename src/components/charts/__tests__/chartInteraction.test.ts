/// <reference types="node" />
/**
 * Beta 0.1.9 — chart navigation ROUTING and editor synchronization.
 *
 * These are source-level assertions, because the units under test are effects inside large
 * components (`CandleChart`, `DizerWorkspace`) that are impractical to mount in this suite
 * (no jsdom). Each assertion pins a structural guarantee whose regression would reintroduce the
 * symptoms: dragging causing workspace renders, navigation firing in text fields, or a drag
 * clobbering an in-progress price edit.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const workspace = strip(read('src/components/workspace/DizerWorkspace.tsx'));
const chart = strip(read('src/components/charts/CandleChart.tsx'));

describe('navigation routing (workspace)', () => {
  it('installs exactly ONE document keydown listener for the whole workspace', () => {
    // Three charts each register a target; N listeners would dispatch N times.
    expect(workspace).toContain("document.addEventListener('keydown', onKeyDown, true)");
    expect((workspace.match(/document\.addEventListener\('keydown'/g) ?? []).length).toBe(1);
  });

  it('routes to the ACTIVE chart target', () => {
    expect(workspace).toContain('getActiveChartTarget()');
    expect(workspace).toContain('chartNavAction(');
    expect(workspace).toContain('target.zoom(');
    expect(workspace).toContain('target.scroll(');
    expect(workspace).toContain('target.scrollFast(');
  });

  it('passes editableTarget through so typing suppresses navigation', () => {
    // Computed ONCE per event and handed to both key decisions (chart navigation and the
    // Ctrl+B backfill retry) — neither may recompute it and risk diverging.
    expect(workspace).toContain('const editableTarget = isEditableTarget(e.target);');
    expect(workspace).toContain('editableTarget,');
  });

  it('keeps the existing toolbar buttons and hotkeys untouched', () => {
    for (const cls of ['hline-toggle', 'ws-reset-layout', 'ws-fullscreen-toggle', 'ws-paper-toggle']) {
      expect(workspace).toContain(cls);
    }
    expect(workspace).toContain('useFullscreenHotkeys');
  });

  it('removes the visible Ctrl+K toolbar hint while the Ctrl+K shortcut still works (0.1.25)', () => {
    // The always-visible toolbar chip is gone.
    expect(workspace).not.toContain('ws-symbol-hint');
    // The Ctrl+K key decision is preserved in the shared module.
    const keys = read('src/components/charts/symbolEntryKeys.ts');
    expect(keys).toContain("key.toLowerCase() === 'k'");
    expect(keys).toContain("type: 'open'");
  });
});

describe('chart activation', () => {
  it('marks the chart active on its own pointer-down, before any capture', () => {
    const down = chart.indexOf('const onPointerDown');
    expect(down).toBeGreaterThan(-1);
    const block = chart.slice(down, down + 800);
    expect(block).toContain('setActiveChart(chartOwner)');
  });

  it('registers/unregisters its navigation target with the shared registry', () => {
    expect(chart).toContain('registerChartTarget(');
    expect(chart).toContain('changeTimeZoom(');
    expect(chart).toContain('scrollViewBySteps(');
  });

  it('anchors keyboard zoom on the window centre, not on a rebuilt bar array', () => {
    const start = chart.indexOf('const navigationZoom');
    expect(start).toBeGreaterThan(-1);
    const block = chart.slice(start, start + 1600);
    expect(block).toContain('const frac = 0.5');
    expect(block).toContain('setView(');
    // The bars themselves are never rebuilt: only count/start change.
    expect(block).not.toContain('bars.slice');
  });
});

describe('editor synchronization during a drag', () => {
  it('reseeds the editor draft ONLY when the selection changes, never on a drag commit', () => {
    // The draft effect is keyed on selectedLevelId alone, so a price write during a drag cannot
    // clobber a price the user is typing.
    const start = chart.indexOf('setDraft(');
    const block = chart.slice(start, start + 400);
    expect(block).toContain('String(selectedLevel.price)');
    // The dependency list must be the selection id only.
    const depsIdx = chart.indexOf('}, [selectedLevelId]);', start);
    expect(depsIdx).toBeGreaterThan(start);
    expect(depsIdx).toBeLessThan(start + 700);
  });

  it('renders the editor only on the owning chart', () => {
    expect(chart).toContain('editorOwnsSelection');
    expect(chart).toContain('chartOwnsLevelEditor(');
  });

  it('snaps the dragged price but writes the inspector value exactly', () => {
    // Drag: snapPrice. Inspector commit: exact parse, no snapping.
    expect(chart).toContain('snapPrice(yToPrice(');
    const commit = chart.indexOf('const commitPrice = ()');
    expect(commit).toBeGreaterThan(-1);
    const block = chart.slice(commit, commit + 700);
    expect(block).toContain('Number.parseFloat(draft.price)');
    expect(block).not.toContain('snapPrice');
  });
});

describe('key-level identity is preserved by a drag', () => {
  it('a drag updates the price only — never the id, permission or ARMED state', () => {
    // The workspace action passes a price-only patch; `updateKeyLevel` spreads the existing level
    // so id / setupPermission / armed / enabled / monitoring are carried across untouched.
    const ws = read('src/components/workspace/DizerWorkspace.tsx');
    expect(ws).toContain("keyLevels.updateKeyLevel(view.symbol, levelId, { price })");
    const levels = read('src/universe/keyLevels.ts');
    expect(levels).toContain('const updated: KeyLevel = { ...level,');
  });
});

/**
 * Beta 0.1.25 — CHART PAN/ZOOM INTERACTION regression.
 *
 * The reported failure: moving the mouse panned the chart, and the view kept following the
 * pointer after the button was released. The fix gates panning on an INTENTIONAL drag and
 * re-checks that intent on EVERY pointermove (gesture active, matching pointer, primary button
 * currently held, drag threshold crossed) — never on a sticky flag alone. These are source-level
 * assertions because the handlers live inside a large component that is impractical to mount.
 */
describe('chart pan/zoom interaction (0.1.25 regression)', () => {
  // The single guard on the pan branch inside onPointerMove.
  const PAN_MOVE_GUARD =
    'if (drag && drag.active && cfg && drag.pointerId === e.pointerId && (e.buttons & 1)) {';

  it('every pointermove requires gesture + pointer + HELD primary button + crossed threshold', () => {
    expect(chart).toContain(PAN_MOVE_GUARD);
    const start = chart.indexOf(PAN_MOVE_GUARD);
    const block = chart.slice(start, start + 700);
    // The threshold is (re)checked here; a sticky "moved" alone is not enough because the outer
    // guard also re-checks the held button on every move.
    expect(block).toContain('drag.moved = true');
    expect(block).toContain('if (drag.moved) {');
    // The view is only written INSIDE the moved guard, so hover/click can never pan.
    expect(block).toContain('setView(');
    // The held-button bit test is part of the guard itself.
    expect(PAN_MOVE_GUARD).toContain('(e.buttons & 1)');
    // A matching pointer id is required, so a different pointer cannot drive this pan.
    expect(PAN_MOVE_GUARD).toContain('drag.pointerId === e.pointerId');
  });

  it('a pan press records the pointer id and starts un-moved (a click stays pinned)', () => {
    const press = chart.indexOf('dragRef.current = {');
    expect(press).toBeGreaterThan(-1);
    const block = chart.slice(press, press + 240);
    expect(block).toContain('active: true');
    expect(block).toContain('pointerId: e.pointerId');
    expect(block).toContain('moved: false');
    expect(block).toContain('startAtPress: cfg.start');
    // Pressing must not, by itself, write the view: a click never unpins the viewport.
    expect(block).not.toContain('setView(');
  });

  it('pointerup ends the pan for its own pointer but keeps empty-space deselection', () => {
    const up = chart.indexOf('const panPress = dragRef.current;');
    expect(up).toBeGreaterThan(-1);
    const block = chart.slice(up, up + 900);
    // A pan (moved) must NOT be treated as a click; only a real empty-space click deselects.
    expect(block).toContain('const panned = panPress?.moved ?? false;');
    expect(block).toContain('if (clickPt && !lvl.moved && !panned) {');
    expect(block).toContain('selectLevel(null)');
    // The pan gesture is cleared on release, so hover afterwards cannot pan.
    expect(block).toContain('dragRef.current = null');
  });

  it('pointercancel and lostpointercapture clear only the MATCHING pointer', () => {
    const cancelStart = chart.indexOf('const onPointerCancel');
    const lostStart = chart.indexOf('const onLostPointerCapture');
    expect(cancelStart).toBeGreaterThan(-1);
    expect(lostStart).toBeGreaterThan(cancelStart);
    const cancelBlock = chart.slice(cancelStart, lostStart);
    const lostBlock = chart.slice(lostStart, chart.indexOf('const onContextMenu'));
    for (const block of [cancelBlock, lostBlock]) {
      expect(block).toContain('dragRef.current.pointerId === e.pointerId');
      expect(block).toContain('dragRef.current = null');
    }
    // Neither cancels a pan that belongs to a DIFFERENT pointer.
    expect(cancelBlock).not.toContain('dragRef.current.active');
    expect(lostBlock).not.toContain('dragRef.current.active');
  });

  it('pointerleave does NOT terminate a legitimate captured pan', () => {
    const leaveStart = chart.indexOf('const onPointerLeave');
    expect(leaveStart).toBeGreaterThan(-1);
    const block = chart.slice(leaveStart, chart.indexOf('const cancelLevelDrag'));
    expect(block).not.toContain('dragRef.current = null');
    expect(block).not.toContain('setDragging(false)');
  });

  it('a wheel zoom never starts or continues a pan', () => {
    const wheelStart = chart.indexOf('const onWheel');
    expect(wheelStart).toBeGreaterThan(-1);
    const block = chart.slice(wheelStart, chart.indexOf('}, [ref, zoomAt])'));
    // Zooming ends any in-flight pan first, then zooms anchored on the cursor.
    expect(block).toContain('dragRef.current = null');
    expect(block).toContain('zoomAt(');
    // A wheel is never a pan press.
    expect(block).not.toContain('dragRef.current = {');
  });
});
