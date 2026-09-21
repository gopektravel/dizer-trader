/**
 * Paper Party — Trading Workspace Data Hook (M5)
 *
 * Single source of truth for the M5 workspace: consumes the NON-React
 * `MarketDataSubscriptionManager` (M4) and exposes a normalized view for the
 * charts, Level 1 tape, Time & Sales, and DOM/L2 panels.
 *
 * Division of responsibility (M5 mandate):
 *  - ALL market-data state lives in the manager (buffers: trades, bars, depth, supply).
 *    This hook only READS getters and mirrors events; it never owns any data pipeline,
 *    so the same manager stays accessible to the future automation/strategy engine.
 *  - No bars are fabricated: the 10-minute series is derived from REAL 1m bars via the
 *    pure `aggregateTo10m` (src/market-data/barAggregation.ts).
 *  - Runtime hazards: StrictMode remounts, out-of-order async seeds, missed events
 *    between subscribe and seed — all guarded with `mountedRef`/`genRef` and a
 *    serialized activation chain.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import { aggregateTo10m } from '../market-data/barAggregation';
import type {
  CandleBar,
  CapabilitySupply,
  DayContextSnapshot,
  Level1Quote,
  Level2Depth,
  MarketDataTrade,
} from '../types/marketData';

const ONE_MINUTE_CAP = 400;
const SEED_CACHE_LRU_CAP = 12;

interface SeedCacheEntry {
  oneMinute: CandleBar[];
  dailyBars: CandleBar[];
}

export interface TradingWorkspaceView {
  /** Active symbol ('' before the user enters one — never hardcoded). */
  symbol: string;
  /** True while the subscription + seed are being established for the symbol. */
  loading: boolean;
  quote: Level1Quote | null;
  dailyBars: CandleBar[];
  /** Derived from real 1m bars via pure aggregation; never fabricated. */
  tenMinuteBars: CandleBar[];
  oneMinuteBars: CandleBar[];
  trades: MarketDataTrade[];
  depth: Level2Depth | null;
  supply: CapabilitySupply[];
}

/** Dedupe + merge by timestamp; a later series wins over `base`; sorted, bounded. */
function mergeBars(base: CandleBar[], later: readonly CandleBar[], cap = ONE_MINUTE_CAP): CandleBar[] {
  const byTs = new Map<number, CandleBar>();
  for (const bar of base) byTs.set(bar.timestamp, bar);
  for (const bar of later) byTs.set(bar.timestamp, bar);
  return Array.from(byTs.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-cap);
}

function composeDaily(day: DayContextSnapshot | null): CandleBar[] {
  if (!day) return [];
  return [day.prevDailyBar, day.dailyBar]
    .filter((bar): bar is CandleBar => bar !== null)
    .sort((a, b) => a.timestamp - b.timestamp);
}

export function useTradingWorkspaceData(
  manager: MarketDataSubscriptionManager
): TradingWorkspaceView & { setSymbol: (symbol: string) => void } {
  const [symbol, setSymbolState] = useState('');
  const [loading, setLoading] = useState(false);
  const [quote, setQuote] = useState<Level1Quote | null>(null);
  const [dailyBars, setDailyBars] = useState<CandleBar[]>([]);
  const [oneMinuteBars, setOneMinuteBars] = useState<CandleBar[]>([]);
  const [trades, setTrades] = useState<MarketDataTrade[]>([]);
  const [depth, setDepth] = useState<Level2Depth | null>(null);
  const [supply, setSupply] = useState<CapabilitySupply[]>([]);

  const mountedRef = useRef(true);
  const symbolRef = useRef('');
  const genRef = useRef(0);
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const seedCacheRef = useRef<Map<string, SeedCacheEntry>>(new Map());
  const live1mRef = useRef<Map<string, CandleBar[]>>(new Map());

  const managerRef = useRef(manager);
  managerRef.current = manager;

  const applyLive1m = useCallback((bar: CandleBar) => {
    const list = [...(live1mRef.current.get(bar.symbol) ?? []), bar];
    live1mRef.current.set(bar.symbol, mergeBars(list, []));
  }, []);

  const activate = useCallback((raw: string) => {
    const sym = raw.trim().toUpperCase();
    if (!sym) return;

    const gen = ++genRef.current;
    symbolRef.current = sym;
    setSymbolState(sym);
    setLoading(true);
    setQuote(null);
    setTrades([]);
    setDepth(null);
    setOneMinuteBars([]);
    setDailyBars([]);

    // Reuse the retained seed when we return to a symbol (history is still real —
    // it is re-seeded on every new session and refreshed by live bars thereafter).
    const cached = seedCacheRef.current.get(sym);
    if (cached) {
      setOneMinuteBars(cached.oneMinute);
      setDailyBars(cached.dailyBars);
    }

    void (chainRef.current = chainRef.current
      .then(async () => {
        if (gen !== genRef.current) return;
        const [seed, day] = await Promise.all([
          managerRef.current.getHistoricalBars(sym, '1m', ONE_MINUTE_CAP),
          managerRef.current.getDaySnapshot(sym),
          managerRef.current.activateSymbol(sym),
        ]);
        if (gen !== genRef.current || !mountedRef.current) return;

        const daily = composeDaily(day);
        const beforeSeed = live1mRef.current.get(sym);
        const merged =
          beforeSeed && beforeSeed.length > 0 ? mergeBars(seed, beforeSeed) : seed;
        seedCacheRef.current.set(sym, { oneMinute: merged, dailyBars: daily });
        if (seedCacheRef.current.size > SEED_CACHE_LRU_CAP) {
          const oldest = seedCacheRef.current.keys().next().value;
          if (oldest !== undefined) seedCacheRef.current.delete(oldest);
        }

        setOneMinuteBars(merged);
        setDailyBars(daily);
        setTrades(managerRef.current.getTradePrints(sym));
        setDepth(managerRef.current.getLatestDepth(sym));
        setSupply(managerRef.current.getSupplyStatus());
        setLoading(false);
      })
      .catch((error) => {
        if (gen === genRef.current) {
          setTrades(managerRef.current.getTradePrints(sym));
          setDepth(managerRef.current.getLatestDepth(sym));
          setSupply(managerRef.current.getSupplyStatus());
          // eslint-disable-next-line no-console
          console.warn('[TradingWorkspace] symbol activation failed:', error);
          setLoading(false);
        }
      }));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const mgr = managerRef.current;
    const unsubs = [
      mgr.onQuote((q) => {
        if (mountedRef.current && q.symbol === symbolRef.current) setQuote(q);
      }),
      mgr.onBar((bar) => {
        if (bar.timeframe !== '1m') return;
        applyLive1m(bar);
        if (mountedRef.current && bar.symbol === symbolRef.current) {
          setOneMinuteBars((prev) =>
            mergeBars(prev, live1mRef.current.get(bar.symbol) ?? [bar])
          );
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
      mgr.onSupplyChange((list) => {
        if (mountedRef.current) setSupply(list);
      }),
    ];
    return () => {
      mountedRef.current = false;
      unsubs.forEach((unsub) => unsub());
    };
  }, [applyLive1m]);

  const tenMinuteBars = useMemo(() => aggregateTo10m(oneMinuteBars), [oneMinuteBars]);

  return {
    symbol,
    loading,
    quote,
    dailyBars,
    tenMinuteBars,
    oneMinuteBars,
    trades,
    depth,
    supply,
    setSymbol: activate,
  };
}