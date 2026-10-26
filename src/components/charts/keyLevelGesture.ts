/**
 * Paper Party — key-level pointer gestures (pure, non-React)
 *
 * The chart's Shift+left-click level creation is a small state machine that is easy to
 * get wrong and impossible to observe in a screenshot:
 *
 *   press  → record the press position and the price under it
 *   move   → a real drag must CANCEL the pending creation (never create after a drag)
 *   up     → create exactly one level, at the RECORDED press price, only if the gesture
 *            stayed a click and Shift is still held
 *
 * Keeping it here rather than inline in `CandleChart` is what makes "Shift+drag creates
 * nothing" and "exactly one level per click" unit-testable without a DOM: the component
 * owns the pointer plumbing, this module owns the decision.
 *
 * The price is captured at PRESS time and carried through, so the created level sits at
 * the coordinate the user pressed — not at wherever the pointer happened to be released.
 */

/** Max pointer travel (px) for a press to still count as a click. */
export const CLICK_MAX_PX = 4;

/** Min gap (ms) between two create-actions so a double-click makes ONE level, not two. */
export const DBL_CLICK_MS = 350;

/** A pending Shift+click, recorded on pointer-down. */
export interface ShiftClickPending {
  /** Plot-local press coordinates, for the movement threshold. */
  readonly pressX: number;
  readonly pressY: number;
  /** Snapped price under the press, captured once so release position cannot move it. */
  readonly price: number;
}

/** A pending Ctrl+click, recorded on pointer-down. */
export interface CtrlClickPending {
  /** Plot-local press coordinates, for the movement threshold. */
  readonly pressX: number;
  readonly pressY: number;
  /** Snapped price under the press, captured once so release position cannot move it. */
  readonly price: number;
}

/**
 * A pending H-LINE click, recorded on pointer-down while the toolbar tool is engaged.
 *
 * Same contract as Shift/Ctrl: the price is snapped at PRESS time, so the level lands on
 * the price the user clicked even if the pointer drifts a pixel or two before release.
 */
export interface HlineClickPending {
  /** Plot-local press coordinates, for the movement threshold. */
  readonly pressX: number;
  readonly pressY: number;
  /** Snapped price under the press, captured once so release position cannot move it. */
  readonly price: number;
}

/**
 * Record a pending Shift+click from explicit press coordinates.
 *
 * Refused when a double-click is in flight (so the second click of a double-click cannot
 * create a duplicate), when the price is not usable, or when the press point is not finite.
 */
export function pendingShiftClick(input: {
  nowMs: number;
  lastCreateMs: number;
  pressX: number;
  pressY: number;
  price: number;
}): ShiftClickPending | null {
  if (input.nowMs - input.lastCreateMs < DBL_CLICK_MS) return null;
  if (!Number.isFinite(input.price) || input.price <= 0) return null;
  if (!Number.isFinite(input.pressX) || !Number.isFinite(input.pressY)) return null;
  return { pressX: input.pressX, pressY: input.pressY, price: input.price };
}

/**
 * Record a pending Ctrl+click from explicit press coordinates.
 *
 * Refused when a double-click is in flight (so the second click of a double-click cannot
 * create a duplicate), when the price is not usable, or when the press point is not finite.
 */
export function pendingCtrlClick(input: {
  nowMs: number;
  lastCreateMs: number;
  pressX: number;
  pressY: number;
  price: number;
}): CtrlClickPending | null {
  if (input.nowMs - input.lastCreateMs < DBL_CLICK_MS) return null;
  if (!Number.isFinite(input.price) || input.price <= 0) return null;
  if (!Number.isFinite(input.pressX) || !Number.isFinite(input.pressY)) return null;
  return { pressX: input.pressX, pressY: input.pressY, price: input.price };
}

/**
 * Record a pending H-LINE click from explicit press coordinates.
 *
 * Refused when the press was not inside the price plot (a click on the price axis or the
 * chart header must never place a level), when a double-click is in flight, when the price
 * is not usable, or when the press point is not finite.
 */
export function pendingHlineClick(input: {
  nowMs: number;
  lastCreateMs: number;
  pressX: number;
  pressY: number;
  price: number;
  insidePlot: boolean;
}): HlineClickPending | null {
  if (!input.insidePlot) return null;
  if (input.nowMs - input.lastCreateMs < DBL_CLICK_MS) return null;
  if (!Number.isFinite(input.price) || input.price <= 0) return null;
  if (!Number.isFinite(input.pressX) || !Number.isFinite(input.pressY)) return null;
  return { pressX: input.pressX, pressY: input.pressY, price: input.price };
}

/**
 * Has the pointer moved far enough that the gesture is a drag, not a click?
 *
 * Uses a square (Chebyshev) threshold on both axes, matching the H-LINE candidate rule:
 * a press that wanders beyond `CLICK_MAX_PX` on EITHER axis is a drag and must cancel.
 */
export function gestureBecameDrag(
  pending: ShiftClickPending | CtrlClickPending | HlineClickPending,
  x: number,
  y: number
): boolean {
  return Math.abs(x - pending.pressX) > CLICK_MAX_PX || Math.abs(y - pending.pressY) > CLICK_MAX_PX;
}

/**
 * Should the pending Shift+click commit a level on pointer-up?
 *
 * It commits only when a pending exists, Shift is still held, and the gesture never became
 * a drag. Returns the recorded press price so the level lands where the user pressed.
 */
export function resolveShiftClick(input: {
  pending: ShiftClickPending | null;
  shiftKeyOnUp: boolean;
}): { create: true; price: number } | { create: false } {
  const { pending, shiftKeyOnUp } = input;
  if (!pending || !shiftKeyOnUp) return { create: false };
  return { create: true, price: pending.price };
}

/**
 * Should the pending Ctrl+click commit a level on pointer-up?
 *
 * It commits only when a pending exists, Ctrl is still held, and the gesture never became a drag.
 * Returns the recorded press price so the level lands where the user pressed.
 */
export function resolveCtrlClick(input: {
  pending: CtrlClickPending | null;
  ctrlKeyOnUp: boolean;
}): { create: true; price: number } | { create: false } {
  const { pending, ctrlKeyOnUp } = input;
  if (!pending || !ctrlKeyOnUp) return { create: false };
  return { create: true, price: pending.price };
}

/**
 * Should the pending H-LINE click commit a level on pointer-up?
 *
 * It commits only when a pending exists, the toolbar tool is STILL engaged, and the gesture
 * never became a drag. `hlineActiveOnUp` matters because the tool can be switched off
 * between the press and the release (toolbar hotkey), and a click that started under one
 * mode must not create a level under another.
 */
export function resolveHlineClick(input: {
  pending: HlineClickPending | null;
  hlineActiveOnUp: boolean;
}): { create: true; price: number } | { create: false } {
  const { pending, hlineActiveOnUp } = input;
  if (!pending || !hlineActiveOnUp) return { create: false };
  return { create: true, price: pending.price };
}