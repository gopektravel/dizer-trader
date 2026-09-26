/**
 * Paper Party — Webull Backend Wire Types
 *
 * Webull is the DELAYED/backup Level 1 + Time & Sales provider. These types
 * mirror what the Rust backend serializes (camelCase) over the `webull:*` event
 * channel and the `webull_*` Tauri commands.
 *
 * Honesty rules (identical to Alpaca/Moomoo):
 *  - Credentials NEVER appear here or anywhere in the frontend — the backend
 *    consumes WEBULL_* secrets from its own environment.
 *  - Webull history/tick normalization happens backend-side; the frontend never
 *    invents a tick or "delay-stamps" a real-time sample.
 *  - Level 2 depth is OUT OF SCOPE for Webull (BACKUP_L1 role): `subscribeDepth`
 *    is a documented no-op and this provider never fabricates a book.
 */

export type WebullStreamState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

export interface WebullStreamSnapshot {
  state: WebullStreamState;
  feed: string;
  subscribedSymbols: string[];
  connectedAtMs: number | null;
  lastActivityMs: number | null;
  errorMessage: string | null;
  warningMessage: string | null;
  sessionPhase: 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';
  staleAfterMs: number;
}

/** Top-of-book quote (bid/ask sizes already normalized to shares by the backend). */
export interface WebullQuote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  last: number;
  lastSize: number;
  exchange: string;
  timestampMs: number;
}

/** A single normalized print (Time & Sales / tick). */
export interface WebullTrade {
  symbol: string;
  tradeId: number;
  price: number;
  size: number;
  exchange: string;
  condition: string;
  timestampMs: number;
}

/** Candlestick bar (shape-compatible with CandleBar). */
export interface WebullBar {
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
}

export interface WebullBarBootstrap {
  symbol: string;
  oneMinuteBars: WebullBar[];
  fiveMinuteBars: WebullBar[];
  dailyBars: WebullBar[];
}

/**
 * Day-context snapshot (`webull_get_snapshot`). OHLC/volume/change are the REAL provider
 * values, and `lastQuote` carries the genuine bid/ask/last so the closed-market Level 1
 * tape can be seeded from REST instead of waiting (forever, outside a session) on a live
 * MQTT push. Fields come from the backend exactly as supplied — no derivation or invention.
 */
export interface WebullSnapshot {
  symbol: string;
  lastTradePrice: number | null;
  lastTradeTimeMs: number | null;
  lastQuote: WebullQuote | null;
  open: number | null;
  high: number | null;
  low: number | null;
  previousClose: number | null;
  volume: number | null;
  change: number | null;
  changeRatio: number | null;
}
