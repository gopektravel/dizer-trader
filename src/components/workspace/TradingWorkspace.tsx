/**
 * Paper Party — M6 Trading Workspace
 *
 * High-density terminal body: full-width Level 1 tape on top, a three-chart grid
 * (DAILY | 10 MINUTE | 1 MINUTE) plus wide Time & Sales below, and a right sidebar
 * holding the Level 2 DOM plus the functional TICKER UNIVERSE watchlist.
 *
 * Purely presentational: every value comes from the normalized `TradingWorkspaceView`
 * produced by `useTradingWorkspaceData` (which reads the non-React manager), and the
 * watchlist reads the NON-React `TickerUniverseStore`.
 *
 * Per-pane `loading` is decided HERE so it is honest per surface: a pane waits
 * (LOADING) only while its capability is connected but its data has not yet arrived;
 * disconnected/absent capability renders UNAVAILABLE; existing data always renders.
 */

import React from 'react';
import type { TradingWorkspaceView } from '../../hooks/useTradingWorkspaceData';
import type { TickerUniverseStore } from '../../universe/TickerUniverseStore';
import type { CapabilitySupply } from '../../types/marketData';
import { TfChartPane } from '../charts/TfChartPane';
import { Level1QuotePanel } from '../panels/Level1QuotePanel';
import { TimeAndSalesPanel } from '../panels/TimeAndSalesPanel';
import { Level2DepthPanel } from '../panels/Level2DepthPanel';
import { TickerUniversePanel } from '../panels/TickerUniversePanel';
import { findSupply } from '../panels/CapabilityPill';

interface TradingWorkspaceProps {
  view: TradingWorkspaceView;
  universe: TickerUniverseStore;
  onSelectSymbol: (symbol: string) => void;
}

export const TradingWorkspace: React.FC<TradingWorkspaceProps> = ({ view, universe, onSelectSymbol }) => {
  const active = view.symbol !== '';
  // Pane LOADING only while its capability is connected, its data has not arrived, AND
  // the provider hasn't resolved empty (honest NO DATA) or errored (request failure).
  const waiting = (hasData: boolean, item: CapabilitySupply | null) =>
    active &&
    !hasData &&
    (item?.connected ?? false) &&
    !(item?.emptyResolved ?? false) &&
    !item?.errorMessage;

  return (
    <div className="ws-main">
      <Level1QuotePanel
        symbol={view.symbol}
        loading={waiting(view.quote !== null, findSupply(view.supply, 'quotes'))}
        quote={view.quote}
        supplyItem={findSupply(view.supply, 'quotes')}
      />

      <div className="ws-center">
        <div className="ws-chart-row">
          <TfChartPane
            title="DAILY"
            subtitle="DAY SNAPSHOT"
            symbol={view.symbol}
            loading={waiting(view.dailyBars.length > 0, findSupply(view.supply, 'historicalBars'))}
            bars={view.dailyBars}
            supplyItem={findSupply(view.supply, 'historicalBars')}
          />
          <TfChartPane
            title="10 MINUTE"
            subtitle="DERIVED FROM 1M"
            symbol={view.symbol}
            loading={waiting(view.tenMinuteBars.length > 0, findSupply(view.supply, 'streamingBars'))}
            bars={view.tenMinuteBars}
            supplyItem={findSupply(view.supply, 'streamingBars')}
          />
          <TfChartPane
            title="1 MINUTE"
            subtitle="INTRADAY TAPE"
            symbol={view.symbol}
            loading={waiting(view.oneMinuteBars.length > 0, findSupply(view.supply, 'streamingBars'))}
            bars={view.oneMinuteBars}
            supplyItem={findSupply(view.supply, 'streamingBars')}
          />
        </div>

        <TimeAndSalesPanel
          symbol={view.symbol}
          loading={waiting(view.trades.length > 0, findSupply(view.supply, 'trades'))}
          trades={view.trades}
          supplyItem={findSupply(view.supply, 'trades')}
        />
      </div>

      <div className="ws-sidebar">
        <Level2DepthPanel
          symbol={view.symbol}
          loading={waiting(view.depth !== null, findSupply(view.supply, 'depth'))}
          depth={view.depth}
          supplyItem={findSupply(view.supply, 'depth')}
        />
        <TickerUniversePanel
          universe={universe}
          selectedSymbol={view.symbol}
          onSelect={onSelectSymbol}
        />
      </div>
    </div>
  );
};