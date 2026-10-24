/**
 * Paper Party — the three permanent chart panels, defined ONCE (header correction)
 *
 * Both halves of a chart used to name themselves independently: the Dockview tab printed
 * the timeframe, and the pane body printed the timeframe AGAIN plus a `NO SYMBOL` chip,
 * a data state and a `DERIVED FROM 1M` provenance note. So a chart announced itself twice
 * and spent a whole row on plumbing.
 *
 * The fix is to give a chart exactly ONE identity and one header, so the timeframe, the
 * instrument, the provenance sentence and the bar series have to be looked up in a single
 * place. This module is that place: it is pure data, holds no React, no hooks and no
 * store, and it is the only place that says which bar array belongs to which timeframe.
 *
 * The tab (`tabs.tsx`) and the pane renderer (`panels.tsx`) both read from here, so they
 * cannot drift apart into two different claims about the same chart.
 */

import type { CandleBar } from '../../../types/marketData';
import type { TradingWorkspaceView } from '../../../hooks/useTradingWorkspaceData';
import { isPermanentChartId, type PermanentChartId } from './panelIds';

export interface ChartPanelSpec {
  readonly id: PermanentChartId;
  /**
   * The compact label a trader scans for: 'DAILY' / '10 MIN' / '1 MIN'. This is the ONLY
   * timeframe string the user sees for this chart.
   */
  readonly timeframe: string;
  /**
   * Identity handed down to `CandleChart` itself. It keys internal behaviour (daily axis
   * formatting, the 1-minute render-boundary instrumentation) and is deliberately NOT user
   * copy — the user copy is `timeframe`.
   */
  readonly chartLabel: string;
  /**
   * Honest provenance sentence. TOOLTIP-ONLY: it is never rendered as permanent header
   * text, so a note about how the series was produced cannot compete with the timeframe.
   */
  readonly provenance: string;
  /** The REAL bar array backing this timeframe. Never synthesized, never gapped. */
  readonly barsOf: (view: TradingWorkspaceView) => CandleBar[];
}

export const CHART_PANEL_SPECS: Readonly<Record<PermanentChartId, ChartPanelSpec>> = Object.freeze({
  'chart-daily': {
    id: 'chart-daily',
    timeframe: 'DAILY',
    chartLabel: 'DAILY',
    provenance: 'DAY SNAPSHOT',
    barsOf: (view) => view.dailyBars,
  },
  'chart-10m': {
    id: 'chart-10m',
    timeframe: '10 MIN',
    chartLabel: '10 MINUTE',
    provenance: 'DERIVED FROM 1M',
    barsOf: (view) => view.tenMinuteBars,
  },
  'chart-1m': {
    id: 'chart-1m',
    timeframe: '1 MIN',
    chartLabel: '1 MINUTE',
    provenance: 'EXTENDED WHEN SUPPLIED',
    barsOf: (view) => view.oneMinuteBars,
  },
});

/** The spec for a Dockview panel id, or null when that panel is not a permanent chart. */
export function chartPanelSpec(id: string): ChartPanelSpec | null {
  return isPermanentChartId(id) ? CHART_PANEL_SPECS[id] : null;
}