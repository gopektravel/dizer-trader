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
  /** Provider that produced this bar (M6 source identity — strategy layer needs it). */
  source?: string;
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
  /** Provider that produced this quote (M6 source identity). */
  source?: string;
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
  /** Provider that produced this depth snapshot (e.g. 'Moomoo' / 'Webull'). */
  source: string;
}

/**
 * A single normalized trade/print. Used for Time & Sales / tick-by-tick feeds
 * (backup providers) and normalized across vendors. `source` identifies the
 * provider that produced the print; size is already normalized to shares.
 */
export interface MarketDataTrade {
  symbol: string;
  source: string;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  /** Raw provider trade-direction metadata (Moomoo Ticker.dir), preserved verbatim. */
  direction?: number;
  timestamp: number;
}

/** Role of a provider in the composite terminal feed (informational advertising). */
export type MarketDataProviderRole = 'PRIMARY_L2' | 'BACKUP_L1';

export interface MarketDataProviderStatus {
  connected: boolean;
  providerName: string;
  dataQuality: 'REALTIME' | 'DELAYED' | 'DISCONNECTED' | 'UNAVAILABLE';
  latencyMs?: number;
  symbolsSubscribed: string[];
  lastHeartbeat?: string;
  errorMessage?: string;
  /** US-equities session phase (Eastern time) reported by the data backend. */
  sessionPhase?: 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';
  /** Informational role: Level 2 primary vs. Level 1 backup. Never implies signal. */
  role?: MarketDataProviderRole;
  /**
   * Self-reported capability for this feed. A provider that is connected may still
   * honestly report that Level 2 depth is not available on its plan/feed.
   */
  depthCapable?: boolean;
}

/** Composed view of all registered data providers for the header pill + L2 panel. */
export interface CompositeMarketDataStatus {
  /** Resolved "active" provider - the best connected one (REALTIME primary wins,
   *  then DELAYED, then any connected backup). Never synthesizes data. */
  activeProvider: string | null;
  /** Every registered provider + its own independent status (never collapsed). */
  providers: MarketDataProviderStatus[];
  /** Best achievable quality across providers: REALTIME > DELAYED > UNAVAILABLE. */
  bestDataQuality: 'REALTIME' | 'DELAYED' | 'UNAVAILABLE';
}

/**
 * Capabilities are the unit of market-data ROUTING (M4C). Routing is resolved by
 * capability, never by provider name; a provider simply declares what it can deliver.
 * Values are HONEST DECLARATIONS (what the feed actually pushes), not wishful claims.
 */
export type MarketDataCapability =
  | 'quotes' // Level 1 top-of-book
  | 'historicalBars' // REST/bootstrap bar backfill
  | 'streamingBars' // live bar updates for subscribed symbols
  | 'trades' // genuine trade prints (Time & Sales)
  | 'depth'; // Level 2 order book

export interface MarketDataCapabilities {
  quotes: boolean;
  historicalBars: boolean;
  streamingBars: boolean;
  trades: boolean;
  depth: boolean;
}

/**
 * Which provider is supplying a single capability right now (for the current active
 * symbol). Never synthesized: `supplier` is only ever a connected provider that
 * declared the capability and actually holds the live subscription.
 */
export interface CapabilitySupply {
  capability: MarketDataCapability;
  /** Provider currently supplying this capability, or null when none is. */
  supplier: string | null;
  /** Whether the supplying provider reports itself connected. */
  connected: boolean;
  /** Feed class of the supplier: REALTIME / DELAYED, or UNAVAILABLE with no supplier. */
  quality: 'REALTIME' | 'DELAYED' | 'UNAVAILABLE';
  /** Supplier connected but no data has arrived within the staleness window. */
  stale: boolean;
  /** Wall-clock time of the supplier's most recent data for this capability, or null. */
  lastDataAtMs?: number;
  /**
   * A completed fetch/seed delivered NO data for this (symbol, capability) — e.g. a
   * valid symbol with no Moomoo entitlement. The pane honestly renders NO DATA instead
   * of hanging on LOADING. Cleared immediately when real data arrives.
   */
  emptyResolved?: boolean;
  /**
   * A REQUEST for this (symbol, capability) FAILED (provider/protocol/request/
   * pagination/subscription error) and delivered no data. Surfaces as ERROR, never
   * NO DATA. Cleared the moment real data arrives.
   */
  errorMessage?: string;
  /** Human-readable transparency note (e.g. missing entitlement, aggregation backlog). */
  note?: string;
}

/**
 * Routing contract for the subscription manager: resolve the preferred provider for
 * a capability. The registry implements this (preference = registration order filtered
 * by declared capability + connected).
 */

/**
 * Day-context snapshot used to seed the DAILY bar series and Level 1 day stats.
 * `dailyBar`/`prevDailyBar` are normalized CandleBar (timeframe 'D'). A provider that
 * cannot deliver a day context leaves the fields as `null` — never fabricates one.
 */
export interface DayContextSnapshot {
  dailyBar: CandleBar | null;
  prevDailyBar: CandleBar | null;
}

// ---------------------------------------------------------------------------
// M6 provider-health surface (per PROVIDER, per capability)
// ---------------------------------------------------------------------------

/**
 * Honest live-state labels for one provider capability. LIVE requires ACTUAL recent data
 * from that provider for that capability — a connected socket alone is never LIVE.
 */
export type ProviderCapabilityState =
  | 'LIVE' // connected + recent data inside the freshness window
  | 'STALE' // connected + has data, but nothing inside the window
  | 'NOT VERIFIED' // connected + declared (even subscribed) but never observed delivering
  | 'UNAVAILABLE' // not declared, or routed-off, or disconnected
  | 'ERROR'; // provider reports an error state for this feed

export type ProviderConnectionState = 'OFFLINE' | 'CONNECTING' | 'CONNECTED' | 'ERROR';

/**
 * One provider's honest view of a single capability in the Data Sources surface.
 * `sourceIdentity`/`lastDataAgeMs` keep freshness + provenance visible to the future
 * strategy engine without ever inventing a latency number.
 */
export interface ProviderCapabilityHealth {
  capability: MarketDataCapability;
  state: ProviderCapabilityState;
  /** Whether this provider DECLARES the capability (can honestly supply it). */
  declared: boolean;
  /** Whether at least one watched symbol routes this capability to this provider. */
  supplying: boolean;
  /** Milliseconds since this provider last delivered data for this capability, or null. */
  lastDataAgeMs: number | null;
  /** The most recent provider that supplied (source identity), or null when never. */
  lastSupplierSeen?: string;
}

/** Full per-provider health row for the Data Sources control (M6). */
export interface ProviderHealth {
  /** Provider name (stable identity, e.g. 'Moomoo/OpenD'). */
  provider: string;
  connection: ProviderConnectionState;
  dataQuality: 'REALTIME' | 'DELAYED' | 'UNAVAILABLE';
  errorMessage?: string;
  sessionPhase?: MarketDataProviderStatus['sessionPhase'];
  role?: MarketDataProviderRole;
  depthCapable?: boolean;
  capabilities: ProviderCapabilityHealth[];
}

/** The full Data Sources snapshot: every provider + the currently effective routing. */
export interface DataSourcesSnapshot {
  providers: ProviderHealth[];
  /** Per-capability effective (AUTO-resolved) supplier, or null. */
  effective: Partial<Record<MarketDataCapability, string | null>>;
  /** Per-capability override (provider name or 'AUTO'). */
  overrides: Partial<Record<MarketDataCapability, string>>;
}
