/**
 * Paper Party — Default Dizer workspace layout (Checkpoint A)
 *
 * Builds the initial Dockview tree from STABLE panel ids:
 *
 *   ┌──────────────────────┬──────────────────────┬──────────────────────┐
 *   │ chart-daily  (1.0)   │ chart-10m    (1.3)   │ chart-1m     (1.7)   │
 *   ├─────────────┬────────┴───────────┬──────────┴──────────────────────┤
 *   │ depth  45%  │ tape     18%      │ RADAR                  37%       │
 *   └─────────────┴──────────────────┴──────────────────────────────────┘
 *
 * This is an INITIAL layout only. It is not persisted in this checkpoint
 * (persistence is Checkpoint G), so every boot starts from this shape and the
 * user's own rearrangement is transient.
 *
 * BOTTOM-ROW WEIGHTING. LEVEL 2 is the primary reading surface and gets the largest
 * share of the lower row. TIME & SALES is deliberately a COMPANION TAPE — a narrow strip
 * whose whole job is to show, at a glance, whether a burst printed at the ask or at the
 * bid. Giving it half of LEVEL 2's width bought nothing a trader reads and cost the
 * ladder the levels it needs. RADAR takes the remainder. The three shares are expressed
 * as fractions of the lower row directly, rather than as a two-stage split, so the three
 * numbers in the comment above are the three numbers the code applies.
 *
 * DATA BOUNDARY: this module receives a `DockviewApi` and nothing else. It has no
 * reference to the market-data manager, the universe store, or the key-level
 * store, so it is structurally incapable of touching subscriptions.
 *
 * STRICTMODE: `dockview-react` initializes inside `useEffect(..., [])`, so React
 * StrictMode creates, disposes, and re-creates the component in development and
 * `onReady` therefore fires twice — once per `DockviewApi` instance. The guard is
 * a `WeakSet` keyed BY THE API INSTANCE, not a module-level boolean: a global flag
 * would make the second (live) instance skip initialization and leave the
 * workspace permanently empty. Panel ids are additionally checked with
 * `api.getPanel(id)` so a re-entrant call can never duplicate a panel.
 */

import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import { CHART_WIDTH_WEIGHTS, DIZER_PANEL_IDS, type DizerPanelId } from './panelIds';
import { CHART_TAB_KEY } from './tabs';
import { LOWER_ROW_SHARES } from './bottomRowShares';

export { LOWER_ROW_SHARES } from './bottomRowShares';

/** APIs that already had the default tree built. Weak, so entries never leak. */
const INITIALIZED = new WeakSet<object>();

/** Minimum sizes keep a resized/dragged workspace readable. */
const MIN_WIDTH = 200;
const MIN_HEIGHT = 120;

/**
 * The tape's minimum width is its own, and much smaller than every other panel's.
 *
 * It has to be: it now renders exactly two fields, so it can honour a narrow floor, and
 * Dockview will refuse any `setSize` below it. Leaving the shared 200px floor in place
 * would have silently imposed a 200px tape — roughly 25% of the lower row on a 800px
 * workspace — and quietly defeated the split this pass exists to make.
 */
const TAPE_MIN_WIDTH = 128;

/** Vertical share of the workspace taken by the chart row. */
const CHART_ROW_SHARE = 0.62;

function panelOf(api: DockviewApi, id: DizerPanelId): IDockviewPanel | undefined {
  return api.getPanel(id);
}

/**
 * Apply the DAILY : 10m : 1m = 1 : 1.3 : 1.7 chart ratio, and the two-row /
 * lower-row splits, using only live rendered pixels.
 *
 * Every panel is its OWN group: the three charts are three columns in the top
 * row, and LEVEL 2, T&S and WATCHLIST are three columns in the lower row
 * (Checkpoint D keeps LEVEL 2 and TIME & SALES side-by-side). A group's rect IS
 * the whole column/row cell, so `rectOf` measures the rendered box of that
 * column and `setSize` moves the sash between neighbouring columns.
 *
 * `panel.api.width/height` are NOT used: they reflect an internal bookkeeping
 * value that lags the rendered box during the initial layout, which produced
 * off-target splits here. The rendered `getBoundingClientRect()` is ground
 * truth for the current state; each `setSize` below then moves a sash so the
 * grid lands on the requested ratio.
 *
 * Dockview's grid runs with `proportionalLayout: true` (the default), so once
 * these ratios are established they are preserved proportionally as the window
 * is resized — no resize listener is needed.
 */
function rectOf(api: DockviewApi, id: DizerPanelId): { width: number; height: number } {
  const panel = panelOf(api, id);
  if (!panel) return { width: 0, height: 0 };
  const rect = panel.group.element.getBoundingClientRect();
  return { width: rect.width, height: rect.height };
}

function applyDefaultSizes(api: DockviewApi): void {
  const chartIds = ['chart-daily', 'chart-10m', 'chart-1m'] as const;

  // Chart columns at 1 : 1.3 : 1.7 (three distinct groups → three columns).
  const chartWidth = chartIds.reduce((sum, id) => sum + rectOf(api, id).width, 0);
  if (chartWidth > 0) {
    const weightTotal = chartIds.reduce((sum, id) => sum + CHART_WIDTH_WEIGHTS[id], 0);
    for (const id of chartIds) {
      const panel = panelOf(api, id);
      if (!panel) continue;
      panel.api.setSize({ width: Math.round((chartWidth * CHART_WIDTH_WEIGHTS[id]) / weightTotal) });
    }
  }

  // Top row vs. lower row: charts sit in the top region next to the lower row,
  // so chart-1m's height IS the chart-row height and WATCHLIST's height is the
  // lower-row height.
  const topHeight = rectOf(api, 'chart-1m').height;
  const bottomHeight = rectOf(api, 'watchlist').height;
  if (topHeight > 0 && bottomHeight > 0) {
    const total = topHeight + bottomHeight;
    panelOf(api, 'watchlist')?.api.setSize({ height: Math.round(total * (1 - CHART_ROW_SHARE)) });
  }

  // The lower row: LEVEL 2 / TIME & SALES / RADAR, split three ways in ONE pass.
  //
  // The old code split the row in two (a "LEVEL 2 + T&S" region at 55%, then RADAR at
  // 45%) and then split the left region again, which made the final proportions an
  // implicit product of two constants that had to be multiplied to be understood — and
  // they came out at roughly 31 / 24 / 45, i.e. a tape almost as wide as the book.
  // Measuring all three and assigning all three is both simpler and the only version in
  // which the documented shares and the rendered shares are the same numbers.
  const lowerWidth =
    rectOf(api, 'depth').width + rectOf(api, 'tape').width + rectOf(api, 'watchlist').width;
  if (lowerWidth > 0) {
    const { depth, tape } = LOWER_ROW_SHARES;
    // Widths are rounded independently and RADAR absorbs the rounding error, so the three
    // panels always tile the row exactly instead of leaving a 1px seam. `watchlist` is
    // therefore deliberately NOT read here — it is the remainder by construction, which is
    // what guarantees the three widths cannot sum to more than the row. A test asserts the
    // three shares add to 1, so a future edit that breaks the invariant is caught there
    // rather than here.
    const depthWidth = Math.round(lowerWidth * depth);
    const tapeWidth = Math.round(lowerWidth * tape);
    panelOf(api, 'depth')?.api.setSize({ width: depthWidth });
    panelOf(api, 'tape')?.api.setSize({ width: tapeWidth });
    panelOf(api, 'watchlist')?.api.setSize({
      width: Math.max(1, lowerWidth - depthWidth - tapeWidth),
    });
  }
}

/**
 * Create the default workspace on a freshly created `DockviewApi`.
 *
 * Idempotent per API instance, and safe to call before the container has been
 * laid out (it degrades to Dockview's own equal distribution).
 */
export function applyDefaultLayout(api: DockviewApi): void {
  if (INITIALIZED.has(api)) return;
  // Belt-and-braces: never add a panel whose id is already present.
  if (DIZER_PANEL_IDS.some((id) => api.getPanel(id))) {
    INITIALIZED.add(api);
    return;
  }
  INITIALIZED.add(api);
  buildDefaultTree(api);
}

/**
 * Rebuild the default workspace from scratch on an ALREADY-INITIALIZED api.
 *
 * Used by the "RESET LAYOUT" control: the user's saved arrangement (or their live
 * dragging) is discarded and the canonical DAILY | 10 MIN | 1 MIN + LEVEL 2 | T&S |
 * WATCHLIST workspace is rebuilt. Panels are cleared through the Dockview API only —
 * no market data, store or subscription is touched.
 */
export function resetToDefaultLayout(api: DockviewApi): void {
  for (const panel of [...api.panels]) {
    api.removePanel(panel);
  }
  INITIALIZED.add(api);
  buildDefaultTree(api);
}

/** The canonical tree. Split out so apply/reset share exactly one definition. */
function buildDefaultTree(api: DockviewApi): void {

  // Build the tree bottom-up so the vertical root split spans the WHOLE chart
  // row (not just one column):
  //
  //   1. chart-daily            → first group (only group → fills the dock)
  //   2. depth *below* daily    → root becomes VERTICAL: chart row / lower row
  //   3. tape *right of* depth  → LEVEL 2 | T&S side-by-side (Checkpoint D)
  //   4. WATCHLIST *right of* tape → lower row: depth | tape | WATCHLIST
  //   5./6. charts *right of* daily → chart row: daily | 10m | 1m (top only)
  //
  api.addPanel({
    id: 'chart-daily',
    component: 'chart-daily',
    title: 'DAILY',
    tabComponent: CHART_TAB_KEY,
    minimumWidth: MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });

  api.addPanel({
    id: 'depth',
    component: 'depth',
    title: 'LEVEL 2',
    position: { referencePanel: 'chart-daily', direction: 'below' },
    minimumWidth: MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });
  api.addPanel({
    id: 'tape',
    component: 'tape',
    title: 'T&S',
    position: { referencePanel: 'depth', direction: 'right' },
    minimumWidth: TAPE_MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });
  api.addPanel({
    id: 'watchlist',
    component: 'watchlist',
    // RADAR, matching DIZER_PANEL_SPECS. The panel ID stays `watchlist` (it is a key in
    // the persisted layout JSON) but the human-facing title must agree with the spec.
    title: 'RADAR',
    position: { referencePanel: 'tape', direction: 'right' },
    minimumWidth: MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });

  // PAPER is not included in default layout - it's toggleable only

  // Charts are three side-by-side COLUMNS (like the pre-checkpoint grid) at
  // the requested 1 : 1.3 : 1.7 ratio — the sizes are applied below.
  api.addPanel({
    id: 'chart-10m',
    component: 'chart-10m',
    title: '10 MIN',
    tabComponent: CHART_TAB_KEY,
    position: { referencePanel: 'chart-daily', direction: 'right' },
    minimumWidth: MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });
  api.addPanel({
    id: 'chart-1m',
    component: 'chart-1m',
    title: '1 MIN',
    tabComponent: CHART_TAB_KEY,
    position: { referencePanel: 'chart-10m', direction: 'right' },
    minimumWidth: MIN_WIDTH,
    minimumHeight: MIN_HEIGHT,
  });

  applyDefaultSizes(api);
}
