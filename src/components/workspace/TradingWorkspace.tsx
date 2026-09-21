/**
 * Paper Party — M5 Trading Workspace
 *
 * High-density terminal body: full-width Level 1 tape on top, a three-chart grid
 * (DAILY | 10 MINUTE | 1 MINUTE) plus wide Time & Sales below, and a right sidebar
 * holding the Level 2 DOM plus a reserved strip for later positions/orders/watchlist.
 *
 * Purely presentational: every value comes from the normalized `TradingWorkspaceView`
 * produced by `useTradingWorkspaceData` (which reads the non-React manager).
 */

import React from 'react';
import type { TradingWorkspaceView } from '../../hooks/useTradingWorkspaceData';
import { TfChartPane } from '../charts/TfChartPane';
import { Level1QuotePanel } from '../panels/Level1QuotePanel';
import { TimeAndSalesPanel } from '../panels/TimeAndSalesPanel';
import { Level2DepthPanel } from '../panels/Level2DepthPanel';
import { findSupply } from '../panels/CapabilityPill';

interface TradingWorkspaceProps {
  view: TradingWorkspaceView;
}

export const TradingWorkspace: React.FC<TradingWorkspaceProps> = ({ view }) => (
  <div className="ws-main">
    <Level1QuotePanel
      symbol={view.symbol}
      loading={view.loading}
      quote={view.quote}
      supplyItem={findSupply(view.supply, 'quotes')}
    />

    <div className="ws-center">
      <div className="ws-chart-row">
        <TfChartPane
          title="DAILY"
          subtitle="DAY SNAPSHOT"
          symbol={view.symbol}
          loading={view.loading}
          bars={view.dailyBars}
          supplyItem={findSupply(view.supply, 'historicalBars')}
        />
        <TfChartPane
          title="10 MINUTE"
          subtitle="DERIVED FROM 1M"
          symbol={view.symbol}
          loading={view.loading}
          bars={view.tenMinuteBars}
          supplyItem={findSupply(view.supply, 'streamingBars')}
        />
        <TfChartPane
          title="1 MINUTE"
          subtitle="INTRADAY TAPE"
          symbol={view.symbol}
          loading={view.loading}
          bars={view.oneMinuteBars}
          supplyItem={findSupply(view.supply, 'streamingBars')}
        />
      </div>

      <TimeAndSalesPanel
        symbol={view.symbol}
        loading={view.loading}
        trades={view.trades}
        supplyItem={findSupply(view.supply, 'trades')}
      />
    </div>

    <div className="ws-sidebar">
      <Level2DepthPanel
        symbol={view.symbol}
        loading={view.loading}
        depth={view.depth}
        supplyItem={findSupply(view.supply, 'depth')}
      />
      <div className="ws-sidebar-strip" title="Reserved for Milestone 6+ (no trading in M5)">
        <span className="ws-strip-label">POSITIONS / ORDERS / WATCHLIST</span>
        <span className="ws-strip-note">M5 — READ-ONLY MARKET DATA</span>
      </div>
    </div>
  </div>
);