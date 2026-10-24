/**
 * Paper Party — ACTIVE CHART REGISTRY (plain module, non-React)
 *
 * Three charts live in the workspace (DAILY / 10 MIN / 1 MINUTE). Keyboard navigation must go to
 * the one the user last touched, not to whichever happens to be first in the tree. This registry
 * tracks that: each chart registers itself once with its id and its imperative navigation
 * handlers, and marks itself active on its own pointer-down/focus.
 *
 * Scroll is expressed as a FRACTION of the visible window rather than in bars, because only the
 * chart knows how many bars are visible — a step must be half a window whether the window shows
 * 40 or 390 candles.
 *
 * Deliberately NOT React: the registry is written from pointer handlers and read from a single
 * document keydown listener, so routing through state would add a render to every interaction.
 * The listener sets are tiny and closed on unmount, so there is no leak path.
 */

export interface ChartNavigationTarget {
  /** Stable chart identity, e.g. '1 MINUTE'. */
  id: string;
  /** Zoom the time axis. `direction` is 'in' (fewer bars) or 'out' (more bars). */
  zoom: (direction: 'in' | 'out') => void;
  /** Scroll by `fraction` of the visible window; negative is backward. */
  scroll: (fraction: number) => void;
  /** The fast scroll (Shift + arrow). Same unit, larger magnitude. */
  scrollFast: (fraction: number) => void;
}

const targets = new Map<string, ChartNavigationTarget>();
const activeListeners = new Set<() => void>();
let activeId: string | null = null;

/** Register a chart's navigation target. Returns an unregister function. */
export function registerChartTarget(target: ChartNavigationTarget): () => void {
  targets.set(target.id, target);
  // The first chart to register becomes active, so navigation works before any interaction.
  if (activeId === null || !targets.has(activeId)) activeId = target.id;
  return () => {
    targets.delete(target.id);
    // Falling back to a surviving target (rather than null) keeps navigation working while the
    // charts are remounting — e.g. a symbol change unmounts all three and remounts them.
    if (activeId === target.id) {
      activeId = targets.keys().next().value ?? null;
    }
  };
}

/** Mark a chart active — called from its own pointer-down/focus, so it needs no event routing. */
export function setActiveChart(id: string): void {
  if (activeId === id) return;
  activeId = id;
  for (const listener of activeListeners) listener();
}

/** The id of the last-interacted chart, or null before any interaction. */
export function getActiveChartId(): string | null {
  return activeId;
}

/** Subscribe to active-chart changes (used only by tests and diagnostics). */
export function subscribeActiveChart(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => activeListeners.delete(listener);
}

/** Test/host helper: drop every registration and the active selection. */
export function resetChartTargetsForTest(): void {
  targets.clear();
  activeListeners.clear();
  activeId = null;
}

/** The active target, or null. Read by the workspace's keydown listener. */
export function getActiveChartTarget(): ChartNavigationTarget | null {
  if (activeId === null) return null;
  return targets.get(activeId) ?? null;
}
