/// <reference types="node" />
/**
 * Beta 0.1.25 — KEY-LEVEL UI POLISH regression cover.
 *
 * These are SOURCE-LEVEL assertions because `CandleChart` cannot be mounted in this suite
 * (no jsdom, real ResizeObserver). Each assertion pins a structural guarantee whose removal
 * would reintroduce the reported symptom:
 *
 *  - Ctrl+left-click wired into the pointer state machine (create on click, not drag).
 *  - Ordinary click on empty space deselects the selected level.
 *  - The setup indicator is ONE dot carrying the level's setup-state colour (from the shared
 *    `setupStateColor` mapping): Volcano + Hammer is a single BLUE dot, never two dots.
 *  - The colour language is the five-state mapping: no-setup yellow #FFD51F, Volcano green,
 *    Hammer purple, Floor Break red, Volcano + Hammer blue; unsupported combinations fall
 *    back to yellow. The colour is INDEPENDENT of armed/disarmed (the line dash carries the
 *    armed state). Setup colours stay distinct from trade overlays.
 *  - The H-LINE toolbar path stays available as the alternative to Ctrl+click.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
);

describe('Ctrl+click creation wiring', () => {
  it('records a Ctrl+click pending on pointer-down (not a drag creation)', () => {
    expect(SOURCE).toContain('pendingCtrlClick');
    expect(SOURCE).toContain('ctrlCreateRef');
    // The Ctrl branch mirrors the Shift branch: press recorded, creation deferred.
    const ctrlBranch = SOURCE.slice(SOURCE.indexOf('if (e.ctrlKey)'), SOURCE.indexOf('if (hlineActive)'));
    expect(ctrlBranch).toContain('ctrlCreateRef.current = pendingCtrlClick');
    // Snap to the instrument tick size, same helper the H-LINE tool uses.
    expect(ctrlBranch).toContain('snapPrice(yToPrice(');
  });

  it('cancels the pending Ctrl+click when the pointer drags', () => {
    const move = SOURCE.slice(SOURCE.indexOf('const onPointerMove'), SOURCE.indexOf('const onPointerUp'));
    expect(move).toContain('ctrlCreateRef.current = null');
    expect(move).toContain('gestureBecameDrag(ct');
  });

  it('commits exactly one level on pointer-up via resolveCtrlClick', () => {
    const up = SOURCE.slice(SOURCE.indexOf('const onPointerUp'), SOURCE.indexOf('const onPointerLeave'));
    expect(up).toContain('resolveCtrlClick(');
    expect(up).toContain('onCreateLevel?.(decision.price)');
  });

  it('keeps the H-LINE toolbar creation path as the alternative', () => {
    // H-LINE is a CLICK gesture too: it records a candidate on press and commits on
    // pointer-up. The BEHAVIOUR is covered by `keyLevelGesture.test.ts` (the decision
    // module the handler calls) and by `interaction-test/native-keylevel.test.mjs`
    // (real browser pointer events). This pin is deliberately narrow: it fails if the
    // component stops CONSUMING the candidate, which is exactly the D1 regression
    // (a recorded press that nothing ever resolved, so the tool silently did nothing).
    const up = SOURCE.slice(SOURCE.indexOf('const onPointerUp'), SOURCE.indexOf('const onPointerLeave'));
    expect(up).toContain('const hc = createRef.current;');
    expect(up).toContain('resolveHlineClick({ pending: hc, hlineActiveOnUp: !!hlineActive })');
    expect(up).toContain('onCreateLevel?.(decision.price)');
    // Select + leave the tool only when the store returned a real identity.
    expect(up).toContain('completeHlineCreation(createdLevelId, selectLevel');
  });
});

describe('click empty space deselects', () => {
  it('an ordinary click that lands away from every level clears the selection', () => {
    const up = SOURCE.slice(SOURCE.indexOf('const onPointerUp'), SOURCE.indexOf('const onPointerLeave'));
    expect(up).toContain('const nearLevel = findNearLevel(');
    expect(up).toContain('selectLevel(null)');
  });

  it('the deselect guard is reachable for an empty click (not gated on levelId)', () => {
    // Regression: the block used to be gated on `lvl.levelId !== null`, which is never
    // true at that point (a level hit already returned), so deselect was dead code.
    const up = SOURCE.slice(SOURCE.indexOf('const onPointerUp'), SOURCE.indexOf('const onPointerLeave'));
    expect(up).not.toContain('!lvl.moved && lvl.levelId !== null');
    expect(up).toContain('!lvl.moved && !panned');
  });

  it('a PAN past the click threshold does NOT deselect', () => {
    const up = SOURCE.slice(SOURCE.indexOf('const onPointerUp'), SOURCE.indexOf('const onPointerLeave'));
    // The pan records the crossed drag threshold in its own `moved` flag during pointermove, and
    // the deselect is gated on that flag, so a pan can never be mistaken for a click.
    expect(up).toContain('const panned = panPress?.moved ?? false;');
    expect(up).toContain('!lvl.moved && !panned');
  });

  it('the level remains rendered after deselection (only the handle/editor hides)', () => {
    // The key-level render block is unconditional on selection; selection only changes style.
    const render = SOURCE.slice(SOURCE.indexOf('keyLevels.map((level)'), SOURCE.indexOf('PAPER STOP LINES'));
    expect(render).toContain('const selected = level.id === selectedLevel?.id;');
    // The line is always drawn; `selected` only widens the stroke.
    expect(render).toContain('strokeWidth={selected ? 1.4 : 1}');
  });
});

describe('setup indicator: ONE dot carries the setup-state colour', () => {
  it('renders a single indicator dot keyed to the setup-state mapping', () => {
    const render = SOURCE.slice(SOURCE.indexOf('keyLevels.map((level)'), SOURCE.indexOf('PAPER STOP LINES'));
    expect(render).toContain('fill={setupStateColor(level.setupPermission ?? [])}');
    // The old per-setup fan-out is gone: no `.map(` of circles, no per-setup helper and no
    // idx-based horizontal layout. Volcano + Hammer is ONE blue dot, never two indicators.
    expect(render).not.toContain('(level.setupPermission ?? []).map(');
    expect(render).not.toContain('setupIndicatorColor(');
    expect(render).not.toContain('idx * 12');
  });

  it('takes its colour from the shared five-state mapping module', () => {
    // The chart imports setupStateColor from the one shared module (it may also import
    // setupStateLabel from the same module for the compact indicator text).
    expect(SOURCE).toMatch(/import \{[^}]*\bsetupStateColor\b[^}]*\} from '\.\.\/setupStateColor';/);
    const fn = SOURCE.slice(SOURCE.indexOf('function getLevelColor'), SOURCE.indexOf('const clamp'));
    expect(fn).toContain('return setupStateColor(level.setupPermission ?? []);');
  });
});

describe('colour language: five-state setup mapping', () => {
  it('the level colour is setup-only; armed/disarmed is NOT part of it', () => {
    const fn = SOURCE.slice(SOURCE.indexOf('function getLevelColor'), SOURCE.indexOf('const clamp'));
    // The colour ignores armed/disarmed entirely: no GRAY early-return, no armed branch.
    expect(fn).not.toContain('if (!level.armed)');
    expect(fn).not.toContain('GRAY');
    expect(fn).toContain('return setupStateColor(level.setupPermission ?? []);');
    expect(SOURCE).not.toContain('const GRAY');
  });

  it('armed/disarmed is communicated separately by the line dash, not the colour', () => {
    const render = SOURCE.slice(SOURCE.indexOf('keyLevels.map((level)'), SOURCE.indexOf('PAPER STOP LINES'));
    expect(render).toContain('strokeDasharray={level.armed ? (level.enabled ?');
    // The setup indicator dot carries NO armed flag, so the colour cannot be lost on disarm.
    expect(render).toContain('fill={setupStateColor(level.setupPermission ?? [])}');
    expect(render).not.toContain('setupStateColor(level.setupPermission ?? [], level.armed');
  });

  it('the per-setup constants/helper are gone (superseded by the shared mapping)', () => {
    expect(SOURCE).not.toContain('const SETUP_VOLCANO');
    expect(SOURCE).not.toContain('const SETUP_HAMMER');
    expect(SOURCE).not.toContain('const SETUP_FLOOR_BREAK');
    expect(SOURCE).not.toContain('const SETUP_NONE');
    expect(SOURCE).not.toContain('function setupIndicatorColor');
  });

  it('defines exactly the five setup-state colours in the shared module', () => {
    const shared = readFileSync(
      join(process.cwd(), 'src', 'components', 'setupStateColor.ts'),
      'utf8'
    );
    expect(shared).toContain("const SETUP_STATE_YELLOW = '#FFD51F'");
    expect(shared).toContain("const SETUP_STATE_GREEN = '#22C55E'");
    expect(shared).toContain("const SETUP_STATE_PURPLE = '#A855F7'");
    expect(shared).toContain("const SETUP_STATE_RED = '#EF4444'");
    expect(shared).toContain("const SETUP_STATE_BLUE = '#3B82F6'");
    // The old cyan Floor Break colour is fully retired.
    expect(shared).not.toContain('#06B6D4');
  });

  it('trade STOP overlay is labelled and cannot be confused with a setup indicator', () => {
    // Paper-stop lines carry an explicit "STOP ..." label plus a price box.
    expect(SOURCE).toContain('STOP {stop.direction');
  });
});
