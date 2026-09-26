/**
 * Paper Party — Market Data Provider Interface
 * 
 * Defines the contract for streaming quotes, candlestick bars, and market depth.
 * Decouples chart rendering and technical indicator calculations from specific data vendors
 * (Alpaca, Polygon, consolidated professional tape, etc.).
 */

import {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  Level2Depth,
  MarketDataCapabilities,
  MarketDataCapability,
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../types/marketData';

export type QuoteCallback = (quote: Level1Quote) => void;
export type BarCallback = (bar: CandleBar) => void;
export type DepthCallback = (depth: Level2Depth) => void;
export type TradeCallback = (trade: MarketDataTrade) => void;
export type MarketDataStatusCallback = (status: MarketDataProviderStatus) => void;

/**
 * Routing capability: resolves the preferred connected provider for a capability.
 * Implemented by the registry; consumed by the subscription manager so symbol
 * lifecycle stays independent of specific vendors.
 */
export interface CapabilityRouter {
  getPreferredProvider(capability: MarketDataCapability): MarketDataProvider | null;
  getProviders(): MarketDataProvider[];
  /** Resolves a provider by its stable name (for override pinning), or undefined. */
  get(name: string): MarketDataProvider | undefined;
}

export interface MarketDataProvider {
  /** Identifier of the data vendor (e.g., 'Alpaca', 'Polygon', 'DirectFeed') */
  readonly name: string;

  /**
   * Honest declared capabilities. Routing and supply status read this table; a
   * provider never declares a capability it cannot actually deliver.
   */
  getCapabilities(): MarketDataCapabilities;

  /**
   * Connects to streaming WebSockets and initializes market data pipelines.
   */
  connect(): Promise<void>;

  /**
   * Disconnects streams and clears active symbol subscriptions.
   */
  disconnect(): Promise<void>;

  /**
   * Retrieves current connection and latency status.
   */
  getStatus(): MarketDataProviderStatus;

  /**
   * Subscribes to real-time Level 1 quotes (bid, ask, spread, volume) for a ticker.
   */
  subscribeQuotes(symbol: string): void;

  /**
   * Unsubscribes from Level 1 quotes for a ticker.
   */
  unsubscribeQuotes(symbol: string): void;

  /**
   * Subscribes to candlestick bars for a ticker and timeframe (1m, 5m, etc.).
   */
  subscribeBars(symbol: string, timeframe: Timeframe): void;

  /**
   * Unsubscribes from candlestick bars for a ticker.
   */
  unsubscribeBars(symbol: string, timeframe: Timeframe): void;

  /**
   * Subscribes to Level 2 order book depth (future extension).
   */
  subscribeDepth?(symbol: string): void;

  /**
   * Unsubscribes from Level 2 order book depth.
   */
  unsubscribeDepth?(symbol: string): void;

  /**
   * Retrieves historical candlestick bars for chart backfilling and indicator priming.
   */
  getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]>;

  // Event Listeners
  onQuote(callback: QuoteCallback): () => void;
  onBar(callback: BarCallback): () => void;
  onDepth(callback: DepthCallback): () => void;
  onStatusChange(callback: MarketDataStatusCallback): () => void;

  /**
   * Registers a callback for normalized trade prints (Time & Sales) on symbols this
   * provider is subscribed to. Providers without genuine trade prints do NOT implement
   * this method (routing never falls back to a provider that cannot print trades).
   */
  onTrade?(callback: TradeCallback): () => void;

  /**
   * Day-context snapshot (daily/previous-day bar) used to seed the DAILY series and
   * Level 1 day stats. Optional: a provider that cannot supply a day context omits
   * the method and is never asked to fabricate one.
   */
  getDaySnapshot?(symbol: string): Promise<DayContextSnapshot | null>;

  /** Optional backend warning message for UI chrome (never an error fabric). */
  getWarningMessage?(): string | undefined;
}
