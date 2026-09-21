/**
 * Paper Party - Capability-Routed Market Data Subscription Manager (M4C)
 *
 * Owning the ACTIVE-SYMBOL lifecycle and routing every live capability through
 * the registry's capability router - never by vendor name. Honesty rules:
 *  - Depth is only ever supplied by a provider that DECLARED `depth` (Moomoo).
 *  - Trades only by a provider that DECLARED `trades` (Moomoo or Alpaca).
 *  - When no connected provider can honestly supply a capability, that capability
 *    is reported UNAVAILABLE. Nothing is ever synthesized to invent a gap.
 *  - This layer has no UI, no vendor-specific knowledge, no market emulation.
 */

import type { CapabilityRouter, MarketDataProvider } from './MarketDataProvider';
import type {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  Level2Depth,
  MarketDataCapabilities,
  MarketDataCapability,
  MarketDataTrade,
  CapabilitySupply,
  CompositeMarketDataStatus,
  MarketDataProviderStatus,
  Timeframe,
} from '../types/marketData';
import type { MarketDataProviderRegistry } from './MarketDataProviderRegistry';

export type QuoteSubscriptionCallback = (quote: Level1Quote) => void;
export type BarSubscriptionCallback = (bar: CandleBar) => void;
export type TradeSubscriptionCallback = (trade: MarketDataTrade) => void;
export type DepthSubscriptionCallback = (depth: Level2Depth) => void;
export type SupplySubscriptionCallback = (supply: CapabilitySupply[]) => void;

/** Bound, honest buffers. Caps exist so memory is bounded; nothing is synthesized. */
const TRADE_PRINT_CAP = 400;
const BAR_SERIES_CAP: Partial<Record<Timeframe, number>> = {
  '1m': 400,
  '5m': 100,
  '1h': 30,
  D: 12,
};

/**
 * Live capabilities owned by the manager while a symbol is active. `historicalBars`
 * is a REST/bootstrap backfill (never a live subscription), so it is routed on
 * demand below but never tracked in the live supply table.
 */
const LIVE_CAPABILITIES: MarketDataCapability[] = [
  'quotes',
  'streamingBars',
  'trades',
  'depth',
];

/** Honest staleness windows: a connected supplier with no data inside the window is stale. */
const STALE_AFTER_MS: Partial<Record<MarketDataCapability, number>> = {
  quotes: 10_000,
  streamingBars: 90_000,
  trades: 30_000,
  depth: 30_000,
};

interface ActiveSymbolState {
  symbol: string;
  /** Per-capability suppliers resolved when the symbol became active. */
  resolved: Map<MarketDataCapability, MarketDataProvider | null>;
  /** Current composite status (honest: provider-declared + connected). */
  status: MarketDataProviderStatus;
}

export class MarketDataSubscriptionManager {
  private readonly router: MarketDataProviderRegistry;
  private active: ActiveSymbolState | null = null;

  private readonly quoteListeners = new Set<QuoteSubscriptionCallback>();
  private readonly barListeners = new Set<BarSubscriptionCallback>();
  private readonly tradeListeners = new Set<TradeSubscriptionCallback>();
  private readonly depthListeners = new Set<DepthSubscriptionCallback>();
  private readonly supplyListeners = new Set<SupplySubscriptionCallback>();

  /** Provider → its registered unsubscribers, so symbol switches never leak listeners. */
  private readonly unsubsByProvider = new Map<MarketDataProvider, Array<() => void>>();

  private readonly barsBySymbol = new Map<string, Partial<Record<Timeframe, CandleBar[]>>>();
  private readonly tradesBySymbol = new Map<string, MarketDataTrade[]>();
  /**
   * Most recent honest full order-book depth per symbol, retained even after a symbol
   * becomes inactive so a future automation/strategy engine can read L2 for any symbol
   * it monitored (same retention contract as `tradesBySymbol`/`barsBySymbol`).
   */
  private readonly depthBySymbol = new Map<string, Level2Depth>();
  private readonly lastDataAtByCapability = new Map<MarketDataCapability, number>();

  constructor(router: MarketDataProviderRegistry) {
    this.router = router;
  }

  /**
   * Makes `symbol` the active symbol: unsubscribes the previous symbol, resolves each
   * live capability through the registry's capability router, and subscribes on the
   * honest supplier only. A capability no connected provider can deliver is reported
   * UNAVAILABLE - never substituted, never synthesized.
   */
  async activateSymbol(symbol: string): Promise<void> {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (this.active?.symbol === sym) return;

    await this.deactivateSymbol();

    const state: ActiveSymbolState = {
      symbol: sym,
      resolved: new Map(),
      status: this.composeSymbolStatus({ symbol: sym, resolved: new Map() }),
    };
    this.active = state;

    for (const capability of LIVE_CAPABILITIES) {
      const supplier = this.router.getPreferredProvider(capability);
      state.resolved.set(capability, supplier);
      if (!supplier) continue;
      this.bindProvider(supplier);
      // Mark the subscription instant so a healthy silent supplier is NOT immediately
      // reported stale; the staleness window then applies only to silent feeds.
      this.lastDataAtByCapability.set(capability, Date.now());
      this.subscribeCapability(supplier, capability, sym);
    }

    this.refreshSymbolStatus();
    this.emitSupply();
  }

  /** Unsubscribes the active symbol and unbinds every provider listener. */
  async deactivateSymbol(): Promise<void> {
    const state = this.active;
    this.active = null;
    if (!state) return;

    for (const capability of LIVE_CAPABILITIES) {
      const supplier = state.resolved.get(capability);
      if (supplier) this.unsubscribeCapability(supplier, capability, state.symbol);
    }
    for (const provider of Array.from(this.unsubsByProvider.keys())) {
      this.unbindProvider(provider);
    }
    this.lastDataAtByCapability.clear();
    this.emitSupply();
  }

  getActiveSymbol(): string | null {
    return this.active?.symbol ?? null;
  }

  /** Composite status for the active symbol (lead quality supplier; never synthesized). */
  getActiveStatus(): MarketDataProviderStatus | null {
    const state = this.active;
    return state ? { ...state.status, symbolsSubscribed: [...state.status.symbolsSubscribed] } : null;
  }

  /** Composite status across every registered provider (delegated to the registry). */
  getCompositeStatus(): CompositeMarketDataStatus {
    return this.router.getCompositeStatus();
  }

  /**
   * Honest live coverage for the active symbol: which capability has a resolved
   * supplier right now. `historicalBars` is reported from the router's declaration
   * table (REST bootstrap, never a live subscription).
   */
  getCapabilityCoverage(): MarketDataCapabilities {
    const coverage: MarketDataCapabilities = {
      quotes: false,
      historicalBars: false,
      streamingBars: false,
      trades: false,
      depth: false,
    };
    const state = this.active;
    if (!state) return coverage;
    for (const [capability, supplier] of state.resolved) {
      if (supplier) coverage[capability] = true;
    }
    coverage.historicalBars = this.router.getPreferredProvider('historicalBars') !== null;
    return coverage;
  }

  /**
   * Honest per-capability supply for the active symbol. `supplier` is only ever a
   * connected provider that declared the capability and holds the subscription.
   * Null supplier / disconnected supplier ⇒ quality UNAVAILABLE, never a fake feed.
   */
  getSupplyStatus(): CapabilitySupply[] {
    const state = this.active;
    if (!state) return [];

    const now = Date.now();
    return LIVE_CAPABILITIES.map((capability) => {
      const supplier = state.resolved.get(capability) ?? null;
      if (!supplier) {
        return {
          capability,
          supplier: null,
          connected: false,
          quality: 'UNAVAILABLE' as const,
          stale: false,
          note: `No connected provider declares '${capability}'.`,
        };
      }
      const status = supplier.getStatus();
      const lastData = this.lastDataAtByCapability.get(capability);
      const staleAfter = STALE_AFTER_MS[capability];
      const stale =
        status.connected &&
        lastData !== undefined &&
        staleAfter !== undefined &&
        now - lastData > staleAfter;
      const quality: 'REALTIME' | 'DELAYED' | 'UNAVAILABLE' = status.connected
        ? status.dataQuality === 'REALTIME'
          ? 'REALTIME'
          : status.dataQuality === 'DELAYED'
            ? 'DELAYED'
            : 'UNAVAILABLE'
        : 'UNAVAILABLE';
      return {
        capability,
        supplier: supplier.name,
        connected: status.connected,
        quality,
        stale,
        note: status.connected
          ? undefined
          : `Supplier '${supplier.name}' is not connected; '${capability}' is UNAVAILABLE.`,
      };
    });
  }

  /**
   * Historical bar backfill routed to the preferred connected provider that declares
   * `historicalBars`. Returns [] when no honest supplier exists (never fabricated).
   */
  async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    const supplier = this.router.getPreferredProvider('historicalBars');
    if (!supplier) return [];
    return supplier.getHistoricalBars(symbol, timeframe, limit);
  }

  /**
   * Day-context (daily/prevDaily) seed for the DAILY series and Level 1 day stats.
   * Routed through any connected provider that honestly implements `getDaySnapshot`;
   * null when none can (never fabricated).
   */
  async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return null;
    const supplier = this.dayContextRouter();
    if (!supplier?.getDaySnapshot) return null;
    return supplier.getDaySnapshot(sym);
  }

  /** Bounded bar series currently buffered for `symbol` (incoming active feed only). */
  getBarSeries(symbol: string, timeframe: Timeframe): CandleBar[] {
    const series = this.barsBySymbol.get(symbol);
    return series?.[timeframe] ? [...series[timeframe]!] : [];
  }

  /** Bounded trade-print buffer for `symbol`. */
  getTradePrints(symbol: string): MarketDataTrade[] {
    return [...(this.tradesBySymbol.get(symbol) ?? [])];
  }

  /** Latest honest full depth snapshot retained for `symbol`, or null if never observed. */
  getLatestDepth(symbol: string): Level2Depth | null {
    return this.depthBySymbol.get(symbol.trim().toUpperCase()) ?? null;
  }

  onQuote(callback: QuoteSubscriptionCallback): () => void {
    this.quoteListeners.add(callback);
    return () => this.quoteListeners.delete(callback);
  }

  onBar(callback: BarSubscriptionCallback): () => void {
    this.barListeners.add(callback);
    return () => this.barListeners.delete(callback);
  }

  onTrade(callback: TradeSubscriptionCallback): () => void {
    this.tradeListeners.add(callback);
    return () => this.tradeListeners.delete(callback);
  }

  onDepth(callback: DepthSubscriptionCallback): () => void {
    this.depthListeners.add(callback);
    return () => this.depthListeners.delete(callback);
  }

  /** Emitted whenever the honest supply composition changes (subscribe/unsubscribe/status). */
  onSupplyChange(callback: SupplySubscriptionCallback): () => void {
    this.supplyListeners.add(callback);
    return () => this.supplyListeners.delete(callback);
  }

  /** Tears the manager down: unsubscribes, unbinds, clears buffers and listeners. */
  destroy(): void {
    void this.deactivateSymbol();
    this.barsBySymbol.clear();
    this.tradesBySymbol.clear();
    this.depthBySymbol.clear();
    this.lastDataAtByCapability.clear();
    this.quoteListeners.clear();
    this.barListeners.clear();
    this.tradeListeners.clear();
    this.depthListeners.clear();
    this.supplyListeners.clear();
  }

  // ---------------------------------------------------------------------------
  // Supplier lifecycle
  // ---------------------------------------------------------------------------

  private subscribeCapability(
    provider: MarketDataProvider,
    capability: MarketDataCapability,
    symbol: string
  ): void {
    switch (capability) {
      case 'quotes':
        provider.subscribeQuotes(symbol);
        break;
      case 'streamingBars':
        // All current streaming suppliers derive 1m/5m from the live tape; only the
        // timeframes a provider genuinely streams are requested, never fabricated.
        provider.subscribeBars(symbol, '1m');
        provider.subscribeBars(symbol, '5m');
        break;
      case 'trades':
        // Normalized trade prints ride the same provider's Level 1 tape; only ask the
        // provider to open a tape it honestly declares (quotes). Never fake a tape.
        if (provider.getCapabilities().quotes) provider.subscribeQuotes(symbol);
        break;
      case 'depth':
        provider.subscribeDepth?.(symbol);
        break;
    }
  }

  private unsubscribeCapability(
    provider: MarketDataProvider,
    capability: MarketDataCapability,
    symbol: string
  ): void {
    switch (capability) {
      case 'quotes':
        provider.unsubscribeQuotes(symbol);
        break;
      case 'streamingBars':
        provider.unsubscribeBars(symbol, '1m');
        provider.unsubscribeBars(symbol, '5m');
        break;
      case 'trades':
        if (provider.getCapabilities().quotes) provider.unsubscribeQuotes(symbol);
        break;
      case 'depth':
        provider.unsubscribeDepth?.(symbol);
        break;
    }
  }

  /**
   * Registers normalized event listeners on a provider exactly once. The manager only
   * ever consumes the neutral MarketDataProvider contract, so no vendor knowledge
   * leaks above this layer.
   */
  private bindProvider(provider: MarketDataProvider): void {
    if (this.unsubsByProvider.has(provider)) return;
    const unsubs: Array<() => void> = [];
    unsubs.push(provider.onQuote((quote) => this.handleQuote(quote)));
    unsubs.push(provider.onBar((bar) => this.handleBar(bar)));
    unsubs.push(provider.onDepth((depth) => this.handleDepth(depth)));
    if (provider.onTrade) {
      unsubs.push(provider.onTrade((trade) => this.handleTrade(trade)));
    }
    unsubs.push(
      provider.onStatusChange(() => {
        this.refreshSymbolStatus();
        this.emitSupply();
      })
    );
    this.unsubsByProvider.set(provider, unsubs);
  }

  private unbindProvider(provider: MarketDataProvider): void {
    const unsubs = this.unsubsByProvider.get(provider);
    if (!unsubs) return;
    unsubs.forEach((unlisten) => unlisten());
    this.unsubsByProvider.delete(provider);
  }

  // ---------------------------------------------------------------------------
  // Normalized fan-out (scoped to the active symbol; never leaks closed symbols)
  // ---------------------------------------------------------------------------

  private handleQuote(quote: Level1Quote): void {
    if (!this.active || quote.symbol !== this.active.symbol) return;
    this.lastDataAtByCapability.set('quotes', Date.now());
    this.quoteListeners.forEach((listener) => listener(quote));
  }

  private handleBar(bar: CandleBar): void {
    const series = this.barsBySymbol.get(bar.symbol) || {};
    const list = series[bar.timeframe] ? [...series[bar.timeframe]!] : [];
    const existingIndex = list.findIndex((b) => b.timestamp === bar.timestamp);
    if (existingIndex >= 0) {
      list[existingIndex] = bar;
    } else {
      list.push(bar);
      list.sort((a, b) => a.timestamp - b.timestamp);
    }
    const cap = BAR_SERIES_CAP[bar.timeframe];
    series[bar.timeframe] = cap !== undefined ? list.slice(-cap) : list;
    this.barsBySymbol.set(bar.symbol, series);

    if (!this.active || bar.symbol !== this.active.symbol) return;
    this.lastDataAtByCapability.set('streamingBars', Date.now());
    this.barListeners.forEach((listener) => listener(bar));
  }

  private handleTrade(trade: MarketDataTrade): void {
    const list = [...(this.tradesBySymbol.get(trade.symbol) ?? []), trade];
    list.sort((a, b) => a.timestamp - b.timestamp);
    this.tradesBySymbol.set(trade.symbol, list.slice(-TRADE_PRINT_CAP));

    if (!this.active || trade.symbol !== this.active.symbol) return;
    this.lastDataAtByCapability.set('trades', Date.now());
    this.tradeListeners.forEach((listener) => listener(trade));
  }

  private handleDepth(depth: Level2Depth): void {
    // Buffered per symbol (multi-ticker friendly) BEFORE the active-symbol guard so
    // non-React consumers can always read the last honest book for any symbol.
    this.depthBySymbol.set(depth.symbol.trim().toUpperCase(), depth);
    if (!this.active || depth.symbol !== this.active.symbol) return;
    this.lastDataAtByCapability.set('depth', Date.now());
    this.depthListeners.forEach((listener) => listener(depth));
  }

  // ---------------------------------------------------------------------------
  // Composite status plumbing
  // ---------------------------------------------------------------------------

  /**
   * Lead-supplier status for the active symbol: the BEST quality CONNECTED supplier
   * among the resolved providers (REALTIME > DELAYED > nothing ⇒ UNAVAILABLE).
   * Uses only real provider self-reports; never synthesizes a feed.
   */
  private composeSymbolStatus(
    state: Pick<ActiveSymbolState, 'symbol' | 'resolved'>
  ): MarketDataProviderStatus {
    const suppliers = Array.from(state.resolved.values()).filter(
      (p): p is MarketDataProvider => p !== null
    );
    const connected = suppliers.filter((p) => p.getStatus().connected);
    const lead = [...connected].sort(
      (a, b) =>
        qualityRank(b.getStatus().dataQuality) - qualityRank(a.getStatus().dataQuality)
    )[0];
    if (!lead) {
      return {
        connected: false,
        providerName: 'NONE',
        dataQuality: 'UNAVAILABLE',
        symbolsSubscribed: [state.symbol],
        errorMessage:
          'No connected provider can honestly supply the active symbol. Capability supply is UNAVAILABLE.',
      };
    }
    const leadStatus = lead.getStatus();
    return {
      connected: true,
      providerName: lead.name,
      dataQuality:
        leadStatus.dataQuality === 'DISCONNECTED' || leadStatus.dataQuality === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : leadStatus.dataQuality,
      latencyMs: leadStatus.latencyMs,
      symbolsSubscribed: [state.symbol],
      lastHeartbeat: leadStatus.lastHeartbeat,
      errorMessage: leadStatus.errorMessage,
      sessionPhase: leadStatus.sessionPhase,
      role: leadStatus.role,
      depthCapable: leadStatus.depthCapable,
    };
  }

  private refreshSymbolStatus(): void {
    const state = this.active;
    if (!state) return;
    state.status = this.composeSymbolStatus(state);
  }

  private emitSupply(): void {
    const supply = this.getSupplyStatus();
    this.supplyListeners.forEach((listener) => listener(supply));
  }

  /**
   * Day-context is a provider-declared capability (not part of the live supply table):
   * any connected provider that honestly implements `getDaySnapshot`. Routing reads
   * through the capability-router contract so this layer stays vendor-agnostic.
   */
  private dayContextRouter(): MarketDataProvider | null {
    const router: CapabilityRouter = this.router;
    return (
      router
        .getProviders()
        .find(
          (p) => p.getStatus().connected && typeof p.getDaySnapshot === 'function'
        ) ?? null
    );
  }
}

function qualityRank(quality: MarketDataProviderStatus['dataQuality']): number {
  return quality === 'REALTIME'
    ? 3
    : quality === 'DELAYED'
      ? 2
      : quality === 'DISCONNECTED'
        ? 1
        : 0;
}