/// <reference types="node" />
/**
 * REGRESSION COVER — Shift+click key-level creation is a CLICK, never a DRAG.
 *
 * The bug this file exists to prevent: creating the level on pointer-DOWN. That makes the
 * gesture indistinguishable from a drag — pressing Shift and moving the pointer would drop
 * a level the instant the button went down, at the press coordinate, before the user could
 * express "this is a pan". The fix records the press, tracks movement, and commits ONE
 * level on pointer-UP only if the gesture stayed a click.
 *
 * These tests exercise the pure decision module directly (`keyLevelGesture.ts`), which is
 * the same code `CandleChart` runs — so a passing suite is evidence about the real
 * interaction, not a re-implementation of it.
 */

import { describe, expect, it } from 'vitest';
import {
  CLICK_MAX_PX,
  DBL_CLICK_MS,
  gestureBecameDrag,
  pendingShiftClick,
  resolveShiftClick,
  pendingCtrlClick,
  resolveCtrlClick,
  pendingHlineClick,
  resolveHlineClick,
} from '../keyLevelGesture';

const at = (over: Partial<Parameters<typeof pendingShiftClick>[0]> = {}) =>
  pendingShiftClick({
    nowMs: 10_000,
    lastCreateMs: 0,
    pressX: 200,
    pressY: 150,
    price: 123.45,
    ...over,
  });

describe('Shift+click gesture: begin', () => {
  it('records a pending creation with the press coordinates and price', () => {
    const pending = at();
    expect(pending).toEqual({ pressX: 200, pressY: 150, price: 123.45 });
  });

  it('refuses a second press inside the double-click window', () => {
    const pending = at({ nowMs: 10_000, lastCreateMs: 10_000 - (DBL_CLICK_MS - 1) });
    expect(pending).toBeNull();
  });

  it('allows a press once the double-click window has elapsed', () => {
    const pending = at({ nowMs: 10_000, lastCreateMs: 10_000 - DBL_CLICK_MS });
    expect(pending).not.toBeNull();
  });

  it('refuses a non-finite or non-positive price', () => {
    expect(at({ price: Number.NaN })).toBeNull();
    expect(at({ price: 0 })).toBeNull();
    expect(at({ price: -1 })).toBeNull();
  });

  it('refuses a non-finite press point', () => {
    expect(at({ pressX: Number.NaN })).toBeNull();
    expect(at({ pressY: Number.POSITIVE_INFINITY })).toBeNull();
  });
});

describe('Shift+click gesture: drag detection', () => {
  it('does NOT treat a stationary pointer as a drag', () => {
    const pending = at()!;
    expect(gestureBecameDrag(pending, 200, 150)).toBe(false);
  });

  it('does NOT treat movement within the click threshold as a drag', () => {
    const pending = at()!;
    expect(gestureBecameDrag(pending, 200 + CLICK_MAX_PX, 150)).toBe(false);
    expect(gestureBecameDrag(pending, 200, 150 + CLICK_MAX_PX)).toBe(false);
  });

  it('treats movement past the threshold on EITHER axis as a drag', () => {
    const pending = at()!;
    expect(gestureBecameDrag(pending, 200 + CLICK_MAX_PX + 1, 150)).toBe(true);
    expect(gestureBecameDrag(pending, 200, 150 - (CLICK_MAX_PX + 1))).toBe(true);
  });

  it('detects a diagonal drag past the threshold', () => {
    const pending = at()!;
    expect(gestureBecameDrag(pending, 200 + CLICK_MAX_PX + 1, 150 + CLICK_MAX_PX + 1)).toBe(true);
  });
});

describe('Shift+click gesture: resolve on pointer-up', () => {
  it('creates exactly one level at the RECORDED press price when it stayed a click', () => {
    const pending = at({ price: 98.76 })!;
    const decision = resolveShiftClick({ pending, shiftKeyOnUp: true });
    expect(decision).toEqual({ create: true, price: 98.76 });
  });

  it('creates NOTHING when the pending was cancelled by a drag (pending is null)', () => {
    // This is the exact state onPointerMove leaves behind when the gesture became a drag.
    const decision = resolveShiftClick({ pending: null, shiftKeyOnUp: true });
    expect(decision).toEqual({ create: false });
  });

  it('creates NOTHING when Shift was released before pointer-up', () => {
    const pending = at()!;
    const decision = resolveShiftClick({ pending, shiftKeyOnUp: false });
    expect(decision).toEqual({ create: false });
  });

  it('the resolved price is the press price, independent of release position', () => {
    // The pending carries the press price; resolution cannot read a release coordinate.
    const pending = at({ pressX: 10, pressY: 10, price: 55.5 })!;
    const decision = resolveShiftClick({ pending, shiftKeyOnUp: true });
    expect(decision.create && decision.price).toBe(55.5);
  });
});

describe('Shift+click gesture: exactly-one semantics across a double-click', () => {
  it('a press inside the double-click window yields no pending, so the second click is ignored', () => {
    const first = at({ nowMs: 10_000, lastCreateMs: 0 })!;
    // The first click commits and stamps lastCreateMs.
    const decision1 = resolveShiftClick({ pending: first, shiftKeyOnUp: true });
    expect(decision1.create).toBe(true);
    const lastCreate = 10_000;
    // The second click of the double-click lands 100ms later: refused.
    const second = at({ nowMs: 10_100, lastCreateMs: lastCreate });
    expect(second).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Beta 0.1.23 - Ctrl+left-click creates a key level, exactly like Shift+click.
//
// The gesture must be a CLICK, never a DRAG: a Ctrl+drag pans/does not create, and
// the price is captured at PRESS time so release position cannot move it.
// ---------------------------------------------------------------------------

const ctrlAt = (over: Partial<Parameters<typeof pendingCtrlClick>[0]> = {}) =>
  pendingCtrlClick({
    nowMs: 10_000,
    lastCreateMs: 0,
    pressX: 200,
    pressY: 150,
    price: 123.45,
    ...over,
  });

describe('Ctrl+click gesture: begin', () => {
  it('records a pending creation with the press coordinates and price', () => {
    expect(ctrlAt()).toEqual({ pressX: 200, pressY: 150, price: 123.45 });
  });

  it('refuses a second press inside the double-click window', () => {
    expect(ctrlAt({ nowMs: 10_000, lastCreateMs: 10_000 - (DBL_CLICK_MS - 1) })).toBeNull();
  });

  it('allows a press once the double-click window has elapsed', () => {
    expect(ctrlAt({ nowMs: 10_000, lastCreateMs: 10_000 - DBL_CLICK_MS })).not.toBeNull();
  });

  it('refuses a non-finite or non-positive price (tick snap must yield a real price)', () => {
    expect(ctrlAt({ price: Number.NaN })).toBeNull();
    expect(ctrlAt({ price: 0 })).toBeNull();
    expect(ctrlAt({ price: -1 })).toBeNull();
  });

  it('refuses a non-finite press point', () => {
    expect(ctrlAt({ pressX: Number.NaN })).toBeNull();
    expect(ctrlAt({ pressY: Number.POSITIVE_INFINITY })).toBeNull();
  });
});

describe('Ctrl+click gesture: drag detection cancels creation', () => {
  it('does NOT treat a stationary pointer as a drag', () => {
    expect(gestureBecameDrag(ctrlAt()!, 200, 150)).toBe(false);
  });

  it('does NOT treat movement within the click threshold as a drag', () => {
    const pending = ctrlAt()!;
    expect(gestureBecameDrag(pending, 200 + CLICK_MAX_PX, 150)).toBe(false);
    expect(gestureBecameDrag(pending, 200, 150 + CLICK_MAX_PX)).toBe(false);
  });

  it('treats movement past the threshold on EITHER axis as a Ctrl+drag', () => {
    const pending = ctrlAt()!;
    expect(gestureBecameDrag(pending, 200 + CLICK_MAX_PX + 1, 150)).toBe(true);
    expect(gestureBecameDrag(pending, 200, 150 - (CLICK_MAX_PX + 1))).toBe(true);
  });
});

describe('Ctrl+click gesture: resolve on pointer-up', () => {
  it('creates exactly one level at the RECORDED press price when it stayed a click', () => {
    const pending = ctrlAt({ price: 98.76 })!;
    expect(resolveCtrlClick({ pending, ctrlKeyOnUp: true })).toEqual({ create: true, price: 98.76 });
  });

  it('creates NOTHING for a Ctrl+drag (pending cancelled to null)', () => {
    expect(resolveCtrlClick({ pending: null, ctrlKeyOnUp: true })).toEqual({ create: false });
  });

  it('creates NOTHING when Ctrl was released before pointer-up', () => {
    expect(resolveCtrlClick({ pending: ctrlAt()!, ctrlKeyOnUp: false })).toEqual({ create: false });
  });

  it('the resolved price is the press price, independent of release position', () => {
    const pending = ctrlAt({ pressX: 10, pressY: 10, price: 55.5 })!;
    const decision = resolveCtrlClick({ pending, ctrlKeyOnUp: true });
    expect(decision.create && decision.price).toBe(55.5);
  });
});

/**
 * H-LINE (D1) — the toolbar tool is a CLICK gesture with the same contract as Shift/Ctrl.
 *
 * These cases execute the actual event sequence the component runs: the press records a
 * candidate, every pointer-move either keeps or cancels it, and pointer-up resolves it.
 * Nothing here re-implements the handler — the component calls these same functions.
 */
const hlineAt = (over: Partial<Parameters<typeof pendingHlineClick>[0]> = {}) =>
  pendingHlineClick({
    nowMs: 10_000,
    lastCreateMs: 0,
    pressX: 200,
    pressY: 150,
    price: 123.45,
    insidePlot: true,
    ...over,
  });

/** Replays a real pointer sequence against the module and returns the commit decision. */
function playHlineClick(
  presses: Array<{ x: number; y: number; price: number; insidePlot?: boolean }>,
  moves: Array<{ x: number; y: number }>,
  up: { hlineActiveOnUp: boolean }
) {
  let pending = pendingHlineClick({
    nowMs: 10_000,
    lastCreateMs: 0,
    pressX: presses[0].x,
    pressY: presses[0].y,
    price: presses[0].price,
    insidePlot: presses[0].insidePlot ?? true,
  });
  for (const m of moves) {
    if (pending && gestureBecameDrag(pending, m.x, m.y)) pending = null;
  }
  return resolveHlineClick({ pending, hlineActiveOnUp: up.hlineActiveOnUp });
}

describe('H-LINE gesture: begin', () => {
  it('records the clicked price and press coordinates inside the plot', () => {
    expect(hlineAt()).toEqual({ pressX: 200, pressY: 150, price: 123.45 });
  });

  it('refuses a press outside the price plot (axis / header / volume pane)', () => {
    expect(hlineAt({ insidePlot: false })).toBeNull();
  });

  it('refuses a second press inside the double-click window', () => {
    expect(hlineAt({ nowMs: 10_000, lastCreateMs: 10_000 - (DBL_CLICK_MS - 1) })).toBeNull();
  });

  it('refuses a press whose price is not usable', () => {
    expect(hlineAt({ price: 0 })).toBeNull();
    expect(hlineAt({ price: Number.NaN })).toBeNull();
  });
});

describe('H-LINE gesture: resolve on pointer-up', () => {
  it('one press + one release creates exactly one level at the clicked price', () => {
    expect(playHlineClick([{ x: 200, y: 150, price: 123.45 }], [], { hlineActiveOnUp: true }))
      .toEqual({ create: true, price: 123.45 });
  });

  it('a drag past the click threshold creates NOTHING (pending cancelled by motion)', () => {
    expect(
      playHlineClick(
        [{ x: 200, y: 150, price: 123.45 }],
        [{ x: 200, y: 150 + (CLICK_MAX_PX + 1) }],
        { hlineActiveOnUp: true }
      )
    ).toEqual({ create: false });
  });

  it('tiny jitter inside the click threshold still creates, at the PRESS price', () => {
    expect(
      playHlineClick(
        [{ x: 200, y: 150, price: 123.45 }],
        [{ x: 200 + CLICK_MAX_PX, y: 150 - CLICK_MAX_PX }],
        { hlineActiveOnUp: true }
      )
    ).toEqual({ create: true, price: 123.45 });
  });

  it('creates NOTHING when the tool was switched off before pointer-up', () => {
    expect(playHlineClick([{ x: 200, y: 150, price: 123.45 }], [], { hlineActiveOnUp: false }))
      .toEqual({ create: false });
  });

  it('a press that never became a candidate creates nothing', () => {
    expect(resolveHlineClick({ pending: null, hlineActiveOnUp: true })).toEqual({ create: false });
  });
});
