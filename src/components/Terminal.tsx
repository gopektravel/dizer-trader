/**
 * Paper Party — Master Terminal Workspace
 *
 * High-density layout tailored for active day traders:
 * - Header with prominent PAPER badge & session timing
 * - Left/Center: Dual Candlestick Charts (1m & 5m) + Level 1 Quote + Stats
 * - Right Sidebar: Order Entry Ticket + Fast Execution + 1R Calculator
 * - Bottom Dock: Positions, Open Orders, Account Balance, and System Logs
 *
 * Milestone 2: Positions/Orders/Account now come from the real TradeZero Paper
 * backend (read-only). Quotes/charts/order entry remain clearly-labeled DEMO shells.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TerminalHeader } from './layout/TerminalHeader';
import { ChartPanel } from './panels/ChartPanel';
import { QuotePanel } from './panels/QuotePanel';
import { OrderEntryPanel } from './panels/OrderEntryPanel';
import { PositionsAndOrdersPanel } from './panels/PositionsAndOrdersPanel';
import { RiskEngine } from '../engine/risk/RiskEngine';
import { appConfig } from '../config/AppConfig';
import { Level1Quote } from '../types/marketData';
import { AccountBalance, Order, Position } from '../types/trading';
import { TradeZeroBrokerAdapter } from '../broker/tradezero/TradeZeroBrokerAdapter';
import { TzConnectionSnapshot } from '../broker/tradezero/types';

interface SystemLog {
  timestamp: string;
  category: string;
  message: string;
}

// Representative ticker statistics for visual preview only (DEMO — not real market data)
const TICKER_DATA_MAP: Record<string, { price: number; high: number; low: number; vwap: number; rvol: number; atr: number; vol: number }> = {
  NVDA: { price: 118.75, high: 121.50, low: 116.80, vwap: 118.42, rvol: 2.4, atr: 2.15, vol: 14820000 },
  TSLA: { price: 242.30, high: 246.80, low: 239.10, vwap: 243.15, rvol: 1.8, atr: 4.60, vol: 8930000 },
  AAPL: { price: 224.50, high: 226.10, low: 223.80, vwap: 224.85, rvol: 0.9, atr: 1.80, vol: 6420000 },
  AMD:  { price: 154.20, high: 157.90, low: 152.40, vwap: 155.10, rvol: 3.1, atr: 3.20, vol: 11250000 },
  SPY:  { price: 562.40, high: 564.10, low: 561.20, vwap: 562.80, rvol: 1.2, atr: 3.10, vol: 24100000 },
  QQQ:  { price: 478.90, high: 481.50, low: 476.80, vwap: 479.20, rvol: 1.5, atr: 4.80, vol: 18900000 },
};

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
      message: 'Quotes & charts remain DEMO placeholders until the market-data milestone.',
    },
  ]);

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

  const handleReconnect = useCallback(() => {
    const adapter = adapterRef.current!;
    appendLog('BROKER', 'Reconnecting to TradeZero Paper backend...');
    void adapter.connect().then(() => refreshBrokerData(adapter));
  }, [appendLog, refreshBrokerData]);

  const demoMode = !snapshot || snapshot.state !== 'paper_connected';
  const displayedAccount = account ?? DEMO_ACCOUNT;
  const displayedPositions = demoMode ? [] : positions;
  const displayedOrders = demoMode ? [] : openOrders;

  const currentData = TICKER_DATA_MAP[activeSymbol] || {
    price: 100.0,
    high: 102.5,
    low: 98.2,
    vwap: 100.4,
    rvol: 1.0,
    atr: 2.0,
    vol: 1000000,
  };

  const currentQuote: Level1Quote = {
    symbol: activeSymbol,
    bid: currentData.price - 0.01,
    ask: currentData.price + 0.01,
    bidSize: 15,
    askSize: 22,
    last: currentData.price,
    lastSize: 10,
    spread: 0.02,
    volumeToday: currentData.vol,
    dayHigh: currentData.high,
    dayLow: currentData.low,
    dayOpen: currentData.low + 0.8,
    previousClose: currentData.price - 1.25,
    changeAmount: 1.25,
    changePercent: 1.06,
    timestamp: Date.now(),
  };

  return (
    <div className="terminal-container">
      {/* Header Bar */}
      <TerminalHeader
        activeSymbol={activeSymbol}
        onSelectSymbol={setActiveSymbol}
        brokerSnapshot={snapshot}
        onReconnectBroker={handleReconnect}
        marketDataStatus={{ connected: false, name: 'ALPACA' }}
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
              demoMode={demoMode}
              stats={{
                vwap: currentData.vwap,
                rvol: currentData.rvol,
                atr: currentData.atr,
                hod: currentData.high,
                lod: currentData.low,
                volume: currentData.vol,
                lastPrice: currentData.price,
              }}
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
          <QuotePanel quote={currentQuote} demoMode={demoMode} />
          <OrderEntryPanel
            symbol={activeSymbol}
            currentPrice={currentData.price}
            riskEngine={riskEngine}
          />
        </div>
      </div>
    </div>
  );
};