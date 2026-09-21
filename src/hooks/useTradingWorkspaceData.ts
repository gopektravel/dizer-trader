/**
 * Paper Party — Trading Workspace Data Hook (M6)
 *
 * Consumes the NON-React `MarketDataSubscriptionManager` (M4C/M6) and exposes a
 * normalized view for the workspace canvases (L1 tape, DAILY | 10M | 1M charts,
 * T&S, DOM) for the currently DISPLAYED symbol.
 *
 * M6 contract — display selection is DECOUPLED from monitoring:
 *  - `setSymbol(symbol)` is a PURE display retarget: it calls `manager.selectSymbol`
 *    only. It never subscribes or unsubscribes background data, so switching the
 *    displayed ticker cannot perturb other watched symbols' subscriptions.
 *  - Background monitoring is owned by the ticker universe: the Terminal layer keeps
 *    `manager.synchronizeWatchedSymbols(universe.getMonitoredSymbols())` in sync.
 *  - ALL market-data state lives in the manager's per-symbol buffers. The hook only
 *    reads getters and mirrors events; it owns no pipelines, so the manager stays
 *    accessible to the future automation/strategy engine for every monitored ticker.
 *  - Data is never fabricated. The 10-minute series is derived from REAL 1m bars via
 *    the pure `aggregateTo10m`. Symbols that are not watched/connected honestly render
 *    UNAVAILABLE/NO DATA (per-pane state, decided in the workspace).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import { aggregateTo10m } from '../market-data/barAggregation';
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
  const managerRef = useRef(manager);
  managerRef.current = manager;

  /** Snapshots every manager buffer/status for the DISPLAYED symbol into React. */
  const refreshSymbol = useCallback(() => {
    const mgr = managerRef.current;
    const sym = symbolRef.current;
    setSupply(mgr.getSupplyStatus());
    setQuote(mgr.getLatestQuote(sym));
    setDailyBars(mgr.getDailyBars(sym));
    setOneMinuteBars(mgr.getBarSeries(sym, '1m'));
    setTrades(mgr.getTradePrints(sym));
    setDepth(mgr.getLatestDepth(sym));
  }, []);

  /**
   * PURE display retarget (M6): selects a symbol for the charts/tape/DOM. Nothing is
   * watched, unwatched, or reseeded here — that is the universe's job.
   */
  const setSymbol = useCallback(
    (raw: string) => {
      const sym = raw.trim().toUpperCase();
      symbolRef.current = sym;
      managerRef.current.selectSymbol(sym);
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
        if (mountedRef.current && q.symbol === symbolRef.current) setQuote(q);
      }),
      mgr.onBar((bar) => {
        if (mountedRef.current && bar.symbol === symbolRef.current && bar.timeframe === '1m') {
          setOneMinuteBars(mgr.getBarSeries(bar.symbol, '1m'));
        }
      }),
      mgr.onTrade((trade) => {
        if (mountedRef.current && trade.symbol === symbolRef.current) {
          setTrades(mgr.getTradePrints(trade.symbol));
        }
      }),
      mgr.onDepth((d) => {
        if (mountedRef.current && d.symbol === symbolRef.current) setDepth(d);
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
    };
  }, [refreshSymbol]);

  const tenMinuteBars = useMemo(() => aggregateTo10m(oneMinuteBars), [oneMinuteBars]);

  return {
    symbol,
    quote,
    dailyBars,
    tenMinuteBars,
    oneMinuteBars,
    trades,
    depth,
    supply,
    setSymbol,
  };
}