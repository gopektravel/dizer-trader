/**
 * Paper Party — Moomoo (OpenD) Backend Wire Types
 *
 * Mirrors what the Rust backend serializes (camelCase) over the local
 * **Moomoo OpenD gateway**. Key honesty rules (same as Alpaca in M3):
 *
 *  - Credentials NEVER appear here or anywhere in the frontend. OpenD holds the
 *    authenticated session; the Rust backend talks to the local gateway
 *    (`127.0.0.1:11111`, OpenD default) using its own documented wire contract.
 *  - Level 2 depth is only ever what OpenD actually pushed. No fabrication, no
 *    "delayed depth", no silent substitution.
 *  - Entitlement, quote rights, Order Book capability, and LIVE vs DELAYED are
 *    self-reported by the backend/OpenD session — never assumed from the plan.
 */

export type MoomooStreamState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

export type MoomooQuoteRight = 'LV1' | 'LV2' | 'LV3' | 'NONE';

/** Session phase for US equities (Eastern time) reported by OpenD. */
export type MoomooSessionPhase = 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';

export interface MoomooStreamSnapshot {
  state: MoomooStreamState;
  gatewayHost: string;
  gatewayPort: number;
  entitlementFeed: 'REALTIME' | 'DELAYED' | 'NONE';
  quoteRight: MoomooQuoteRight;
  orderBookCapable: boolean;
  subscribedSymbols: string[];
  connectedAtMs: number | null;
  lastActivityMs: number | null;
  errorMessage: string | null;
  warningMessage: string | null;
  sessionPhase: MoomooSessionPhase | null;
  staleAfterMs: number;
}

/** Top-of-book quote (Level 1) normalized to shares by the backend. */
export interface MoomooQuote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  last: number;
  lastSize: number;
  timestampMs: number;
}

/** A single print (Time & Sales / tick). */
export interface MoomooTrade {
  symbol: string;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  /** Raw provider trade direction (OpenD Ticker.dir), preserved verbatim — never synthesized. */
  direction?: number;
  timestampMs: number;
}

/** Candlestick bar mirroring CandleBar. */
export interface MoomooBar {
  symbol: string;
  timeframe: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap: number | null;
  tradeCount: number | null;
}

export interface MoomooBarBootstrap {
  symbol: string;
  oneMinuteBars: MoomooBar[];
  fiveMinuteBars: MoomooBar[];
  dailyBars: MoomooBar[];
  /**
   * Per-timeframe request failures (timeframe '1m' | '5m' | 'D'). Present only when
   * that channel FAILED (timeout/ret/parse) and delivered no usable bars — a channel
   * that succeeded, or that a GetKL fallback rescued, has no entry. Never translate a
   * failing channel into NO DATA: surfaces as ERROR instead.
   */
  errors?: MoomooBarError[];
}

export interface MoomooBarError {
  timeframe: string;
  detail: string;
}

/**
 * Level 2 depth snapshot as pushed by OpenD (ORDER_BOOK).
 * size is already normalized to shares; orderCount is the number of individual
 * orders resting at that level when/if the feed supplies it — never synthesized.
 */
export interface MoomooOrderBookLevel {
  price: number;
  size: number;
  orderCount?: number;
  exchange?: string;
}

export interface MoomooLevel2Depth {
  symbol: string;
  bids: MoomooOrderBookLevel[];
  asks: MoomooOrderBookLevel[];
  timestamp: number;
  /** Informational: provider that produced this depth snapshot ('Moomoo/OpenD'). */
  source: string;
}

export interface MoomooSnapshot {
  symbol: string;
  lastTradePrice: number | null;
  lastTradeTimeMs: number | null;
  lastQuote: MoomooQuote | null;
  minuteBar: MoomooBar | null;
  dailyBar: MoomooBar | null;
  prevDailyBar: MoomooBar | null;
}
