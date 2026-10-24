/**
 * Paper Party — Dizer tab chrome (header correction + interface cleanup pass)
 *
 * CHARTS — the tab IS the chart header:
 *
 *   AAPL · DAILY  ●
 *
 * ONE ROW, ONCE. The tab used to print the timeframe while the pane printed it again, so
 * every chart announced itself twice and burned a second row on plumbing. The pane below
 * is pure plot. `chartHeaderMeta` still decides the hierarchy and the `CHART_PANEL_SPECS`
 * table decides which bars back which timeframe, so label and data cannot disagree.
 *
 * CLEANUP PASS: the permanent badges (`SESSION AGG`, `PRE 33`, `DERIVED FROM 1M`) and the
 * `LIVE`/`CONNECTED` feed pill are GONE from the row. Badges moved to the tab tooltip
 * (they explain the software, not the trade); feed health collapsed to a quiet dot that
 * only grows a word when something is actually wrong (see `SupplyHealthDot`).
 *
 * CORE PANELS — depth / tape / watchlist get `CoreTab`, which draws the name and NO close
 * affordance: the six-panel cockpit is permanent, exactly like the charts.
 *
 * PERMANENT PANELS: all six are the spine of the workspace, so none is closable. These
 * renderers deliberately draw NO close affordance, `DizerWorkspace` strips every close
 * entry from the tab context menu, and it re-adds any of the six if it is ever removed by
 * another route (middle-click, Close All, a keyboard shortcut).
 *
 * CONTRACT (drawn from dockview-core 8.3.1's Tab implementation):
 *  - The core `.dv-tab` wrapper OWNS activation, drag-to-dock, middle-click
 *    close, and the right-click context menu. A custom tab renderer is only
 *    responsible for drawing the label.
 *  - The renderer receives `{ params, api, containerApi, tabLocation }`; the
 *    title is read via `api.title` (not a prop).
 *
 * DATA BOUNDARY (unchanged from Checkpoint A): these tabs are rendering surfaces. They
 * read the same pre-computed `view` context the panel bodies read and make no subscription
 * calls — dragging or re-docking a tab cannot touch market data.
 */

import React, { useMemo } from 'react';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { SupplyHealthDot, findSupply } from '../../panels/CapabilityPill';
import { chartHeaderMeta } from '../../charts/chartHeader';
import { reportPremarket } from '../../charts/premarket';
import { useDizerPanels } from './WorkspacePanelContext';
import { chartPanelSpec } from './chartPanelSpecs';
import { CHART_TAB_KEY, CORE_TAB_KEY } from './panelIds';

/** Re-exported so callers get both tab keys from one module. */
export { CHART_TAB_KEY, CORE_TAB_KEY };

/** Capability that feeds each timeframe. DAILY is historical; 10m/1m are streamed. */
const CHART_CAPABILITY = {
  'chart-daily': 'historicalBars',
  'chart-10m': 'streamingBars',
  'chart-1m': 'streamingBars',
} as const;

const ChartTab: React.FC<IDockviewPanelHeaderProps> = ({ api }) => {
  const { view } = useDizerPanels();
  const spec = chartPanelSpec(api.id);

  const bars = useMemo(() => (spec ? spec.barsOf(view) : []), [spec, view]);
  const header = useMemo(() => {
    if (!spec) return null;
    return chartHeaderMeta({
      title: spec.timeframe,
      subtitle: spec.provenance,
      symbol: view.symbol,
      barCount: bars.length,
      premarket: reportPremarket(bars),
    });
  }, [spec, view, bars]);

  // A chart panel always resolves its spec; the fallback exists so a malformed id degrades
  // to the plain Dockview title instead of rendering an empty tab.
  if (!spec || !header) return <div className="dv-chart-tab">{api.title}</div>;

  const supplyItem = findSupply(view.supply, CHART_CAPABILITY[spec.id]);
  const hasBars = bars.length > 0;
  // BADGES ARE TOOLTIP-ONLY (interface cleanup pass). `SESSION AGG`, `PRE 33` and
  // `DERIVED FROM 1M` explain how the software works; they are not inputs to a trading
  // decision, and the chart's own shading already shows the session. They are still
  // computed by `chartHeaderMeta` and still reach the user — in this tab's tooltip.
  const badgeDetail = header.badges.map((b) => `${b.label}: ${b.title}`).join('\n');
  const healthDetail = view.symbol === '' ? '' : badgeDetail;

  return (
    <div
      className="dv-chart-tab"
      data-testid="dv-chart-tab"
      title={`${header.headline} — permanent panel\n${badgeDetail}`}
    >
      {/* The chart's ONLY permanent header: identity + a quiet feed dot. Position already
          communicates the timeframe, but the tab must stay identifiable when maximized,
          floated or re-docked, so the compact identity stays. */}
      <span className="dv-chart-tab-headline">{header.headline}</span>
      {/* Feed health, one owner. Suppressed with no symbol: the plot already says
          `WAITING FOR SYMBOL` and an unselected symbol has no feed to judge. */}
      {view.symbol !== '' ? (
        <SupplyHealthDot item={supplyItem} hasBars={hasBars} detail={healthDetail} className="dv-chart-tab-health" />
      ) : null}
    </div>
  );
};

/**
 * The core-panel tab: name only, NO close affordance.
 *
 * LEVEL 2 / T&S / RADAR are permanent like the charts (the six-panel cockpit is the
 * product), but unlike the charts they have no per-tab data facts to carry — their pane
 * headers already own those. So this renderer draws the plain name and nothing else, and
 * deliberately omits every close control. Permanence is still layered exactly as it is
 * for charts: this affordance layer, the stripped context menu, and the re-add in
 * `DizerWorkspace`.
 */
export const CoreTab: React.FC<IDockviewPanelHeaderProps> = ({ api }) => (
  <div className="dv-core-tab" data-testid="dv-core-tab">
    <span className="dv-core-tab-label">{api.title}</span>
  </div>
);

/**
 * The Dockview tab-component registry, built ONCE at module scope (StrictMode-
 * safe): dockview-react reads it in a mount effect, so a registry object that
 * is recreated every render would be ignored by already-mounted tabs.
 */
export const DIZER_TAB_COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelHeaderProps>> =
  Object.freeze({
    [CHART_TAB_KEY]: ChartTab,
    [CORE_TAB_KEY]: CoreTab,
  });