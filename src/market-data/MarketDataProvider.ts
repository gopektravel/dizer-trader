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
  MarketDataFeed,
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../types/marketData';
import { normalizeFeed } from './feedEligibility';

/**
 * Reads a provider's declared feed class, defaulting to CONSOLIDATED when it does not
 * declare one. The single accessor every eligibility check uses.
 */
export function providerFeed(provider: MarketDataProvider): MarketDataFeed {
  return normalizeFeed(provider.getFeed?.());
}

export type QuoteCallback = (quote: Level1Quote) => void;
export type BarCallback = (bar: CandleBar) => void;
export type DepthCallback = (depth: Level2Depth) => void;
export type TradeCallback = (trade: MarketDataTrade) => void;
export type MarketDataStatusCallback = (status: MarketDataProviderStatus) => void;

/**
 * Honest outcome of the most recent HISTORICAL request for a (symbol, timeframe). It exists
 * because "returned bars" is not the same as "a complete, non-degraded request":
 *  - `complete`  primary request succeeded AND the window coverage is complete
 *  - `partial`   primary request succeeded but the window/session coverage is incomplete
 *  - `empty`     primary request succeeded but the window genuinely held no data
 *  - `fallback`  the primary request FAILED and a genuine provider fallback supplied bars
 *  - `failed`    the primary request failed and no usable fallback existed
 * A degraded (`fallback`/`failed`) request must never be presented as ordinary success.
 */
export type HistoricalRequestStatusValue =
  | 'complete'
  | 'partial'
  | 'empty'
  | 'fallback'
  | 'failed';

export interface HistoricalRequestStatus {
  status: HistoricalRequestStatusValue;
  /** Original primary request error, preserved verbatim when degraded. */
  detail?: string;
  /** Bars actually delivered for this channel after any fallback. */
  bars?: number;
}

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

/**
 * Why a historical request is being made, for providers that must SCHEDULE their requests.
 *
 * `fast` = the paint path (first chart paint, canonical recovery): latency-sensitive, and
 * allowed to overtake queued background work. `deep` = background enrichment: it refines an
 * already-painted chart and must never delay a paint, so it yields.
 */
export type HistoricalRequestClass = 'fast' | 'deep';

export interface MarketDataProvider {
  /** Identifier of the data vendor (e.g., 'Alpaca', 'Polygon', 'DirectFeed') */
  readonly name: string;

  /**
   * FEED CLASS this provider actually serves: full-market/consolidated, or a
   * single-exchange feed such as IEX. Routing eligibility is decided from this value
   * (see `feedEligibility`), never from `name` — so a future separately validated
   * consolidated feed (e.g. Alpaca SIP) is not excluded by omission.
   *
   * Optional for backward compatibility: a provider that does not declare a feed is
   * treated as CONSOLIDATED (the safe default for Moomoo/Webull), never as IEX.
   */
  getFeed?(): MarketDataFeed;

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
   *
   * `requestClass` states WHY the bars are wanted, which providers that pace their requests
   * need in order to schedule correctly: `fast` is the paint path and must overtake queued
   * background work; `deep` is enrichment and must yield to it. Optional so a provider that
   * does not pace is unaffected.
   */
  getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string,
    requestClass?: HistoricalRequestClass
  ): Promise<CandleBar[]>;

  /**
   * Cancels an outstanding historical request for `symbol` after the caller has given up.
   *
   * Providers whose requests cannot be dropped from the frontend (a Tauri invoke keeps
   * running after JS stops awaiting it) need this to avoid abandoned work continuing to
   * consume a rate limit. Optional: a provider with no process-wide pacing has nothing to
   * release.
   */
  cancelHistoricalBars?(symbol: string): void;

  /**
   * Optional per-request budget for a provider whose documented paging/pacing makes the
   * default seed deadline too short. Queueing before a provider walk is handled elsewhere;
   * this is only the maximum wall-clock budget for one genuine request.
   */
  readonly historicalRequestTimeoutMs?: number;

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

  /**
   * Optional: the honest REQUEST STATUS of the most recent `getHistoricalBars` call for a
   * (symbol, timeframe). Providers that can distinguish a degraded fallback from a full
   * success expose it so the manager never treats a rescued request as ordinary success.
   * Providers that cannot (Webull/Alpaca) omit the method and are honestly reported as
   * `undefined` (unknown), never silently upgraded to `complete`.
   */
  getHistoricalRequestStatus?(symbol: string, timeframe: Timeframe): HistoricalRequestStatus | null;

  /**
   * SELF-HEALING (M7): reconnects this provider's transport now, bypassing any
   * automatic backoff (the user pressed [RETRY] / RECONNECT ALL). Must be idempotent
   * and concurrency-safe (single-flight — a recovery already in progress coalesces
   * onto the same attempt, never two transports/connects). When the provider can
   * recover, it also restores its DESIRED subscriptions (quotes/bars/T&S/depth). A
   * provider with no reconnectable transport may omit this (the harness treats it as a
   * safe no-op reconnect). Never touches execution.
   */
  recoverConnection?(): Promise<void>;

  /**
   * SELF-HEALING (M7): true while this provider is actively reconnecting OR waiting
   * on an automatic bounded-backoff retry timer. Surfaced as `RECONNECTING` in the
   * Data Sources health surface.
   */
  isRecovering?(): boolean;
}
