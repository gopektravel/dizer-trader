/**
 * Paper Party — Alpaca Backend Wire Types
 *
 * These types mirror what the Rust backend serializes (camelCase). They are the
 * contract for the `alpaca_*` Tauri commands and the `alpaca:state` / `alpaca:quote`
 * / `alpaca:trade` / `alpaca:bar` events pushed by the backend.
 *
 * Credentials are never part of this contract: secrets live in the backend .env only.
 */

export type AlpacaStreamState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

export type AlpacaSessionPhase = 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';

export interface AlpacaStreamSnapshot {
  state: AlpacaStreamState;
  feed: string;
  subscribedSymbols: string[];
  connectedAtMs: number | null;
  lastActivityMs: number | null;
  errorMessage: string | null;
  warningMessage: string | null;
  sessionPhase: AlpacaSessionPhase;
  staleAfterMs: number;
}

/** Top-of-book quote. Bid/ask sizes are already normalized to SHARES by the backend. */
export interface AlpacaQuote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  bidExchange: string;
  askExchange: string;
  tape: string;
  conditions: string[];
  timestampMs: number;
  feed: string;
}

export interface AlpacaTrade {
  symbol: string;
  tradeId: number;
  price: number;
  size: number;
  exchange: string;
  tape: string;
  conditions: string[];
  timestampMs: number;
  feed: string;
}

/** Candlestick bar — shape-compatible with CandleBar. */
export interface AlpacaBar {
  symbol: string;
  timeframe: '1m' | '5m' | 'D';
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap: number | null;
  tradeCount: number | null;
  /**
   * Feed that produced this bar, when the backend reports it per bar ('iex' on the free
   * plan). Optional: when absent the frontend falls back to the connected stream's feed.
   */
  feed?: string;
}

export interface AlpacaBarBootstrap {
  symbol: string;
  oneMinuteBars: AlpacaBar[];
  fiveMinuteBars: AlpacaBar[];
  dailyBars: AlpacaBar[];
}

/** Day-context snapshot (latest quote/trade, minute bar, daily bars). */
export interface AlpacaSnapshot {
  symbol: string;
  lastTradePrice: number | null;
  lastTradeTimeMs: number | null;
  /** Real share size of the latest trade (never synthesized from the ask size). */
  lastTradeSize: number | null;
  lastQuote: AlpacaQuote | null;
  minuteBar: AlpacaBar | null;
  dailyBar: AlpacaBar | null;
  prevDailyBar: AlpacaBar | null;
}