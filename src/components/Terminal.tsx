/**
 * Paper Party — Master Terminal Workspace
 *
 * High-density layout tailored for active day traders:
 * - Header with prominent PAPER badge & session timing
 * - Left/Center: Dual Candlestick Charts (1m & 5m) + Level 1 Quote + Stats
 * - Right Sidebar: Order Entry Ticket + Fast Execution + 1R Calculator
 * - Bottom Dock: Positions, Open Orders, Account Balance, and System Logs
 *
 * Milestone 2: Positions/Orders/Account come from the real TradeZero Paper backend (read-only).
 * Milestone 3: Quotes/candles/stats come from the real Alpaca Market Data backend (IEX, free plan);
 *   the frontend never holds Alpaca or TradeZero credentials.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TerminalHeader } from './layout/TerminalHeader';
import { ChartPanel } from './panels/ChartPanel';
import { QuotePanel } from './panels/QuotePanel';
import { OrderEntryPanel } from './panels/OrderEntryPanel';
import { PositionsAndOrdersPanel } from './panels/PositionsAndOrdersPanel';
import { RiskEngine } from '../engine/risk/RiskEngine';
import { IndicatorEngine } from '../engine/indicators/IndicatorEngine';
import { appConfig } from '../config/AppConfig';
import { Level1Quote, CandleBar, MarketDataProviderStatus } from '../types/marketData';
import { ActiveTickerStats } from '../types/indicators';
import { AccountBalance, Order, Position } from '../types/trading';
import { TradeZeroBrokerAdapter } from '../broker/tradezero/TradeZeroBrokerAdapter';
import { TzConnectionSnapshot } from '../broker/tradezero/types';
import { AlpacaMarketDataProvider } from '../market-data/alpaca/AlpacaMarketDataProvider';

interface SystemLog {
  timestamp: string;
  category: string;
  message: string;
}

const DEMO_ACCOUNT: AccountBalance = {
  accountId: 'DEMO-TZ-PAPER',
  environment: 'PAPER',
  equity: 30000.0,
  cash: 30000.0,
  buyingPower: 120000.0,
  dayTradingBuyingPower: 120000.0,
  dayPnL: 0.0,
  realizedPnL: 0.0,
  unrealizedPnL: 0.0,
  initialMargin: 0.0,
  maintenanceMargin: 0.0,
  updatedAt: new Date().toISOString(),
};

export const Terminal: React.FC = () => {
  const [activeSymbol, setActiveSymbol] = useState<string>('NVDA');
  const [eodArmed, setEodArmed] = useState<boolean>(true);

  const adapterRef = useRef<TradeZeroBrokerAdapter | null>(null);
  if (!adapterRef.current) {
    adapterRef.current = new TradeZeroBrokerAdapter();
  }

  const dataProviderRef = useRef<AlpacaMarketDataProvider | null>(null);
  if (!dataProviderRef.current) {
    dataProviderRef.current = new AlpacaMarketDataProvider();
  }

  const [snapshot, setSnapshot] = useState<TzConnectionSnapshot | null>(null);
  const [account, setAccount] = useState<AccountBalance | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [openOrders, setOpenOrders] = useState<Order[]>([]);
  const [logs, setLogs] = useState<SystemLog[]>(() => [
    {
      timestamp: new Date().toLocaleTimeString(),
      category: 'ENGINE',
      message: 'Paper Party Terminal initialized in PAPER trading simulation mode.',
    },
    {
      timestamp: new Date().toLocaleTimeString(),
      category: 'SAFEGUARD',
      message: 'Hard live-trading locks active; accidental live orders are strictly blocked.',
    },
    {
      timestamp: new Date().toLocaleTimeString(),
      category: 'SAFEGUARD',
      message: 'TradeZero milestone: READ-ONLY. Order submission/cancel/modify are disabled.',
    },
    {
      timestamp: new Date().toLocaleTimeString(),
      category: 'BROKER',
      message: 'TradeZero Paper backend credentials are read from .env by the Rust backend only.',
    },
    {
      timestamp: new Date().toLocaleTimeString(),
      category: 'DATA_FEED',
      message: 'Alpaca Market Data (IEX) backend credentials are read from .env by the Rust backend only.',
    },
  ]);

  // ---- Market data state (real Alpaca backend) ----
  const [marketStatus, setMarketStatus] = useState<MarketDataProviderStatus>(
    () => dataProviderRef.current!.getStatus()
  );
  const [quote, setQuote] = useState<Level1Quote | null>(null);
  const [oneMinuteBars, setOneMinuteBars] = useState<CandleBar[]>([]);
  const [fiveMinuteBars, setFiveMinuteBars] = useState<CandleBar[]>([]);
  const [tickerStats, setTickerStats] = useState<ActiveTickerStats | null>(null);

  const activeSymbolRef = useRef(activeSymbol);
  activeSymbolRef.current = activeSymbol;
  const quoteRef = useRef<Level1Quote | null>(null);
  const barsRef = useRef<{ oneMinute: CandleBar[]; fiveMinute: CandleBar[] }>({
    oneMinute: [],
    fiveMinute: [],
  });
  const seriesBySymbol = useRef<Record<string, { oneMinute: CandleBar[]; fiveMinute: CandleBar[] }>>({});

  const [riskEngine] = useState(() => new RiskEngine(appConfig.risk));

  const appendLog = useCallback((category: string, message: string) => {
    setLogs((prev) => [
      ...prev.slice(-99),
      { timestamp: new Date().toLocaleTimeString(), category, message },
    ]);
  }, []);

  const refreshBrokerData = useCallback(
    async (adapter: TradeZeroBrokerAdapter) => {
      const current = adapter.getLastSnapshot();
      if (!current || current.state !== 'paper_connected') {
        setAccount(null);
        setPositions([]);
        setOpenOrders([]);
        return;
      }
      try {
        const [bal, pos, ord] = await Promise.all([
          adapter.getAccount(),
          adapter.getPositions(),
          adapter.getOpenOrders(),
        ]);
        setAccount(bal);
        setPositions(pos);
        setOpenOrders(ord);
        appendLog(
          'BROKER',
          `Loaded real TradeZero Paper state: ${pos.length} position(s), ${ord.length} order(s), equity $${bal.equity.toFixed(2)}.`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        appendLog('BROKER', `Failed to load TradeZero state: ${message}`);
        setAccount(null);
      }
    },
    [appendLog]
  );

  const buildTickerStats = useCallback(
    (q: Level1Quote | null, oneMinute: CandleBar[]): ActiveTickerStats | null => {
      if (!oneMinute.length && !q) {
        return null;
      }
      const vwapPoints = IndicatorEngine.calculateVWAP(oneMinute);
      const vwap = vwapPoints.length > 0 ? vwapPoints[vwapPoints.length - 1].vwap : 0;
      const hodlod = IndicatorEngine.calculateHODLOD(oneMinute);
      const baseline = appConfig.indicators.rvolBaseline;
      return {
        symbol: activeSymbolRef.current,
        vwap,
        rvol: q && q.volumeToday > 0 ? IndicatorEngine.calculateRVOL(q.volumeToday, baseline) : null,
        atr: IndicatorEngine.calculateATR(oneMinute, 14),
        hod: q && q.dayHigh > 0 ? q.dayHigh : hodlod.hod,
        lod: q && q.dayLow > 0 ? q.dayLow : hodlod.lod,
        totalVolume: q ? q.volumeToday : oneMinute.reduce((sum, b) => sum + b.volume, 0),
        lastUpdated: Date.now(),
      };
    },
    []
  );

  const updateUiSeries = useCallback(() => {
    const { oneMinute, fiveMinute } = barsRef.current;
    setOneMinuteBars(oneMinute);
    setFiveMinuteBars(fiveMinute);
    setTickerStats(buildTickerStats(quoteRef.current, oneMinute));
  }, [buildTickerStats]);

  // ---- Broker lifecycle (unchanged from Milestone 2) ----
  useEffect(() => {
    const adapter = adapterRef.current!;
    const unsubscribe = adapter.onConnectionChange(() => {
      setSnapshot(adapter.getLastSnapshot());
    });
    void adapter.connect().then(() => {
      const status = adapter.getStatus();
      appendLog(
        'BROKER',
        status.authenticated && status.connected
          ? 'TradeZero Paper session established (fail-closed Paper verification passed).'
          : `TradeZero not connected: ${status.errorMessage || 'unknown reason'}`
      );
      return refreshBrokerData(adapter);
    });
    return () => unsubscribe();
  }, [appendLog, refreshBrokerData]);

  // ---- Market data lifecycle (Milestone 3) ----
  useEffect(() => {
    const provider = dataProviderRef.current!;
    let wasConnected = false;

    const unsubStatus = provider.onStatusChange((status) => {
      setMarketStatus(status);
      if (status.connected && !wasConnected) {
        wasConnected = true;
        appendLog(
          'DATA_FEED',
          `Alpaca ${status.dataQuality} stream connected (${status.symbolsSubscribed.length} ticker(s)).`
        );
      } else if (!status.connected && wasConnected) {
        wasConnected = false;
        appendLog('DATA_FEED', `Alpaca stream disconnected: ${status.errorMessage || 'see backend log'}`);
      }
    });

    const unsubQuote = provider.onQuote((q) => {
      quoteRef.current = q;
      setQuote(q);
      setTickerStats(buildTickerStats(q, barsRef.current.oneMinute));
    });

    const unsubBar = provider.onBar((bar) => {
      const symbol = bar.symbol;
      const series = (seriesBySymbol.current[symbol] ??= { oneMinute: [], fiveMinute: [] });
      const bucket = bar.timeframe === '5m' ? 'fiveMinute' : 'oneMinute';
      const list = series[bucket];
      const existingIndex = list.findIndex((b) => b.timestamp === bar.timestamp);
      if (existingIndex >= 0) {
        list[existingIndex] = bar;
      } else {
        list.push(bar);
        list.sort((a, b) => a.timestamp - b.timestamp);
      }
      series[bucket] = list.slice(-390);
      if (symbol === activeSymbolRef.current) {
        barsRef.current = { ...seriesBySymbol.current[symbol] };
        updateUiSeries();
      }
    });

    void provider.connect();
    return () => {
      unsubStatus();
      unsubQuote();
      unsubBar();
      void provider.disconnect();
    };
  }, [appendLog, buildTickerStats, updateUiSeries]);

  // ---- Per-symbol data load (chart seed + day snapshot) ----
  useEffect(() => {
    const provider = dataProviderRef.current!;
    const symbol = activeSymbol;
    const cached = seriesBySymbol.current[symbol];
    if (cached) {
      barsRef.current = { ...cached };
      quoteRef.current = null;
      setOneMinuteBars(cached.oneMinute);
      setFiveMinuteBars(cached.fiveMinute);
      setTickerStats(buildTickerStats(null, cached.oneMinute));
    } else {
      barsRef.current = { oneMinute: [], fiveMinute: [] };
      setOneMinuteBars([]);
      setFiveMinuteBars([]);
      setTickerStats(null);
    }

    provider.subscribeQuotes(symbol);
    void Promise.all([
      provider.getHistoricalBars(symbol, '1m', 390),
      provider.getHistoricalBars(symbol, '5m', 120),
      provider.getSnapshot(symbol),
    ]).then(([one, five]) => {
      if (activeSymbolRef.current !== symbol) return;
      seriesBySymbol.current[symbol] = { oneMinute: one, fiveMinute: five };
      barsRef.current = { oneMinute: one, fiveMinute: five };
      updateUiSeries();
    });
  }, [activeSymbol, buildTickerStats, updateUiSeries]);

  const handleReconnect = useCallback(() => {
    const adapter = adapterRef.current!;
    appendLog('BROKER', 'Reconnecting to TradeZero Paper backend...');
    void adapter.connect().then(() => refreshBrokerData(adapter));
  }, [appendLog, refreshBrokerData]);

  const demoMode = !snapshot || snapshot.state !== 'paper_connected';
  const displayedAccount = account ?? DEMO_ACCOUNT;
  const displayedPositions = demoMode ? [] : positions;
  const displayedOrders = demoMode ? [] : openOrders;

  const dataLive =
    marketStatus.connected && marketStatus.dataQuality === 'REALTIME';
  const dataProvider = dataProviderRef.current;
  const dataWarning = dataProvider?.getStreamSnapshot()?.warningMessage ?? undefined;
  // TerminalHeader's feed pill models only REALTIME/DELAYED/DISCONNECTED and renders
  // off connected/errorMessage; a shared-contract UNAVAILABLE is a stopped feed and
  // displays faithfully as the DISCONNECTED pill. Never collapses the other states.
  const headerDataQuality =
    marketStatus.dataQuality === 'UNAVAILABLE' ? 'DISCONNECTED' : marketStatus.dataQuality;

  const currentPrice = quote?.last ?? 0;

  return (
    <div className="terminal-container">
      {/* Header Bar */}
      <TerminalHeader
        activeSymbol={activeSymbol}
        onSelectSymbol={setActiveSymbol}
        brokerSnapshot={snapshot}
        onReconnectBroker={handleReconnect}
        marketData={{
          name: 'ALPACA',
          connected: dataLive,
          dataQuality: headerDataQuality,
          sessionPhase: marketStatus.sessionPhase,
          errorMessage: marketStatus.errorMessage,
          warningMessage: dataWarning,
        }}
        eodArmed={eodArmed}
        onToggleEodArmed={() => setEodArmed(!eodArmed)}
      />

      {/* Main Workspace Layout */}
      <div className="terminal-workspace">
        {/* Left / Center Section: Charts and Bottom Dock */}
        <div className="workspace-left-center">
          {/* Top Charts Row */}
          <div className="workspace-top-row">
            <ChartPanel
              symbol={activeSymbol}
              live={dataLive}
              feed={marketStatus.sessionPhase ? 'IEX' : 'IEX'}
              stats={tickerStats}
              oneMinuteBars={oneMinuteBars}
              fiveMinuteBars={fiveMinuteBars}
            />
          </div>

          {/* Bottom Dock: Positions, Open Orders, Account */}
          <PositionsAndOrdersPanel
            positions={displayedPositions}
            orders={displayedOrders}
            account={displayedAccount}
            logs={logs}
            demoMode={demoMode}
            brokerMessage={snapshot?.message ?? undefined}
          />
        </div>

        {/* Right Sidebar: Level 1 Quote & Order Entry */}
        <div className="workspace-right-sidebar">
          <QuotePanel quote={quote} live={dataLive} feed="IEX" />
          <OrderEntryPanel
            symbol={activeSymbol}
            currentPrice={currentPrice}
            riskEngine={riskEngine}
          />
        </div>
      </div>
    </div>
  );
};