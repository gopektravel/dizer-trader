/**
 * Paper Party — Trading Workspace Data Hook (M6)
 *
 * Consumes the NON-React `MarketDataSubscriptionManager` (M4C/M6) and exposes a
 * normalized view for the workspace canvases (L1 tape, DAILY | 10M | 1M charts,
 * T&S, DOM) for the currently DISPLAYED symbol.
 *
 * M6 contract — SELECTED vs MONITORED remain DECOUPLED:
 *  - `setSymbol(symbol)` retargets the DISPLAY and ACTIVATES the symbol's data via
 *    `manager.activateSelection` (watch + seed Daily/1m + L1/live) so ANY typed ticker
 *    loads generically. It NEVER marks the symbol MONITORED and it never disturbs other
 *    watched symbols — monitoring remains an explicit user choice in the Ticker Universe.
 *    The previous display-only selection is released when selection moves on.
 *  - Background monitoring is owned by the ticker universe: the Terminal layer keeps
 *    `manager.synchronizeWatchedSymbols(universe.getMonitoredSymbols())` in sync; the
 *    display-activated symbol is preserved across those reconciles.
 *  - ALL market-data state lives in the manager's per-symbol buffers. The hook only
 *    reads getters and mirrors events; it owns no pipelines, so the manager stays
 *    accessible to the future automation/strategy engine for every monitored ticker.
 *  - Data is never fabricated. The 10-minute series is derived from REAL 1m bars via
 *    the pure `aggregateTo10m`. A symbol whose provider resolved with NO data honestly
 *    renders NO DATA (per-pane state, decided in the workspace) — never LOADING forever.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import { aggregateTo10m } from '../market-data/barAggregation';
import { rtLog } from '../market-data/rtLog';
import { formatExtendedHistorySummary } from '../market-data/historicalBars';
import { beginDataRateProbe, countDataRateBoundary } from '../market-data/dataRateProbe';
import {
  elapsedSince,
  liveDiagnosticsEnabled,
  recordLiveMetric,
} from '../market-data/liveDiagnostics';
import { recordPipelineAudit } from '../market-data/livePipelineAudit';
import type {
  CandleBar,
  CapabilitySupply,
  Level1Quote,
  Level2Depth,
  MarketDataTrade,
} from '../types/marketData';

export interface TradingWorkspaceView {
  /** Displayed symbol ('' when nothing is selected — never hardcoded). */
  symbol: string;
  quote: Level1Quote | null;
  dailyBars: CandleBar[];
  tenMinuteBars: CandleBar[];
  oneMinuteBars: CandleBar[];
  trades: MarketDataTrade[];
  /** Monitoring-grade prints (single-exchange feeds like IEX) when canonical trades are empty. */
  monitoringPrints: MarketDataTrade[];
  depth: Level2Depth | null;
  supply: CapabilitySupply[];
}

export function useTradingWorkspaceData(
  manager: MarketDataSubscriptionManager
): TradingWorkspaceView & { setSymbol: (symbol: string) => void } {
  const [symbol, setSymbolState] = useState('');
  const [quote, setQuote] = useState<Level1Quote | null>(null);
  const [dailyBars, setDailyBars] = useState<CandleBar[]>([]);
  const [oneMinuteBars, setOneMinuteBars] = useState<CandleBar[]>([]);
  const [trades, setTrades] = useState<MarketDataTrade[]>([]);
  const [depth, setDepth] = useState<Level2Depth | null>(null);
  const [supply, setSupply] = useState<CapabilitySupply[]>([]);

  const mountedRef = useRef(true);
  const symbolRef = useRef('');
  const countsRef = useRef('');
  /** Counts real prints delivered into the T&S panel state, for bounded UI evidence. */
  const uiPrintsSeenRef = useRef(0);
  /** Counts real L1 quotes delivered into the quote panel state. */
  const uiQuotesSeenRef = useRef(0);
  /** Latest 1m chart input identity plus bounded intra-minute update count. */
  const chartBarRef = useRef<{ timestamp: number; close: number; length: number } | null>(null);
  const chartUpdatesSeenRef = useRef(0);
  const chartAppendsSeenRef = useRef(0);
  const uiQuoteFirstTsRef = useRef<number | null>(null);
  const uiQuoteLatestTsRef = useRef<number | null>(null);
  const uiTradeFirstTsRef = useRef<number | null>(null);
  const uiTradeLatestTsRef = useRef<number | null>(null);
  /** L2 measurement: real depth snapshots delivered into the UI state (observation only). */
  const uiDepthSeenRef = useRef(0);
  const uiDepthFirstTsRef = useRef<number | null>(null);
  const uiDepthLatestTsRef = useRef<number | null>(null);
  /** Last depth shape the UI actually holds — proves no stale accumulation / no crossing. */
  const uiDepthShapeRef = useRef<string>('none');
  /** Highest bid seen by the UI, and lowest ask — the UI's own best levels. */
  const uiBestBidRef = useRef<number | null>(null);
  const uiBestAskRef = useRef<number | null>(null);
  const managerRef = useRef(manager);
  managerRef.current = manager;

  /**
   * ------------------------------------------------------------------------
   * rAF-COALESCED MARKET-DATA → REACT FLUSH  (Beta 0.1.8)
   *
   * THE PROBLEM: the manager fires `onQuote` / `onBar` / `onTrade` / `onDepth` once per
   * provider event. On an active symbol that is dozens to hundreds of callbacks per second,
   * and each one used to call `setState` directly — so the WHOLE workspace (three charts,
   * Radar, L2, T&S, every panel) re-rendered once per event. That is the remaining lag: the
   * UI was doing far more render work than there were frames.
   *
   * THE FIX: handlers only stash the newest value in a ref and schedule ONE flush per frame.
   * React 18 batches the `setState` calls inside that flush into a single render, so the
   * workspace repaints at most once per animation frame no matter how many events arrived.
   * This is NOT smoothing and NOT a data delay: the flush runs on the very next frame, and
   * the value it writes is the LATEST one — nothing is interpolated or dropped.
   * ------------------------------------------------------------------------
   */
  const pendingRef = useRef<{
    quote?: Level1Quote | null;
    bars?: CandleBar[];
    trades?: MarketDataTrade[];
    depth?: Level2Depth | null;
    daily?: boolean;
    /** Wall clock of the newest event stashed in this flush, for chart-update latency. */
    newestEventAtMs?: number;
  }>({});
  const flushRafRef = useRef<number | null>(null);
  const flushRef = useRef<() => void>(() => {});

  const scheduleFlush = useCallback(() => {
    if (flushRafRef.current !== null) return;
    flushRafRef.current = requestAnimationFrame(() => {
      flushRafRef.current = null;
      flushRef.current();
    });
  }, []);

  flushRef.current = () => {
    const p = pendingRef.current;
    pendingRef.current = {};
    if ('quote' in p) setQuote(p.quote ?? null);
    if ('bars' in p) setOneMinuteBars(p.bars ?? []);
    if ('trades' in p) setTrades(p.trades ?? []);
    if ('depth' in p) setDepth(p.depth ?? null);
    if (p.daily) {
      const sym = symbolRef.current;
      setDailyBars((prev) => {
        const next = managerRef.current.getDailyChartSeries(sym);
        if (next.length !== prev.length) return next;
        for (let i = 0; i < next.length; i += 1) {
          if (next[i] !== prev[i]) return next;
        }
        return prev;
      });
    }
    // Chart update latency: the wall clock from the newest event that arrived in this flush to
    // the frame that painted it. Only recorded while diagnostics are on.
    if (liveDiagnosticsEnabled() && p.newestEventAtMs) {
      recordLiveMetric('chartUpdateLatency', Math.max(0, Date.now() - p.newestEventAtMs), Date.now());
    }
    // Candle-pipeline audit, stage 4: the coalesced flush painted bars/trades into React
    // state. No-op unless the pipeline audit is enabled.
    if ('bars' in p || 'trades' in p) recordPipelineAudit('chart', Date.now());
  };

  /** Snapshots every manager buffer/status for the DISPLAYED symbol into React. */
  const refreshSymbol = useCallback(() => {
    const mgr = managerRef.current;
    const sym = symbolRef.current;
    const nextDaily = mgr.getDailyChartSeries(sym);
    const oneBars = mgr.getBarSeries(sym, '1m');
    setSupply(mgr.getSupplyStatus());
    setQuote(mgr.getLatestQuote(sym));
    setDailyBars(nextDaily);
    setOneMinuteBars(oneBars);
    setTrades(mgr.getTradePrints(sym));
    setDepth(mgr.getLatestDepth(sym));
    const daily = nextDaily.length;
    const one = oneBars.length;
    const lastOne = oneBars[oneBars.length - 1];
    chartBarRef.current = lastOne
      ? { timestamp: lastOne.timestamp, close: lastOne.close, length: oneBars.length }
      : null;
    const derived10 = aggregateTo10m(oneBars).length;
    const key = `${daily}/${one}/${derived10}/${oneBars[0]?.timestamp ?? 'none'}/${oneBars[oneBars.length - 1]?.timestamp ?? 'none'}`;
    if (sym && key !== countsRef.current) {
      countsRef.current = key;
      rtLog(
        'boundary-8.chart_input',
        `${sym} daily=${daily} 1m=${one} 10mDerived=${derived10} sources=${[...new Set(oneBars.map((bar) => bar.source ?? 'unknown'))].join(',')} ${formatExtendedHistorySummary(oneBars)}`
      );
    }
  }, []);

  /**
   * DISPLAY activation (generic arbitrary-ticker entry): retargets the workspace AND
   * activates the symbol's data (watch + seed Daily/1m + L1/live) through the manager —
   * WITHOUT marking it MONITORED. Monitoring stays an explicit universe choice.
   */
  const setSymbol = useCallback(
    (raw: string) => {
      const sym = raw.trim().toUpperCase();
      beginDataRateProbe(sym);
      symbolRef.current = sym;
      void managerRef.current.activateSelection(raw);
      setSymbolState(sym);
      refreshSymbol();
    },
    [refreshSymbol]
  );

  useEffect(() => {
    mountedRef.current = true;
    const mgr = managerRef.current;
    const unsubs = [
      mgr.onQuote((q) => {
        if (mountedRef.current && q.symbol === symbolRef.current) {
          countDataRateBoundary('react.quoteUpdate', q.symbol);
          pendingRef.current.quote = q;
          scheduleFlush();
          if (liveDiagnosticsEnabled()) {
            const now = Date.now();
            pendingRef.current.newestEventAtMs = now;
            const age = elapsedSince(q.timestamp, now);
            recordLiveMetric('providerEventArrival', age ?? 0, now);
            recordLiveMetric('quoteFreshness', age ?? 0, now);
          }
          uiQuotesSeenRef.current += 1;
          uiQuoteFirstTsRef.current ??= q.timestamp;
          uiQuoteLatestTsRef.current = q.timestamp;
          const n = uiQuotesSeenRef.current;
          if (n === 1 || n % 200 === 0) {
            rtLog(
              'boundary-9.l1_ui',
              `n=${n} sym=${q.symbol} bid=${q.bid} ask=${q.ask} last=${q.last} src=${q.source ?? 'unknown'}`
            );
          }
        }
      }),
      mgr.onBar((bar) => {
        if (mountedRef.current && bar.symbol === symbolRef.current && bar.timeframe === '1m') {
          countDataRateBoundary('react.barUpdate', bar.symbol);
          if (liveDiagnosticsEnabled()) {
            const now = Date.now();
            pendingRef.current.newestEventAtMs = now;
            recordLiveMetric('candle1mUpdateDelay', elapsedSince(bar.timestamp, now) ?? 0, now);
          }
          const nextBars = mgr.getBarSeries(bar.symbol, '1m');
          const latest = nextBars[nextBars.length - 1];
          const previous = chartBarRef.current;
          if (latest) {
            if (!previous || latest.timestamp > previous.timestamp || nextBars.length > previous.length) {
              chartAppendsSeenRef.current += 1;
              rtLog(
                'boundary-9.chart_append',
                `${bar.symbol} bars=${nextBars.length} ts=${new Date(latest.timestamp).toISOString()} close=${latest.close} source=${latest.source ?? 'unknown'}`
              );
            } else if (latest.timestamp === previous.timestamp && latest.close !== previous.close) {
              chartUpdatesSeenRef.current += 1;
              const n = chartUpdatesSeenRef.current;
              if (n === 1 || n % 50 === 0) {
                rtLog(
                  'boundary-9.chart_update',
                  `${bar.symbol} n=${n} ts=${new Date(latest.timestamp).toISOString()} close=${latest.close} source=${latest.source ?? 'unknown'}`
                );
              }
            }
            chartBarRef.current = { timestamp: latest.timestamp, close: latest.close, length: nextBars.length };
          }
          pendingRef.current.bars = nextBars;
          // The DAILY pane's premarket current-day candle derives from real 1m bars, so
          // refresh it as bars arrive. Identity-guarded in the flush: outside premarket the
          // series is unchanged and React re-renders are skipped.
          pendingRef.current.daily = true;
          scheduleFlush();
        }
      }),
      mgr.onTrade((trade) => {
        if (mountedRef.current && trade.symbol === symbolRef.current) {
          countDataRateBoundary('react.tradeUpdate', trade.symbol);
          if (liveDiagnosticsEnabled()) {
            const now = Date.now();
            pendingRef.current.newestEventAtMs = now;
            recordLiveMetric('providerEventArrival', elapsedSince(trade.timestamp, now) ?? 0, now);
            recordLiveMetric('tradesFreshness', elapsedSince(trade.timestamp, now) ?? 0, now);
          }
          const prints = mgr.getTradePrints(trade.symbol);
          pendingRef.current.trades = prints;
          scheduleFlush();
          // Bounded proof the T&S panel state actually advances on real prints.
          uiPrintsSeenRef.current += 1;
          uiTradeFirstTsRef.current ??= trade.timestamp;
          uiTradeLatestTsRef.current = trade.timestamp;
          const n = uiPrintsSeenRef.current;
          if (n === 1 || n % 50 === 0) {
            rtLog(
              'boundary-9.ts_ui',
              `prints=${n} rows=${prints.length} latest=${trade.symbol} px=${trade.price} sz=${trade.size} src=${trade.source ?? 'unknown'} newest_ts=${prints.length > 0 ? new Date(prints[prints.length - 1].timestamp).toISOString() : 'none'}`
            );
          }
        }
      }),
      mgr.onDepth((d) => {
        if (mountedRef.current && d.symbol === symbolRef.current) {
          // L2 layer 3/3 measurement (observation only). Counts the depth snapshots the
          // UI actually received and records the book the UI holds, so "UI matches the
          // current raw snapshot", "no stale levels accumulate" and "never crossed" are
          // measured facts rather than assumptions.
          countDataRateBoundary('react.depthUpdate', d.symbol);
          if (liveDiagnosticsEnabled()) {
            const now = Date.now();
            pendingRef.current.newestEventAtMs = now;
            recordLiveMetric('providerEventArrival', elapsedSince(d.timestamp, now) ?? 0, now);
            recordLiveMetric('level2Freshness', elapsedSince(d.timestamp, now) ?? 0, now);
          }
          uiDepthSeenRef.current += 1;
          uiDepthFirstTsRef.current ??= d.timestamp;
          uiDepthLatestTsRef.current = d.timestamp;
          const bestBid = d.bids[0] ?? null;
          const bestAsk = d.asks[0] ?? null;
          uiBestBidRef.current = bestBid ? bestBid.price : null;
          uiBestAskRef.current = bestAsk ? bestAsk.price : null;
          uiDepthShapeRef.current =
            `bids=${d.bids.length} asks=${d.asks.length} ` +
            `bestBid=${bestBid ? `${bestBid.price}x${bestBid.size}` : 'none'} ` +
            `bestAsk=${bestAsk ? `${bestAsk.price}x${bestAsk.size}` : 'none'} ` +
            `crossed=${bestBid && bestAsk ? bestBid.price >= bestAsk.price : 'n/a'}`;
          const n = uiDepthSeenRef.current;
          if (n === 1 || n % 50 === 0) {
            rtLog(
              'boundary-10.l2_ui',
              `n=${n} sym=${d.symbol} ${uiDepthShapeRef.current} src=${d.source} ` +
                `provider_ts=${new Date(d.timestamp).toISOString()} ageMs=${Date.now() - d.timestamp}`
            );
          }
          pendingRef.current.depth = d;
          scheduleFlush();
        }
      }),
      // Supply events fire on watch/unwatch, seed completion, and provider (re)connects —
      // repaint the displayed symbol's buffers so the workspace never sits on stale state.
      mgr.onSupplyChange(() => {
        if (mountedRef.current) refreshSymbol();
      }),
    ];
    return () => {
      mountedRef.current = false;
      unsubs.forEach((unsub) => unsub());
      if (flushRafRef.current !== null) {
        cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
      pendingRef.current = {};
    };
  }, [refreshSymbol, scheduleFlush]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const sym = symbolRef.current;
      if (!sym) return;
      const stamp = (value: number | null) => value === null ? 'none' : new Date(value).toISOString();
      rtLog(
        'boundary-9.ui_summary',
        `${sym} l1=${uiQuotesSeenRef.current} l1First=${stamp(uiQuoteFirstTsRef.current)} l1Latest=${stamp(uiQuoteLatestTsRef.current)} ` +
        `trades=${uiPrintsSeenRef.current} tradeFirst=${stamp(uiTradeFirstTsRef.current)} tradeLatest=${stamp(uiTradeLatestTsRef.current)} ` +
        `chartUpdates=${chartUpdatesSeenRef.current} chartAppends=${chartAppendsSeenRef.current} ` +
        `l2=${uiDepthSeenRef.current} l2First=${stamp(uiDepthFirstTsRef.current)} l2Latest=${stamp(uiDepthLatestTsRef.current)} ` +
        `l2Shape=${uiDepthShapeRef.current} l2AgeMs=${uiDepthLatestTsRef.current === null ? 'none' : Date.now() - uiDepthLatestTsRef.current}`
      );
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const tenMinuteBars = useMemo(() => aggregateTo10m(oneMinuteBars), [oneMinuteBars]);
  // When canonical trades are empty but monitoring-grade prints exist (e.g., IEX-only feed),
  // expose them so the T&S panel can render a clearly-labelled monitoring tape instead of empty.
  const monitoringPrints = useMemo(() => {
    const sym = symbolRef.current;
    if (!sym || trades.length > 0) return [];
    return managerRef.current.getMonitoringPrints(sym);
  }, [trades.length, symbol]);

  return {
    symbol,
    quote,
    dailyBars,
    tenMinuteBars,
    oneMinuteBars,
    trades,
    monitoringPrints,
    depth,
    supply,
    setSymbol,
  };
}
