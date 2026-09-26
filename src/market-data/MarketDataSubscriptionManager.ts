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
 *  - `activateSelection(symbol)`: GENERIC display activation for ANY ticker — retargets
 *    the display AND ensures the symbol's live + historical data is maintained (watch +
 *    seed) WITHOUT marking it monitored. A brand-new ticker is fully loadable (Daily > 0,
 *    1m > 0, 10m derived, L1) even if it does not exist in the Ticker Universe. When the
 *    selection moves on, the PREVIOUS display-only symbol is cleanly released (unless it
 *    is monitored); a monitored previous symbol stays watched.
 *  - `watchSymbol(symbol)` / `unwatchSymbol(symbol)`: maintain/stop BACKGROUND market
 *    data for a symbol (quotes, bars, T&S, depth) independently of what is displayed.
 *  - `synchronizeWatchedSymbols(symbols)`: diff-reconcile the watched set (no duplicate
 *    subscriptions, no unnecessary unsubscribe/resubscribe cycles on reconcile). The
 *    currently display-activated symbol is preserved across reconciles even when it is
 *    not in the monitored set.
 *  - A symbol whose seed/fetch completed with ZERO data is reported through
 *    `CapabilitySupply.emptyResolved` so the UI shows an honest NO DATA state instead of
 *    LOADING forever (e.g. a valid ticker with no Moomoo entitlement). The flag clears
 *    the moment genuine data arrives.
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
import { CapabilityRoutingController, AUTO_OVERRIDE } from './CapabilityRouting';
import type { AutoRoutingEvidence, CapabilityOverride } from './CapabilityRouting';
import { AutoDataRouter } from './AutoDataRouter';
import type { AutoRouterSession } from './AutoDataRouter';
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
  DataSourcesSnapshot,
  MarketDataProviderStatus,
  ProviderCapabilityHealth,
  ProviderCapabilityState,
  ProviderConnectionState,
  ProviderHealth,
  Timeframe,
} from '../types/marketData';
import type { MarketDataProviderRegistry } from './MarketDataProviderRegistry';
import { rtLog } from './rtLog';

export type QuoteSubscriptionCallback = (quote: Level1Quote) => void;
export type BarSubscriptionCallback = (bar: CandleBar) => void;
export type TradeSubscriptionCallback = (trade: MarketDataTrade) => void;
export type DepthSubscriptionCallback = (depth: Level2Depth) => void;
export type SupplySubscriptionCallback = (supply: CapabilitySupply[]) => void;

/** Bound, honest buffers. Caps exist so memory is bounded; nothing is synthesized. */
const TRADE_PRINT_CAP = 400;
const BAR_SERIES_CAP: Partial<Record<Timeframe, number>> = {
  '1m': 800,
  // Defensive bound only: a provider may still tag some streamed bars '5m' (e.g.
  // Alpaca derives 5m from the 1m tape). It is NOT subscribed for and needs no cap
  // of its own beyond memory hygiene.
  '5m': 100,
  '1h': 30,
  D: 800,
};
/** REST backfill limits (chosen per provider/API availability; never invented). */
const SEED_1M_LIMIT = 800;
const DAILY_SEED_LIMIT = 600;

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

/** The full routing surface (live capabilities + the REST backfill). */
const ALL_CAPABILITIES: MarketDataCapability[] = [
  'quotes',
  'streamingBars',
  'trades',
  'depth',
  'historicalBars',
];

/** Honest staleness windows: a connected supplier with no data inside the window is stale. */
const STALE_AFTER_MS: Partial<Record<MarketDataCapability, number>> = {
  quotes: 10_000,
  streamingBars: 90_000,
  trades: 30_000,
  depth: 30_000,
  historicalBars: 300_000,
};

/**
 * How often AUTO re-evaluates live capability routing. Staleness/erors develop WITHOUT
 * any event (a socket goes quiet), so a periodic recheck is what lets an unhealthy
 * primary fail over and a healed primary recover while the market is quiet.
 */
const AUTO_RECHECK_MS = 5_000;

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

/**
 * Optional surface for a provider to report a LIVE depth subscription REQUEST failure
 * (entitlement/timeout) per symbol — surfaced honestly by the supply layer instead of
 * an endless "WAITING FOR BOOK". Cleared the instant real ORDER_BOOK data arrives.
 */
interface DepthErrorReporter {
  getDepthError?(symbol: string): string | undefined;
}

export class MarketDataSubscriptionManager {
  private readonly router: MarketDataProviderRegistry;
  private readonly routing: CapabilityRoutingController;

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

  /** Symbols watched ONLY because they are currently displayed (never in the universe). */
  private readonly displayActive = new Set<string>();

  /** Last-known monitored set (from `synchronizeWatchedSymbols`) — distinguishes display-only from monitored symbols. */
  private readonly monitoredSymbols = new Set<string>();

  /** symbol → capabilities whose completed fetch/seed delivered ZERO data (honest NO DATA, not LOADING forever). */
  private readonly emptyResolvedBySymbol = new Map<string, Set<MarketDataCapability>>();

  /** symbol → capability → provider that OWNS the resolved subscription. */
  private readonly subscriptions = new Map<string, Map<MarketDataCapability, MarketDataProvider | null>>();

  /** symbol → provider → open method keys (idempotent sub/unsub bookkeeping). */
  private readonly liveSubs = new Map<string, Map<MarketDataProvider, Set<LiveMethodKey>>>();

  /** Provider → last observed `connected` status (re-apply runs only on transitions). */
  private readonly connectedByProvider = new Map<MarketDataProvider, boolean>();

  /** Provider → last time its historical backfill returned zero bars (AUTO demotion). */
  private readonly historicalEmptyAt = new Map<MarketDataProvider, number>();

  /**
   * provider → symbol → capability → last REQUEST failure message. Scoped per-provider so
   * AUTO evidence for ONE provider never inherits another's failure (a request error on a
   * flaky feed must not make healthy rivals look broken). A channel that FAILED (not
   * genuinely empty) surfaces as ERROR and is NEVER demoted or labelled NO DATA. Cleared
   * the instant THAT provider delivers real data for the capability.
   */
  private readonly providerCapabilityErrors = new Map<
    MarketDataProvider,
    Map<string, Partial<Record<MarketDataCapability, string>>>
  >();

  /** Symbols with a pending bounded seed retry (transient request failures self-heal). */
  private readonly seedRetryScheduled = new Set<string>();
  private readonly seedRetryAttempts = new Map<string, number>();

  /**
   * symbol → in-flight SEED task (coalesced PER ROUTING GENERATION): concurrent callers
   * awaiting the same symbol AND generation get the SAME promise, so `await
   * setBarsOverride(...)` genuinely settles the reseed. A routing change bumps the
   * generation so a newer reseed starts fresh instead of reusing a stale provider's task.
   */
  private readonly seedTasks = new Map<string, { gen: number; promise: Promise<void> }>();

  /** symbol → in-flight 1m streaming reseed task (same per-generation coalescing). */
  private readonly barsSeedTasks = new Map<string, { gen: number; promise: Promise<void> }>();

  /**
   * Per-symbol routing generation: bumped whenever a supplier switch invalidates the
   * symbol's data (or the symbol is unwatched). Async reseed tasks capture the generation
   * when they start and DROP their writes if it changed before completion — an old
   * supplier's late request can never overwrite a newer route's data.
   */
  private readonly dataGenBySymbol = new Map<string, number>();

  /** The stateful, non-React AUTO router below this manager (injectable for tests). */
  private readonly autoRouter: AutoDataRouter;
  private autoRecheckTimer: ReturnType<typeof setInterval> | null = null;

  /** (symbol, timeframe) → last bar-count boundary logged for the live stream. */
  private readonly liveBarLogged = new Map<string, number>();

  /** (symbol) → provider the first live QUOTE was received from (receipt evidence). */
  private readonly liveQuoteLogged = new Set<string>();

  // Per-symbol normalized buffers (multi-ticker, accessible outside React).
  private readonly barsBySymbol = new Map<string, Partial<Record<Timeframe, CandleBar[]>>>();
  private readonly tradesBySymbol = new Map<string, MarketDataTrade[]>();
  private readonly depthBySymbol = new Map<string, Level2Depth>();
  private readonly quoteBySymbol = new Map<string, Level1Quote>();
  private readonly dailyBySymbol = new Map<string, CandleBar[]>();
  private readonly lastDataAtBySymbol = new Map<string, Map<MarketDataCapability, number>>();

  constructor(
    router: MarketDataProviderRegistry,
    routing?: CapabilityRoutingController,
    autoRouter?: AutoDataRouter
  ) {
    this.router = router;
    this.routing = routing ?? new CapabilityRoutingController();
    this.autoRouter = autoRouter ?? new AutoDataRouter();
    // Bind EVERY provider up front so their connection events are observed even when a
    // watch resolves before the provider finished connecting (null supplier at boot).
    for (const provider of router.getProviders()) {
      this.bindProvider(provider);
    }
    // AUTO periodically re-evaluates live routing: a provider going QUIET (no events, no
    // subscriptions moved, no UI interactions) still triggers failover/recovery here.
    this.autoRecheckTimer = setInterval(() => this.recheckAutoRouting(), AUTO_RECHECK_MS);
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

  /**
   * GENERIC display activation for ANY symbol (the arbitrary-ticker entry point):
   * retargets the display AND ensures the symbol's live + historical data is maintained
   * (watch + seed → Daily > 0, 1m > 0, 10m derived, L1) WITHOUT marking it monitored.
   * A brand-new ticker is fully loadable even when it does not exist in the Ticker
   * Universe. Cleanly releases the PREVIOUS display-only symbol when selection moves on
   * (a monitored previous symbol stays watched). Idempotent watch ⇒ no duplicate subs.
   */
  async activateSelection(symbol: string): Promise<void> {
    const sym = this.normalize(symbol);
    const prev = this.selectedSymbol;
    this.selectedSymbol = sym || null;
    if (sym) {
      if (!this.watchedSymbols.has(sym)) {
        this.displayActive.add(sym);
        await this.watchSymbol(sym);
      } else if (!this.monitoredSymbols.has(sym)) {
        // Already active, but only because of a previous display selection — keep alive.
        this.displayActive.add(sym);
      }
    }
    // Release the previous display-only symbol when switching away (unless monitored).
    if (prev && prev !== sym && !this.monitoredSymbols.has(prev) && this.displayActive.has(prev)) {
      this.displayActive.delete(prev);
      await this.unwatchSymbol(prev);
    }
    this.emitSupply();
  }

  /** Displays `symbol` AND ensures it is watched (legacy M5 alias → display activation). */
  async activateSymbol(symbol: string): Promise<void> {
    await this.activateSelection(symbol);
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
      const supplier = this.resolveCapabilityProvider(capability, sym);
      caps.set(capability, supplier);
      rtLog('boundary-1.watch', `${sym} ${capability} -> ${supplier?.name ?? 'NONE'}`);
      if (supplier) {
        this.bindProvider(supplier);
        this.applyLiveCapability(supplier, capability, sym);
      }
    }
    caps.set('historicalBars', this.resolveCapabilityProvider('historicalBars', sym));
    rtLog(
      'boundary-1.watch',
      `${sym} historicalBars -> ${caps.get('historicalBars')?.name ?? 'NONE'}`
    );
    this.emitSupply();
    this.emitHealthChange();
    await this.seedSymbol(sym);
  }

  /** Stops background data maintenance for `symbol`; frees its subscriptions + buffers. */
  async unwatchSymbol(symbol: string): Promise<void> {
    const sym = this.normalize(symbol);
    if (!this.watchedSymbols.delete(sym)) return;
    this.displayActive.delete(sym);
    this.emptyResolvedBySymbol.delete(sym);
    // Drop this symbol's request-errors from every provider's scoped map.
    for (const bySymbol of this.providerCapabilityErrors.values()) bySymbol.delete(sym);
    this.seedRetryScheduled.delete(sym);
    this.seedRetryAttempts.delete(sym);
    this.seedTasks.delete(sym);
    this.barsSeedTasks.delete(sym);
    // Bump the routing generation so any in-flight seed for this symbol drops its writes.
    this.dataGenBySymbol.set(sym, (this.dataGenBySymbol.get(sym) ?? 0) + 1);
    // Full teardown: close EVERY open provider method key for this symbol (unlike a
    // capability re-route, nothing keeps the shared quote tape needed any longer).
    const live = this.liveSubs.get(sym);
    if (live) {
      for (const [provider, keys] of live) {
        for (const key of keys) this.invokeUnsubscribe(provider, key, sym);
      }
    }
    this.liveSubs.delete(sym);
    this.subscriptions.delete(sym);
    this.lastDataAtBySymbol.delete(sym);
    this.barsBySymbol.delete(sym);
    this.tradesBySymbol.delete(sym);
    this.depthBySymbol.delete(sym);
    this.quoteBySymbol.delete(sym);
    this.dailyBySymbol.delete(sym);
    this.emitSupply();
    this.emitHealthChange();
  }

  /**
   * Diff-reconciles the watched set to the MONITORED `symbols`. Watches newly-added
   * symbols, unwatches removed ones; symbols already watched are left completely
   * untouched (no churn). The currently display-activated symbol is PRESERVED even when
   * it is not in the monitored set, so viewing arbitrary tickers cannot be killed by a
   * universe reconcile (and viewing never marks anything monitored).
   */
  synchronizeWatchedSymbols(symbols: readonly string[]): void {
    const target = new Set<string>();
    for (const raw of symbols) {
      const sym = this.normalize(raw);
      if (sym) target.add(sym);
    }
    this.monitoredSymbols.clear();
    for (const sym of target) this.monitoredSymbols.add(sym);
    const keep = new Set(target);
    for (const sym of this.displayActive) keep.add(sym);
    for (const sym of Array.from(this.watchedSymbols)) {
      if (!keep.has(sym)) void this.unwatchSymbol(sym);
    }
    for (const sym of keep) {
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
    coverage.historicalBars = this.resolveCapabilityProvider('historicalBars', sym) !== null;
    return coverage;
  }

  /**
   * Honest per-capability supply for `symbol` (defaults to the displayed symbol).
   * `supplier` is only ever a provider that declared the capability and holds the
   * subscription. Null/disconnected ⇒ quality UNAVAILABLE, never a fake feed.
   * `emptyResolved` surfaces a completed seed that delivered ZERO data (honest NO DATA
   * instead of infinite LOADING). `historicalBars` is included so the DAILY pane's
   * loading/NO DATA state tracks the actual backfill supplier.
   */
  getSupplyStatus(symbol?: string): CapabilitySupply[] {
    const sym = symbol ?? this.selectedSymbol;
    if (!sym) return [];
    const caps = this.subscriptions.get(sym);
    const now = Date.now();
    const resolvedEmpty = this.emptyResolvedBySymbol.get(sym);
    return ALL_CAPABILITIES.map((capability) => {
      const supplier = caps?.get(capability) ?? null;
      const emptyResolved = resolvedEmpty?.has(capability) ?? false;
      const errorMessage = supplier
        ? this.providerCapabilityErrors.get(supplier)?.get(sym)?.[capability]
        : undefined;
      const depthSubError =
        capability === 'depth' && supplier
          ? (supplier as unknown as DepthErrorReporter).getDepthError?.(sym)
          : undefined;
      const effectiveError = errorMessage ?? depthSubError;
      if (!supplier) {
        return {
          capability,
          supplier: null,
          connected: false,
          quality: 'UNAVAILABLE' as const,
          stale: false,
          emptyResolved,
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
        emptyResolved,
        errorMessage: effectiveError,
        lastDataAtMs: lastData,
        note: status.connected
          ? effectiveError
            ? `Provider '${supplier.name}' request error: ${effectiveError}.`
            : emptyResolved
              ? `Provider '${supplier.name}' resolved '${capability}' with no data for '${sym}'.`
              : undefined
          : `Supplier '${supplier.name}' is not connected; '${capability}' is UNAVAILABLE.`,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Capability routing + provider health (M6)
  // ---------------------------------------------------------------------------

  /**
   * Resolves the provider that OWNS `capability` for `symbol` under the current routing
   * state: a manual override pins a provider (even if currently offline — its state then
   * honestly reports ERROR/STALE); otherwise AUTO is decided by the stateful
   * `AutoDataRouter` on real evidence (failover/recovery hysteresis, session-aware
   * staleness, request-error demotion). Ties fall through to registration order.
   */
  resolveCapabilityProvider(
    capability: MarketDataCapability,
    symbol: string
  ): MarketDataProvider | null {
    const override = this.routing.getOverride(capability);
    if (override && override !== AUTO_OVERRIDE) {
      const pinned = this.router.get(override);
      if (pinned && pinned.getCapabilities()[capability] !== false) return pinned;
    }
    return this.autoRoute(capability, symbol);
  }

  /**
   * AUTO path: the AutoDataRouter's deterministic, hysteresis-guarded selection. It owns
   * ONE current provider per capability, fails over only when the owner is unserviceable,
   * and recovers to the failed-away "home" after a healthy dwell window — so two healthy
   * providers with slightly different freshness NEVER flap.
   */
  private autoRoute(
    capability: MarketDataCapability,
    symbol: string
  ): MarketDataProvider | null {
    const candidates = this.autoCandidates(capability);
    if (candidates.length === 0) return null;
    return this.autoRouter.resolve(
      capability,
      candidates,
      (provider) => this.autoEvidence(capability, symbol, provider),
      this.sessionLive()
    );
  }

  /** Connected + capability-declaring providers (the only honest AUTO candidates). */
  private autoCandidates(capability: MarketDataCapability): MarketDataProvider[] {
    return this.router
      .getProviders()
      .filter(
        (p) => p.getStatus().connected && p.getCapabilities()[capability] === true
      );
  }

  /** Honest evidence feed for AUTO: freshness, staleness, empty backfill, request errors. */
  private autoEvidence(
    capability: MarketDataCapability,
    symbol: string,
    provider: MarketDataProvider
  ): AutoRoutingEvidence {
    return {
      symbolDataAgeMs: this.symbolCapabilityAge(symbol, capability, provider),
      providerDataAgeMs: this.providerCapabilityAge(provider, capability),
      stalenessMs: STALE_AFTER_MS[capability] ?? null,
      historicalEmptyMs:
        capability === 'historicalBars'
          ? (this.historicalEmptyAt.get(provider) ?? null)
          : null,
      requestError: this.providerCapabilityErrors.get(provider)?.get(symbol)?.[capability] ?? null,
    } satisfies AutoRoutingEvidence;
  }

  /**
   * Live when the market is open OR the session phase is unknown (conservative); CLOSED
   * only when EVERY connected provider explicitly reports a closed session (weekend /
   * holiday), which suspends live staleness demotion off-hours.
   */
  private sessionLive(): AutoRouterSession {
    const phases: string[] = [];
    for (const p of this.router.getProviders()) {
      if (!p.getStatus().connected) continue;
      const phase = p.getStatus().sessionPhase;
      if (phase !== undefined) phases.push(phase);
    }
    return { live: phases.length === 0 ? true : phases.some((phase) => phase !== 'CLOSED') };
  }

  /**
   * EVERY eligible (connected + capability-declaring) provider ordered by the same
   * authoritative AUTO evidence order: `scoreAutoProvider` score descended, ties broken
   * by registration order (first declared wins). A cascade can try this list head-to-tail
   * and take the first supplier that genuinely delivers.
   */
  private autoCandidateOrder(
    capability: MarketDataCapability,
    symbol: string
  ): MarketDataProvider[] {
    const candidates = this.autoCandidates(capability);
    if (candidates.length === 0) return [];
    return this.autoRouter.rank(
      capability,
      candidates,
      (provider) => this.autoEvidence(capability, symbol, provider)
    );
  }

  /** Real freshest data age for (symbol, capability) from `provider`, or null. */
  private symbolCapabilityAge(
    symbol: string,
    capability: MarketDataCapability,
    provider: MarketDataProvider
  ): number | null {
    if (!this.watchedSymbols.has(symbol)) return null;
    if (this.subscriptions.get(symbol)?.get(capability) !== provider) return null;
    const ts = this.lastDataAtBySymbol.get(symbol)?.get(capability);
    if (ts === undefined) return null;
    return Math.max(0, Date.now() - ts);
  }

  /** Freshest data age `provider` is producing for `capability` across all symbols. */
  private providerCapabilityAge(
    provider: MarketDataProvider,
    capability: MarketDataCapability
  ): number | null {
    let maxTs: number | null = null;
    for (const [sym, tsMap] of this.lastDataAtBySymbol) {
      if (this.subscriptions.get(sym)?.get(capability) !== provider) continue;
      const ts = tsMap.get(capability);
      if (ts !== undefined && (maxTs === null || ts > maxTs)) maxTs = ts;
    }
    return maxTs === null ? null : Math.max(0, Date.now() - maxTs);
  }

  /** Whether at least one watched symbol routes `capability` to `provider`. */
  private isSupplying(provider: MarketDataProvider, capability: MarketDataCapability): boolean {
    for (const caps of this.subscriptions.values()) {
      if (caps.get(capability) === provider) return true;
    }
    return false;
  }

  /**
   * Re-routes a LIVE capability across every watched symbol from the current routing
   * state. On a supplier change: updates the owner map, closes the previous supplier's
   * method (reference-counted, so a shared tape stays open for `trades`), tears down the
   * previous supplier's data (freshness + buffers, so old provider data is never
   * re-presented as if new), and re-seeds streamed bars for the new supplier.
   */
  reapplyCapability(capability: MarketDataCapability): void {
    for (const sym of Array.from(this.watchedSymbols)) {
      const caps = this.subscriptions.get(sym);
      if (!caps) continue;
      const current = caps.get(capability) ?? null;
      const next = this.resolveCapabilityProvider(capability, sym);
      if (next === current) continue;
      caps.set(capability, next);
      if (current) {
        this.invalidateSupplierData(sym, capability);
        this.releaseLiveCapability(current, capability, sym);
      }
      if (next) {
        this.bindProvider(next);
        this.applyLiveCapability(next, capability, sym);
      }
      if (capability === 'streamingBars') void this.refreshBarsSeed(sym);
    }
    this.emitSupply();
    this.emitHealthChange();
  }

  /** Re-routes the REST backfill and re-seeds daily/1m context ONLY when the supplier changed. */
  reapplyHistorical(): void {
    let changed = false;
    for (const sym of Array.from(this.watchedSymbols)) {
      const caps = this.subscriptions.get(sym);
      if (!caps) continue;
      const current = caps.get('historicalBars') ?? null;
      const next = this.resolveCapabilityProvider('historicalBars', sym);
      if (next === current) continue;
      caps.set('historicalBars', next);
      if (current) this.invalidateSupplierData(sym, 'historicalBars');
      void this.seedSymbol(sym);
      changed = true;
    }
    if (changed) this.emitHealthChange();
  }

  /**
   * Periodic AUTO health pass (non-React, below the UI). Drives the AutoDataRouter with
   * fresh evidence so an owner that went QUIET (stale/errored — no events fire on
   * silence) fails over, and a healed owner recovers after its dwell window. Only
   * re-applies subscriptions when a capability actually changed owner.
   */
  private recheckAutoRouting(): void {
    if (this.watchedSymbols.size === 0) return;
    for (const capability of LIVE_CAPABILITIES) {
      let changed = false;
      for (const sym of Array.from(this.watchedSymbols)) {
        const caps = this.subscriptions.get(sym);
        if (!caps) continue;
        // Resolve (mutates the router's recovered/failed-over state) and detect a switch.
        const next = this.resolveCapabilityProvider(capability, sym);
        if (next !== null && next !== (caps.get(capability) ?? null)) changed = true;
      }
      if (changed) this.reapplyCapability(capability);
    }
    this.reapplyHistorical();
  }

  /** Manually pins `capability` to `choice` (AUTO or a provider) and re-routes. */
  setCapabilityOverride(capability: MarketDataCapability, choice: CapabilityOverride): void {
    this.routing.setOverride(capability, choice);
    this.reapplyCapability(capability);
  }

  /**
   * BARS control: routes historical backfill + streaming bars together in one change.
   * Awaitable so the Data Sources UI can settle the reseed before repainting.
   */
  async setBarsOverride(choice: CapabilityOverride): Promise<void> {
    this.routing.setOverride('historicalBars', choice);
    this.routing.setOverride('streamingBars', choice);
    this.reapplyHistorical();
    this.reapplyCapability('streamingBars');
    // Re-run the reseed quietly: idempotent merges make the extra window harmless, and
    // both seeds are COALESCED, so awaiting the same symbol settles the in-flight task
    // that reapplyHistorical/reapplyCapability just fired — never a zero-cost no-op.
    await Promise.all(
      Array.from(this.watchedSymbols).map(async (sym) => {
        await this.seedSymbol(sym);
        await this.refreshBarsSeed(sym);
      })
    );
  }

  /** Routing controller underlying the routing decisions (AUTO/override reads). */
  getRouting(): CapabilityRoutingController {
    return this.routing;
  }

  /**
   * Full Data Sources snapshot: per-provider rows with honest per-capability states,
   * plus the currently effective routing and overrides. AUTO outcomes are deterministic
   * (registration order breaks ties), so the UI shows a stable effective supplier.
   */
  getProviderHealth(): DataSourcesSnapshot {
    const sym = this.selectedSymbol ?? Array.from(this.watchedSymbols)[0] ?? '';
    const providers: ProviderHealth[] = this.router
      .getProviders()
      .map((p) => this.providerHealth(p));
    const effective: Partial<Record<MarketDataCapability, string | null>> = {};
    for (const capability of ALL_CAPABILITIES) {
      effective[capability] = this.resolveCapabilityProvider(capability, sym)?.name ?? null;
    }
    return {
      providers,
      effective,
      overrides: this.routing.getOverrides(),
    };
  }

  /** Emitted when routing or provider connection state may have changed. */
  private readonly healthListeners = new Set<() => void>();

  onProviderHealthChange(callback: () => void): () => void {
    this.healthListeners.add(callback);
    return () => this.healthListeners.delete(callback);
  }

  private emitHealthChange(): void {
    this.healthListeners.forEach((listener) => listener());
  }

  private providerHealth(provider: MarketDataProvider): ProviderHealth {
    const status = provider.getStatus();
    const connection: ProviderConnectionState = status.connected
      ? 'CONNECTED'
      : status.errorMessage
        ? 'ERROR'
        : 'OFFLINE';
    return {
      provider: provider.name,
      connection,
      dataQuality:
        status.dataQuality === 'DISCONNECTED' || status.dataQuality === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : status.dataQuality,
      errorMessage: status.errorMessage,
      sessionPhase: status.sessionPhase,
      role: status.role,
      depthCapable: status.depthCapable,
      capabilities: ALL_CAPABILITIES.map((capability) =>
        this.providerCapabilityHealth(provider, capability)
      ),
    };
  }

  private providerCapabilityHealth(
    provider: MarketDataProvider,
    capability: MarketDataCapability
  ): ProviderCapabilityHealth {
    const status = provider.getStatus();
    const declared = provider.getCapabilities()[capability] === true;
    const supplying = this.isSupplying(provider, capability);
    const age = this.providerCapabilityAge(provider, capability);
    const stalenessMs = STALE_AFTER_MS[capability] ?? null;
    let state: ProviderCapabilityState;
    if (!status.connected) {
      state = status.errorMessage ? 'ERROR' : 'UNAVAILABLE';
    } else if (!declared) {
      state = 'UNAVAILABLE';
    } else if (status.errorMessage) {
      state = 'ERROR';
    } else if (age === null) {
      // Connected + declared, but this provider has never delivered for this capability
      // since routing — LIVE demands real data, so this is NOT VERIFIED (honest).
      state = 'NOT VERIFIED';
    } else if (stalenessMs !== null && age > stalenessMs) {
      state = 'STALE';
    } else {
      state = 'LIVE';
    }
    return {
      capability,
      state,
      declared,
      supplying,
      lastDataAgeMs: age,
      lastSupplierSeen: supplying ? provider.name : undefined,
    };
  }

  private invalidateSupplierData(
    symbol: string,
    capability: MarketDataCapability
  ): void {
    // Bump the routing generation: any in-flight reseed from the PREVIOUS supplier must
    // drop its writes so it can never overwrite a newer route's data.
    this.dataGenBySymbol.set(symbol, (this.dataGenBySymbol.get(symbol) ?? 0) + 1);
    const tsMap = this.lastDataAtBySymbol.get(symbol);
    if (tsMap) {
      tsMap.delete(capability);
      if (tsMap.size === 0) this.lastDataAtBySymbol.delete(symbol);
    }
    switch (capability) {
      case 'quotes':
        this.quoteBySymbol.delete(symbol);
        break;
      case 'trades':
        this.tradesBySymbol.delete(symbol);
        break;
      case 'streamingBars': {
        const series = this.barsBySymbol.get(symbol);
        if (series) delete series['1m'];
        break;
      }
      case 'depth':
        this.depthBySymbol.delete(symbol);
        break;
      case 'historicalBars':
        this.dailyBySymbol.delete(symbol);
        break;
    }
  }

  private refreshBarsSeed(symbol: string): Promise<void> {
    const gen = this.dataGenBySymbol.get(symbol) ?? 0;
    const existing = this.barsSeedTasks.get(symbol);
    if (existing && existing.gen === gen) return existing.promise; // same route: coalesce
    const raw = this.doRefreshBarsSeed(symbol, gen);
    const promise = raw.then(() => undefined, () => undefined);
    this.barsSeedTasks.set(symbol, { gen, promise });
    return promise;
  }

  private async doRefreshBarsSeed(symbol: string, gen: number): Promise<void> {
    try {
      // A request failure is recorded + surfed by getHistoricalBars/fetchHistoricalBars;
      // here we simply leave the buffer untouched (no fake empty merge).
      const bars = await this.getHistoricalBars(symbol, '1m', SEED_1M_LIMIT).catch(
        () => [] as CandleBar[]
      );
      // An older route's late response must never overwrite the newer route's series.
      if (!this.isCurrentGeneration(symbol, gen) || !this.watchedSymbols.has(symbol)) return;
      const existing = this.barsBySymbol.get(symbol) ?? {};
      existing['1m'] = mergeCandleSeries(bars, existing['1m'] ?? []);
      this.barsBySymbol.set(symbol, existing);
      if (bars.length > 0) this.touchLastData(symbol, 'historicalBars');
      this.emitSupply();
    } finally {
      const entry = this.barsSeedTasks.get(symbol);
      if (entry && entry.gen === gen) this.barsSeedTasks.delete(symbol);
    }
  }

  // ---------------------------------------------------------------------------
  // Historical / day-context routing
  // ---------------------------------------------------------------------------

  /** Historic bar backfill routed by the routing controller (override or AUTO). */
  async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    const sym = this.normalize(symbol);
    // A pinned manual override has ONE authority: fetch from that supplier honestly,
    // cascade never applies — an empty result is reported as empty (never substituted).
    const override = this.routing.getOverride('historicalBars');
    if (override && override !== AUTO_OVERRIDE) {
      const supplier = this.resolveCapabilityProvider('historicalBars', sym);
      rtLog(
        'boundary-3/3.historical_dispatch',
        `${sym} ${timeframe} limit=${limit ?? 'none'} -> MANUAL ${supplier?.name ?? 'NONE'}`
      );
      if (!supplier) return [];
      return this.fetchHistoricalBars(supplier, sym, timeframe, limit);
    }
    // AUTO cascade: the AutoRouter-decided owner goes FIRST, then every remaining
    // eligible supplier in evidence order; the FIRST that actually delivers usable bars
    // wins (demoted suppliers self-heal via evidence age). A REQUEST failure is recorded
    // as a capability error (which demotes the supplier for the next resolve) but other
    // candidates are still tried; a genuine EMPTY delivery is empty-evidence. If every
    // candidate errored, rethrow so callers keep the channel ERROR instead of seeing "[]".
    const owner = this.autoRoute('historicalBars', sym);
    const cascade = [
      ...(owner ? [owner] : []),
      ...this.autoCandidateOrder('historicalBars', sym).filter((p) => p !== owner),
    ];
    let lastError: unknown = null;
    for (const supplier of cascade) {
      try {
        const bars = await this.fetchHistoricalBars(supplier, sym, timeframe, limit);
        if (bars.length > 0) return bars;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
    return [];
  }

  /**
   * Fetches a backfill from an ALREADY-RESOLVED supplier and records real delivery
   * evidence: a genuine EMPTY result demotes the supplier so the next AUTO resolve
   * prefers a provider that actually returned bars (re-route happens when the seed
   * drains). A REQUEST FAILURE (throw) is recorded as a capability ERROR and
   * rethrown — it must never look like honest emptiness (NO DATA).
   */
  private async fetchHistoricalBars(
    supplier: MarketDataProvider,
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    let bars: CandleBar[];
    try {
      bars = await supplier.getHistoricalBars(symbol, timeframe, limit);
    } catch (err) {
      const msg = this.errorMessage(err);
      rtLog('boundary-3.manager_error', `${symbol} ${timeframe} via ${supplier.name} ERR ${msg}`);
      this.recordProviderError(supplier, symbol, timeframeCapability(timeframe), msg);
      throw err;
    }
    rtLog('boundary-3.manager_received', `${symbol} ${timeframe} -> ${bars.length}`);
    if (bars.length === 0) {
      this.historicalEmptyAt.set(supplier, Date.now());
    } else {
      this.clearProviderError(supplier, symbol, timeframeCapability(timeframe));
    }
    return bars;
  }

  /**
   * Day-context (daily/prevDaily) routed through the historical-Bars supplier first
   * (so a Route Bars override also redirects the day snapshot), falling back to any
   * connected provider that exposes `getDaySnapshot`.
   */
  async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = this.normalize(symbol);
    if (!sym) return null;
    const historical = this.resolveCapabilityProvider('historicalBars', sym);
    if (historical?.getDaySnapshot) {
      const snap = await historical.getDaySnapshot(sym);
      if (snap) return snap;
    }
    const fallback = this.dayContextRouter(sym);
    if (!fallback?.getDaySnapshot) return null;
    return fallback.getDaySnapshot(sym);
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
    if (this.autoRecheckTimer !== null) {
      clearInterval(this.autoRecheckTimer);
      this.autoRecheckTimer = null;
    }
    void this.deactivateSymbol();
    this.displayActive.clear();
    this.monitoredSymbols.clear();
    this.emptyResolvedBySymbol.clear();
    this.seedTasks.clear();
    this.barsSeedTasks.clear();
    this.dataGenBySymbol.clear();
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
    this.healthListeners.clear();
  }

  /** Unwatch all + clear everything, keeps provider listener binding intact for reuse. */
  async resetForTest(): Promise<void> {
    await this.deactivateSymbol();
    if (this.autoRecheckTimer !== null) {
      clearInterval(this.autoRecheckTimer);
      this.autoRecheckTimer = null;
    }
    this.displayActive.clear();
    this.monitoredSymbols.clear();
    this.emptyResolvedBySymbol.clear();
    this.seedTasks.clear();
    this.barsSeedTasks.clear();
    this.dataGenBySymbol.clear();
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
      // quotes+trades share the same Level 1 tape: if another capability routed to the
      // SAME provider still needs the key (e.g. `trades` stayed on Moomoo while `quotes`
      // moved to Alpaca), keep the tape open — closing it would drop the other stream.
      if (this.remainingCapabilityNeedsKey(provider, key, symbol, capability)) continue;
      keys.delete(key);
      this.invokeUnsubscribe(provider, key, symbol);
    }
    if (keys.size === 0) live.delete(provider);
    if (live && live.size === 0) this.liveSubs.delete(symbol);
  }

  /** True when another OPEN capability on (symbol, provider) still requires `key`. */
  private remainingCapabilityNeedsKey(
    provider: MarketDataProvider,
    key: LiveMethodKey,
    symbol: string,
    exceptCapability: MarketDataCapability
  ): boolean {
    const caps = this.subscriptions.get(symbol);
    if (!caps) return false;
    for (const [capability, supplier] of caps) {
      if (capability === exceptCapability) continue;
      if (supplier === provider && capabilityKeys(capability).includes(key)) return true;
    }
    return false;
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
        const wasConnected = this.connectedByProvider.get(provider) ?? false;
        // Reopen + re-apply ONLY on a true connect transition. Streaming providers
        // re-emit `connected` on every pushed state snapshot; re-running the reopen
        // there would clear the subscription dedupe and re-subscribe → status loop.
        if (status.connected && !wasConnected) {
          this.reopenProviderSubscriptions(provider);
          // Re-resolve ALL capabilities for every watched symbol: symbols watched while
          // the provider was still connecting hold a null supplier that would otherwise
          // never be retried (the connect transition is the retry opportunity).
          for (const capability of LIVE_CAPABILITIES) {
            this.reapplyCapability(capability);
          }
          this.reapplyHistorical();
        }
        this.connectedByProvider.set(provider, status.connected);
        this.emitSupply();
        this.emitHealthChange();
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
          this.applyLiveCapability(provider, capability, sym);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Seeding (background: 1m REST history + day snapshot) per watched symbol
  // ---------------------------------------------------------------------------

  private seedSymbol(symbol: string): Promise<void> {
    const gen = this.dataGenBySymbol.get(symbol) ?? 0;
    const existing = this.seedTasks.get(symbol);
    if (existing && existing.gen === gen) return existing.promise; // same route: coalesce
    const raw = this.doSeedSymbol(symbol, gen);
    const promise = raw.then(() => undefined, () => undefined);
    this.seedTasks.set(symbol, { gen, promise });
    return promise;
  }

  private async doSeedSymbol(symbol: string, gen: number): Promise<void> {
    // Capture the supplier this seed actually routes through (instead of letting
    // `getHistoricalBars` re-resolve per call), so the post-drain check can compare
    // against what THIS seed used rather than a value a concurrently-applied re-route
    // may have written to the capability map.
    const supplier = this.resolveCapabilityProvider('historicalBars', symbol) ?? null;
    let anyError = false;
    try {
      let oneBars: CandleBar[] = [];
      let dailyBars: CandleBar[] = [];
      let day: DayContextSnapshot | null = null;
      if (supplier) {
        // Each channel fetches independently: `fetchHistoricalBars` records a REQUEST
        // failure as a capability ERROR and throws — captured here so one failing
        // channel never wipes the other channels' already-delivered data.
        try {
          oneBars = await this.fetchHistoricalBars(supplier, symbol, '1m', SEED_1M_LIMIT);
        } catch {
          anyError = true;
        }
        try {
          dailyBars = await this.fetchHistoricalBars(supplier, symbol, 'D', DAILY_SEED_LIMIT);
        } catch {
          anyError = true;
        }
      }
      try {
        day = await this.getDaySnapshot(symbol);
      } catch {
        anyError = true;
      }
      // An older route's late response must never overwrite a newer route's series.
      if (!this.isCurrentGeneration(symbol, gen) || !this.watchedSymbols.has(symbol)) return;
      const existing = this.barsBySymbol.get(symbol) ?? {};
      existing['1m'] = mergeCandleSeries(oneBars, existing['1m'] ?? []);
      this.barsBySymbol.set(symbol, existing);
      const freshDaily = mergeDailySeries(dailyBars, composeDaily(day));
      if (freshDaily.length > 0) {
        this.dailyBySymbol.set(symbol, freshDaily);
      } // else: empty re-seed must not wipe an earlier real DAILY series.
      rtLog(
        'boundary-7.seed',
        `${symbol} fetched(1m=${oneBars.length} D=${dailyBars.length} day=${day ? 'yes' : 'no'}) ` +
          `stored(1m=${(existing['1m'] ?? []).length} D=${(this.dailyBySymbol.get(symbol) ?? []).length}) errors=${anyError}`
      );
      if (dailyBars.length > 0 || oneBars.length > 0) {
        // Real data received from a live REST call ⇒ the backfill is not stale.
        this.touchLastData(symbol, 'historicalBars');
      }
      // Empty-resolution keys off STORED series (live bars already in the buffer are
      // never mis-marked empty). REQUEST FAILURES never resolve empty — a failed
      // channel stays ERROR (see `providerCapabilityErrors`) until real data or a
      // retry arrives; only a genuinely SUCCESSFUL zero delivery marks NO DATA.
      if (!anyError) {
        const stored1m = (existing['1m'] ?? []).length;
        const storedDaily = (this.dailyBySymbol.get(symbol) ?? []).length;
        const resolvedEmpty =
          this.emptyResolvedBySymbol.get(symbol) ?? new Set<MarketDataCapability>();
        const nothing = stored1m === 0 && storedDaily === 0 && day === null;
        if (nothing) {
          for (const capability of ALL_CAPABILITIES) resolvedEmpty.add(capability);
        } else {
          if (storedDaily === 0 && day === null) resolvedEmpty.add('historicalBars');
          else resolvedEmpty.delete('historicalBars');
          if (stored1m === 0) resolvedEmpty.add('streamingBars');
          else resolvedEmpty.delete('streamingBars');
        }
        this.emptyResolvedBySymbol.set(symbol, resolvedEmpty);
      }
      // Seeds changing ⇒ repaint whatever is displayed (also surfaces supply updates).
      this.emitSupply();
      if (anyError) this.scheduleSeedRetry(symbol);
    } finally {
      const entry = this.seedTasks.get(symbol);
      if (entry && entry.gen === gen) this.seedTasks.delete(symbol);
      // Deterministic failover: an empty backfill demoted `supplier` above, so whoever
      // scores best now may have changed. If the resolved winner differs from the
      // supplier this seed actually used, point the map at it and rerun the seed — the
      // cap map is updated here (not in a global re-apply) so a concurrent re-apply
      // cannot swallow the re-route. The coalesced entry is deleted FIRST so the rerun
      // starts a fresh task (never reuses THIS settled one). Terminates because a full
      // round flips at most once.
      if (this.isCurrentGeneration(symbol, gen) && this.watchedSymbols.has(symbol)) {
        const resolved = this.resolveCapabilityProvider('historicalBars', symbol);
        if (resolved && resolved !== supplier) {
          const caps = this.subscriptions.get(symbol);
          if (caps) caps.set('historicalBars', resolved);
          void this.seedSymbol(symbol);
        }
      }
    }
  }

  /** True when `gen` is still THIS symbol's current routing generation. */
  private isCurrentGeneration(symbol: string, gen: number): boolean {
    return (this.dataGenBySymbol.get(symbol) ?? 0) === gen;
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
      if (!this.liveQuoteLogged.has(sym)) {
        this.liveQuoteLogged.add(sym);
        rtLog('boundary-live.quote', `${sym} source=${quote.source ?? 'unknown'} bid=${quote.bid} ask=${quote.ask}`);
      }
    }
  }

  private handleBar(bar: CandleBar): void {
    const sym = this.normalize(bar.symbol);
    if (bar.timeframe === 'D') {
      // Daily history also lands here from any provider that streams day bars;
      // fold it into the day context series (seeded D history + live D bars).
      const merged = mergeDailySeries([bar], this.dailyBySymbol.get(sym) ?? []);
      this.dailyBySymbol.set(sym, merged);
      this.touchLastData(sym, 'historicalBars');
    }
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
      const key = `${sym}\u0000${bar.timeframe}`;
      const count = series[bar.timeframe]?.length ?? 0;
      const lastLogged = this.liveBarLogged.get(key) ?? 0;
      if (count >= lastLogged + 50) {
        this.liveBarLogged.set(key, count);
        rtLog('boundary-live.bar', `${sym} ${bar.timeframe} count=${count} source=${bar.source ?? 'unknown'}`);
      }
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
    // Real data arrival is the opposite of "resolved empty" — clear the flag so the UI
    // can honestly repaint from NO DATA back to live. Emit only on the transition.
    const empties = this.emptyResolvedBySymbol.get(symbol);
    if (empties && empties.delete(capability)) {
      if (empties.size === 0) this.emptyResolvedBySymbol.delete(symbol);
      this.emitSupply();
    }
  }

  private recordProviderError(
    provider: MarketDataProvider,
    symbol: string,
    capability: MarketDataCapability,
    message: string
  ): void {
    let bySymbol = this.providerCapabilityErrors.get(provider);
    if (!bySymbol) {
      bySymbol = new Map();
      this.providerCapabilityErrors.set(provider, bySymbol);
    }
    const caps = bySymbol.get(symbol) ?? {};
    caps[capability] = message;
    bySymbol.set(symbol, caps);
    this.emitSupply();
  }

  private clearProviderError(
    provider: MarketDataProvider,
    symbol: string,
    capability: MarketDataCapability
  ): void {
    const bySymbol = this.providerCapabilityErrors.get(provider);
    if (!bySymbol) return;
    const caps = bySymbol.get(symbol);
    if (caps && caps[capability] !== undefined) {
      delete caps[capability];
      this.emitSupply();
    }
  }

  private errorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message;
    return String(err);
  }

  /**
   * Bounded self-heal for TRANSIENT request failures (e.g. a degraded OpenD connection
   * mid-burst): re-seeds shortly so a failed channel can recover without manual
   * intervention. Capped at a couple of attempts per symbol lifetime — a persistently
   * failing channel never storms the gateway, and a provider reconnect re-routes
   * through `reapplyHistorical` anyway.
   */
  private scheduleSeedRetry(symbol: string): void {
    if (this.seedRetryScheduled.has(symbol)) return;
    const attempts = this.seedRetryAttempts.get(symbol) ?? 0;
    if (attempts >= 2) return;
    this.seedRetryScheduled.add(symbol);
    this.seedRetryAttempts.set(symbol, attempts + 1);
    setTimeout(() => {
      this.seedRetryScheduled.delete(symbol);
      if (!this.watchedSymbols.has(symbol)) return;
      void this.seedSymbol(symbol);
    }, 8000);
  }

  private emitSupply(): void {
    const supply = this.getSupplyStatus();
    this.supplyListeners.forEach((listener) => listener(supply));
  }

  private dayContextRouter(symbol: string): MarketDataProvider | null {
    const router: CapabilityRouter = this.router;
    const preferred = this.resolveCapabilityProvider('historicalBars', symbol);
    return (
      router
        .getProviders()
        .find(
          (p) =>
            p !== null &&
            p !== preferred &&
            p.getStatus().connected &&
            typeof p.getDaySnapshot === 'function'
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

/** Which capability owns a backfill timeframe (only D backfill is `historicalBars`). */
function timeframeCapability(timeframe: Timeframe): MarketDataCapability {
  return timeframe === 'D' ? 'historicalBars' : 'streamingBars';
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

/** Merge daily backfill with day-context / live daily bars; later bars win, newest last. */
function mergeDailySeries(history: readonly CandleBar[], extra: readonly CandleBar[]): CandleBar[] {
  const byTs = new Map<number, CandleBar>();
  for (const bar of history) byTs.set(bar.timestamp, bar);
  for (const bar of extra) byTs.set(bar.timestamp, bar);
  return Array.from(byTs.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-(BAR_SERIES_CAP.D ?? 800));
}