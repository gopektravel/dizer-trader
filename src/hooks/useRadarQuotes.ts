/**
 * Paper Party — RADAR quote map (UI-layer hook)
 *
 * The RADAR panel shows one row per universe symbol, so it needs a quote per symbol, but
 * the existing workspace view (`useTradingWorkspaceData`) only mirrors the quote of the
 * SINGLE displayed symbol. Rather than duplicate the subscription plumbing, this hook
 * assembles the per-symbol map from the manager's EXISTING read API.
 *
 * OWNERSHIP BOUNDARY (this is the important part):
 *  - It READS `manager.getLatestQuote(symbol)` and `manager.onQuote(...)`. Both are
 *    pre-existing public market-data API. Nothing in `src/market-data/**` is imported
 *    beyond those types, and no provider, routing, normalization or subscription
 *    behaviour is touched or added.
 *  - It creates NO subscription. `getLatestQuote` returns whatever the manager ALREADY
 *    holds; a symbol with no background data simply has no entry in the map. Adding a
 *    ticker to the RADAR does not start a feed here — that remains the explicit
 *    TRACKED action in the universe store, exactly as before.
 *  - Because it only ever reads what the manager holds, an untracked symbol renders an
 *    honest "no quote" cell in the RADAR rather than a fabricated one.
 *  - The currently displayed symbol is ALWAYS included so charts and Radar stay in sync.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import type { TickerUniverseStore } from '../universe/TickerUniverseStore';
import type { KeyLevelStore } from '../universe/keyLevels';
import type { Level1Quote } from '../types/marketData';

export type RadarQuoteMap = Readonly<Record<string, Level1Quote>>;

export function useRadarQuotes(
  manager: MarketDataSubscriptionManager,
  universe: TickerUniverseStore,
  keyLevels: KeyLevelStore,
  displayedSymbol?: string
): RadarQuoteMap {
  /** Bumped whenever the map's inputs change; the map itself is memoized off it. */
  const [version, setVersion] = useState(0);

  const symbolsKey = useMemo(() => {
    const manual = universe.getSnapshot().tickers.map((t) => t.symbol);
    const armed = keyLevels.getMonitoringSymbols();
    const displayed = displayedSymbol ? [displayedSymbol.trim().toUpperCase()] : [];
    return [...new Set([...manual, ...armed, ...displayed])].join(',');
    // Store subscriptions bump `version`; store identity itself intentionally stays stable.
  }, [universe, keyLevels, version, displayedSymbol]);

  const symbolsRef = useRef<Set<string>>(new Set());
  symbolsRef.current = useMemo(() => new Set(symbolsKey.split(',').filter(Boolean)), [symbolsKey]);

  const bump = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    const unsubs = [
      universe.subscribe(bump),
      keyLevels.subscribe(bump),
      // Only RADAR symbols matter here; the displayed symbol is already mirrored by the
      // workspace view, and re-rendering the table on unrelated ticks would be wasteful.
      manager.onQuote((quote) => {
        if (symbolsRef.current.has(quote.symbol)) bump();
      }),
      // A provider connecting or disconnecting changes what the manager can hold.
      manager.onSupplyChange(bump),
    ];
    return () => unsubs.forEach((unsubscribe) => unsubscribe());
  }, [manager, universe, keyLevels, bump]);

  return useMemo(() => {
    const out: Record<string, Level1Quote> = {};
    for (const symbol of symbolsKey.split(',')) {
      if (symbol === '') continue;
      const quote = manager.getLatestQuote(symbol);
      if (quote) out[symbol] = quote;
    }
    return out;
    // `version` is the signal that the manager's buffers changed, not the data itself.
  }, [manager, symbolsKey, version]);
}
