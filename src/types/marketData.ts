/**
 * Paper Party — Market Data Types
 * Clean abstractions for candlestick bars, Level 1 quotes, and depth.
 */

export type Timeframe = '1m' | '5m' | '10m' | '15m' | '1h' | 'D';

export interface CandleBar {
  symbol: string;
  timeframe: Timeframe;
  timestamp: number; // Unix timestamp in milliseconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap?: number;
  tradeCount?: number;
}

export interface Level1Quote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  last: number;
  lastSize: number;
  spread: number;
  volumeToday: number;
  dayHigh: number;
  dayLow: number;
  dayOpen: number;
  previousClose: number;
  changeAmount: number;
  changePercent: number;
  timestamp: number;
}

export interface Level2OrderBookEntry {
  price: number;
  size: number;
  orderCount?: number;
  exchange?: string;
}

export interface Level2Depth {
  symbol: string;
  bids: Level2OrderBookEntry[];
  asks: Level2OrderBookEntry[];
  timestamp: number;
}

export interface MarketDataProviderStatus {
  connected: boolean;
  providerName: string;
  dataQuality: 'REALTIME' | 'DELAYED' | 'DISCONNECTED';
  latencyMs?: number;
  symbolsSubscribed: string[];
  lastHeartbeat?: string;
  errorMessage?: string;
  /** US-equities session phase (Eastern time) reported by the data backend. */
  sessionPhase?: 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';
}
