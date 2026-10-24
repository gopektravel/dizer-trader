/**
 * Paper Party — CHART KEYBOARD NAVIGATION (pure, non-React)
 *
 * The keyboard commands that move a chart's visible time window, and the key decision that turns
 * a KeyboardEvent into one of them. Both halves are pure so the behaviour is unit-testable
 * without a DOM, a chart or a Tauri runtime.
 *
 *   Ctrl + Plus / Ctrl + Minus   -> zoom the TIME axis (visible bar count) in / out
 *   Left / Right Arrow           -> scroll back / forward one page
 *   Shift + Left / Right Arrow   -> scroll back / forward one PAGE (same as plain, kept
 *                                  explicit so the step can diverge without a new binding)
 *
 * THE TIME AXIS ONLY. Vertical price zoom keeps its existing `+ / - / 0` chart-local hotkeys;
 * this module deliberately does not touch them, so neither key set overrides the other.
 */

/** One keyboard command, or null when the key is not a navigation command. */
export type ChartNavAction =
  | 'zoomIn'
  | 'zoomOut'
  | 'scrollBackward'
  | 'scrollForward'
  | 'scrollBackwardFast'
  | 'scrollForwardFast';

export interface ChartNavKeyInput {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** True when a higher-priority handler already consumed the event. */
  defaultPrevented: boolean;
  /** True when focus is in a text field, where arrows and +/- belong to the field. */
  editableTarget: boolean;
}

/**
 * The single key decision. `null` means "not ours".
 *
 * Alt and Meta are always refused: Alt+Arrow and Cmd+Arrow are OS/browser navigation. Ctrl is
 * consumed for zoom, and a Ctrl combo that is not +/- is refused so it can reach its own
 * handler. A consumed event or an editable target always wins.
 */
export function chartNavAction(input: ChartNavKeyInput): ChartNavAction | null {
  if (input.defaultPrevented) return null;
  if (input.editableTarget) return null;
  if (input.metaKey || input.altKey) return null;

  // Arrows: plain is a step, Shift is the fast step.
  if (!input.ctrlKey) {
    if (input.key === 'ArrowLeft') return input.shiftKey ? 'scrollBackwardFast' : 'scrollBackward';
    if (input.key === 'ArrowRight') return input.shiftKey ? 'scrollForwardFast' : 'scrollForward';
    return null;
  }

  // Ctrl + zoom. Only +/- qualify; every other Ctrl combo is left alone.
  if (input.key === '+' || input.key === '=') return 'zoomIn';
  if (input.key === '-' || input.key === '_') return 'zoomOut';
  return null;
}

/** Bars visible at the minimum time zoom. Below this the candles stop being readable. */
export const MIN_TIME_ZOOM_BARS = 20;

/** One scroll step, as a fraction of the visible window. */
export const SCROLL_STEP_FRACTION = 0.5;

/**
 * Zoom the TIME axis: fewer visible bars = zoom in, more = zoom out.
 *
 * The zoom is ANCHORED: the bar at the centre of the current window stays at the centre, so
 * zooming never throws away the region the user was looking at. Pure; returns a new view.
 */
export function changeTimeZoom(
  view: { count: number },
  direction: 'in' | 'out',
  maxCount: number
): number {
  const current = Math.max(1, Math.floor(view.count));
  const factor = direction === 'in' ? 0.72 : 1 / 0.72;
  const raw = current * factor;
  const next = Math.round(raw);
  const bounded = Math.max(MIN_TIME_ZOOM_BARS, Math.min(Math.max(1, Math.floor(maxCount)), next));
  // Never return the same count: a no-op zoom would silently swallow the keypress.
  return bounded === current ? (direction === 'in' ? Math.max(MIN_TIME_ZOOM_BARS, current - 1) : Math.min(maxCount, current + 1)) : bounded;
}

/**
 * Scroll the viewport by whole steps, clamped to the loaded history.
 *
 * `steps` is in bars; negative scrolls backward (older). While pinned (`start === null`) the
 * view is unpinned first at the newest window, because there is nothing older than "now" to
 * scroll to. Pure; returns a new view.
 */
export function scrollViewBySteps(
  view: { count: number; start: number | null },
  steps: number,
  maxStart: number
): { count: number; start: number | null } {
  if (steps === 0) return { count: view.count, start: view.start };
  if (view.start === null) {
    // Pinned: the newest window is the oldest there is. A backward scroll stays put.
    return { count: view.count, start: steps < 0 ? null : maxStart };
  }
  const next = Math.max(0, Math.min(maxStart, view.start + steps));
  return { count: view.count, start: next };
}

/** The number of bars one scroll step moves, from the visible count. */
export function scrollStepBars(visibleCount: number): number {
  return Math.max(1, Math.round(visibleCount * SCROLL_STEP_FRACTION));
}
