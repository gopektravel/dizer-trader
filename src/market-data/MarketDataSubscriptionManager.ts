/**
 * Paper Party - Capability-Routed Multi-Symbol Market Data Subscription Manager (M4C/M6)
 *
 * Owns the MULTI-TICKER subscription lifecycle and routes every live capability through
 * the registry's capability router - never by vendor name. Honesty rules (unchanged):
 *  - Depth is only ever supplied by a provider that DECLARED `depth` (Moomoo).
 *  - Trades only by a provider that DECLARED `trades` (Moomoo or Alpaca).
 *  - When no connected provider can honestly supply a capability, that capability is
 *    reported UNAVAILABLE. Nothing is ever synthesized to invent a gap.
 *  - This layer has no UI, no vendor-specific knowledge, no market emulation.
 *
 * M6 model — SELECTED vs MONITORED are decoupled:
 *  - `selectSymbol(symbol)`: PURE DISPLAY retarget (charts/L1/T&S/L2). It never starts
 *    or stops background subscriptions, so changing the displayed ticker cannot disturb
 *    the monitoring of other symbols.
 *  - `watchSymbol(symbol)` / `unwatchSymbol(symbol)`: maintain/stop BACKGROUND market
 *    data for a symbol (quotes, bars, T&S, depth) independently of what is displayed.
 *  - `synchronizeWatchedSymbols(symbols)`: diff-reconcile the watched set (no duplicate
 *    subscriptions, no unnecessary unsubscribe/resubscribe cycles on reconcile).
 *  - Per-symbol idempotent subscription bookkeeping (`subscriptions` + `liveSubs`) so a
 *    provider method is never invoked twice for the same (symbol, method) while open.
 *  - Normalized buffers (bars, trades, depth, quotes, daily) are retained PER SYMBOL for
 *    every watched ticker, so the future automation/strategy engine can read T&S/L2
 *    outside the UI for all monitored symbols. Buffers are cleared when a symbol is
 *    unwatched so stale data is never re-presented as fresh.
 *
 * Reuse/robustness:
 *  - Provider listener binding is once-per-provider; on a provider reconnect the manager
 *    re-opens every (symbol, capability) that routed to that provider.
 *  - Subscribes only the capabilities genuinely needed (quotes, streaming 1m bars,
 *    trades, Moomoo depth). No capability is subscribed merely because it exists.
 *    10-minute bars are DERIVED from real 1m bars (never a separate subscription);
 *    there is no 5-minute chart/requirement, so no 5m stream is opened.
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
  // Defensive bound only: a provider may still tag some streamed bars '5m' (e.g.
  // Alpaca derives 5m from the 1m tape). It is NOT subscribed for and needs no cap
  // of its own beyond memory hygiene.
  '5m': 100,
  '1h': 30,
  D: 12,
};
const SEED_1M_LIMIT = 400;

/**
 * Live capabilities owned by the manager for each watched symbol. `historicalBars`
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

/** Provider method keys actually opened per (symbol, provider) — drives dedupe. */
type LiveMethodKey = 'quote-tape' | 'bars:1m' | 'depth';

function capabilityKeys(capability: MarketDataCapability): LiveMethodKey[] {
  switch (capability) {
    case 'quotes':
      return ['quote-tape'];
    case 'streamingBars':
      // DAILY = day-context snapshot; 10M = derived from 1m; 1M = streamed. The
      // required timeframe set is {D, 10m, 1m} — only the 1m stream is subscribed.
      return ['bars:1m'];
    case 'trades':
      // Trade prints ride the SAME provider Level 1 tape as `quotes`; sharing the key
      // means quotes+trades together open exactly one tape.
      return ['quote-tape'];
    case 'depth':
      return ['depth'];
    case 'historicalBars':
      // REST/bootstrap backfill only — never a live subscription.
      return [];
  }
}

export class MarketDataSubscriptionManager {
  private readonly router: MarketDataProviderRegistry;

  private readonly quoteListeners = new Set<QuoteSubscriptionCallback>();
  private readonly barListeners = new Set<BarSubscriptionCallback>();
  private readonly tradeListeners = new Set<TradeSubscriptionCallback>();
  private readonly depthListeners = new Set<DepthSubscriptionCallback>();
  private readonly supplyListeners = new Set<SupplySubscriptionCallback>();

  /** Provider → its registered unsubscribers, so lifecycle changes never leak listeners. */
  private readonly unsubsByProvider = new Map<MarketDataProvider, Array<() => void>>();

  /** Purely visible symbol (display target). Selection never starts/stops subscriptions. */
  private selectedSymbol: string | null = null;

  /** Symbols whose background data is maintained. */
  private readonly watchedSymbols = new Set<string>();

  /** symbol → capability → provider that OWNS the resolved subscription. */
  private readonly subscriptions = new Map<string, Map<MarketDataCapability, MarketDataProvider | null>>();

  /** symbol → provider → open method keys (idempotent sub/unsub bookkeeping). */
  private readonly liveSubs = new Map<string, Map<MarketDataProvider, Set<LiveMethodKey>>>();

  // Per-symbol normalized buffers (multi-ticker, accessible outside React).
  private readonly barsBySymbol = new Map<string, Partial<Record<Timeframe, CandleBar[]>>>();
  private readonly tradesBySymbol = new Map<string, MarketDataTrade[]>();
  private readonly depthBySymbol = new Map<string, Level2Depth>();
  private readonly quoteBySymbol = new Map<string, Level1Quote>();
  private readonly dailyBySymbol = new Map<string, CandleBar[]>();
  private readonly lastDataAtBySymbol = new Map<string, Map<MarketDataCapability, number>>();

  constructor(router: MarketDataProviderRegistry) {
    this.router = router;
  }

  // ---------------------------------------------------------------------------
  // Symbol lifecycle (M6: select vs watch are decoupled)
  // ---------------------------------------------------------------------------

  /**
   * Retargets the DISPLAY to `symbol` (charts/L1/T&S/L2 fan-out). Does NOT subscribe or
   * unsubscribe anything — other watched tickers keep running untouched. If the symbol
   * was never watchSymbol'ed, its panels honestly show UNAVAILABLE/NO DATA.
   */
  selectSymbol(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    this.selectedSymbol = sym || null;
    this.emitSupply();
  }

  /** Displays `symbol` AND ensures it is watched (legacy M5 alias of the two). */
  async activateSymbol(symbol: string): Promise<void> {
    const switched = this.selectedSymbol !== this.normalize(symbol);
    this.selectSymbol(symbol);
    await this.watchSymbol(symbol);
    if (switched && this.selectedSymbol !== null) this.emitSupply();
  }

  getSelectedSymbol(): string | null {
    return this.selectedSymbol;
  }

  getActiveSymbol(): string | null {
    return this.selectedSymbol;
  }

  /**
   * Ensures `symbol` is watched (background data maintained). IDEMPOTENT: watching an
   * already-watched symbol is a no-op, guaranteeing no duplicate subscriptions.
   */
  async watchSymbol(symbol: string): Promise<void> {
    const sym = this.normalize(symbol);
    if (!sym || this.watchedSymbols.has(sym)) return;
    this.watchedSymbols.add(sym);

    const caps = new Map<MarketDataCapability, MarketDataProvider | null>();
    this.subscriptions.set(sym, caps);
    for (const capability of LIVE_CAPABILITIES) {
      const supplier = this.router.getPreferredProvider(capability);
      caps.set(capability, supplier);
      if (supplier) {
        this.bindProvider(supplier);
        this.touchLastData(sym, capability);
        this.applyLiveCapability(supplier, capability, sym);
      }
    }
    this.emitSupply();
    await this.seedSymbol(sym);
  }

  /** Stops background data maintenance for `symbol`; frees its subscriptions + buffers. */
  async unwatchSymbol(symbol: string): Promise<void> {
    const sym = this.normalize(symbol);
    if (!this.watchedSymbols.delete(sym)) return;
    const caps = this.subscriptions.get(sym);
    if (caps) {
      for (const [capability, supplier] of caps) {
        if (supplier) this.releaseLiveCapability(supplier, capability, sym);
      }
    }
    this.subscriptions.delete(sym);
    this.lastDataAtBySymbol.delete(sym);
    this.barsBySymbol.delete(sym);
    this.tradesBySymbol.delete(sym);
    this.depthBySymbol.delete(sym);
    this.quoteBySymbol.delete(sym);
    this.dailyBySymbol.delete(sym);
    this.emitSupply();
  }

  /**
   * Diff-reconciles the watched set to `symbols`. Watches newly-added symbols, unwatches
   * removed ones; symbols already watched are left completely untouched (no churn).
   */
  synchronizeWatchedSymbols(symbols: readonly string[]): void {
    const target = new Set<string>();
    for (const raw of symbols) {
      const sym = this.normalize(raw);
      if (sym) target.add(sym);
    }
    for (const sym of Array.from(this.watchedSymbols)) {
      if (!target.has(sym)) void this.unwatchSymbol(sym);
    }
    for (const sym of target) {
      if (!this.watchedSymbols.has(sym)) void this.watchSymbol(sym);
    }
  }

  getWatchedSymbols(): string[] {
    return Array.from(this.watchedSymbols);
  }

  /** Legacy deactivate: unwatches everything and unbinds all provider listeners. */
  async deactivateSymbol(): Promise<void> {
    const symbols = Array.from(this.watchedSymbols);
    for (const sym of symbols) {
      await this.unwatchSymbol(sym);
    }
    for (const provider of Array.from(this.unsubsByProvider.keys())) {
      this.unbindProvider(provider);
    }
  }

  // ---------------------------------------------------------------------------
  // Status / coverage
  // ---------------------------------------------------------------------------

  /** Composite status across every registered provider (delegated to the registry). */
  getCompositeStatus(): CompositeMarketDataStatus {
    return this.router.getCompositeStatus();
  }

  /** Lead-supplier status for the displayed symbol, or null when none is selected. */
  getActiveStatus(): MarketDataProviderStatus | null {
    const sym = this.selectedSymbol;
    if (!sym) return null;
    const caps = this.subscriptions.get(sym);
    if (!caps) return null;
    const suppliers = Array.from(caps.values()).filter(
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
        symbolsSubscribed: [sym],
        errorMessage: 'No connected provider can honestly supply the displayed symbol.',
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
      symbolsSubscribed: [sym],
      lastHeartbeat: leadStatus.lastHeartbeat,
      errorMessage: leadStatus.errorMessage,
      sessionPhase: leadStatus.sessionPhase,
      role: leadStatus.role,
      depthCapable: leadStatus.depthCapable,
    };
  }

  /** Honest live coverage for `symbol` (defaults to the displayed symbol). */
  getCapabilityCoverage(symbol?: string): MarketDataCapabilities {
    const coverage: MarketDataCapabilities = {
      quotes: false,
      historicalBars: false,
      streamingBars: false,
      trades: false,
      depth: false,
    };
    const sym = symbol ?? this.selectedSymbol;
    if (!sym) return coverage;
    const caps = this.subscriptions.get(sym);
    if (caps) {
      for (const [capability, supplier] of caps) {
        if (supplier) coverage[capability] = true;
      }
    }
    coverage.historicalBars = this.router.getPreferredProvider('historicalBars') !== null;
    return coverage;
  }

  /**
   * Honest per-capability supply for `symbol` (defaults to the displayed symbol).
   * `supplier` is only ever a provider that declared the capability and holds the
   * subscription. Null/disconnected ⇒ quality UNAVAILABLE, never a fake feed.
   */
  getSupplyStatus(symbol?: string): CapabilitySupply[] {
    const sym = symbol ?? this.selectedSymbol;
    if (!sym) return [];
    const caps = this.subscriptions.get(sym);
    const now = Date.now();
    return LIVE_CAPABILITIES.map((capability) => {
      const supplier = caps?.get(capability) ?? null;
      if (!supplier) {
        return {
          capability,
          supplier: null,
          connected: false,
          quality: 'UNAVAILABLE' as const,
          stale: false,
          note: `'${sym}' is not watched, or no connected provider declares '${capability}'.`,
        };
      }
      const status = supplier.getStatus();
      const lastData = this.lastDataAtBySymbol.get(sym)?.get(capability);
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

  // ---------------------------------------------------------------------------
  // Historical / day-context routing
  // ---------------------------------------------------------------------------

  /** Historical bar backfill routed to the preferred connected provider. */
  async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    const supplier = this.router.getPreferredProvider('historicalBars');
    if (!supplier) return [];
    return supplier.getHistoricalBars(symbol, timeframe, limit);
  }

  /** Day-context (daily/prevDaily) routed through any connected provider that has it. */
  async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = this.normalize(symbol);
    if (!sym) return null;
    const supplier = this.dayContextRouter();
    if (!supplier?.getDaySnapshot) return null;
    return supplier.getDaySnapshot(sym);
  }

  // ---------------------------------------------------------------------------
  // Buffered reads (per symbol, multi-ticker friendly, non-React accessible)
  // ---------------------------------------------------------------------------

  /** Bounded bar series buffered for `symbol` (seed + live stream, later-wins). */
  getBarSeries(symbol: string, timeframe: Timeframe): CandleBar[] {
    const series = this.barsBySymbol.get(this.normalize(symbol));
    return series?.[timeframe] ? [...series[timeframe]!] : [];
  }

  /** DAILY series (daily + previous daily from the day snapshot) for `symbol`. */
  getDailyBars(symbol: string): CandleBar[] {
    return [...(this.dailyBySymbol.get(this.normalize(symbol)) ?? [])];
  }

  /** Bounded trade-print buffer for `symbol` (future T&S strategy input). */
  getTradePrints(symbol: string): MarketDataTrade[] {
    return [...(this.tradesBySymbol.get(this.normalize(symbol)) ?? [])];
  }

  /** Latest honest full depth snapshot retained for `symbol`, or null. */
  getLatestDepth(symbol: string): Level2Depth | null {
    return this.depthBySymbol.get(this.normalize(symbol)) ?? null;
  }

  /** Latest honest Level 1 quote retained for `symbol`, or null. */
  getLatestQuote(symbol: string): Level1Quote | null {
    return this.quoteBySymbol.get(this.normalize(symbol)) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Subscriptions (events)
  // ---------------------------------------------------------------------------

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

  /** Emitted whenever display-symbol supply changes (watch/unwatch/status/seed). */
  onSupplyChange(callback: SupplySubscriptionCallback): () => void {
    this.supplyListeners.add(callback);
    return () => this.supplyListeners.delete(callback);
  }

  /** Tears the manager down: unwatches, unbinds, clears buffers and listeners. */
  destroy(): void {
    void this.deactivateSymbol();
    this.barsBySymbol.clear();
    this.tradesBySymbol.clear();
    this.depthBySymbol.clear();
    this.quoteBySymbol.clear();
    this.dailyBySymbol.clear();
    this.lastDataAtBySymbol.clear();
    this.liveSubs.clear();
    this.quoteListeners.clear();
    this.barListeners.clear();
    this.tradeListeners.clear();
    this.depthListeners.clear();
    this.supplyListeners.clear();
  }

  /** Unwatch all + clear everything, keeps provider listener binding intact for reuse. */
  async resetForTest(): Promise<void> {
    await this.deactivateSymbol();
    this.barsBySymbol.clear();
    this.tradesBySymbol.clear();
    this.depthBySymbol.clear();
    this.quoteBySymbol.clear();
    this.dailyBySymbol.clear();
    this.lastDataAtBySymbol.clear();
    this.liveSubs.clear();
  }

  // ---------------------------------------------------------------------------
  // Subscription bookkeeping (idempotent method-level dedupe)
  // ---------------------------------------------------------------------------

  private applyLiveCapability(
    provider: MarketDataProvider,
    capability: MarketDataCapability,
    symbol: string
  ): void {
    const live = this.liveSubs.get(symbol) ?? new Map<MarketDataProvider, Set<LiveMethodKey>>();
    let keys = live.get(provider);
    if (!keys) {
      keys = new Set<LiveMethodKey>();
      live.set(provider, keys);
    }
    for (const key of capabilityKeys(capability)) {
      if (keys.has(key)) continue; // already open → no duplicate subscription
      keys.add(key);
      this.invokeSubscribe(provider, key, symbol);
    }
    this.liveSubs.set(symbol, live);
  }

  private releaseLiveCapability(
    provider: MarketDataProvider,
    capability: MarketDataCapability,
    symbol: string
  ): void {
    const live = this.liveSubs.get(symbol);
    const keys = live?.get(provider);
    if (!live || !keys) return;
    for (const key of capabilityKeys(capability)) {
      if (!keys.has(key)) continue;
      keys.delete(key);
      this.invokeUnsubscribe(provider, key, symbol);
    }
    if (keys.size === 0) live.delete(provider);
    if (live && live.size === 0) this.liveSubs.delete(symbol);
  }

  private invokeSubscribe(provider: MarketDataProvider, key: LiveMethodKey, symbol: string): void {
    switch (key) {
      case 'quote-tape':
        provider.subscribeQuotes(symbol);
        break;
      case 'bars:1m':
        provider.subscribeBars(symbol, '1m');
        break;
      case 'depth':
        provider.subscribeDepth?.(symbol);
        break;
    }
  }

  private invokeUnsubscribe(provider: MarketDataProvider, key: LiveMethodKey, symbol: string): void {
    switch (key) {
      case 'quote-tape':
        provider.unsubscribeQuotes(symbol);
        break;
      case 'bars:1m':
        provider.unsubscribeBars(symbol, '1m');
        break;
      case 'depth':
        provider.unsubscribeDepth?.(symbol);
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Supplier lifecycle
  // ---------------------------------------------------------------------------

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
      provider.onStatusChange((status) => {
        // On provider (re)connect, re-open every (symbol, capability) routed to it so
        // streams survive reconnect without restarting Dizer or re-adding tickers.
        if (status.connected) this.reopenProviderSubscriptions(provider);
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

  private reopenProviderSubscriptions(provider: MarketDataProvider): void {
    for (const [sym, caps] of this.subscriptions) {
      this.liveSubs.get(sym)?.delete(provider); // allow re-invocation after reconnect
      for (const [capability, supplier] of caps) {
        if (supplier === provider) {
          this.touchLastData(sym, capability);
          this.applyLiveCapability(provider, capability, sym);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Seeding (background: 1m REST history + day snapshot) per watched symbol
  // ---------------------------------------------------------------------------

  private async seedSymbol(symbol: string): Promise<void> {
    const [oneBars, day] = await Promise.all([
      this.getHistoricalBars(symbol, '1m', SEED_1M_LIMIT),
      this.getDaySnapshot(symbol),
    ]);
    if (!this.watchedSymbols.has(symbol)) return; // unwatched while seeding
    const existing = this.barsBySymbol.get(symbol) ?? {};
    existing['1m'] = mergeCandleSeries(oneBars, existing['1m'] ?? []);
    this.barsBySymbol.set(symbol, existing);
    this.dailyBySymbol.set(symbol, composeDaily(day));
    // Seeds changing ⇒ repaint whatever is displayed (also surfaces supply updates).
    this.emitSupply();
  }

  // ---------------------------------------------------------------------------
  // Normalized fan-out (buffered for ALL watched symbols; UI emission only for the
  // DISPLAYED symbol so selection does not cross-contaminate other tickers)
  // ---------------------------------------------------------------------------

  private handleQuote(quote: Level1Quote): void {
    const sym = this.normalize(quote.symbol);
    this.quoteBySymbol.set(sym, quote);
    this.touchLastData(sym, 'quotes');
    if (this.selectedSymbol === sym) {
      this.quoteListeners.forEach((listener) => listener(quote));
    }
  }

  private handleBar(bar: CandleBar): void {
    const sym = this.normalize(bar.symbol);
    const series = this.barsBySymbol.get(sym) || {};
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
    this.barsBySymbol.set(sym, series);

    this.touchLastData(sym, 'streamingBars');
    if (this.selectedSymbol === sym) {
      this.barListeners.forEach((listener) => listener(bar));
    }
  }

  private handleTrade(trade: MarketDataTrade): void {
    const sym = this.normalize(trade.symbol);
    const list = [...(this.tradesBySymbol.get(sym) ?? []), trade];
    list.sort((a, b) => a.timestamp - b.timestamp);
    this.tradesBySymbol.set(sym, list.slice(-TRADE_PRINT_CAP));

    this.touchLastData(sym, 'trades');
    if (this.selectedSymbol === sym) {
      this.tradeListeners.forEach((listener) => listener(trade));
    }
  }

  private handleDepth(depth: Level2Depth): void {
    const sym = this.normalize(depth.symbol);
    this.depthBySymbol.set(sym, depth);

    this.touchLastData(sym, 'depth');
    if (this.selectedSymbol === sym) {
      this.depthListeners.forEach((listener) => listener(depth));
    }
  }

  // ---------------------------------------------------------------------------
  // Composite status plumbing
  // ---------------------------------------------------------------------------

  private touchLastData(symbol: string, capability: MarketDataCapability): void {
    const map = this.lastDataAtBySymbol.get(symbol) ?? new Map<MarketDataCapability, number>();
    map.set(capability, Date.now());
    this.lastDataAtBySymbol.set(symbol, map);
  }

  private emitSupply(): void {
    const supply = this.getSupplyStatus();
    this.supplyListeners.forEach((listener) => listener(supply));
  }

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

  private normalize(symbol: string): string {
    return symbol.trim().toUpperCase();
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

/** Merge seed history with live bars; later live bars win on timestamp collision. */
function mergeCandleSeries(seed: readonly CandleBar[], live: readonly CandleBar[]): CandleBar[] {
  const byTs = new Map<number, CandleBar>();
  for (const bar of seed) byTs.set(bar.timestamp, bar);
  for (const bar of live) byTs.set(bar.timestamp, bar);
  return Array.from(byTs.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-400);
}

function composeDaily(day: DayContextSnapshot | null): CandleBar[] {
  if (!day) return [];
  return [day.prevDailyBar, day.dailyBar]
    .filter((bar): bar is CandleBar => bar !== null)
    .sort((a, b) => a.timestamp - b.timestamp);
}