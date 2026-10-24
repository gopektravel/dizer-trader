/**
 * Paper Party — Dizer workspace panel renderers (Checkpoint A)
 *
 * These are the render-only dockable surfaces. Each one is a thin adapter from
 * the shared `DizerPanelsValue` context down to an EXISTING M6/M7 component —
 * `TfChartPane`, `Level2DepthPanel`, `TimeAndSalesPanel`, `WatchlistPanel`.
 *
 * Two invariants this file must not break:
 *
 *  1. NO subscription lifecycle lives here. No effect in this file calls
 *     `manager.activateSelection()` or `manager.synchronizeWatchedSymbols()`.
 *     Panels read pre-computed context values; closing/re-opening/re-docking a
 *     panel therefore has zero effect on market data.
 *  2. NO component is rewritten. `CandleChart` (and its `ResizeObserver`
 *     sizing) is untouched — the only new thing is the `.dvp-panel` wrapper
 *     element, which is a plain `width/height: 100%` flex column so the chart
 *     measures real pixels inside a resized or re-docked panel.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import type { CapabilitySupply } from '../../../types/marketData';
import { TfChartPane } from '../../charts/TfChartPane';
import {
  buildVolume1mOverlay,
  shouldRenderVolumeIndicators,
  type VolumeOverlayCache,
} from '../../charts/volume1mOverlay';
import { confirmationSettings } from '../../charts/volumeConfirmation';
import { RESET_TIME_COUNT } from '../../charts/chartReset';
import { VolumeFixtureGallery, volumeFixturesRequested } from '../../charts/volumeFixtures';
import { Level2DepthPanel } from '../../panels/Level2DepthPanel';
import { TimeAndSalesPanel } from '../../panels/TimeAndSalesPanel';
import {
  Level2FixtureGallery,
  TapeFixtureGallery,
  depthFixturesRequested,
} from '../../panels/depthFixtures';
import { RadarPanel } from '../../panels/RadarPanel';
import { PaperPanel } from '../../panels/PaperPanel';
import { findSupply } from '../../panels/CapabilityPill';
import { useDizerPanels } from './WorkspacePanelContext';
import { sessionSnapshotFor } from '../SystemFooter';

/**
 * Per-pane LOADING decision, identical to the pre-Checkpoint-A workspace: a pane
 * waits only while its capability is connected, its data has not arrived, AND the
 * provider has neither resolved empty (honest NO DATA) nor errored.
 */
const waiting = (hasData: boolean, item: CapabilitySupply | null) =>
  !hasData && (item?.connected ?? false) && !(item?.emptyResolved ?? false) && !item?.errorMessage;

/**
 * CHART RESET WINDOWS (audit Stage 4).
 *
 * `CandleChart` pins its default viewport to the NEWEST bar. RESET used to re-use the WHOLE
 * loaded session for the 10m/1m panes, which framed hundreds of bars and shrank recent price
 * action. These are the recent-window targets per timeframe (shared with the chart via
 * `chartReset.ts`). They change the VIEWPORT ONLY — no bar is ever created, gapped or
 * estimated by choosing a count.
 */
const DAILY_SLOTS = RESET_TIME_COUNT.DAILY;
/** ~2.5 sessions of 10-minute bars. */
const CHART_10M_SLOTS = RESET_TIME_COUNT['10 MINUTE'];
/** One regular session of 1-minute bars (~6.5h), emphasising current action. */
const CHART_1M_SLOTS = RESET_TIME_COUNT['1 MINUTE'];

/** The chart row. One renderer serves all three timeframes, keyed by panel id. */
export const ChartPanel: React.FC<IDockviewPanelProps> = ({ api }) => {
  const ctx = useDizerPanels();
  const active = ctx.view.symbol !== '';

  // The indicator payload. MEMOISED on purpose: an un-memoised literal here (the Beta 0.1.8
  // spelling) got a fresh identity on every workspace render, which invalidated
  // `indicatorVwapSegments` and `visibleVwapValue` inside `CandleChart` — two full VWAP-geometry
  // recomputes over ~960 points and the whole visible window — for reasons unrelated to
  // indicators. The toggles are stable callbacks, so the memo only breaks when a real
  // indicator input changes.
  const overlay = useMemo(
    () => ({
      vwapPoints: ctx.indicators.values.vwapHistory.flatMap((session) => session.points),
      vwapValue: ctx.indicators.values.vwap?.value ?? null,
      atrValue: ctx.indicators.values.atr?.value ?? null,
      vwapEnabled: ctx.indicatorsEnabled.vwap,
      atrEnabled: ctx.indicatorsEnabled.atr,
      showVwap: ctx.indicatorsEnabled.vwap,
      showAtr: ctx.indicatorsEnabled.atr,
      onToggleVwap: () => ctx.toggleIndicator('vwap'),
      onToggleAtr: () => ctx.toggleIndicator('atr'),
      // Intraday volume indicators (1m only): the volume trend (default on) and RVOL (optional, off).
      showVmom: ctx.volumeIndicators.vmom,
      showRvol: ctx.volumeIndicators.rvol,
      onToggleVmom: () => ctx.toggleVolumeIndicator('vmom'),
      onToggleRvol: () => ctx.toggleVolumeIndicator('rvol'),
    }),
    [
      ctx.indicators.values.vwapHistory,
      ctx.indicators.values.vwap,
      ctx.indicators.values.atr,
      ctx.indicatorsEnabled.vwap,
      ctx.indicatorsEnabled.atr,
      ctx.volumeIndicators.vmom,
      ctx.volumeIndicators.rvol,
      ctx.toggleIndicator,
      ctx.toggleVolumeIndicator,
    ]
  );

  // -------------------------------------------------------------------------
  // 1-MINUTE VOLUME INDICATORS (Volume Confirmation + RVOL). 1m ONLY.
  //
  // This is the SINGLE place these indicators are switched on. The `chart-daily` and
  // `chart-10m` branches below return before reaching the 1-minute JSX, so they never pass a
  // `volumeOverlay` prop at all and `CandleChart` renders its original presentation —
  // including its existing green/red volume bars — untouched.
  //
  // `shouldRenderVolumeIndicators('1m')` is re-asserted at the call site rather than trusted,
  // which keeps the timeframe rule a visible, testable condition in the wiring itself instead
  // of an assumption buried inside a component.
  //
  // The one-second clock lives HERE, in the presentation layer. The calculation modules never
  // read a clock; they take `nowMs` as an argument, which is what makes second-0, second-1 and
  // closed-candle behaviour testable without waiting.
  // -------------------------------------------------------------------------
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  // The overlay's completed-bar base, reused across every tick of the forming minute. A ref so
  // it survives re-renders; the overlay owns its keying and invalidates it when the completed
  // bars or the settings change.
  const overlayCacheRef = useRef<VolumeOverlayCache>({ key: '', base: null });

  const oneMinuteVolumeOverlay = useMemo(
    () =>
      shouldRenderVolumeIndicators('1m') && ctx.view.oneMinuteBars.length > 0
        ? buildVolume1mOverlay(
            ctx.view.oneMinuteBars,
            {
              live: { prints: ctx.view.trades, nowMs },
              // Participation trend: is overall volume increasing / flat / decreasing?
              // Defaults live in `participationTrend.ts` so the chart, tests and this wiring
              // cannot drift.
              // Session-aware volume baseline: compare each bar against bars from the SAME
              // session phase (pre-market / regular / after-hours), so the naturally heavy
              // opening and closing minutes are not flagged merely for being the open/close.
              sessionBaseline: {
                sessionSnapshot: sessionSnapshotFor(nowMs),
                minSessionBars: 10,
              },
              // Better Volume OFF => a confirmation config that can never flag, so the
              // histogram stays grey while VMOM still renders.
              confirmation: ctx.volumeIndicators.betterVolume
                ? undefined
                : {
                    ...confirmationSettings('1m'),
                    climaxRatio: Number.POSITIVE_INFINITY,
                    churnRatio: Number.POSITIVE_INFINITY,
                  },
            },
            overlayCacheRef.current
          )
        : null,
    [ctx.view.oneMinuteBars, ctx.view.trades, nowMs, ctx.volumeIndicators.sensitivity, ctx.volumeIndicators.betterVolume]
  );

  const levelProps = {
    keyLevels: ctx.levels,
    hlineActive: ctx.hlineActive,
    onCreateLevel: ctx.levelActions.create,
    onUpdateLevelPrice: ctx.levelActions.updatePrice,
    onSetLevelEnabled: ctx.levelActions.setEnabled,
    onSetLevelLabel: ctx.levelActions.setLabel,
    onDeleteLevel: ctx.levelActions.remove,
    setHlineActive: ctx.setHlineActive,
    onSetArmed: ctx.levelActions.setArmed,
    onSetSetupPermission: ctx.levelActions.setSetupPermission,
    // ONE selection for the whole workspace: the id is shared so the line highlights
    // everywhere, but only the owning chart renders the editor.
    selectedLevelId: ctx.selectedLevelId,
    selectedLevelOwner: ctx.selectedLevelOwner,
    onSelectLevel: ctx.onSelectLevel,
  };

  if (api.id === 'chart-daily') {
    const supply = findSupply(ctx.view.supply, 'historicalBars');
    return (
      <div className="dvp-panel">
        <TfChartPane
          title="DAILY"
          symbol={ctx.view.symbol}
          loading={active && waiting(ctx.view.dailyBars.length > 0, supply)}
          bars={ctx.view.dailyBars}
          supplyItem={supply}
          maxCandles={DAILY_SLOTS}
          // VWAP is a 1-minute-only indicator; Daily deliberately shows neither
          // VWAP nor ATR (unchanged from the pre-Checkpoint-A workspace).
          indicatorOverlay={{ ...overlay, showVwap: false, showAtr: false, showVmom: false, showRvol: false }}
          {...levelProps}
          paperStopLegs={ctx.paperStopLegs}
          onUpdatePaperStop={ctx.onUpdatePaperStop}
        />
      </div>
    );
  }

  if (api.id === 'chart-10m') {
    const supply = findSupply(ctx.view.supply, 'streamingBars');
    return (
      <div className="dvp-panel">
        <TfChartPane
          title="10 MINUTE"
          symbol={ctx.view.symbol}
          loading={active && waiting(ctx.view.tenMinuteBars.length > 0, supply)}
          bars={ctx.view.tenMinuteBars}
          supplyItem={supply}
          // Viewport spans the whole extended session plus slack so pre-market
          // (04:00-09:30 ET) stays on screen in every session state.
          maxCandles={CHART_10M_SLOTS}
          shadePremarket
          indicatorOverlay={{ ...overlay, showVwap: false, showAtr: false, showVmom: false, showRvol: false }}
          {...levelProps}
          paperStopLegs={ctx.paperStopLegs}
          onUpdatePaperStop={ctx.onUpdatePaperStop}
        />
      </div>
    );
  }

  // chart-1m — the only timeframe that renders VWAP/ATR, and the only pane that renders the
  // Volume Confirmation histogram or the RVOL line.
  //
  // QA FIXTURES (`?vol-fixtures=1`, dev only). The indicators need a session with real prior
  // days behind it before time-of-day RVOL means anything, which a live feed cannot guarantee
  // in this environment. The gallery renders the REAL `CandleChart` from the REAL calculation
  // modules over fixed inputs, so a screenshot of it is evidence about production rendering.
  if (import.meta.env.DEV && volumeFixturesRequested()) {
    return <VolumeFixtureGallery />;
  }

  const supply = findSupply(ctx.view.supply, 'streamingBars');
  return (
    <div className="dvp-panel">
      <TfChartPane
        title="1 MINUTE"
        symbol={ctx.view.symbol}
        loading={active && waiting(ctx.view.oneMinuteBars.length > 0, supply)}
        bars={ctx.view.oneMinuteBars}
        supplyItem={supply}
        // Viewport spans the whole extended session (04:00-20:00 ET = 960 one-minute
        // bars) plus slack, so pre-market candles are visible in EVERY session
        // state rather than only when the feed happens to end near 20:00.
        maxCandles={CHART_1M_SLOTS}
        shadePremarket
        indicatorOverlay={overlay}
        volumeOverlay={oneMinuteVolumeOverlay}
        {...levelProps}
        paperStopLegs={ctx.paperStopLegs}
        onUpdatePaperStop={ctx.onUpdatePaperStop}
      />
    </div>
  );
};

/** Level 2 DOM (resting liquidity). Real snapshot only; never derived from L1. */
export const DepthPanel: React.FC = () => {
  const ctx = useDizerPanels();
  const supply = findSupply(ctx.view.supply, 'depth');

  // QA FIXTURES (`?l2-fixtures=1`, dev only). No entitled provider can deliver a book in this
  // environment, so "an exceptional displayed order is obvious without reading digits" cannot
  // be evidenced from a live feed. The gallery renders the REAL `Level2DepthPanel` from fixed
  // inputs, so a screenshot of it is evidence about production rendering.
  if (import.meta.env.DEV && depthFixturesRequested('l2-fixtures')) {
    return (
      <div className="dvp-panel dvp-panel-fixtures">
        <Level2FixtureGallery />
      </div>
    );
  }

  return (
    <div className="dvp-panel">
      <Level2DepthPanel
        symbol={ctx.view.symbol}
        loading={ctx.view.symbol !== '' && waiting(ctx.view.depth !== null, supply)}
        depth={ctx.view.depth}
        supplyItem={supply}
      />
    </div>
  );
};

/**
 * Time & Sales (actual executions). Real prints only; never synthesized. The L1 quote is
 * passed in so each print can be placed relative to a contemporaneous bid/ask — that
 * classification lives in `printMetrics.ts` and yields `--` whenever the quote cannot
 * honestly support it.
 */
export const TapePanel: React.FC = () => {
  const ctx = useDizerPanels();
  const supply = findSupply(ctx.view.supply, 'trades');

  // QA FIXTURES (`?tape-fixtures=1`, dev only). Same reasoning as the depth gallery above,
  // applied to large-print prominence and the quote-relative side bands.
  if (import.meta.env.DEV && depthFixturesRequested('tape-fixtures')) {
    return (
      <div className="dvp-panel dvp-panel-fixtures">
        <TapeFixtureGallery />
      </div>
    );
  }

  return (
    <div className="dvp-panel">
      <TimeAndSalesPanel
        symbol={ctx.view.symbol}
        loading={ctx.view.symbol !== '' && waiting(ctx.view.trades.length > 0, supply)}
        trades={ctx.view.trades}
        monitoringPrints={ctx.view.monitoringPrints}
        supplyItem={supply}
        quote={ctx.view.quote}
        marketClosed={sessionSnapshotFor().phase === 'CLOSED'}
      />
    </div>
  );
};

/**
 * RADAR panel. Dense watchlist over the ticker universe: derived ARMED / TRACKED /
 * WATCHED states, a real day-range position per row, a read-only LEVEL summary from the
 * KeyLevelStore (in the row tooltip), independent TRACK / ARM controls, and the compact
 * proximity of the NEAREST ARMED LEVEL (permission + one dot, exact figures in the
 * tooltip). Clicking a row selects the ticker for the workspace (setSymbol) ONLY — it
 * never starts tracking, never arms, and never mutates key levels.
 */
export const Radar: React.FC = () => {
  const ctx = useDizerPanels();
  return (
    <div className="dvp-panel">
      <RadarPanel
        universe={ctx.universe}
        radar={ctx.radar}
        keyLevels={ctx.keyLevels}
        selectedSymbol={ctx.view.symbol}
        quotes={ctx.radarQuotes}
        atrBySymbol={ctx.radarAtrBySymbol}
        onSelect={ctx.onSelectSymbol}
        onOpenPaper={ctx.onOpenPaper}
      />
    </div>
  );
};

export const PaperPanelWrapper: React.FC = () => {
  const ctx = useDizerPanels();
  return (
    <div className="dvp-panel">
      <PaperPanel
        selectedSymbol={ctx.view.symbol}
        selectedSymbolWatching={ctx.keyLevels.getMonitoringLevels(ctx.view.symbol).length > 0}
      />
    </div>
  );
};

/**
 * The Dockview component registry.
 *
 * Built ONCE at module scope and never rebuilt. `dockview-react` captures
 * `props.components` inside a `useEffect(..., [])`, so a registry rebuilt on
 * every render would be ignored by already-mounted panels. Stable ids == stable
 * registry keys.
 */
export const DIZER_PANEL_COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> =
  Object.freeze({
    'chart-daily': ChartPanel,
    'chart-10m': ChartPanel,
    'chart-1m': ChartPanel,
    depth: DepthPanel,
    tape: TapePanel,
    watchlist: Radar,
    paper: PaperPanelWrapper,
  });

