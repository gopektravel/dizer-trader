/**
 * Paper Party — M6 Trading Workspace (+ M7 key levels)
 *
 * High-density terminal body: full-width Level 1 tape on top, a three-chart grid
 * (DAILY | 10 MINUTE | 1 MINUTE) plus wide Time & Sales below, and a right sidebar
 * holding the Level 2 DOM plus the functional TICKER UNIVERSE watchlist.
 *
 * Purely presentational: every value comes from the normalized `TradingWorkspaceView`
 * produced by `useTradingWorkspaceData` (which reads the non-React manager), and the
 * watchlist + key levels read their NON-React stores directly.
 *
 * M7: the H-LINE toolbar sits above the chart row. While active, clicking an empty plot
 * area on ANY timeframe creates a key level for the SELECTED symbol (store is the source
 * of truth). Levels render identically on all three timeframes. Creating levels touches
 * only the `KeyLevelStore` — it never enables MONITORED/ARMED or changes routing.
 *
 * Per-pane `loading` is decided HERE so it is honest per surface: a pane waits
 * (LOADING) only while its capability is connected but its data has not yet arrived;
 * disconnected/absent capability renders UNAVAILABLE; existing data always renders.
 */

import React, { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { TradingWorkspaceView } from '../../hooks/useTradingWorkspaceData';
import type { TickerUniverseStore } from '../../universe/TickerUniverseStore';
import type { KeyLevelId, KeyLevelStore } from '../../universe/keyLevels';
import { RadarDayStore } from '../../universe/radarDay';
import type { CapabilitySupply } from '../../types/marketData';
import type { IndicatorStore } from '../../indicators/IndicatorStore';
import { TfChartPane } from '../charts/TfChartPane';
import { Level1QuotePanel } from '../panels/Level1QuotePanel';
import { TimeAndSalesPanel } from '../panels/TimeAndSalesPanel';
import { Level2DepthPanel } from '../panels/Level2DepthPanel';
import { TickerUniversePanel } from '../panels/TickerUniversePanel';
import { findSupply } from '../panels/CapabilityPill';

/**
 * In-memory RADAR membership for this legacy pre-Dockview shell. The live workspace
 * (`DizerWorkspace`/`Terminal`) owns the persisted, US-trading-date-scoped store; this
 * shell is retained only so older imports keep compiling, so it deliberately persists
 * nothing.
 */
const LEGACY_RADAR_PERSISTENCE = { load: () => null, save: () => undefined };

interface TradingWorkspaceProps {
  view: TradingWorkspaceView;
  universe: TickerUniverseStore;
  keyLevels: KeyLevelStore;
  indicatorStore: IndicatorStore;
  onSelectSymbol: (symbol: string) => void;
}

export const TradingWorkspace: React.FC<TradingWorkspaceProps> = ({
  view,
  universe,
  keyLevels,
  indicatorStore,
  onSelectSymbol,
}) => {
  const active = view.symbol !== '';
  const [hlineActive, setHlineActive] = useState(false);
  const [indicatorsEnabled, setIndicatorsEnabled] = useState({ vwap: true, atr: true });
  const legacyRadar = useMemo(() => {
    const store = new RadarDayStore(LEGACY_RADAR_PERSISTENCE);
    store.seedFrom(universe.getSnapshot().tickers.map((t) => t.symbol));
    return store;
  }, [universe]);

  // Per-symbol levels straight from the non-React store (source of truth). The
  // snapshot is the stable internal array reference, so switching symbols re-selects
  // the NEW symbol's levels and the previous symbol's levels are simply not rendered.
  const levels = useSyncExternalStore(
    useCallback((onChange: () => void) => keyLevels.subscribe(onChange), [keyLevels]),
    useCallback(() => keyLevels.getKeyLevels(view.symbol), [keyLevels, view.symbol])
  );

  const indicators = useSyncExternalStore(
    useCallback((onChange: () => void) => indicatorStore.subscribe(onChange), [indicatorStore]),
    useCallback(() => indicatorStore.getIndicatorState(view.symbol), [indicatorStore, view.symbol])
  );

  const toggleIndicator = (key: keyof typeof indicatorsEnabled) => {
    setIndicatorsEnabled((current) => ({ ...current, [key]: !current[key] }));
  };
  // Memoized so a quote-only tick (new `indicators` shell, IDENTICAL `values`
  // reference via the store's values cache) does not rebuild the overlay object and
  // invalidate every chart geometry memo below.
  const indicatorOverlay = useMemo(
    () => ({
      vwapPoints: indicators.values.vwapHistory.flatMap((session) => session.points),
      vwapValue: indicators.values.vwap?.value ?? null,
      atrValue: indicators.values.atr?.value ?? null,
      vwapEnabled: indicatorsEnabled.vwap,
      atrEnabled: indicatorsEnabled.atr,
      showVwap: indicatorsEnabled.vwap,
      showAtr: indicatorsEnabled.atr,
      onToggleVwap: () => toggleIndicator('vwap'),
      onToggleAtr: () => toggleIndicator('atr'),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [indicators.values, indicatorsEnabled.vwap, indicatorsEnabled.atr]
  );

  const onCreateLevel = useCallback(
    (price: number) => {
      keyLevels.addKeyLevel(view.symbol, price);
    },
    [keyLevels, view.symbol]
  );
  const onUpdateLevelPrice = useCallback(
    (levelId: KeyLevelId, price: number) => {
      keyLevels.updateKeyLevel(view.symbol, levelId, { price });
    },
    [keyLevels, view.symbol]
  );
  const onSetLevelEnabled = useCallback(
    (levelId: KeyLevelId, enabled: boolean) => {
      keyLevels.setKeyLevelEnabled(view.symbol, levelId, enabled);
    },
    [keyLevels, view.symbol]
  );
  const onSetLevelLabel = useCallback(
    (levelId: KeyLevelId, label: string) => {
      keyLevels.updateKeyLevel(view.symbol, levelId, { label });
    },
    [keyLevels, view.symbol]
  );
  const onDeleteLevel = useCallback(
    (levelId: KeyLevelId) => {
      keyLevels.removeKeyLevel(view.symbol, levelId);
    },
    [keyLevels, view.symbol]
  );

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
        <div className="ws-chart-tools">
          <span className="ws-chart-tools-title">
            KEY LEVELS
          </span>
          <span className="ws-chart-tools-symbol">{view.symbol || '—'}</span>
          <span className={`ws-chart-tools-count${levels.length > 0 ? ' has' : ''}`}>
            {levels.length}
          </span>
          <button
            className={`hline-toggle${hlineActive ? ' active' : ''}`}
            onClick={() => setHlineActive((a) => !a)}
            title="H-LINE TOOL — click an empty chart area to place a key level at that price"
          >
            H-LINE
          </button>
          <span className="ws-chart-tools-hint">
            {hlineActive
              ? 'CLICK A CHART TO PLACE A LEVEL · PRESS &amp; DRAG A LEVEL TO MOVE IT'
              : 'CLICK A LEVEL TO SELECT · DRAG TO MOVE'}
          </span>
        </div>

        <div className="ws-chart-row">
          <TfChartPane
            title="DAILY"
            symbol={view.symbol}
            loading={waiting(view.dailyBars.length > 0, findSupply(view.supply, 'historicalBars'))}
            bars={view.dailyBars}
            supplyItem={findSupply(view.supply, 'historicalBars')}
            keyLevels={levels}
            indicatorOverlay={{ ...indicatorOverlay, showVwap: false, showAtr: false }}
            hlineActive={hlineActive}
            onCreateLevel={onCreateLevel}
            onUpdateLevelPrice={onUpdateLevelPrice}
            onSetLevelEnabled={onSetLevelEnabled}
            onSetLevelLabel={onSetLevelLabel}
            onDeleteLevel={onDeleteLevel}
          />
          <TfChartPane
            title="10 MINUTE"
            symbol={view.symbol}
            loading={waiting(view.tenMinuteBars.length > 0, findSupply(view.supply, 'streamingBars'))}
            bars={view.tenMinuteBars}
            supplyItem={findSupply(view.supply, 'streamingBars')}
            keyLevels={levels}
            shadePremarket
            indicatorOverlay={{ ...indicatorOverlay, showVwap: false, showAtr: false }}
            hlineActive={hlineActive}
            onCreateLevel={onCreateLevel}
            onUpdateLevelPrice={onUpdateLevelPrice}
            onSetLevelEnabled={onSetLevelEnabled}
            onSetLevelLabel={onSetLevelLabel}
            onDeleteLevel={onDeleteLevel}
          />
          <TfChartPane
            title="1 MINUTE"
            symbol={view.symbol}
            loading={waiting(view.oneMinuteBars.length > 0, findSupply(view.supply, 'streamingBars'))}
            bars={view.oneMinuteBars}
            supplyItem={findSupply(view.supply, 'streamingBars')}
            keyLevels={levels}
            // One COMPLETE extended-hours session is 04:00-20:00 ET = 960 one-minute bars.
            // At 790 the initial viewport (the newest N bars) began around 06:50 ET, so the
            // first ~170 pre-market candles existed in the series but were rendered
            // off-screen — which reads as "missing pre-market" even when the data is correct.
            // 960 fits the newest session exactly; older retained sessions stay pannable,
            // and the FIT control still fits the latest loaded session exactly.
            maxCandles={960}
            shadePremarket
            indicatorOverlay={indicatorOverlay}
            hlineActive={hlineActive}
            onCreateLevel={onCreateLevel}
            onUpdateLevelPrice={onUpdateLevelPrice}
            onSetLevelEnabled={onSetLevelEnabled}
            onSetLevelLabel={onSetLevelLabel}
            onDeleteLevel={onDeleteLevel}
          />
        </div>

        <TimeAndSalesPanel
          symbol={view.symbol}
          loading={waiting(view.trades.length > 0, findSupply(view.supply, 'trades'))}
          trades={view.trades}
          monitoringPrints={view.monitoringPrints}
          supplyItem={findSupply(view.supply, 'trades')}
          quote={view.quote}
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
          radar={legacyRadar}
          keyLevels={keyLevels}
          selectedSymbol={view.symbol}
          // This legacy pre-Dockview shell has no per-symbol quote map; the RADAR rows
          // therefore render their honest "no quote" range cell. The live workspace
          // (`DizerWorkspace`) supplies the real map via `useRadarQuotes`.
          quotes={{}}
          // Same honest limitation as the quote map: only the displayed symbol's ATR is
          // known here, so the RADAR falls back to a percentage measure elsewhere.
          atrBySymbol={{
            [view.symbol]: indicators.values.atr?.value ?? null,
          }}
          onSelect={onSelectSymbol}
        />
      </div>
    </div>
  );
};
