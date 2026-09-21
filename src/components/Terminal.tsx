/**
 * Paper Party — Master Terminal Workspace (M6)
 *
 * High-density layout for active day traders (READ-ONLY MARKET DATA — no trading):
 * - Header: PAPER badge, symbol switcher, session clock, broker + composite data pills
 * - Body: TradingWorkspace — Level 1 tape, DAILY | 10 MINUTE | 1 MINUTE charts,
 *   Time & Sales bottom panel, Level 2 DOM, and the TICKER UNIVERSE watchlist.
 *
 * Market-data wiring (M4→M6):
 *  - ONE non-React `MarketDataProviderRegistry` + `MarketDataSubscriptionManager` are
 *    held in refs (survive re-renders and StrictMode remounts). The registry connects
 *    Moomoo/OpenD, Alpaca, and Webull independently; capability-based routing lives in
 *    the manager, and ALL normalized data (quotes/bars/trades/depth/supply) stays
 *    reachable outside React for the future automation/strategy engine.
 *  - The UI only consumes the manager through `useTradingWorkspaceData`.
 *  - M6 MULTI-TICKER UNIVERSE: a NON-React `TickerUniverseStore` (localStorage-injected
 *    persistence) owns selected/MONITORED/armed tickers + key levels. The universe's
 *    MONITORED set drives `manager.synchronizeWatchedSymbols(...)`; the workspace
 *    selection is a PURE display retarget (`manager.selectSymbol`) and never disturbs
 *    the monitoring of other tickers.
 *  - The default selected symbol is intentionally EMPTY (never a hardcoded ticker).
 *  - TradeZero stays a READ-ONLY broker pill (M2 adapter); no order path exists in M6.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TerminalHeader } from './layout/TerminalHeader';
import { TradingWorkspace } from './workspace/TradingWorkspace';
import { useTradingWorkspaceData } from '../hooks/useTradingWorkspaceData';
import { MarketDataProviderRegistry } from '../market-data/MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import { MoomooMarketDataProvider } from '../market-data/moomoo/MoomooMarketDataProvider';
import { AlpacaMarketDataProvider } from '../market-data/alpaca/AlpacaMarketDataProvider';
import { WebullMarketDataProvider } from '../market-data/webull/WebullMarketDataProvider';
import { TickerUniverseStore } from '../universe/TickerUniverseStore';
import { createLocalStorageUniversePersistence } from '../universe/persistence';
import { TradeZeroBrokerAdapter } from '../broker/tradezero/TradeZeroBrokerAdapter';
import type { TzConnectionSnapshot } from '../broker/tradezero/types';
import type { CompositeMarketDataStatus } from '../types/marketData';

export const Terminal: React.FC = () => {
  const [eodArmed, setEodArmed] = useState<boolean>(true);

  const adapterRef = useRef<TradeZeroBrokerAdapter | null>(null);
  if (!adapterRef.current) {
    adapterRef.current = new TradeZeroBrokerAdapter();
  }

  // M4: one registry + one subscription manager for the whole app lifetime.
  const registryRef = useRef<MarketDataProviderRegistry | null>(null);
  if (!registryRef.current) {
    const registry = new MarketDataProviderRegistry();
    // Registration order IS the capability-router preference (Moomoo → Alpaca → Webull).
    registry.register(new MoomooMarketDataProvider());
    registry.register(new AlpacaMarketDataProvider());
    registry.register(new WebullMarketDataProvider());
    registryRef.current = registry;
  }
  const managerRef = useRef<MarketDataSubscriptionManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new MarketDataSubscriptionManager(registryRef.current);
  }

  // M6: non-React ticker universe (monitored/armed + key levels), persisted locally.
  const universeRef = useRef<TickerUniverseStore | null>(null);
  if (!universeRef.current) {
    universeRef.current = new TickerUniverseStore(createLocalStorageUniversePersistence());
  }

  const [snapshot, setSnapshot] = useState<TzConnectionSnapshot | null>(null);
  const [composite, setComposite] = useState<CompositeMarketDataStatus | null>(null);

  const workspace = useTradingWorkspaceData(managerRef.current);

  // ---- Broker lifecycle (read-only M2 adapter; header pill only) ----
  useEffect(() => {
    const adapter = adapterRef.current!;
    const unsubscribe = adapter.onConnectionChange(() => {
      setSnapshot(adapter.getLastSnapshot());
    });
    void adapter.connect();
    return () => unsubscribe();
  }, []);

  // ---- Market data lifecycle: connect all providers + mirror composite status ----
  const connectedRef = useRef(false);
  useEffect(() => {
    if (connectedRef.current) return;
    connectedRef.current = true;

    const manager = managerRef.current!;
    const registry = registryRef.current!;
    const updateComposite = () => setComposite(manager.getCompositeStatus());
    const unsubs = registry.getProviders().map((provider) =>
      provider.onStatusChange(updateComposite)
    );
    updateComposite();
    void registry.connectAll();

    return () => {
      connectedRef.current = false;
      unsubs.forEach((unsub) => unsub());
    };
  }, []);

  // ---- M6: universe MONITORED set → manager watched set (diff-reconciled) ----
  useEffect(() => {
    const universe = universeRef.current!;
    const manager = managerRef.current!;
    const syncWatched = () => manager.synchronizeWatchedSymbols(universe.getMonitoredSymbols());
    syncWatched();
    return universe.subscribe(syncWatched);
  }, []);

  const handleReconnectBroker = useCallback(() => {
    const adapter = adapterRef.current!;
    void adapter.connect();
  }, []);

  const handleSelectSymbol = useCallback(
    (symbol: string) => workspace.setSymbol(symbol),
    [workspace]
  );

  return (
    <div className="terminal-container">
      <TerminalHeader
        activeSymbol={workspace.symbol}
        onSelectSymbol={handleSelectSymbol}
        brokerSnapshot={snapshot}
        onReconnectBroker={handleReconnectBroker}
        composite={composite}
        eodArmed={eodArmed}
        onToggleEodArmed={() => setEodArmed(!eodArmed)}
      />
      <TradingWorkspace
        view={workspace}
        universe={universeRef.current}
        onSelectSymbol={handleSelectSymbol}
      />
    </div>
  );
};