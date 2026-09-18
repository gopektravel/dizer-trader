/**
 * Paper Party — Market Data Provider Interface
 * 
 * Defines the contract for streaming quotes, candlestick bars, and market depth.
 * Decouples chart rendering and technical indicator calculations from specific data vendors
 * (Alpaca, Polygon, consolidated professional tape, etc.).
 */

import {
  CandleBar,
  Level1Quote,
  Level2Depth,
  MarketDataProviderStatus,
  Timeframe,
} from '../types/marketData';

export type QuoteCallback = (quote: Level1Quote) => void;
export type BarCallback = (bar: CandleBar) => void;
export type DepthCallback = (depth: Level2Depth) => void;
export type MarketDataStatusCallback = (status: MarketDataProviderStatus) => void;

export interface MarketDataProvider {
  /** Identifier of the data vendor (e.g., 'Alpaca', 'Polygon', 'DirectFeed') */
  readonly name: string;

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
}
