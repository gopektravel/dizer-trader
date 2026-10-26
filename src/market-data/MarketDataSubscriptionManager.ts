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
 * M6 model â€” SELECTED vs MONITORED are decoupled:
 *  - `selectSymbol(symbol)`: PURE DISPLAY retarget (charts/L1/T&S/L2). It never starts
 *    or stops background subscriptions, so changing the displayed ticker cannot disturb
 *    the monitoring of other symbols.
 *  - `activateSelection(symbol)`: GENERIC display activation for ANY ticker â€” retargets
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

import type {
  CapabilityRouter,
  HistoricalRequestClass,
  HistoricalRequestStatusValue,
  MarketDataProvider
} from './MarketDataProvider';
import { providerFeed } from './MarketDataProvider';
import { providerHealthFault } from './providerHealth';
import {
  CapabilityRoutingController,
  AUTO_OVERRIDE,
  scoreAutoProvider,
  STALE_HISTORICAL_MS
} from './CapabilityRouting';
import type { AutoRoutingEvidence, CapabilityOverride } from './CapabilityRouting';
import { feedEligibility } from './feedEligibility';
import { AutoDataRouter } from './AutoDataRouter';
import type { AutoRouterSession } from './AutoDataRouter';
import type {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  Level2Depth,
  MarketDataCapabilities,
  MarketDataCapability,
  MarketDataFeed,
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
import { countDataRateBoundary } from './dataRateProbe';
import { recordPipelineAudit } from './livePipelineAudit';
import { recordTsAccepted, recordTsIncoming, recordTsRejected, recordTsStatus } from './tsPipelineAudit';
import {
  barsFromSource,
  evaluateFastPaintAdequacy,
  evaluateHistoricalBarCoverage,
  ET_STAMP_FORMATTER,
  formatExtendedHistorySummary,
  historical1mFastRequestWindow,
  historical1mRequestWindow,
  HISTORICAL_1M_MAX_BARS,
  isDeepDeliveryAdequate,
  mergeBoundedMinuteBars,
  missingWeekdaysBetween,
  retainRecentTradingDays,
  type FastPaintAdequacy,
  type HistoricalBarCoverage,
  type HistoricalBarsRequestWindow,
} from './historicalBars';
import { deriveCurrentDayDisplayCandle, applyCurrentDayDisplayCandle, DEFAULT_CURRENT_DAY_SESSION_OPTIONS } from './dailyCurrentDayCandle';
import { sessionFor } from '../indicators/session';

export type QuoteSubscriptionCallback = (quote: Level1Quote) => void;
export type BarSubscriptionCallback = (bar: CandleBar) => void;
export type TradeSubscriptionCallback = (trade: MarketDataTrade) => void;
export type DepthSubscriptionCallback = (depth: Level2Depth) => void;
export type SupplySubscriptionCallback = (supply: CapabilitySupply[]) => void;

/** Result of recovering ONE provider (manual [RETRY] or one leg of RECONNECT ALL). */
export interface ProviderRecoverOutcome {
  name: string;
  recovered: boolean;
  reason?: 'unknown-provider' | 'recovery-failed';
}

/** Aggregate report for the RECONNECT ALL DATA action (one entry per provider). */
export interface RecoverAllReport {
  providers: ProviderRecoverOutcome[];
}

/** Bound, honest buffers. Caps exist so memory is bounded; nothing is synthesized. */
const TRADE_PRINT_CAP = 400;
const BAR_SERIES_CAP: Partial<Record<Timeframe, number>> = {
  '1m': HISTORICAL_1M_MAX_BARS,
  // Defensive bound only: a provider may still tag some streamed bars '5m' (e.g.
  // Alpaca derives 5m from the 1m tape). It is NOT subscribed for and needs no cap
  // of its own beyond memory hygiene.
  '5m': 100,
  '1h': 30,
  D: 800,
};
/** REST backfill limits (chosen per provider/API availability; never invented). */
const DAILY_SEED_LIMIT = 600;

/**
 * AUTO fast-seed patience: the initial 1m probe race waits this long for every candidate
 * before painting with the best already-settled result. Increased from 4s to 8s to
 * accommodate slower providers (Moomoo OpenD gateway) without blocking healthy
 * Webull/Alpaca results from making the chart usable.
 */
const AUTO_FAST_PATIENCE_MS = 8_000;

/** A completed deep backfill is trusted for this long before re-filling on a re-seed. */
const DEEP_FILL_TTL_MS = 60_000;

/**
 * M7 self-healing: how often AUTO may trigger a stale-session recovery per provider.
 * A connected-but-quiet feed can legitimately exceed a staleness window for a while;
 * without the throttle AUTO would re-connect it every 5s. Manual [RETRY] and
 * RECONNECT ALL bypass this cooldown entirely.
 */
const AUTO_RECOVERY_COOLDOWN_MS = 60_000;

/**
 * M7: a historical backfill that HANGS (backend socket dead while the process lives)
 * must surface as a capability ERROR instead of leaving the chart on LOADING forever.
 * Reduced from 65s to 30s to bound the worst-case single-request latency.
 * The manager's fast-patience (8s) bounds the seed race.
 */
const SEED_REQUEST_TIMEOUT_MS = 30_000;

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

/**
 * How long a stale re-validation may be DEFERRED while an equivalent seed is already in
 * flight for that symbol.
 *
 * This exists because the recheck period (5s) is shorter than a genuine paced provider walk
 * (20s+), so an unguarded recheck can re-issue identical work faster than it can complete.
 * The deferral is bounded rather than open-ended: if the in-flight seed settles, the next
 * recheck re-validates immediately (the in-flight task is gone), and if it never settles this
 * window expires and re-validation proceeds anyway. It can therefore only ever DELAY a
 * discovery, never prevent one.
 */
const REVALIDATION_DEFER_MS = 15_000;

/**
 * Hysteresis for the LATENCY tie-break between two historical probes whose coverage is
 * byte-for-byte equal. Registry order is the documented preference, so a sub-millisecond
 * measurement difference must never decide routing: under CPU contention two identical
 * providers measure microseconds apart, which would flip the winner (and therefore the
 * stored series) between runs. Only a MATERIALLY faster responder â€” a genuinely slow
 * provider, not scheduler noise â€” is allowed to take the slot.
 */
const COVERAGE_TIE_LATENCY_MARGIN_MS = 50;

/**
 * How much BETTER a challenger's MEASURED historical coverage must be before a healthy
 * canonical owner yields. Derived from the existing coverage model (0..100, stored per
 * symbol/provider from real ET-session coverage), NOT from a timer: a challenger has to
 * prove a materially better series, not merely edge ahead on one re-read.
 */
const COVERAGE_TIE_MARGIN = 5;

/** Provider method keys actually opened per (symbol, provider) â€” drives dedupe. */
type LiveMethodKey = 'quote-tape' | 'bars:1m' | 'depth';

function capabilityKeys(capability: MarketDataCapability): LiveMethodKey[] {
  switch (capability) {
    case 'quotes':
      return ['quote-tape'];
    case 'streamingBars':
      // DAILY = day-context snapshot; 10M = derived from 1m; 1M = streamed. The
      // required timeframe set is {D, 10m, 1m} â€” only the 1m stream is subscribed.
      return ['bars:1m'];
    case 'trades':
      // Trade prints ride the SAME provider Level 1 tape as `quotes`; sharing the key
      // means quotes+trades together open exactly one tape.
      return ['quote-tape'];
    case 'depth':
      return ['depth'];
    case 'historicalBars':
      // REST/bootstrap backfill only â€” never a live subscription.
      return [];
  }
}

/**
 * Optional surface for a provider to report a LIVE depth subscription REQUEST failure
 * (entitlement/timeout) per symbol â€” surfaced honestly by the supply layer instead of
 * an endless "WAITING FOR BOOK". Cleared the instant real ORDER_BOOK data arrives.
 */
interface DepthErrorReporter {
  getDepthError?(symbol: string): string | undefined;
}

interface IntradayHistoryLoad {
  supplier: MarketDataProvider | null;
  source: string | null;
  bars: CandleBar[];
  coverage: HistoricalBarCoverage;
}

/**
 * Outcome of ONE measured historical probe (fast or deep). `error` marks a REQUEST
 * failure (already recorded as capability evidence); `coverage` carries the per-symbol
 * ET-session coverage for the actually-received payload plus real earliest/latest bars
 * and the measured wall-clock duration.
 */
interface HistoricalProbeOutcome {
  supplier: MarketDataProvider;
  source: string;
  bars: CandleBar[]; // single-source normalized 1m bars, ascending
  coverage: HistoricalBarCoverage;
  durationMs: number;
  error?: string;
  /** D3: honest request status of this probe (`coverage.requestStatus` mirrored). */
  requestStatus?: HistoricalRequestStatusValue;
}

/**
 * End-to-end latency record for ONE symbol seed. Every field is MEASURED from the moment the
 * fast phase issued its first request; nothing here is inferred or back-filled from a later
 * stage. The record is threaded through the fast and deep phases so the report can state an
 * actual time-to-first-chart and deep-completion time instead of a model.
 */
interface SeedPaintTiming {
  symbol: string;
  gen: number;
  requestStartMs: number;
  /** First probe of ANY kind to settle (success or request error), in ms after requestStart. */
  firstResponseMs: number | null;
  /** First probe to settle carrying real bars, in ms after requestStart. */
  firstUsableMs: number | null;
  /** First moment a settled probe satisfied the fast-paint adequacy bar, ms after requestStart. */
  recentCoverageCompleteMs: number | null;
  /** Moment the adopted 1m series was written for the chart, ms after requestStart. */
  firstPaintMs: number | null;
  /** Bars in the series at that first paint. */
  barsAtFirstPaint: number | null;
  winningProvider: string | null;
  /**
   * The four fast/deep boundaries, kept SEPARATE on purpose.
   *
   * A single "history took 22 s" number cannot say whether the paint was late or the
   * enrichment was, and those have opposite fixes. These four make the distinction explicit:
   * FAST should be quick and DEEP may legitimately be slow, and the visible chart must only
   * wait for the former.
   */
  fastCompleteMs: number | null;
  deepStartMs: number | null;
  deepCompleteMs: number | null;
  barsAtDeepComplete: number | null;
}

/**
 * Which capability owns a REQUEST-health record for `timeframe`.
 *
 * `fetchHistoricalBars` is the single funnel for every HISTORICAL REQUEST this manager issues
 * (fast 1m seed, deep 1m enrichment, the manual-pin cascade, and DAILY day context). Every one
 * of those is a historical request, so every one of them is a `historicalBars` failure when it
 * fails — INCLUDING `1m`.
 *
 * This previously mapped `1m`/`5m` to `streamingBars`, which was wrong in a way that mattered:
 * `shouldYieldHistoricalOwnership` reads `providerCapabilityErrors[...].historicalBars`, so a
 * genuinely failed 1m historical request was recorded under a capability the gate never looks
 * at. A broken incumbent therefore kept canonical historical ownership even after its actual 1m
 * request had failed — the exact inversion the gate exists to prevent.
 *
 * The live/forming path is a DIFFERENT operation and keeps its own attribution: `handleBar`
 * records genuine live bar delivery under `streamingBars` (see its own `capability` binding),
 * so a live-stream failure still does not masquerade as a historical one.
 */
function requestCapabilityForTimeframe(timeframe: Timeframe): MarketDataCapability {
  // DAILY and intraday are both historical REQUESTS here. Kept as an explicit function rather
  // than a constant so a future non-historical timeframe has one place to say so.
  void timeframe;
  return 'historicalBars';
}

/** D3/D7 request-health rank. `undefined` (unknown) sits between empty and partial, so a
 *  degraded (`fallback`/`failed`) refresh can never overwrite a series of unknown health. */
function statusRank(status: HistoricalRequestStatusValue | undefined): number {
  switch (status) {
    case 'complete':
      return 4;
    case 'partial':
      return 3;
    case 'empty':
      return 2;
    case 'fallback':
      return 1;
    case 'failed':
      return 0;
    default:
      return 2;
  }
}

/**
 * Bounds an awaited promise with a hard timeout (M7): a hung backend must surface as
 * a bounded ERROR rather than leaving the caller (and the chart) on LOADING forever.
 * The timer is cleared on settlement so real results are never leaked.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

import { recordPipelineLatency } from './pipelineLatency';

/**
 * TERMINAL outcome of a MANUAL historical backfill retry (Ctrl+B).
 *
 *  - `completed`  the provider delivered bars; they were merged into the buffer.
 *  - `empty`      the provider answered honestly with NO data for the window. This is a
 *                 real delivery, not a failure, and must never be dressed up as success.
 *  - `failed`     the request errored; `error` carries the provider's own message.
 *
 * The request promise resolves with exactly one of these — never with an intermediate
 * "loading". `requested`/`loading` are UI states owned by `useHistoricalBackfill`, which can
 * answer them synchronously via `isBackfillInFlight`.
 *
 * A degraded/failed request is never reported as `completed`, and a genuine empty answer is
 * never reported as `failed` — the honesty rules of the underlying request status apply.
 */
export type BackfillStatus = 'completed' | 'empty' | 'failed';

export interface BackfillResult {
  status: BackfillStatus;
  symbol: string;
  timeframe: Timeframe;
  /** Bars the provider delivered for this attempt (before the merge). */
  bars?: number;
  /** Bars present in the buffered series for `timeframe` after the merge. */
  merged?: number;
  /** Meaningful error text when `status === 'failed'`. */
  error?: string;
  /** Set when this caller attached to an attempt another caller had already started. */
  coalesced?: boolean;
}

export class MarketDataSubscriptionManager {
  private readonly router: MarketDataProviderRegistry;
  private readonly routing: CapabilityRoutingController;

  private readonly quoteListeners = new Set<QuoteSubscriptionCallback>();
  private readonly barListeners = new Set<BarSubscriptionCallback>();
  /** Non-UI consumers (paper monitoring) need bars for every watched symbol, not only display. */
  private readonly watchedBarListeners = new Set<BarSubscriptionCallback>();
  private readonly tradeListeners = new Set<TradeSubscriptionCallback>();
  private readonly depthListeners = new Set<DepthSubscriptionCallback>();
  private readonly supplyListeners = new Set<SupplySubscriptionCallback>();

  /** Provider â†’ its registered unsubscribers, so lifecycle changes never leak listeners. */
  private readonly unsubsByProvider = new Map<MarketDataProvider, Array<() => void>>();

  /** Purely visible symbol (display target). Selection never starts/stops subscriptions. */
  private selectedSymbol: string | null = null;

  /** Symbols whose background data is maintained. */
  private readonly watchedSymbols = new Set<string>();

  /** Symbols watched ONLY because they are currently displayed (never in the universe). */
  private readonly displayActive = new Set<string>();

  /** Last-known monitored set (from `synchronizeWatchedSymbols`) â€” distinguishes display-only from monitored symbols. */
  private readonly monitoredSymbols = new Set<string>();

  /** symbol â†’ capabilities whose completed fetch/seed delivered ZERO data (honest NO DATA, not LOADING forever). */
  private readonly emptyResolvedBySymbol = new Map<string, Set<MarketDataCapability>>();

  /** symbol â†’ capability â†’ provider that OWNS the resolved subscription. */
  private readonly subscriptions = new Map<string, Map<MarketDataCapability, MarketDataProvider | null>>();

  /** symbol â†’ provider â†’ open method keys (idempotent sub/unsub bookkeeping). */
  private readonly liveSubs = new Map<string, Map<MarketDataProvider, Set<LiveMethodKey>>>();

  /** Provider â†’ last observed `connected` status (re-apply runs only on transitions). */
  private readonly connectedByProvider = new Map<MarketDataProvider, boolean>();

  /** Provider â†’ last time its historical backfill returned zero bars (AUTO demotion). */
  private readonly historicalEmptyAt = new Map<MarketDataProvider, number>();

  /**
   * provider â†’ symbol â†’ capability â†’ last REQUEST failure message. Scoped per-provider so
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
  /** Armed retry timers, so teardown can cancel them instead of leaking into the next cycle. */
  private readonly seedRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deepBackfillInFlight = new Set<string>();
  /** symbol+timeframe → in-flight manual backfill promise, so Ctrl+B never launches duplicates. */
  private readonly backfillInFlight = new Map<string, Promise<BackfillResult>>();
  private recoveringAll = false;
  private allRecoveryPromise: Promise<RecoverAllReport> | null = null;
  private networkOffline = false;
  private boundNetworkListeners = false;
  private readonly intradayCoverageBySymbol = new Map<string, HistoricalBarCoverage>();
  private readonly seedRetryAttempts = new Map<string, number>();

  /** Actual single-provider 1m history owner/source chosen by coverage-aware AUTO. */
  private readonly intradayHistoryProviderBySymbol = new Map<string, MarketDataProvider>();
  private readonly intradayHistorySourceBySymbol = new Map<string, string>();
  private readonly historicalCoverageScores = new Map<string, Map<string, number>>();
  /**
   * symbol â†’ provider â†’ measured ms of the last 1m historical fetch THAT provider served
   * (real wall-clock measurement from the settled probe; never invented). Feeds AUTO
   * evidence so a hung gateway stops dominating seed time without a fake latency claim.
   */
  private readonly historicalFetchDurationsBySymbol = new Map<string, Map<string, number>>();
  private readonly intradaySeedCache = new Map<string, {
    supplier: MarketDataProvider;
    source: string;
    bars: CandleBar[];
    coverage: HistoricalBarCoverage;
    fetchedAtMs: number;
  }>();

  /**
   * symbol â†’ when the last async DEEP 1m backfill completed. A re-seed that hits a fresh
   * deep fill (or a fresh cache borrow, e.g. AAPLâ†’NVDAâ†’AAPL) skips re-deep backfilling;
   * the cache holds the deep result anyway.
   */
  private readonly lastDeepAtBySymbol = new Map<string, number>();

  /**
   * symbol -> when the CURRENT canonical historical owner was adopted. Ownership dwell is
   * real measured evidence for anti-flap: a switch requires the incumbent to have had a
   * meaningful chance to prove itself, and the transition log reports how long it held.
   */
  private readonly historicalOwnedSinceBySymbol = new Map<string, number>();

  /**
   * symbol â†’ the DAILY-bar seed actually fetched, with the provider it came from and the
   * trading day it was fetched for. DAILY history is a COMPLETED-DAY series, so it is
   * immutable within a trading day: re-requesting it can only ever return the same 689 bars.
   * See `dailySeedNeedsFetch` for the (deliberately narrow) set of events that do re-fetch.
   */
  private readonly dailySeedCache = new Map<string, {
    supplier: MarketDataProvider;
    tradingDayKey: string;
    fetchedAtMs: number;
  }>();

  /** AUTO fast-seed patience in ms (constructor-injectable for deterministic tests). */
  private readonly fastPatienceMs: number;

  /** M7: provider â†’ in-flight recovery promise (single-flight per provider). */
  private readonly recoveryByProvider = new Map<MarketDataProvider, Promise<boolean>>();
  /** M7: provider â†’ last AUTO-triggered stale-recovery time (manual [RETRY] bypasses). */
  private readonly lastAutoRecoveryAt = new Map<MarketDataProvider, number>();

  /**
   * symbol â†’ in-flight SEED task (coalesced PER ROUTING GENERATION): concurrent callers
   * awaiting the same symbol AND generation get the SAME promise, so `await
   * setBarsOverride(...)` genuinely settles the reseed. A routing change bumps the
   * generation so a newer reseed starts fresh instead of reusing a stale provider's task.
   */
  private readonly seedTasks = new Map<string, { gen: number; promise: Promise<void> }>();
  /** Symbols whose stale re-validation is currently deferred because equivalent work is in flight. */
  private readonly revalidationDeferred = new Set<string>();
  /** Per-symbol expiry for `revalidationDeferred`, so a wedged seed cannot suppress it forever. */
  private readonly revalidationDeferredUntil = new Map<string, number>();

  /** symbol â†’ in-flight 1m streaming reseed task (same per-generation coalescing). */
  private readonly barsSeedTasks = new Map<string, { gen: number; promise: Promise<void> }>();

  /**
   * symbol â†’ the post-seed failover rerun budget for the CURRENT generation. Guarantees
   * the rerun in doSeedSymbol's `finally` can fire at most once per generation, so a
   * probe winner that permanently disagrees with the router can never spin the seed.
   */
  private readonly seedFailoverRuns = new Map<string, { gen: number; used: number }>();

  /**
   * Per-symbol routing generation: bumped whenever a supplier switch invalidates the
   * symbol's data (or the symbol is unwatched). Async reseed tasks capture the generation
   * when they start and DROP their writes if it changed before completion â€” an old
   * supplier's late request can never overwrite a newer route's data.
   */
  private readonly dataGenBySymbol = new Map<string, number>();

  /** The stateful, non-React AUTO router below this manager (injectable for tests). */
  private readonly autoRouter: AutoDataRouter;
  private autoRecheckTimer: ReturnType<typeof setInterval> | null = null;

  /** (symbol, timeframe) â†’ last bar-count boundary logged for the live stream. */
  private readonly liveBarLogged = new Map<string, number>();

  /** (symbol) → provider the first live QUOTE was received from (receipt evidence). */
  private readonly liveQuoteLogged = new Set<string>();

  /** (symbol) → count of real trade prints buffered, for bounded T&S receipt logging. */
  private readonly liveTradeLogged = new Map<string, number>();

  /**
   * Rows refused entry to canonical (full-market) buffers because their feed is not
   * primary-eligible, keyed `symbol|capability`. Surfaced through `getRejectedFeedRows()`
   * so "we are refusing non-canonical data" is a measurable fact rather than an invisible
   * behaviour.
   */
  private readonly rejectedFeedRows = new Map<string, number>();

  /**
   * Live rows dropped because they arrived from a provider that is NOT the routed
   * supplier for (symbol, capability), keyed `symbol|capability`. Unlike feed-gate
   * refusals these are not a feed-class decision — the row may be full-market data from
   * a healthy provider that simply lost the routing race — so they are counted
   * separately. Surfaced through `getWrongOriginDrops()` so a STALE capability with a
   * climbing drop count points at routing/ownership, not at the feed. First drop per key
   * is logged; the rest are counted, never flooded.
   */
  private readonly wrongOriginDrops = new Map<string, number>();

  /**
   * MONITORING-GRADE prints: clearly-labelled, non-canonical rows from a single-exchange
   * feed. Deliberately kept OUT of the primary Time & Sales buffer, the forming candle and
   * every canonical series, and exposed only through `getMonitoringPrints()` for monitoring
   * and preliminary strategy evaluation. Every row carries its feed label so a
   * single-exchange price can never be read as a full-market execution signal.
   */
  private readonly monitoringPrintsBySymbol = new Map<string, MarketDataTrade[]>();

  /**
   * Minute timestamp (ms) of a 1m bar this manager composed from real prints because the
   * provider has not yet delivered that minute's bar. Cleared when an official 1m bar
   * for that minute (or a newer one) arrives, so a late print cannot double-count volume.
   */
  private readonly tradeComposedMinuteBySymbol = new Map<string, number>();
  /** Latest minute finalized by an official provider bar; delayed prints cannot rewrite it. */
  private readonly officialMinuteBySymbol = new Map<string, number>();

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
    autoRouter?: AutoDataRouter,
    options?: { fastPatienceMs?: number }
  ) {
    this.router = router;
    this.routing = routing ?? new CapabilityRoutingController();
    this.autoRouter = autoRouter ?? new AutoDataRouter();
    this.fastPatienceMs = Math.max(0, Math.round(options?.fastPatienceMs ?? AUTO_FAST_PATIENCE_MS));
    // Bind EVERY provider up front so their connection events are observed even when a
    // watch resolves before the provider finished connecting (null supplier at boot).
    for (const provider of router.getProviders()) {
      this.bindProvider(provider);
    }
    // AUTO periodically re-evaluates live routing: a provider going QUIET (no events, no
    // subscriptions moved, no UI interactions) still triggers failover/recovery here.
    this.autoRecheckTimer = setInterval(() => {
      this.recheckAutoRouting();
      this.recheckProviderRecovery();
    }, AUTO_RECHECK_MS);
    this.ensureNetworkListeners();
  }

  // ---------------------------------------------------------------------------
  // Symbol lifecycle (M6: select vs watch are decoupled)
  // ---------------------------------------------------------------------------

  /**
   * Retargets the DISPLAY to `symbol` (charts/L1/T&S/L2 fan-out). Does NOT subscribe or
   * unsubscribe anything â€” other watched tickers keep running untouched. If the symbol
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
   * (watch + seed â†’ Daily > 0, 1m > 0, 10m derived, L1) WITHOUT marking it monitored.
   * A brand-new ticker is fully loadable even when it does not exist in the Ticker
   * Universe. Cleanly releases the PREVIOUS display-only symbol when selection moves on
   * (a monitored previous symbol stays watched). Idempotent watch â‡’ no duplicate subs.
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
        // Already active, but only because of a previous display selection â€” keep alive.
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

  /** Displays `symbol` AND ensures it is watched (legacy M5 alias â†’ display activation). */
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
    // Open the MONITORING subscriptions for this symbol: a connected provider whose feed
    // is not canonical-eligible still delivers real, clearly-labelled price signals for
    // monitoring and preliminary strategy evaluation, so it is subscribed here even
    // though routing refused it the canonical slot.
    this.openMonitoringSubscriptions(sym);
    this.emitSupply();
    this.emitHealthChange();
    // T&S audit baseline: the tape subscription is now active for this symbol. No-op
    // unless enabled; refreshed with the last-print timestamp on every admitted print.
    recordTsStatus(true, sym);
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
    const armedRetry = this.seedRetryTimers.get(sym);
    if (armedRetry !== undefined) {
      clearTimeout(armedRetry);
      this.seedRetryTimers.delete(sym);
    }
    this.seedRetryAttempts.delete(sym);
    this.seedTasks.delete(sym);
    this.barsSeedTasks.delete(sym);
    this.seedFailoverRuns.delete(sym);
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
    this.tradeComposedMinuteBySymbol.delete(sym);
    this.officialMinuteBySymbol.delete(sym);
    this.depthBySymbol.delete(sym);
    this.quoteBySymbol.delete(sym);
    this.dailyBySymbol.delete(sym);
    this.intradayHistoryProviderBySymbol.delete(sym);
    this.historicalOwnedSinceBySymbol.delete(sym);
    this.intradayHistorySourceBySymbol.delete(sym);
    this.intradayCoverageBySymbol.delete(sym);
    this.historicalCoverageScores.delete(sym);
    this.historicalFetchDurationsBySymbol.delete(sym);
    this.intradaySeedCache.delete(sym);
    this.lastDeepAtBySymbol.delete(sym);
    this.dailySeedCache.delete(sym);
    this.emitSupply();
    this.emitHealthChange();
    // T&S audit: no tape subscription remains once nothing is watched. No-op unless enabled.
    recordTsStatus(this.watchedSymbols.size > 0);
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
   * subscription. Null/disconnected â‡’ quality UNAVAILABLE, never a fake feed.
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
   * state: a manual override pins a provider (even if currently offline â€” its state then
   * honestly reports ERROR/STALE); otherwise AUTO is decided by the stateful
   * `AutoDataRouter` on real evidence (failover/recovery hysteresis, session-aware
   * staleness, request-error demotion). Ties fall through to registration order.
   */
  resolveCapabilityProvider(
    capability: MarketDataCapability,
    symbol: string,
    timeframe?: Timeframe
  ): MarketDataProvider | null {
    const override = this.routing.getOverride(capability);
    if (override && override !== AUTO_OVERRIDE) {
      const pinned = this.router.get(override);
      if (!pinned) return null;
      if (pinned.getCapabilities()[capability] === false) return null;
      // FEED GATE: a manual pin selects WHICH connected provider is preferred; it cannot
      // license a feed that may not supply canonical data for this capability. A pin to a
      // single-exchange feed therefore resolves to null (honest UNAVAILABLE), never to a
      // thinner substitute presented as the market.
      if (!this.isPrimaryFeedEligible(pinned, capability, timeframe)) return null;
      return pinned;
    }
    return this.autoRoute(capability, symbol, timeframe);
  }

  /**
   * Whether `provider`'s feed may supply canonical, user-facing data for
   * (capability, timeframe). The single gate every supply decision consults.
   */
  private isPrimaryFeedEligible(
    provider: MarketDataProvider,
    capability: MarketDataCapability,
    timeframe?: Timeframe
  ): boolean {
    return feedEligibility(providerFeed(provider), capability, timeframe) === 'PRIMARY';
  }

  /**
   * Whether `provider` carries a GENUINE health fault that should make it unserviceable for
   * `capability` right now.
   *
   * Two deliberate exclusions, both required to avoid over-firing:
   *
   *  - `NOT_ELIGIBLE_THIS_SESSION` is not a fault (D18). `providerHealthFault` already reports
   *    `isFault: false` for it, so a session decline can never trigger a failover.
   *  - A fault explicitly SCOPED to a different capability is not this capability's problem.
   *    A streaming-bars-only failure must not make the provider unserviceable for
   *    `historicalBars`; an unscoped fault (no `healthScope`) applies to everything.
   */
  private providerHealthFaultFor(
    provider: MarketDataProvider,
    capability: MarketDataCapability
  ): boolean {
    const status = provider.getStatus();
    if (status.healthScope !== undefined && status.healthScope !== capability) return false;
    return providerHealthFault(status).isFault;
  }

  /**
   * Whether `provider` is currently UNSERVICEABLE for `(symbol, capability)` — the same
   * question the AUTO router's own serviceability gate asks, expressed once so the seed's
   * adoption sync cannot disagree with it.
   *
   * A provider is unserviceable when it carries a genuine capability-scoped health fault, or
   * when a request for this (symbol, capability) has failed and not yet been cleared by real
   * delivery. `NOT_ELIGIBLE_THIS_SESSION` is a non-fault (D18) and is therefore serviceable.
   */
  private providerUnserviceableFor(
    symbol: string,
    provider: MarketDataProvider,
    capability: MarketDataCapability
  ): boolean {
    if (this.providerHealthFaultFor(provider, capability)) return true;
    const requestError = this.providerCapabilityErrors
      .get(provider)
      ?.get(this.normalize(symbol))?.[capability];
    return Boolean(requestError);
  }

  /**
   * Per-ROW feed admission for a normalized live payload.
   *
   * The row's own `feed` stamp is authoritative when present; otherwise the originating
   * provider's declared feed is used. A missing stamp on a provider that declares no feed
   * resolves to CONSOLIDATED, which keeps every pre-existing provider (and every test fake)
   * working unchanged while still blocking a stamped single-exchange row outright.
   */
  private admitCanonical(
    rowFeed: MarketDataFeed | undefined,
    capability: MarketDataCapability,
    origin?: MarketDataProvider,
    timeframe?: Timeframe
  ): boolean {
    const feed = rowFeed ?? (origin ? providerFeed(origin) : 'CONSOLIDATED');
    return feedEligibility(feed, capability, timeframe) === 'PRIMARY';
  }

  /**
   * Counts a rejected non-canonical row and logs the FIRST rejection per (symbol,
   * capability) only, so a fast single-exchange tape cannot flood the runtime log while
   * the rejection still remains visible and auditable.
   */
  private rejectFeedRow(
    symbol: string,
    capability: MarketDataCapability,
    source: string,
    feed: MarketDataFeed | undefined,
    timeframe?: Timeframe
  ): void {
    const key = `${symbol}|${capability}`;
    const n = (this.rejectedFeedRows.get(key) ?? 0) + 1;
    this.rejectedFeedRows.set(key, n);
    if (n === 1) {
      rtLog(
        'boundary-feed.rejected',
        `${symbol} ${capability}${timeframe ? ` ${timeframe}` : ''} rejected source=${source} ` +
          `feed=${feed ?? 'unstamped'} (not full-market eligible; monitoring-only). ` +
          `Further rejections counted, not logged.`
      );
    }
  }

  /** Rows refused entry to canonical buffers, keyed `symbol|capability`. */
  getRejectedFeedRows(): ReadonlyMap<string, number> {
    return this.rejectedFeedRows;
  }

  /**
   * Counts one wrong-origin drop (bounded; first per key logged). A row from a provider
   * that is not the routed supplier for (symbol, capability) is never written anywhere —
   * not even monitoring — so without this counter it would vanish without a trace while
   * the capability reads STALE.
   */
  private dropWrongOrigin(symbol: string, capability: MarketDataCapability, source: string): void {
    const key = `${symbol}|${capability}`;
    const n = (this.wrongOriginDrops.get(key) ?? 0) + 1;
    this.wrongOriginDrops.set(key, n);
    if (n === 1) {
      rtLog(
        'boundary-live.wrong_origin',
        `${symbol} ${capability} dropped source=${source} (not the routed supplier; no canonical write). ` +
          `Further drops counted, not logged.`
      );
    }
  }

  /** Wrong-origin drops, keyed `symbol|capability`. See `dropWrongOrigin`. */
  getWrongOriginDrops(): ReadonlyMap<string, number> {
    return this.wrongOriginDrops;
  }

  /**
   * Buffers a non-canonical (single-exchange) print on the MONITORING surface only.
   * It never touches the primary Time & Sales buffer, the forming minute, or any chart
   * series. This is the data interface the future strategy engine can read for preliminary
   * evaluation; the trading rules themselves live in that engine, not here.
   */
  private recordMonitoringPrint(symbol: string, trade: MarketDataTrade): void {
    const list = [...(this.monitoringPrintsBySymbol.get(symbol) ?? []), trade];
    list.sort((a, b) => a.timestamp - b.timestamp);
    this.monitoringPrintsBySymbol.set(symbol, list.slice(-TRADE_PRINT_CAP));
  }

  /**
   * MONITORING-GRADE prints for `symbol`: real, clearly-labelled rows from feeds that are
   * NOT primary-eligible for the canonical tape (today: Alpaca IEX).
   *
   * Deliberately a SEPARATE accessor from `getTradePrints()` so a monitoring consumer can
   * never accidentally read a single-exchange print as a full-market execution signal.
   * Every returned row carries `feed`, so the source class travels with the data.
   */
  getMonitoringPrints(symbol: string): MarketDataTrade[] {
    const sym = this.normalize(symbol);
    return [...(this.monitoringPrintsBySymbol.get(sym) ?? [])];
  }

  /**
   * Whether `symbol` currently has ANY monitoring-grade prints, so a monitoring surface can
   * honestly render NO DATA rather than an empty-looking healthy panel.
   */
  hasMonitoringPrints(symbol: string): boolean {
    return (this.monitoringPrintsBySymbol.get(this.normalize(symbol))?.length ?? 0) > 0;
  }

  /**
   * Honest disclosure of every provider's FEED class and exactly what each feed may be used
   * for. `historicalBarsDaily` and `historicalBarsIntraday` are reported separately because
   * they are the one place a single-exchange feed retains canonical eligibility.
   */
  getFeedEligibilityMatrix(): Array<{
    provider: string;
    feed: MarketDataFeed;
    connected: boolean;
    quotes: boolean;
    streamingBars: boolean;
    trades: boolean;
    depth: boolean;
    historicalBarsDaily: boolean;
    historicalBarsIntraday: boolean;
  }> {
    return this.router.getProviders().map((provider) => ({
      provider: provider.name,
      feed: providerFeed(provider),
      connected: provider.getStatus().connected,
      quotes: this.isPrimaryFeedEligible(provider, 'quotes'),
      streamingBars: this.isPrimaryFeedEligible(provider, 'streamingBars'),
      trades: this.isPrimaryFeedEligible(provider, 'trades'),
      depth: this.isPrimaryFeedEligible(provider, 'depth'),
      historicalBarsDaily: this.isPrimaryFeedEligible(provider, 'historicalBars', 'D'),
      historicalBarsIntraday: this.isPrimaryFeedEligible(provider, 'historicalBars', '1m'),
    }));
  }

  /**
   * AUTO path: the AutoDataRouter's deterministic, hysteresis-guarded selection. It owns
   * ONE current provider per capability, fails over only when the owner is unserviceable,
   * and recovers to the failed-away "home" after a healthy dwell window â€” so two healthy
   * providers with slightly different freshness NEVER flap.
   */
  private autoRoute(
    capability: MarketDataCapability,
    symbol: string,
    timeframe?: Timeframe
  ): MarketDataProvider | null {
    const candidates = this.autoCandidates(capability, timeframe);
    if (candidates.length === 0) return null;
    return this.autoRouter.resolve(
      capability,
      candidates,
      (provider) => this.autoEvidence(capability, symbol, provider),
      this.sessionLive()
    );
  }

  /**
   * Connected + capability-declaring + FEED-ELIGIBLE providers (the only honest AUTO
   * candidates). A single-exchange feed is filtered out of every canonical slot here, so
   * it can never win routing for intraday/quote/trade/depth data â€” while remaining
   * connected and readable through the monitoring surface.
   */
  private autoCandidates(
    capability: MarketDataCapability,
    timeframe?: Timeframe
  ): MarketDataProvider[] {
    return this.router
      .getProviders()
      .filter(
        (p) =>
          p.getStatus().connected &&
          p.getCapabilities()[capability] === true &&
          this.isPrimaryFeedEligible(p, capability, timeframe)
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
      // D21: the provider's OWN current health, made available to the router's serviceability
      // gate so past delivery evidence can never outvote a current hard fault.
      //
      // Capability-SCOPED: a fault explicitly scoped to a DIFFERENT capability (for example a
      // streaming-bars-only failure) must not make this provider unserviceable for
      // `historicalBars`. `providerHealthFault` already collapses
      // `NOT_ELIGIBLE_THIS_SESSION` to non-fault (D18), so a session decline cannot fail over.
      healthFault: this.providerHealthFaultFor(provider, capability),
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
    symbol: string,
    timeframe?: Timeframe
  ): MarketDataProvider[] {
    const candidates = this.autoCandidates(capability, timeframe);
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

  /**
   * Aligns AUTO live bars with the single-source history winner immediately after FAST
   * paint. This is deliberately narrower than `reapplyCapability`: the seed has already
   * source-replaced the series, so bumping its generation or launching another REST seed
   * here would invalidate the in-flight day/deep phases. Ownership still changes before
   * `watchSymbol` resolves, preventing a genuine bar from the winner being rejected in the
   * gap before async deep enrichment settles.
   */
  private alignStreamingBarsOwner(symbol: string, historyProvider: MarketDataProvider): void {
    if (this.routing.getOverride('streamingBars') !== AUTO_OVERRIDE) return;
    const sym = this.normalize(symbol);
    const caps = this.subscriptions.get(sym);
    if (!caps) return;
    const current = caps.get('streamingBars') ?? null;
    const next = historyProvider.getCapabilities().streamingBars ? historyProvider : null;
    if (current === next) return;

    caps.set('streamingBars', next);
    const timestamps = this.lastDataAtBySymbol.get(sym);
    timestamps?.delete('streamingBars');
    if (timestamps?.size === 0) this.lastDataAtBySymbol.delete(sym);
    if (current) this.releaseLiveCapability(current, 'streamingBars', sym);
    if (next) {
      this.bindProvider(next);
      this.applyLiveCapability(next, 'streamingBars', sym);
    }
    this.emitSupply();
    this.emitHealthChange();
  }

  /** Re-routes the REST backfill and re-seeds daily/1m context ONLY when the supplier changed. */
  async reapplyHistorical(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const sym of Array.from(this.watchedSymbols)) {
      const caps = this.subscriptions.get(sym);
      if (!caps) continue;
      const current = caps.get('historicalBars') ?? null;
      const next = this.resolveCapabilityProvider('historicalBars', sym);
      if (next === current) {
        // No ownership change, but a canonical series older than its OWN staleness window has
        // to be re-validated by a real request - that is how a request failure or an empty
        // backfill is ever DISCOVERED. Without this the seed cache keeps serving the last good
        // series and a dead incumbent looks healthy forever. The threshold is the existing
        // `STALE_AFTER_MS.historicalBars`, not a new timer.
        if (current !== null && this.historicalOwnershipStale(sym)) {
          // WORK-AWARE SUPPRESSION. The recheck runs every AUTO_RECHECK_MS (5s). Deleting
          // `seedTasks` and re-seeding unconditionally meant a 5s timer could keep issuing
          // fresh work faster than a 20s+ provider walk could complete, so the same
          // (symbol, capability) was re-requested while an equivalent request was still in
          // flight. That multiplies provider load and produces no new information - the
          // in-flight seed is already going to answer exactly this question.
          //
          // Re-validation is only SKIPPED, never disabled: the deferral expires the moment
          // the in-flight seed settles or this grace window elapses, so a genuinely wedged
          // seed can never suppress discovery forever. Failover is unaffected - this branch
          // is only reached when the owner has NOT changed; every ownership-change path below
          // still deletes the task and re-seeds immediately.
          const inFlight = this.seedTasks.get(sym);
          if (
            inFlight &&
            inFlight.gen === (this.dataGenBySymbol.get(sym) ?? 0) &&
            !this.revalidationDeferred.has(sym) &&
            Date.now() < (this.revalidationDeferredUntil.get(sym) ?? 0)
          ) {
            rtLog(
              'boundary-7.historical_ownership',
              `${sym} REVALIDATE-DEFERRED ${current.name} reason=equivalent-seed-in-flight`
            );
            continue;
          }
          this.seedTasks.delete(sym);
          this.intradaySeedCache.delete(sym);
          this.revalidationDeferred.add(sym);
          this.revalidationDeferredUntil.set(sym, Date.now() + REVALIDATION_DEFER_MS);
          rtLog(
            'boundary-7.historical_ownership',
            `${sym} REVALIDATE ${current.name} reason=series-stale (re-probe, no ownership change)`
          );
          tasks.push(this.seedSymbol(sym));
        }
        continue;
      }
      // A MANUAL PIN IS ABSOLUTE and bypasses the ownership gate entirely: the user named
      // this provider, so it takes ownership at once (or resolves to null and the capability
      // honestly reports UNAVAILABLE). Only AUTO re-evaluation is protected from flipping a
      // healthy canonical owner.
      const histOverride = this.routing.getOverride('historicalBars');
      const pinned = Boolean(histOverride && histOverride !== AUTO_OVERRIDE);
      const verdict = pinned
        ? { yield: true, reason: 'manual-pin' }
        : this.shouldYieldHistoricalOwnership(sym, current, next);
      if (!verdict.yield) {
        // REJECTED: the incumbent still serves a healthy canonical series, so ordinary AUTO
        // reevaluation must not replace it. No write, no re-seed, no chart disturbance.
        rtLog(
          'boundary-7.historical_ownership',
          `${sym} REJECT switch ${current?.name ?? 'NONE'} -> ${next?.name ?? 'NONE'} reason=${verdict.reason} ${this.describeHistoricalOwnership(sym, current, next)}`
        );
        // Realign the router's own owner slot with the canonical one so the next recheck
        // does not re-derive the same losing proposal from stale router state.
        this.autoRouter.adoptOwner('historicalBars', current);
        continue;
      }
      const decision = this.classifyHistoricalTransition(sym, current, next);
      caps.set('historicalBars', next);
      this.autoRouter.adoptOwner('historicalBars', next);
      // Clear any in-flight seed task so the new seed starts fresh with the
      // NEW supplier. Without this, seedSymbol would coalesce with the old
      // in-flight seed (same generation) and the coverage would reflect the
      // OLD supplier, not the new pin.
      this.seedTasks.delete(sym);
      rtLog(
        'boundary-7.historical_reroute',
        `${sym} ACCEPT switch ${current?.name ?? 'NONE'} -> ${next?.name ?? 'NONE'} reason=${verdict.reason} (re-seed) ${decision}`
      );
      tasks.push(this.seedSymbol(sym));
    }
    await Promise.all(tasks);
  }

  /**
   * The ownership gate: does a healthy canonical historical owner have to yield?
   *
   * A switch is legitimate IMMEDIATELY when the incumbent has genuinely failed to serve:
   * disconnected, capability lost, feed no longer eligible, reporting an error, a live
   * request failure, or a recent EMPTY backfill. Those are exactly the states
   * `AutoDataRouter` already treats as unserviceable, so failover is never blocked.
   *
   * Otherwise the incumbent is HEALTHY, and a healthy-to-healthy switch must not happen on a
   * score or latency wobble. It requires a challenger that has already been PROVEN for this
   * symbol: real measured historical coverage, or a demonstrably better coverage score that
   * the incumbent cannot match. A mere router preference — a rival connected a moment
   * sooner, one scoring a little higher on a freshness bonus — is rejected.
   *
   * A manual pin bypasses this entirely (`reapplyHistorical` is only the AUTO path), so a pin
   * still switches at once.
   */
  private shouldYieldHistoricalOwnership(
    symbol: string,
    current: MarketDataProvider | null,
    next: MarketDataProvider | null
  ): { yield: boolean; reason: string } {
    if (current === null) return { yield: true, reason: 'no-incumbent' };
    if (next === null) return { yield: false, reason: 'no-eligible-challenger' };

    // FAULT-BASED YIELD. Each of these is the incumbent demonstrably failing to serve.
    const status = current.getStatus();
    if (!status.connected) return { yield: true, reason: 'incumbent-disconnected' };
    if (current.getCapabilities().historicalBars !== true) {
      return { yield: true, reason: 'incumbent-lost-capability' };
    }
    if (!this.isPrimaryFeedEligible(current, 'historicalBars')) {
      return { yield: true, reason: 'incumbent-feed-ineligible' };
    }
    // D18 FIX. Classification, not the mere PRESENCE of an error message, decides whether
    // the incumbent is failing. A capability that is simply unavailable in the current
    // market session ("Failed to retrieve US stock overnight session status.") is a
    // NOT_ELIGIBLE_THIS_SESSION condition: the provider is up, historical bars are healthy,
    // and an overnight LADDER subscription being declined says nothing about the 1m REST
    // path. Treating it as `incumbent-reports-error` surrendered canonical ownership and
    // silently stopped current-day bars. A genuine fault still yields, so failover is
    // unchanged.
    const health = providerHealthFault(status);
    if (health.isFault) {
      return { yield: true, reason: `incumbent-${health.state.toLowerCase().replace(/_/g, '-')}` };
    }
    const sym = this.normalize(symbol);
    const requestError = this.providerCapabilityErrors.get(current)?.get(sym)?.historicalBars;
    if (requestError) return { yield: true, reason: 'incumbent-request-error' };
    const emptyAt = this.historicalEmptyAt.get(current);
    if (emptyAt !== undefined && Date.now() - emptyAt <= STALE_HISTORICAL_MS) {
      return { yield: true, reason: 'incumbent-empty-backfill' };
    }
    // The incumbent must actually be the canonical source that a healthy chart is drawn from.
    if (this.intradayHistoryProviderBySymbol.get(sym) !== current) {
      return { yield: true, reason: 'incumbent-not-canonical-source' };
    }
    // A STALE canonical series is not a healthy one. Its own staleness window is the real,
    // evidence-derived threshold (the same `STALE_AFTER_MS[historicalBars]` the whole model
    // uses), not an invented timer: past it the incumbent must be re-validated by a real
    // request, and that request is what discovers a request failure or an empty delivery.
    if (this.historicalOwnershipStale(sym)) {
      return { yield: true, reason: 'incumbent-series-stale' };
    }

    // The incumbent is healthy AND canonical. A switch now requires PROOF that the challenger
    // is better for THIS symbol, not a better abstract score.
    const scores = this.historicalCoverageScores.get(sym);
    const currentScore = scores?.get(current.name);
    const nextScore = scores?.get(next.name);
    if (nextScore !== undefined) {
      // A measured, strictly better coverage score is real evidence.
      if (currentScore === undefined || nextScore > currentScore + COVERAGE_TIE_MARGIN) {
        return { yield: true, reason: `challenger-coverage-proven(${nextScore.toFixed(2)}>${(currentScore ?? -1).toFixed(2)})` };
      }
      return { yield: false, reason: `challenger-coverage-not-better(${nextScore.toFixed(2)}<=${currentScore.toFixed(2)})` };
    }
    // No measured evidence for the challenger at all: it is merely PREFERRED. Reject.
    return { yield: false, reason: 'challenger-unproven-router-preference-only' };
  }

  /**
 * Whether `symbol`'s canonical historical series has aged past the capability's OWN staleness
 * window (`STALE_AFTER_MS.historicalBars`, the same threshold the rest of the routing model
 * already uses). Measured from when ownership was adopted, so it is real dwell time rather
 * than an invented timer.
 */
  private historicalOwnershipStale(symbol: string): boolean {
    const window = STALE_AFTER_MS.historicalBars ?? null;
    if (window === null) return false;
    const ownedSince = this.historicalOwnedSinceBySymbol.get(this.normalize(symbol));
    if (ownedSince === undefined) return false;
    return Date.now() - ownedSince > window;
  }

  /** Compact evidence string for an ownership decision (diagnostics). */
  private describeHistoricalOwnership(
    symbol: string,
    current: MarketDataProvider | null,
    next: MarketDataProvider | null
  ): string {
    const sym = this.normalize(symbol);
    const scores = this.historicalCoverageScores.get(sym);
    const cov = (p: MarketDataProvider | null): string =>
      p === null
        ? 'NONE'
        : `${p.name}(cov=${(scores?.get(p.name) ?? -1).toFixed(2)},` +
          `fetchMs=${this.historicalFetchDurationsBySymbol.get(sym)?.get(p.name) ?? -1},` +
          `reqStatus=${p.getHistoricalRequestStatus?.(sym, '1m')?.status ?? 'unknown'},` +
          `connected=${p.getStatus().connected})`;
    const ownedSince = this.historicalOwnedSinceBySymbol.get(sym);
    return (
      `current=${cov(current)} next=${cov(next)} ` +
      `canonical=${this.intradayHistorySourceBySymbol.get(sym) ?? 'NONE'} ` +
      `ownedMs=${ownedSince === undefined ? -1 : Date.now() - ownedSince}`
    );
  }

  /**
   * DIAGNOSTIC ONLY. Emits the complete evidence for one attempted historical ownership
   * transition, so a flip can be explained from a trace instead of inferred from source.
   * This records; it does not decide anything. `reapplyHistorical` remains the authority
   * for whether the change is applied.
   */
  private classifyHistoricalTransition(
    sym: string,
    current: MarketDataProvider | null,
    next: MarketDataProvider | null
  ): string {
    const describe = (p: MarketDataProvider | null): string => {
      if (!p) return 'provider=NONE';
      const status = p.getStatus();
      const ev = this.autoEvidence('historicalBars', sym, p);
      const ownedSince = this.historicalOwnedSinceBySymbol.get(this.normalize(sym));
      const ownMs =
        p === this.intradayHistoryProviderBySymbol.get(this.normalize(sym))
          ? ownedSince === undefined
            ? -1
            : Date.now() - ownedSince
          : -1;
      const reqStatus = p.getHistoricalRequestStatus?.(sym, '1m');
      return [
        `name=${p.name}`,
        `connected=${status.connected}`,
        `err=${status.errorMessage ?? 'none'}`,
        `healthFault=${this.providerHealthFaultFor(p, 'historicalBars')}`,
        `feedEligible=${this.isPrimaryFeedEligible(p, 'historicalBars')}`,
        `symAge=${ev.symbolDataAgeMs ?? -1}`,
        `provAge=${ev.providerDataAgeMs ?? -1}`,
        `emptyAgo=${ev.historicalEmptyMs === null || ev.historicalEmptyMs === undefined ? -1 : Date.now() - ev.historicalEmptyMs}`,
        `reqErr=${ev.requestError ?? 'none'}`,
        `covScore=${(this.historicalCoverageScores.get(this.normalize(sym))?.get(p.name) ?? -1).toFixed(2)}`,
        `fetchMs=${this.historicalFetchDurationsBySymbol.get(this.normalize(sym))?.get(p.name) ?? -1}`,
        `reqStatus=${reqStatus?.status ?? 'unknown'}`,
        `canonicalSource=${this.intradayHistorySourceBySymbol.get(this.normalize(sym)) ?? 'NONE'}`,
        `ownedMs=${ownMs}`
      ].join(' ');
    };
    const score = (p: MarketDataProvider | null): string => {
      if (!p) return 'score=NONE';
      return `score(${p.name})=${scoreAutoProvider(p, 'historicalBars', this.autoEvidence('historicalBars', sym, p))}`;
    };
    return `ATTEMPT [current: ${describe(current)}] [next: ${describe(next)}] ${score(current)} ${score(next)}`;
  }

  /** Re-routes the REST backfill and re-seeds daily/1m context ONLY when the supplier changed.
   *  This is the SYNCHRONOUS version that does NOT bump the generation. It is used
   *  by setBarsOverride to ensure the seed completes with the correct supplier
   *  before any other generation-bumping operations occur. */
  reapplyHistoricalSync(): void {
    for (const sym of Array.from(this.watchedSymbols)) {
      const caps = this.subscriptions.get(sym);
      if (!caps) continue;
      const current = caps.get('historicalBars') ?? null;
      const next = this.resolveCapabilityProvider('historicalBars', sym);
      if (next === current) continue;
      caps.set('historicalBars', next);
      this.seedTasks.delete(sym);
      void this.seedSymbol(sym);
    }
  }

  /**
   * Periodic AUTO health pass (non-React, below the UI). Drives the AutoDataRouter with
   * fresh evidence so an owner that went QUIET (stale/errored â€” no events fire on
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
    // Await the historical re-seed BEFORE any generation-bumping reapply calls.
    // reapplyCapability increments dataGenBySymbol via invalidateSupplierData,
    // which would invalidate an in-flight seed before it reaches the
    // coverage-storage line. Awaiting reapplyHistorical here guarantees the
    // coverage reflects the NEW pin supplier.
    await this.reapplyHistorical();
    this.reapplyCapability('streamingBars');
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
    return {
      providers: this.router.getProviders().map((p) => this.providerHealth(p)),
      effective: Object.fromEntries(
        Array.from(this.subscriptions.entries()).flatMap(([, caps]) =>
          Array.from(caps.entries()).map(([cap, supplier]) => [
            cap,
            supplier?.name ?? null,
          ])
        )
      ),
      overrides: Object.fromEntries(
        Object.entries(this.routing.getOverrides()).map(([cap, val]) => [
          cap,
          val ?? 'AUTO',
        ])
      ),
      recovering: this.router
        .getProviders()
        .filter((p) => p.isRecovering?.())
        .map((p) => p.name),
      recoveringAll: this.recoveringAll,
      networkOffline: this.networkOffline,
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
    const recovering = provider.isRecovering?.() ?? false;
    // A session decline must never read as a connection ERROR: the provider is up and
    // serving. Only a genuine fault maps to ERROR here.
    const health = providerHealthFault(status);
    let connection: ProviderConnectionState;
    if (recovering) {
      connection = 'RECONNECTING';
    } else if (status.connected) {
      connection = this.anyRoutedCapabilityStale(provider) ? 'STALE' : 'CONNECTED';
    } else {
      connection = health.isFault ? 'ERROR' : 'OFFLINE';
    }
    return {
      provider: provider.name,
      connection,
      dataQuality:
        status.dataQuality === 'DISCONNECTED' || status.dataQuality === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : status.dataQuality,
      errorMessage: health.isFault ? status.errorMessage : undefined,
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
    // D18: a session-scoped decline is surfaced as its OWN state, never as ERROR. It is
    // honest ("this capability is not served right now") without implying the provider is
    // broken, which keeps the Data Sources surface consistent with the routing and
    // ownership gates.
    const health = providerHealthFault(status);
    const sessionScoped =
      !health.isFault &&
      health.state === 'NOT_ELIGIBLE_THIS_SESSION' &&
      (status.healthScope === undefined || status.healthScope === capability);
    let state: ProviderCapabilityState;
    if (!status.connected) {
      state = status.errorMessage ? 'ERROR' : 'UNAVAILABLE';
    } else if (!declared) {
      state = 'UNAVAILABLE';
    } else if (sessionScoped) {
      state = 'NOT ELIGIBLE THIS SESSION';
    } else if (health.isFault) {
      state = 'ERROR';
    } else if (this.hasCapabilityRequestError(provider, capability)) {
      state = 'ERROR';
    } else if (age === null) {
      // Connected + declared, but this provider has never delivered for this capability
      // since routing â€” LIVE demands real data, so this is NOT VERIFIED (honest).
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

  /** True when ANY (symbol, capability) request-error evidence exists for this capability. */
  private hasCapabilityRequestError(
    provider: MarketDataProvider,
    capability: MarketDataCapability
  ): boolean {
    const bySymbol = this.providerCapabilityErrors.get(provider);
    if (!bySymbol) return false;
    for (const caps of bySymbol.values()) {
      if (caps[capability] !== undefined) return true;
    }
    return false;
  }

  /** True when ANY watched (symbol, live capability) routed to `provider` is stale. */
  private providerRoutedCapabilityStale(provider: MarketDataProvider, now: number): boolean {
    for (const [sym, caps] of this.subscriptions) {
      if (!this.watchedSymbols.has(sym)) continue;
      for (const capability of LIVE_CAPABILITIES) {
        if (caps.get(capability) !== provider) continue;
        const staleAfter = STALE_AFTER_MS[capability];
        if (staleAfter === undefined) continue;
        const last = this.lastDataAtBySymbol.get(sym)?.get(capability);
        if (last === undefined) continue;
        if (now - last > staleAfter) return true;
      }
    }
    return false;
  }

  /**
   * Transport recovery is much stronger than marking one capability STALE: it aborts and
   * rebuilds the provider socket. Only do that when every routed capability that has ever
   * delivered data is stale. A quiet trade tape must not tear down an Alpaca connection
   * whose quotes and minute bars are still flowing.
   */
  private providerAllRoutedCapabilitiesStale(provider: MarketDataProvider, now: number): boolean {
    let sawDeliveredCapability = false;
    for (const [sym, caps] of this.subscriptions) {
      if (!this.watchedSymbols.has(sym)) continue;
      for (const capability of LIVE_CAPABILITIES) {
        if (caps.get(capability) !== provider) continue;
        const staleAfter = STALE_AFTER_MS[capability];
        if (staleAfter === undefined) continue;
        const last = this.lastDataAtBySymbol.get(sym)?.get(capability);
        if (last === undefined) continue;
        sawDeliveredCapability = true;
        if (now - last <= staleAfter) return false;
      }
    }
    return sawDeliveredCapability;
  }

  /** Staleness probe for the health surface â€” connected NEVER reads STALE when no
   *  session means data is not expected to flow. */
  private anyRoutedCapabilityStale(provider: MarketDataProvider): boolean {
    if (!this.sessionLive().live) return false;
    return this.providerRoutedCapabilityStale(provider, Date.now());
  }

  /**
   * M7 stale-session recovery (runs on the AUTO recheck beat): a provider that is
   * CONNECTED but has gone STALE on every watched live capability it owns is recovered
   * automatically â€” but ONLY while a session is live (data is EXPECTED to flow) and at
   * most once per provider per cooldown window.
   */
  private recheckProviderRecovery(): void {
    if (this.watchedSymbols.size === 0) return;
    if (!this.sessionLive().live) return;
    const now = Date.now();
    for (const provider of this.router.getProviders()) {
      if (this.recoveryByProvider.has(provider)) continue;
      if (typeof provider.recoverConnection !== 'function') continue;
      if (!provider.getStatus().connected) continue;
      const lastAuto = this.lastAutoRecoveryAt.get(provider) ?? 0;
      if (now - lastAuto < AUTO_RECOVERY_COOLDOWN_MS) continue;
      if (!this.providerAllRoutedCapabilitiesStale(provider, now)) continue;
      this.lastAutoRecoveryAt.set(provider, now);
      rtLog(
        'boundary-live.stale_recovery',
        `${provider.name} connected but stale on a live capability â€” recovering`
      );
      void this.safeRecoverProvider(provider);
    }
  }

  private invalidateSupplierData(
    symbol: string,
    capability: MarketDataCapability
  ): void {
    // LAST-KNOWN-GOOD semantics (runtime stability): a capability re-route, reconnect,
    // reseed, deep backfill, retry, health change or AUTO reconsideration must NEVER
    // blank a chart that already shows valid bars. The DISPLAYED series (1m bars), the
    // daily series and the provider/source/coverage metadata ARE the last-known-good the
    // UI must keep showing (surfaced honestly as STALE/RECONNECTING via supply state)
    // while fresh data is fetched.
    //
    // PROVIDER-AWARE: When the supplier changes to a DIFFERENT provider (manual switch),
    // old-provider bars must NOT be retained as last-known-good for the new provider.
    // The monotonic gate in doSeedSymbol/backfillIntradayHistory handles adoption.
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
      case 'streamingBars':
        // Keep barsBySymbol['1m'] for same-provider reconnect; provider-aware clearing
        // happens via the monotonic gate when a different provider's data arrives.
        break;
      case 'depth':
        this.depthBySymbol.delete(symbol);
        break;
      case 'historicalBars':
        // Keep the 1m series, daily series and provider/source/coverage metadata; drop
        // only the request-coalescing seed cache so the reseed re-probes candidates.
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
    // Same authority rule as the seed: a refresh may only RETAIN the stored series while it
    // belongs to the manual pin's provider. The merge below is last-known-good by design, so
    // without this an empty/failed pinned fetch would re-merge the previous provider's bars
    // straight back into the buffer.
    this.enforceManualPinBarAuthority(symbol, 'refresh');
    try {
      // A request failure is recorded + surfed by getHistoricalBars/fetchHistoricalBars;
      // here we simply leave the buffer untouched (no fake empty merge).
      const bars = await this.getHistoricalBars(symbol, '1m', HISTORICAL_1M_MAX_BARS).catch(
        () => [] as CandleBar[]
      );
      // An older route's late response must never overwrite the newer route's series.
      if (!this.isCurrentGeneration(symbol, gen) || !this.watchedSymbols.has(symbol)) return;
      const existing = this.barsBySymbol.get(symbol) ?? {};
      const selectedSource = this.intradayHistorySourceBySymbol.get(symbol);
      const sourceBars = selectedSource
        ? bars.filter((bar) => bar.source === selectedSource)
        : bars;
      const refreshMerged = mergeCandleSeries(sourceBars, existing['1m'] ?? []);
      existing['1m'] = refreshMerged;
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
    // cascade never applies â€” an empty result is reported as empty (never substituted).
    const override = this.routing.getOverride('historicalBars');
    if (override && override !== AUTO_OVERRIDE) {
      const supplier = this.resolveCapabilityProvider('historicalBars', sym, timeframe);
      rtLog(
        'boundary-3/3.historical_dispatch',
        `${sym} ${timeframe} limit=${limit ?? 'none'} -> MANUAL ${supplier?.name ?? 'NONE'}`
      );
      if (!supplier) return [];
      return this.fetchHistoricalBars(supplier, sym, timeframe, limit, undefined, undefined, 'fast');
    }
    // AUTO cascade: the AutoRouter-decided owner goes FIRST, then every remaining
    // eligible supplier in evidence order; the FIRST that actually delivers usable bars
    // wins (demoted suppliers self-heal via evidence age). A REQUEST failure is recorded
    // as a capability error (which demotes the supplier for the next resolve) but other
    // candidates are still tried; a genuine EMPTY delivery is empty-evidence. If every
    // candidate errored, rethrow so callers keep the channel ERROR instead of seeing "[]".
    const owner = this.autoRoute('historicalBars', sym, timeframe);
    const cascade = [
      ...(owner ? [owner] : []),
      ...this.autoCandidateOrder('historicalBars', sym, timeframe).filter((p) => p !== owner),
    ];
    let lastError: unknown = null;
    for (const supplier of cascade) {
      try {
        const bars = await this.fetchHistoricalBars(supplier, sym, timeframe, limit, undefined, undefined, 'fast');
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
   * MANUAL historical backfill retry for `symbol`/`timeframe` (Ctrl+B).
   *
   * SINGLE FLIGHT: while an attempt for the SAME symbol+timeframe is running no second
   * request is ever launched — the caller simply attaches to the attempt already in flight
   * and receives its eventual outcome (`coalesced: true`). Repeated Ctrl+B presses therefore
   * can never stampede the provider, and every caller still sees a real terminal status.
   *
   * The promise resolves with the FINAL status (`completed` / `empty` / `failed`), never with
   * an intermediate one: "immediate" feedback is the caller's own `requested`/`loading` state
   * plus `isBackfillInFlight`, which answers synchronously.
   *
   * ROUTING IS UNCHANGED: the fetch goes through `getHistoricalBars`, so a pinned manual
   * override, the AUTO cascade, entitlements, provider pacing and the historical-request
   * timeout all apply exactly as they do for the automatic seed. Nothing is invented — a
   * genuine empty answer reports `empty`, a request failure reports `failed` with the
   * provider's own message.
   *
   * The buffered series is only ever UNION-merged by timestamp (existing candles are kept,
   * the same timestamp is written at most once) and the chart is repainted through the
   * normal `onSupplyChange` path, so zoom, scroll, indicators, key levels, pane sizes and
   * paper positions are untouched.
   */
  async requestHistoricalBackfill(symbol: string, timeframe: Timeframe = '1m'): Promise<BackfillResult> {
    const sym = this.normalize(symbol);
    if (!sym) {
      return { status: 'failed', symbol: '', timeframe, error: 'No symbol selected.' };
    }
    const key = `${sym}\u0000${timeframe}`;
    const running = this.backfillInFlight.get(key);
    if (running) {
      const settled = await running;
      return { ...settled, coalesced: true };
    }
    const attempt = (async (): Promise<BackfillResult> => {
      try {
        const limit = BAR_SERIES_CAP[timeframe] ?? HISTORICAL_1M_MAX_BARS;
        const bars = await this.getHistoricalBars(sym, timeframe, limit);
        const merged = this.mergeManualBackfill(sym, timeframe, bars);
        this.emitSupply();
        if (bars.length === 0) {
          return { status: 'empty', symbol: sym, timeframe, bars: 0, merged };
        }
        return { status: 'completed', symbol: sym, timeframe, bars: bars.length, merged };
      } catch (err) {
        return { status: 'failed', symbol: sym, timeframe, error: this.errorMessage(err) };
      } finally {
        this.backfillInFlight.delete(key);
      }
    })();
    this.backfillInFlight.set(key, attempt);
    return attempt;
  }

  /**
   * True while a manual backfill for `symbol`/`timeframe` is still running. Lets the shortcut
   * answer a repeat press with its CURRENT status synchronously, before any await.
   */
  isBackfillInFlight(symbol: string, timeframe: Timeframe = '1m'): boolean {
    return this.backfillInFlight.has(`${this.normalize(symbol)}\u0000${timeframe}`);
  }

  /**
   * Union-merges a manual backfill into the buffered series for `sym`.
   *
   * Keyed by timestamp: a candle already held is never duplicated and never removed — on a
   * collision the EXISTING bar wins, so a retry can add older history but can never rewrite
   * a candle the chart is already drawing. The result is capped exactly like every other
   * write into this series, and the array the chart currently holds is replaced wholesale
   * (never mutated in place) so a concurrent reader can never observe a half-merged series.
   *
   * For `1m` the established single-source merge is reused (`mergeBoundedMinuteBars`), so a
   * manual retry can never blend two providers into one minute series; every other
   * timeframe takes the plain timestamp union.
   */
  private mergeManualBackfill(symbol: string, timeframe: Timeframe, bars: readonly CandleBar[]): number {
    const sym = this.normalize(symbol);
    const series = this.barsBySymbol.get(sym) ?? {};
    const before = series[timeframe] ?? [];
    if (bars.length === 0) return before.length;
    const cap = BAR_SERIES_CAP[timeframe] ?? HISTORICAL_1M_MAX_BARS;
    if (timeframe === '1m') {
      // Prefer the source the fetched bars actually declare, else the source already
      // owning this series, else NO source filter — which keeps every existing bar (an
      // untagged fetched batch must never wipe a tagged, perfectly good stored series).
      const source =
        bars.find((bar) => bar.source)?.source ??
        this.intradayHistorySourceBySymbol.get(sym) ??
        before.find((bar) => bar.source)?.source;
      // No declared source anywhere: pass the stored bars through UNFILTERED (an untagged
      // fetched batch must never wipe a tagged, perfectly good stored series).
      const kept = source ? barsFromSource(before, source) : [...before];
      // `mergeBoundedMinuteBars(history, live, …)`: history is inserted first and the LIVE
      // entry wins a timestamp collision, so here the EXISTING candle is the one preserved.
      series['1m'] = mergeBoundedMinuteBars(bars, kept, cap, source);
      this.barsBySymbol.set(sym, series);
      this.seriesWriteLog(sym, 'manual_backfill', before.length);
    } else {
      const byTimestamp = new Map<number, CandleBar>();
      // Incoming first, HELD candle second: on a timestamp collision the candle already in
      // the series wins, exactly like the 1m path above. A retry can only ADD history, never
      // silently rewrite a candle the chart is already drawing.
      for (const bar of bars) byTimestamp.set(bar.timestamp, bar);
      for (const bar of before) byTimestamp.set(bar.timestamp, bar);
      series[timeframe] = [...byTimestamp.values()]
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-cap);
      this.barsBySymbol.set(sym, series);
      rtLog(
        'boundary-8.series_write',
        `${sym} reason=manual_backfill timeframe=${timeframe} before=${before.length} ` +
          `after=${series[timeframe]!.length} bars=${bars.length}`
      );
    }
    return (series[timeframe] ?? []).length;
  }

  /**
   * Fetches a backfill from an ALREADY-RESOLVED supplier and records real delivery
   * evidence: a genuine EMPTY result demotes the supplier so the next AUTO resolve
   * prefers a provider that actually returned bars (re-route happens when the seed
   * drains). A REQUEST FAILURE (throw) is recorded as a capability ERROR and
   * rethrown â€” it must never look like honest emptiness (NO DATA).
   */
  private async fetchHistoricalBars(
    supplier: MarketDataProvider,
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string,
    requestClass?: HistoricalRequestClass
  ): Promise<CandleBar[]> {
    let bars: CandleBar[];
    const requestedAtMs = Date.now();
    try {
      // A provider budget may never exceed its caller's. `SEED_REQUEST_TIMEOUT_MS` is the
      // hard bound on the whole seed; a provider that budgets MORE than that outlives the
      // seed and keeps working after nobody is waiting. Capping here makes the caller's
      // bound authoritative even if a provider declares an over-long budget.
      const timeoutMs = Math.min(
        supplier.historicalRequestTimeoutMs ?? SEED_REQUEST_TIMEOUT_MS,
        SEED_REQUEST_TIMEOUT_MS
      );
      bars = await withTimeout(
        supplier.getHistoricalBars(symbol, timeframe, limit, startIso, endIso, requestClass),
        timeoutMs,
        `${supplier.name} ${timeframe} backfill for ${symbol} timed out after ${Math.round(timeoutMs / 1000)}s`
      );
    } catch (err) {
      const msg = this.errorMessage(err);
      rtLog('boundary-3.manager_error', `${symbol} ${timeframe} via ${supplier.name} ERR ${msg}`);
      this.recordProviderError(supplier, symbol, requestCapabilityForTimeframe(timeframe), msg);
      throw err;
    }
    // requestClass is echoed here so a latency investigation can separate the two things
    // that were previously confounded: how long the provider took, and how long this request
    // waited for the provider's shared rate queue.
    rtLog(
      'boundary-3.manager_received',
      `${symbol} ${timeframe} class=${requestClass ?? 'fast'} -> ${bars.length} requestMs=${Date.now() - requestedAtMs}`
    );
    if (timeframe === '1m' && bars.length === 0) {
      this.historicalEmptyAt.set(supplier, Date.now());
    } else if (bars.length > 0) {
      this.clearProviderError(supplier, symbol, requestCapabilityForTimeframe(timeframe));
      if (timeframe === '1m') this.historicalEmptyAt.delete(supplier);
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
    // Day context is DAILY data, so it is resolved with the DAILY feed gate: a
    // single-exchange feed stays eligible here even though it is excluded from intraday.
    const historical = this.resolveCapabilityProvider('historicalBars', sym, 'D');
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

  /** Historical coverage snapshot for `symbol` from the manager's coverage tracking. */
  getHistoricalCoverage(symbol?: string): HistoricalBarCoverage | null {
    const sym = this.normalize(symbol ?? this.selectedSymbol ?? '');
    return this.intradayCoverageBySymbol.get(sym) ?? null;
  }

  /** DAILY series (daily + previous daily from the day snapshot) for `symbol`. */
  getDailyBars(symbol: string): CandleBar[] {
    return [...(this.dailyBySymbol.get(this.normalize(symbol)) ?? [])];
  }

  /** Daily chart series for `symbol` ï¿½ includes the current-day premarket derived candle. */
  getDailyChartSeries(symbol: string, nowMs: number = Date.now()): CandleBar[] {
    const sym = this.normalize(symbol ?? this.selectedSymbol ?? '');
    const history = [...(this.dailyBySymbol.get(sym) ?? [])];
    const derived = deriveCurrentDayDisplayCandle(
      nowMs,
      sessionFor(nowMs, DEFAULT_CURRENT_DAY_SESSION_OPTIONS),
      sym,
      this.getBarSeries(sym, '1m')
    );
    return applyCurrentDayDisplayCandle(history, derived, sessionFor(nowMs, DEFAULT_CURRENT_DAY_SESSION_OPTIONS));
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
  // DEV-ONLY deterministic fixture (native integration; see `devFixture.ts`).
  //
  // Writes ONE symbol's normalized buffers directly: no provider, no routing change, no
  // subscription, no persistence. The ONLY caller is a `import.meta.env.DEV` + `?fixture=1`
  // gated effect in `Terminal`, so production builds can never reach it. Live symbols are
  // untouched — this sets one map key (`sym`) and notifies listeners exactly as a bar/quote
  // arrival would, so the engine path exercised is the real one.
  // ---------------------------------------------------------------------------

  /** Inject deterministic fixture bars + quote for `symbol` (dev-only callers). */
  injectDevFixture(symbol: string, bars: CandleBar[], quote: Level1Quote): void {
    const sym = this.normalize(symbol);
    const sorted = [...bars].sort((a, b) => a.timestamp - b.timestamp);
    this.barsBySymbol.set(sym, { '1m': sorted });
    this.quoteBySymbol.set(sym, quote);
    this.touchLastData(sym, 'streamingBars');
    this.touchLastData(sym, 'quotes');
    const newest = sorted[sorted.length - 1];
    if (newest) this.watchedBarListeners.forEach((listener) => listener(newest));
    if (this.selectedSymbol === sym) {
      if (newest) this.barListeners.forEach((listener) => listener(newest));
      this.quoteListeners.forEach((listener) => listener(quote));
      this.emitSupply();
    }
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

  onWatchedBar(callback: BarSubscriptionCallback): () => void {
    this.watchedBarListeners.add(callback);
    return () => this.watchedBarListeners.delete(callback);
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

  private handleOffline = (): void => {
    this.networkOffline = true;
    this.emitHealthChange();
  };

  private handleOnline = (): void => {
    this.networkOffline = false;
    void this.reconnectAll();
  };

  private ensureNetworkListeners(): void {
    if (this.boundNetworkListeners || typeof window === 'undefined') return;
    window.addEventListener('offline', this.handleOffline);
    window.addEventListener('online', this.handleOnline);
    this.boundNetworkListeners = true;
  }

  /** Tears the manager down: unwatches, unbinds, clears buffers and listeners. */
  destroy(): void {
    if (this.autoRecheckTimer !== null) {
      clearInterval(this.autoRecheckTimer);
      this.autoRecheckTimer = null;
    }
    if (this.boundNetworkListeners) {
      window.removeEventListener('offline', this.handleOffline);
      window.removeEventListener('online', this.handleOnline);
      this.boundNetworkListeners = false;
    }
    void this.deactivateSymbol();
    this.displayActive.clear();
    this.monitoredSymbols.clear();
    this.emptyResolvedBySymbol.clear();
    this.seedTasks.clear();
    this.barsSeedTasks.clear();
    this.seedFailoverRuns.clear();
    this.deepBackfillInFlight.clear();
    this.dataGenBySymbol.clear();
    this.barsBySymbol.clear();
    this.tradesBySymbol.clear();
    this.depthBySymbol.clear();
    this.quoteBySymbol.clear();
    this.dailyBySymbol.clear();
    this.intradayHistoryProviderBySymbol.clear();
    this.historicalOwnedSinceBySymbol.clear();
    this.intradayHistorySourceBySymbol.clear();
    this.intradayCoverageBySymbol.clear();
    this.historicalCoverageScores.clear();
    this.historicalFetchDurationsBySymbol.clear();
    this.intradaySeedCache.clear();
    this.dailySeedCache.clear();
    this.lastDeepAtBySymbol.clear();
    this.deepGateByProvider.clear();
    this.lastDataAtBySymbol.clear();
    this.liveSubs.clear();
    this.recoveryByProvider.clear();
    this.lastAutoRecoveryAt.clear();
    this.recoveringAll = false;
    this.allRecoveryPromise = null;
    this.quoteListeners.clear();
    this.barListeners.clear();
    this.watchedBarListeners.clear();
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
    // Cancel every armed self-heal retry. Without this an 8s timer armed by one scenario
    // survives teardown and fires inside the NEXT scenario on the same manager instance.
    for (const handle of this.seedRetryTimers.values()) clearTimeout(handle);
    this.seedRetryTimers.clear();
    this.seedRetryAttempts.clear();
    this.seedRetryScheduled.clear();
    this.displayActive.clear();
    this.monitoredSymbols.clear();
    this.emptyResolvedBySymbol.clear();
    this.seedTasks.clear();
    this.barsSeedTasks.clear();
    this.seedFailoverRuns.clear();
    this.deepBackfillInFlight.clear();
    this.dataGenBySymbol.clear();
    this.barsBySymbol.clear();
    this.tradesBySymbol.clear();
    this.depthBySymbol.clear();
    this.quoteBySymbol.clear();
    this.dailyBySymbol.clear();
    this.intradayHistoryProviderBySymbol.clear();
    this.historicalOwnedSinceBySymbol.clear();
    this.intradayHistorySourceBySymbol.clear();
    this.intradayCoverageBySymbol.clear();
    this.historicalCoverageScores.clear();
    this.historicalFetchDurationsBySymbol.clear();
    this.intradaySeedCache.clear();
    this.dailySeedCache.clear();
    this.lastDeepAtBySymbol.clear();
    this.deepGateByProvider.clear();
    this.lastDataAtBySymbol.clear();
    this.liveSubs.clear();
    this.recoveryByProvider.clear();
    this.lastAutoRecoveryAt.clear();
    this.recoveringAll = false;
    this.allRecoveryPromise = null;
  }

  // ---------------------------------------------------------------------------
  /**
   * RECONNECT ALL DATA: recovers every registered provider in parallel (independent
   * lifecycles â€” one dead provider never blocks the others), restores each provider's
   * DESIRED subscriptions, and refreshes the seed cache so healed feeds repaint
   * immediately. Single-flight: a second call while one is running returns the SAME
   * in-flight recovery.
   */
  reconnectAll(): Promise<RecoverAllReport> {
    if (this.allRecoveryPromise) return this.allRecoveryPromise;
    this.recoveringAll = true;
    const report: RecoverAllReport = { providers: [] };
    this.allRecoveryPromise = (async () => {
      try {
        await Promise.all(
          this.router.getProviders().map(async (provider) => {
            report.providers.push(await this.recoverProvider(provider.name));
          })
        );
        if (this.watchedSymbols.size > 0) {
          // Invalidate the seed cache AND the in-flight coalescing entries so the reseed
          // genuinely re-probes fast+deep. `seedTasks` must be dropped too: a seed still
          // settling from the pre-reconnect cycle would otherwise swallow this reseed via
          // the same-generation coalesce, leaving a stale (never re-probed) series.
          for (const sym of this.watchedSymbols) {
            this.intradaySeedCache.delete(sym);
            // A reconnect is exactly the "explicit refresh" case for DAILY: the gateway
            // may have corrected or backfilled completed days while we were disconnected.
            this.dailySeedCache.delete(sym);
            this.barsSeedTasks.delete(sym);
            this.seedTasks.delete(sym);
            // Fresh recovery cycle â‡’ the post-seed failover gets its one rerun again.
            this.seedFailoverRuns.delete(sym);
          }
          const symbols = Array.from(this.watchedSymbols);
          await Promise.all(
            symbols.map(async (sym) => {
              await this.seedSymbol(sym);
              await this.refreshBarsSeed(sym);
            })
          );
        }
        this.emitSupply();
        return report;
      } finally {
        this.recoveringAll = false;
        this.allRecoveryPromise = null;
        this.emitHealthChange();
      }
    })();
    return this.allRecoveryPromise;
  }

  /** Manually recover a single provider by name. Single-flight: concurrent calls coalesce. */
  async recoverProvider(name: string): Promise<ProviderRecoverOutcome> {
    const provider = this.router.get(name);
    if (!provider) return { name, recovered: false, reason: 'unknown-provider' };
    const ok = await this.safeRecoverProvider(provider);
    return { name, recovered: ok, reason: ok ? undefined : 'recovery-failed' };
  }

  /** Single-flight per-provider recovery; concurrent callers share ONE attempt. */
  private safeRecoverProvider(provider: MarketDataProvider): Promise<boolean> {
    const existing = this.recoveryByProvider.get(provider);
    if (existing) return existing;
    const promise = (async () => {
      try {
        if (typeof provider.recoverConnection === 'function') {
          await provider.recoverConnection();
        } else {
          await provider.connect();
        }
        return true;
      } catch {
        return false;
      } finally {
        this.recoveryByProvider.delete(provider);
        this.emitHealthChange();
      }
    })();
    this.recoveryByProvider.set(provider, promise);
    this.emitHealthChange();
    return promise;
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
      // moved to Alpaca), keep the tape open â€” closing it would drop the other stream.
      if (this.remainingCapabilityNeedsKey(provider, key, symbol, capability)) continue;
      keys.delete(key);
      this.invokeUnsubscribe(provider, key, symbol);
    }
    if (keys.size === 0) live.delete(provider);
    if (live && live.size === 0) this.liveSubs.delete(symbol);
  }
  /** Bind a provider's live capability for a symbol (bars/quotes/trades/depth).
   *  Opens the subscription, tracks the tape, and wires live bar/quote/trade events.
   */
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
      if (keys.has(key)) continue; // already open â†’ no duplicate subscription
      keys.add(key);
      this.invokeSubscribe(provider, key, symbol);
    }
    this.liveSubs.set(symbol, live);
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

  /**
   * MONITORING SUBSCRIPTIONS — the data interface for feeds that are real but not
   * canonical.
   *
   * A single-exchange feed (Alpaca IEX) is not permitted to supply the primary tape, the
   * charts or the live price, but its prints are genuine price observations and are
   * explicitly wanted for monitoring and preliminary strategy evaluation. Without this
   * path such a provider would simply never be subscribed, so the monitoring surface
   * would be permanently empty.
   *
   * Only TRADES are subscribed here, and only on providers that are connected, declare
   * trades, and are NOT already the canonical trades supplier. Subscribing quotes or
   * bars for monitoring would risk a non-canonical price leaking into a chart, which is
   * exactly what the eligibility gate exists to prevent. Every print arriving this way is
   * admitted to `monitoringPrintsBySymbol` ONLY: `handleTrade` refuses it from the primary
   * buffer on the row's own feed stamp, so a monitoring subscription can never contribute
   * to canonical data even if a row is mis-stamped upstream.
   */
  private openMonitoringSubscriptions(symbol: string): void {
    const canonicalTrades = this.subscriptions.get(symbol)?.get('trades');
    for (const provider of this.router.getProviders()) {
      if (provider === canonicalTrades) continue;
      if (!provider.getStatus().connected) continue;
      if (provider.getCapabilities().trades !== true) continue;
      if (this.isPrimaryFeedEligible(provider, 'trades')) continue;
      this.bindProvider(provider);
      // Shares the live-subscription bookkeeping with canonical subscriptions so the
      // same dedupe/reconnect paths apply; the rows are gated by feed, not by map key.
      this.applyLiveCapability(provider, 'trades', symbol);
      rtLog(
        'boundary-1.watch_monitoring',
        `${symbol} trades <- ${provider.name} (${providerFeed(provider)}; monitoring-only, not canonical)`
      );
    }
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
    unsubs.push(provider.onQuote((quote) => this.handleQuote(quote, provider)));
    unsubs.push(provider.onBar((bar) => this.handleBar(bar, provider)));
    unsubs.push(provider.onDepth((depth) => this.handleDepth(depth, provider)));
    if (provider.onTrade) {
      unsubs.push(provider.onTrade((trade) => this.handleTrade(trade, provider)));
    }
    unsubs.push(
      provider.onStatusChange((status) => {
        const wasConnected = this.connectedByProvider.get(provider) ?? false;
        // Reopen + re-apply ONLY on a true connect transition. Streaming providers
        // re-emit `connected` on every pushed state snapshot; re-running the reopen
        // there would clear the subscription dedupe and re-subscribe â†’ status loop.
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
    // Bounded timeout: a stalled daily fetch must resolve within 10s (reduced from 15s)
    // so LOADING never becomes an infinite spinner. The chart shows STALE when bars exist
    // and an honest empty/error state when they do not.
    const timeoutMs = 10_000;
    const raw = Promise.race([
      this.doSeedSymbol(symbol, gen),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)).then(() => {
        rtLog('boundary-7.seed_timeout', `${symbol} seed exceeded ${timeoutMs}ms — resolving empty`);
      }),
    ]);
    const promise = raw.then(() => undefined, () => undefined);
    this.seedTasks.set(symbol, { gen, promise });
    return promise;
  }

  /**
   * The provider a MANUAL Bars pin makes authoritative for the stored 1m series, or `null`
   * when routing is AUTO (or the pinned name is not a registered provider).
   */
  private pinnedHistoricalProvider(): MarketDataProvider | null {
    const override = this.routing.getOverride('historicalBars');
    if (!override || override === AUTO_OVERRIDE) return null;
    return this.router.get(override) ?? null;
  }

  /**
   * MANUAL-PIN BAR AUTHORITY. A pinned provider has exactly ONE authority: a stored 1m
   * series may survive a refresh, a recovery, a reconnect or a failed reseed ONLY while it
   * belongs to the provider the pin names. If the stored bars belong to some other provider,
   * they are dropped and the attribution is re-pointed at the pin, so the outcome is the
   * honest one â€” pinned bars, or NO BARS plus the provider's own error/empty state.
   *
   * Why this is needed even though adoption is already provider-aware: adoption only runs
   * when the new provider DELIVERS. When the pinned provider FAILS, nothing was adopted, so
   * the previous provider's bars simply stayed in the buffer and kept rendering. Measured:
   * BARS -> Moomoo/OpenD, the pinned 1m request failed, and the 1 MINUTE pane kept drawing
   * the previously seeded Alpaca series (`sources=Alpaca bars=3953`) â€” a chart full of bars
   * attributed to a provider the user had explicitly deselected.
   *
   * Deliberately scoped to MANUAL pins only. Under AUTO there is no single authoritative
   * provider â€” resolveCapabilityProvider re-resolves on every health change â€” so purging
   * would blank charts that are showing valid bars, which is exactly what the
   * last-known-good contract forbids. AUTO behaviour is therefore unchanged.
   *
   * Bars are dropped but the attribution is RE-POINTED at the pin rather than deleted, so
   * the streaming guard in handleBar and the source filter in doRefreshBarsSeed keep
   * rejecting foreign bars while the pin is in force and the buffer is still empty.
   */
  private enforceManualPinBarAuthority(symbol: string, reason: string): void {
    const sym = this.normalize(symbol);
    const pinned = this.pinnedHistoricalProvider();
    if (!pinned) return; // AUTO (or unknown pin): last-known-good retention stands
    const storedProvider = this.intradayHistoryProviderBySymbol.get(sym) ?? null;
    if (storedProvider === pinned) return; // pin's own bars: must stay visible
    const series = this.barsBySymbol.get(sym);
    const dropped = series?.['1m']?.length ?? 0;
    if (dropped === 0) {
      // Nothing foreign is on screen, but the attribution may still name another provider
      // (e.g. the first fast paint failed). Re-point it so it cannot mislabel the pin.
      if (storedProvider !== null) this.intradayHistoryProviderBySymbol.set(sym, pinned);
      return;
    }
    if (series) {
      series['1m'] = [];
      this.barsBySymbol.set(sym, series);
    }
    this.intradayHistoryProviderBySymbol.set(sym, pinned);
    this.intradayHistorySourceBySymbol.delete(sym);
    this.tradeComposedMinuteBySymbol.delete(sym);
    this.officialMinuteBySymbol.delete(sym);
    const cached = this.intradaySeedCache.get(sym);
    if (cached && cached.supplier !== pinned) this.intradaySeedCache.delete(sym);
    // The DAILY series came from the de-pinned provider, so it is foreign data under a new
    // authority and must be re-requested from the pin rather than carried over.
    if (this.dailySeedCache.get(sym)?.supplier !== pinned) this.dailySeedCache.delete(sym);
    rtLog(
      'boundary-7.manual_pin_authority',
      `${sym} pin=${pinned.name} dropped ${dropped} 1m bars from ` +
        `${storedProvider?.name ?? 'UNKNOWN'}: a manual pin is authoritative, so foreign ` +
        `bars may not survive it (reason=${reason})`
    );
    this.seriesWriteLog(sym, `manual_pin_drop:${reason}`, dropped);
    this.emitSupply();
  }

  private async doSeedSymbol(symbol: string, gen: number): Promise<void> {
    // Enforce the pin's bar authority BEFORE any fetch: if the pinned provider is going to
    // fail, the previous provider's bars must already be gone rather than surviving as a
    // silent fallback for the rest of the session.
    this.enforceManualPinBarAuthority(symbol, 'seed');
    let anyError = false;
    // Hoisted out of the try so the post-drain failover below can compare against the
    // supplier THIS seed actually used (HEAD declared the pre-resolved route owner here
    // for the same reason) rather than a value a concurrent re-route may have written.
    let supplier: MarketDataProvider | null = null;
    // MEASURED seed latency: created before the fast request is issued, threaded through the
    // fast and deep phases, and reported as actual wall-clock deltas.
    const timing: SeedPaintTiming = {
      symbol,
      gen,
      requestStartMs: Date.now(),
      firstResponseMs: null,
      firstUsableMs: null,
      recentCoverageCompleteMs: null,
      firstPaintMs: null,
      barsAtFirstPaint: null,
      winningProvider: null,
      fastCompleteMs: null,
      deepStartMs: null,
      deepCompleteMs: null,
      barsAtDeepComplete: null
    };
    try {
      let intraday: IntradayHistoryLoad;
      try {
        intraday = await this.loadIntradayHistory(symbol, timing);
      } catch {
        anyError = true;
        // A failed load leaves the stored series untouched (monotonic history) and the
        // ERROR coverage is surfaced through getHistoricalCoverage, so the failure is
        // recorded by loadIntradayHistory/backfillIntradayHistory already.
        const recordedFailure = this.intradayCoverageBySymbol.get(symbol);
        intraday = {
          supplier: this.resolveCapabilityProvider('historicalBars', symbol),
          source: null,
          bars: [],
          coverage: recordedFailure ?? evaluateHistoricalBarCoverage([], 'ERROR'),
        };
        this.intradayCoverageBySymbol.set(symbol, intraday.coverage);
      }
      supplier = intraday.supplier;
      const source = supplier ? intraday.source ?? supplier.name : null;
      const manualPin =
        Boolean(this.routing.getOverride('historicalBars')) &&
        this.routing.getOverride('historicalBars') !== AUTO_OVERRIDE;
      const adoptSeries = supplier
        ? this.intradaySeriesAtLeastAsGood(symbol, source, intraday.bars, manualPin, intraday.coverage.requestStatus)
        : false;
      if (supplier && adoptSeries) {
        // D21 SECOND AUTHORITY FIX. The pattern above (measured seed winner -> canonical slot +
        // `adoptOwner`) is the SINGLE-AUTHORITY sync that closed the original flip-flop. But it
        // could also silently REVERSE a legitimate fault failover: after the ownership gate
        // yielded Moomoo -> Webull on a transport fault, this code re-adopted Moomoo from a
        // measured fast winner that still had usable history, putting the faulted provider
        // straight back into the canonical slot.
        //
        // A measured delivery proves CAPABILITY, not current HEALTH. So the sync is now
        // conditional: it may not re-crown a provider that is currently UNSERVICEABLE for
        // historicalBars — whether that is a provider health fault (TRANSPORT_ERROR,
        // PROVIDER_ERROR) or a genuine per-symbol REQUEST failure the gate has already acted on.
        // When the measured winner is unserviceable, the router's decision (the legitimate
        // failover) is left in place instead of being overwritten.
        //
        // A MANUAL PIN IS ABSOLUTE AND IS NEVER SUPPRESSED. The user named that provider, so it
        // keeps the canonical slot even while failing — its failure is surfaced honestly rather
        // than being quietly replaced by an AUTO winner. Suppression exists only to stop AUTO
        // from reversing its OWN fault failover, which is not a question a pin ever asks.
        //
        // This does NOT weaken single authority — ownership still has exactly one writer, and
        // a healthy measured winner is still adopted exactly as before. It only prevents the
        // sync from acting on evidence the ownership gate has already rejected.
        if (!manualPin && this.providerUnserviceableFor(symbol, supplier, 'historicalBars')) {
          rtLog(
            'boundary-7.historical_ownership',
            `${symbol} ADOPT-SUPPRESSED ${supplier.name} reason=incumbent-unserviceable ` +
              `(measured bars exist, but current health/request evidence says it must not serve; ` +
              `router owner stays ${this.autoRouter.owner('historicalBars')?.name ?? 'NONE'})`
          );
          return;
        }
        if (this.intradayHistorySourceBySymbol.get(symbol) !== source) {
          this.tradeComposedMinuteBySymbol.delete(symbol);
          this.officialMinuteBySymbol.delete(symbol);
        }
        this.intradayHistoryProviderBySymbol.set(symbol, supplier);
        if (source) this.intradayHistorySourceBySymbol.set(symbol, source);
        this.intradayCoverageBySymbol.set(symbol, intraday.coverage);
        const caps = this.subscriptions.get(symbol);
        if (caps) caps.set('historicalBars', supplier);
        // Ownership dwell starts when a provider is ADOPTED as the canonical source. This is
        // the single write point for canonical historical ownership under AUTO (see
        // `shouldYieldHistoricalOwnership`).
        if (this.historicalOwnedSinceBySymbol.get(symbol) === undefined) {
          this.historicalOwnedSinceBySymbol.set(symbol, Date.now());
        }
        // SINGLE AUTHORITY: the seed's MEASURED winner becomes the router's owner too. Without
        // this the router keeps its own stale pick and every recheck re-proposes it, which is
        // the flip-flop this adoption closes.
        this.autoRouter.adoptOwner('historicalBars', supplier);
        this.alignStreamingBarsOwner(symbol, supplier);
      } else if (supplier) {
        rtLog(
          'boundary-7.keep_series',
          `${symbol} KEEP stored 1m series (incoming ${supplier.name}/${source ?? 'NONE'} would downgrade coverage)`
        );
      }
      const effectiveSupplier = adoptSeries
        ? supplier
        : (this.intradayHistoryProviderBySymbol.get(symbol) ?? null);
      const effectiveSource = adoptSeries
        ? source
        : (this.intradayHistorySourceBySymbol.get(symbol) ?? null);

      // FAST PAINT: an honest single-source 1m series (real bars from one provider) is
      // stored BEFORE the slower day-context channels so a fresh ticker becomes
      // chart-usable after the bounded fast phase. Generation-guarded like every write.
      if (adoptSeries && supplier && source && this.isCurrentGeneration(symbol, gen)) {
        const existing = this.barsBySymbol.get(symbol) ?? {};
        const before = (existing['1m'] ?? []).length;
        const merged = mergeBoundedMinuteBars(
          intraday.bars,
          barsFromSource(existing['1m'] ?? [], source),
          HISTORICAL_1M_MAX_BARS,
          source
        );
        existing['1m'] = merged;
        this.barsBySymbol.set(symbol, existing);
        if ((existing['1m'] ?? []).length > 0) this.touchLastData(symbol, 'historicalBars');
        this.emitSupply();
        this.seriesWriteLog(symbol, 'fast_paint', before, gen);
        // Time-to-first-chart: the moment the adopted series became chart-usable.
        timing.firstPaintMs = Date.now() - timing.requestStartMs;
        timing.barsAtFirstPaint = merged.length;
        timing.winningProvider = supplier.name;
        rtLog(
          'boundary-7.fast_paint_timing',
          `${symbol} firstPaintMs=${timing.firstPaintMs} firstResponseMs=${timing.firstResponseMs ?? -1} firstUsableMs=${timing.firstUsableMs ?? -1} ` +
            `recentCoverageCompleteMs=${timing.recentCoverageCompleteMs ?? -1} ` +
            `fastCompleteMs=${timing.fastCompleteMs ?? -1} ` +
            `barsAtFirstPaint=${merged.length} winningProvider=${supplier.name} source=${source}`
        );
      }

      // DAILY history is a COMPLETED-DAY series: within one trading day the provider can
      // only return the same bars we already hold. A re-seed caused by an unrelated
      // re-route/retry/recovery must therefore NOT re-request it. `dailySeedNeedsFetch`
      // decides from the actual reasons a refetch could change the answer (new trading day,
      // different provider, missing/empty history, explicit invalidation).
      //
      // DAILY IS RESOLVED INDEPENDENTLY OF THE 1m WINNER. Daily is a distinct capability
      // whose feed gate stays PRIMARY-eligible even on a single-exchange (IEX) feed, so the
      // daily history must not be gated on `effectiveSupplier` (the intraday winner). If the
      // intraday history seed fails while live 1m bars still flow, `effectiveSupplier` is
      // null and the daily series was previously never requested — leaving the DAILY pane
      // with no provider history (and, during premarket, only the derived candle: the
      // reported "one giant candle"). Resolve a daily supplier the same way `getDaySnapshot`
      // already does.
      const dailySupplier =
        effectiveSupplier ?? this.resolveCapabilityProvider('historicalBars', symbol, 'D');
      const dailyWanted = this.dailySeedNeedsFetch(symbol, dailySupplier);
      // Day-context channels run CONCURRENTLY (independent REST surfaces).
      const [dailyBars, day] = await Promise.all([
        dailySupplier && dailyWanted
          // DAILY context is background enrichment: it refines an already-painted chart, so
          // it is classified `deep` and can never sit ahead of a chart paint in a paced
          // provider's queue.
          ? this.fetchHistoricalBars(
              dailySupplier,
              symbol,
              'D',
              DAILY_SEED_LIMIT,
              undefined,
              undefined,
              'deep'
            ).then(
              (bars) => {
                if (bars.length > 0) {
                  this.dailySeedCache.set(symbol, {
                    supplier: dailySupplier,
                    tradingDayKey: this.currentTradingDayKey(),
                    fetchedAtMs: Date.now()
                  });
                }
                return bars;
              },
              (err) => {
                anyError = true;
                const msg = this.errorMessage(err);
                rtLog('boundary-7.daily_seed_error', `${symbol} DAILY fetch via ${dailySupplier?.name ?? 'unknown'} failed: ${msg}`);
                return [] as CandleBar[];
              }
            )
          : Promise.resolve([] as CandleBar[]),
        this.getDaySnapshot(symbol).then(
          (snap) => snap,
          () => {
            anyError = true;
            return null as DayContextSnapshot | null;
          }
        ),
      ]);
      // An older route's late response must never overwrite a newer route's series.
      if (!this.isCurrentGeneration(symbol, gen) || !this.watchedSymbols.has(symbol)) return;
      const existing = this.barsBySymbol.get(symbol) ?? {};
      const beforeDayContext = (existing['1m'] ?? []).length;
      let dayContextMerged: CandleBar[] | null = null;
      if (adoptSeries && effectiveSupplier && effectiveSource) {
        dayContextMerged = mergeBoundedMinuteBars(
          barsFromSource(intraday.bars, effectiveSource),
          barsFromSource(existing['1m'] ?? [], effectiveSource),
          HISTORICAL_1M_MAX_BARS,
          effectiveSource
        );
        existing['1m'] = dayContextMerged;
      }
      this.barsBySymbol.set(symbol, existing);

      if ((existing['1m'] ?? []).length !== beforeDayContext || adoptSeries) {
        this.seriesWriteLog(symbol, 'seed_day_context', beforeDayContext, gen);
      }
      // The day snapshot is ALWAYS re-read (it is a live, in-session view). The completed-day
      // HISTORY is merged on top of whatever we already hold, so a skipped `'D'` fetch
      // borrows the stored series instead of replacing it with just the day snapshot.
      // A daily refresh can fail/resolve empty while the independent day snapshot succeeds.
      // Never let that two-bar snapshot replace hundreds of genuine completed-day bars.
      // Existing history is the base, fetched history refreshes it, then the live day context
      // wins timestamp collisions. This is a merge only; no candle is synthesized here.
      const existingDaily = this.dailyBySymbol.get(symbol) ?? [];
      const dailyBase = mergeDailySeries(existingDaily, dailyBars);
      const freshDaily = mergeDailySeries(dailyBase, composeDaily(day));
      if (freshDaily.length > 0) {
        this.dailyBySymbol.set(symbol, freshDaily);
      } // else: empty re-seed must not wipe an earlier real DAILY series.
      rtLog(
        'boundary-7.seed',
        `${symbol} provider=${supplier?.name ?? 'NONE'} fetched(1m=${intraday.bars.length} ` +
          `coverage=${intraday.coverage.regularUsableDays}/${intraday.coverage.requestedTradingDays},` +
          `pm=${intraday.coverage.pmUsableDays},ah=${intraday.coverage.ahUsableDays} ` +
          `D=${dailyBars.length} day=${day ? 'yes' : 'no'}) ` +
          `stored(1m=${(existing['1m'] ?? []).length}; ${formatExtendedHistorySummary(existing['1m'] ?? [])} ` +
          `D=${(this.dailyBySymbol.get(symbol) ?? []).length}) errors=${anyError}`
      );
      if (dailyBars.length > 0 || intraday.bars.length > 0) {
        this.touchLastData(symbol, 'historicalBars');
      }
      // Empty-resolution keys off STORED series (live bars already in the buffer are
      // never mis-marked empty). REQUEST FAILURES never resolve empty â€” a failed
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
      // Seeds changing â‡’ repaint whatever is displayed (also surfaces supply updates).
      this.emitSupply();
      // A request ERROR has always self-healed. It now also self-heals when the fast phase
      // produced NOTHING usable (`firstUsableMs === null` - no probe ever returned bars),
      // which is NOT an error but is equally a dead end: observed LIVE on a cold start, the
      // historical seed can begin before a connected provider's historicalBars route becomes
      // eligible, leaving only a slow candidate that misses the patience cap. The seed then
      // "succeeded" with zero bars, nothing re-attempted, and the chart stayed empty. Only
      // under AUTO - a manual pin that returns nothing is the HONOURED answer and must not be
      // retried behind the user's back. `scheduleSeedRetry` caps at 2 attempts, so this can
      // never storm the gateway.
      if (anyError || (timing.firstUsableMs === null && !manualPin)) this.scheduleSeedRetry(symbol);

      // Async DEEP backfill: fills the ten-trading-day window from candidates that did
      // NOT request-error in the fast phase, upgrading the source only when a provider
      // genuinely delivers better coverage. Fire-and-forget, generation-guarded, and
      // TTL-bounded so a re-seed on a fresh deep fill (or a fresh cache borrow) skips it.
      if (
        effectiveSupplier && effectiveSource && this.watchedSymbols.has(symbol) &&
        (this.lastDeepAtBySymbol.get(symbol) ?? 0) + DEEP_FILL_TTL_MS <= Date.now()
      ) {
        void this.backfillIntradayHistory(symbol, gen, effectiveSupplier, timing);
      }
    } finally {
      const entry = this.seedTasks.get(symbol);
      if (entry && entry.gen === gen) this.seedTasks.delete(symbol);
      // Deterministic failover: a backfill REQUEST failure above demoted `supplier`, so
      // whoever scores best now may have changed. Only a seed that actually FAILED can
      // have demoted its own supplier â€” on a clean seed the probe winner is the measured
      // BEST response, and re-pointing the route at the router's first-registered pick
      // would override that measurement (and re-probe a slower provider for nothing).
      // So the rerun requires a request failure, plus the one-rerun-per-generation budget
      // that makes termination unconditional.
      if (anyError && this.isCurrentGeneration(symbol, gen) && this.watchedSymbols.has(symbol)) {
        const resolved = this.resolveCapabilityProvider('historicalBars', symbol);
        if (resolved && resolved !== supplier && this.claimSeedFailoverRun(symbol, gen)) {
          const caps = this.subscriptions.get(symbol);
          if (caps) caps.set('historicalBars', resolved);
          void this.seedSymbol(symbol);
        }
      }
    }
  }

  /**
   * Budget guard for the post-seed failover rerun above: at most ONE rerun per
   * (symbol, generation).
   *
   * HEAD relied on "a full round flips at most once" because the seed's `supplier` WAS
   * the resolved route owner, so the rerun converged on the next round. Under the
   * coverage-scored fast probe the seed's supplier is the measured probe WINNER, which
   * need not agree with the router: a genuinely inferior-but-faster provider can win the
   * probe, be rejected by the monotonic gate, and leave the router permanently
   * disagreeing â€” spinning the seed forever. Claiming the budget before rerunning makes
   * termination unconditional while still letting the one legitimate flip (a demoted
   * owner re-routing onto the next supplier) happen. Returns true when the caller may
   * rerun for this generation.
   */
  private claimSeedFailoverRun(symbol: string, gen: number): boolean {
    const sym = this.normalize(symbol);
    const budget = this.seedFailoverRuns.get(sym);
    if (!budget || budget.gen !== gen) {
      this.seedFailoverRuns.set(sym, { gen, used: 1 });
      return true;
    }
    if (budget.used >= 1) return false;
    budget.used += 1;
    return true;
  }

  /** The ET calendar day the manager currently considers "today" for daily-history purposes. */
  private currentTradingDayKey(): string {
    return sessionFor(Date.now(), DEFAULT_CURRENT_DAY_SESSION_OPTIONS).tradingDayKey;
  }

  /**
   * Whether a DAILY (`'D'`) history request is actually warranted for `symbol`.
   *
   * DAILY history is a completed-day series: the same request inside the same trading day
   * returns byte-identical bars, so re-issuing it on every re-seed is pure waste. A refetch
   * is warranted only when the ANSWER could differ:
   *
   *  - no usable provider            -> nothing to cache against
   *  - never fetched / never cached  -> initial load, or a symbol that has no daily yet
   *  - stored DAILY series is empty  -> stale/missing history must actually be re-fetched
   *  - different provider            -> the canonical source changed (a manual pin, or an
   *                                    AUTO re-route to a different provider), so the
   *                                    previous provider's daily series is not ours to keep
   *  - new ET trading day            -> the previous close is now a COMPLETED day and a new
   *                                    one has begun, so the series genuinely changes
   *
   * A manual pin is covered by the provider check above: switching the pin changes the
   * supplier, which already warrants a re-fetch. Everything else (an AUTO re-seed from a
   * re-route flip back to the same provider, a retry, a redundant `refreshBarsSeed`) borrows
   * the stored series instead of re-requesting it.
   */
  private dailySeedNeedsFetch(symbol: string, supplier: MarketDataProvider | null): boolean {
    if (!supplier) return false;
    const cached = this.dailySeedCache.get(symbol);
    if (!cached) return true;
    if (cached.supplier !== supplier) return true;
    if ((this.dailyBySymbol.get(symbol) ?? []).length === 0) return true;
    return cached.tradingDayKey !== this.currentTradingDayKey();
  }

  /**
   * Coverage-aware 10-trading-day 1m seed. AUTO requests every eligible historical
   * provider, inspects actual ET-session coverage, then chooses the best response; a
   * manual Bars override is always the sole candidate and never silently falls through.
   */
  private async loadIntradayHistory(
    symbol: string,
    timing: SeedPaintTiming
  ): Promise<IntradayHistoryLoad> {
    const sym = this.normalize(symbol);
    const now = Date.now();
    const histOverride = this.routing.getOverride('historicalBars');
    const manualPin = Boolean(histOverride && histOverride !== AUTO_OVERRIDE);
    const cached = this.intradaySeedCache.get(sym);
    const preferred = this.intradayHistoryProviderBySymbol.get(sym);
    const initialBarsOwner = this.subscriptions.get(sym)?.get('historicalBars') ?? null;
    if (
      cached && now - cached.fetchedAtMs < 60_000 &&
      (!preferred || cached.supplier === preferred) &&
      (!manualPin || cached.supplier.name === histOverride) &&
      // A cached series may only be borrowed from a provider that can STILL serve. Without
      // this the seed would hand back a disconnected provider's cached bars and re-adopt it as
      // canonical, undoing a legitimate failover the routing layer had just performed.
      cached.supplier.getStatus().connected &&
      cached.supplier.getCapabilities().historicalBars === true &&
      this.isPrimaryFeedEligible(cached.supplier, 'historicalBars', undefined)
    ) return cached;

    const candidates = this.historicalCandidates(sym, histOverride);

    const attempted = candidates.map((supplier) => supplier.name);
    const attemptErrors: string[] = [];
    const settled = await this.settleFastProbes(sym, candidates, attemptErrors, manualPin, timing);
    const chosen = this.pickHistoricalWinner(sym, settled, attemptErrors, attempted, manualPin);
    const supplier = chosen?.supplier ?? null;
    const bars = retainRecentTradingDays(chosen?.bars ?? []);
    const attemptedProviders = attempted.length > 0 ? attempted : ['NONE'];
    const coverage = chosen?.coverage ?? evaluateHistoricalBarCoverage([], 'NONE', Date.now(), attemptedProviders);
    coverage.attemptedProviders = attemptedProviders;
    coverage.attemptErrors = attemptErrors;
    coverage.fallbackUsed = Boolean(
      histOverride === AUTO_OVERRIDE && supplier && initialBarsOwner && supplier !== initialBarsOwner
    );
    coverage.retainedBarCount = bars.length;
    const source = bars.find((bar) => bar.source)?.source ?? supplier?.name ?? null;

    const durations = settled
      .map((o) => `${o.supplier.name}:${o.durationMs}ms${o.error ? ' ERR' : ''}`)
      .join(' ');
    rtLog(
      'boundary-7.intraday_coverage',
      `${sym} provider=${supplier?.name ?? 'NONE'} source=${source ?? 'NONE'} received=${coverage.barCount} retained=${bars.length} ` +
        `${formatExtendedHistorySummary(bars)} ` +
        `retainedDays=${coverage.retainedTradingDays} RTHdays=${coverage.regularUsableDays}/${coverage.requestedTradingDays} PMdays=${coverage.pmUsableDays} ` +
        `AHdays=${coverage.ahUsableDays} complete=${coverage.complete} ` +
        `fallback=${coverage.fallbackUsed} live=${supplier?.getCapabilities().streamingBars === true} ` +
        `stage=fast durations=[${durations}] tried=${attemptedProviders.join(',')}`
    );

    if (supplier) this.intradaySeedCache.set(sym, { supplier, source: source ?? supplier.name, bars, coverage, fetchedAtMs: Date.now() });
    return { supplier, source, bars, coverage };
  }

  /**
   * Candidates for a 1m probe: a MANUAL Bars/streaming pin is respected literally (the
   * pinned provider is the ONLY candidate â€” no silent fallback under an override); AUTO
   * uses the evidence-ranked order so a capability-errored provider is already demoted.
   */
  private historicalCandidates(sym: string, histOverride: string | null): MarketDataProvider[] {
    if (histOverride && histOverride !== AUTO_OVERRIDE) {
      const pinned = this.router.get(histOverride);
      if (!pinned || !pinned.getStatus().connected || !pinned.getCapabilities().historicalBars) return [];
      if (!this.isPrimaryFeedEligible(pinned, 'historicalBars', undefined)) return [];
      return [pinned];
    }
    let candidates = this.autoCandidateOrder('historicalBars', sym);
    const streamOverride = this.routing.getOverride('streamingBars');
    if (streamOverride && streamOverride !== AUTO_OVERRIDE) {
      const pinnedStream = this.router.get(streamOverride);
      if (
        pinnedStream?.getStatus().connected &&
        pinnedStream.getCapabilities().historicalBars &&
        this.isPrimaryFeedEligible(pinnedStream, 'historicalBars', undefined)
      ) {
        candidates = [pinnedStream];
      }
    }
    return candidates;
  }

/** FAST PHASE: concurrent probes from every candidate, adequacy- or patience-settled. */
  private async settleFastProbes(
    sym: string,
    candidates: MarketDataProvider[],
    attemptErrors: string[],
    manualPin: boolean,
    timing: SeedPaintTiming
  ): Promise<HistoricalProbeOutcome[]> {
    if (candidates.length === 0) return [];
    const window = historical1mFastRequestWindow(Date.now());
    const requestStartMs = Date.now();
    const outcomes = new Array<HistoricalProbeOutcome | undefined>(candidates.length);
    const firstResponseMsByProvider = new Map<string, number>();
    const adequacyByProvider = new Map<string, FastPaintAdequacy>();
    const tasks = candidates.map((supplier, index) =>
      this.probeHistorical(supplier, sym, window, 'fast').then(
        (outcome) => {
          const at = Date.now() - requestStartMs;
          firstResponseMsByProvider.set(supplier.name, at);
          if (timing.firstResponseMs === null) timing.firstResponseMs = at;
          if (outcome.bars.length > 0 && timing.firstUsableMs === null) timing.firstUsableMs = at;
          outcomes[index] = outcome;
        },
        (err: unknown) => {
          const at = Date.now() - requestStartMs;
          firstResponseMsByProvider.set(supplier.name, at);
          if (timing.firstResponseMs === null) timing.firstResponseMs = at;
          attemptErrors.push(`${supplier.name}: ${this.errorMessage(err)}`);
          outcomes[index] = {
            supplier,
            source: supplier.name,
            bars: [],
            coverage: evaluateHistoricalBarCoverage([], supplier.name, Date.now()),
            durationMs: 0,
            error: this.errorMessage(err)
          };
        }
      )
    );

    const evaluateAdequacy = (): FastPaintAdequacy | null => {
      for (const outcome of outcomes) {
        if (!outcome || outcome.error || outcome.bars.length === 0) continue;
        const verdict = evaluateFastPaintAdequacy(outcome.bars);
        adequacyByProvider.set(outcome.supplier.name, verdict);
        if (verdict.adequate) {
          if (timing.recentCoverageCompleteMs === null) {
            timing.recentCoverageCompleteMs = Date.now() - requestStartMs;
          }
          return verdict;
        }
      }
      return null;
    };
    const isAdequate = (): boolean => evaluateAdequacy() !== null;

    if (manualPin) await Promise.all(tasks);
    else await this.waitForFastProbes(tasks, isAdequate);

    // The fast phase is now done being waited on. Recorded BEFORE any ranking work so it
    // measures the wait the chart actually paid, not this method's bookkeeping.
    timing.fastCompleteMs = Date.now() - requestStartMs;

    const settled = outcomes.filter((o): o is HistoricalProbeOutcome => o !== undefined);
    const adequate = settled.find(
      (o) => !o.error && adequacyByProvider.get(o.supplier.name)?.adequate === true
    );
    const stragglers = candidates
      .filter((_supplier, index) => outcomes[index] === undefined)
      .map((supplier) => supplier.name);
    const latency = [...firstResponseMsByProvider.entries()]
      .map(([name, ms]) => `${name}:${ms}ms`)
      .join(' ');
    rtLog(
      'boundary-7.fast_latency',
      `${sym} stage=fast firstResponse=[${latency}] adequate=${adequate?.supplier.name ?? 'NONE'} ` +
        `adequateVerdict="${adequate ? adequacyByProvider.get(adequate.supplier.name)?.reason ?? '' : ''}" ` +
        `stragglers=[${stragglers.join(',')}] settled=${settled.length}/${candidates.length} ` +
        `settleMs=${Date.now() - requestStartMs}`
    );
    return settled;
  }

/**
   * Resolves as soon as ADEQUATE evidence exists, else on the pre-existing patience caps.
   *
   * ADEQUACY IS NOT "FIRST RESPONSE". A probe that merely replies first does not release the
   * race: `isAdequate` must report a dataset that can actually be painted — real bars, no
   * request error, a usefully covered most recent COMPLETE ET session, and genuine freshness
   * (see `evaluateFastPaintAdequacy`). Those are the same historical-integrity metrics that
   * decide the canonical winner, so a merely-fast-but-thin dataset never short-circuits a
   * slower adequate competitor, and the moment a dataset that would WIN exists we paint it
   * without spending the straggler grace window.
   *
   * Settlement therefore has three exits, in precedence order:
   *  1. every probe settled;
   *  2. a probe settled ADEQUATE -> paint immediately;
   *  3. the patience cap elapsed, and a further grace window passed without adequacy.
   *
   * Exiting early never orphans the outstanding probes: each task already records its outcome
   * into the shared array and cannot reject (see `settleFastProbes`). A late loser keeps
   * filling that array, but by then the winner has been chosen, the caller only ranks
   * ALREADY-SETTLED outcomes, and every later write is generation-guarded — so a losing
   * completion cannot replace the canonical series. It is still awaited internally (attached
   * handlers, no unhandled rejections) purely to keep the adequacy gate responsive.
   */
  private async waitForFastProbes(
    tasks: Array<Promise<void>>,
    isAdequate: () => boolean
  ): Promise<void> {
    if (tasks.length === 0) return;
    const all = Promise.all(tasks);
    const cap = (): Promise<'patience'> =>
      new Promise((resolve) => setTimeout(() => resolve('patience'), this.fastPatienceMs));
    let release = (): void => undefined;
    const adequate = new Promise<'adequate'>((resolve) => {
      release = () => resolve('adequate');
    });
    const check = (): void => {
      if (isAdequate()) release();
    };
    for (const task of tasks) void task.then(check, check);
    check();
    const first = await Promise.race([all.then(() => 'all' as const), adequate, cap()]);
    if (first === 'patience') {
      check();
      await Promise.race([
        all.then(() => undefined),
        adequate.then(() => undefined),
        cap()
      ]);
    }
  }

  /**
   * ONE measured 1m probe (fast or deep) against an ALREADY-RESOLVED supplier. Records
   * real delivery evidence: per-provider coverage score, true wall-clock duration, and a
   * runtime coverage log with actual earliest/latest bars. The returned series is always
   * single-source (never a blend of providers).
   */
  private async probeHistorical(
    supplier: MarketDataProvider,
    sym: string,
    window: HistoricalBarsRequestWindow,
    stage: 'fast' | 'deep'
  ): Promise<HistoricalProbeOutcome> {
    const startedMs = Date.now();
    // The STAGE is passed straight through as the provider's request class. The provider
    // that paces requests (Webull) needs to know whether this call is the paint path or
    // background enrichment: a `deep` walk must yield to a newly arriving `fast` paint
    // instead of sitting ahead of it in the rate queue.
    const received = await this.fetchHistoricalBars(
      supplier,
      sym,
      '1m',
      window.limit,
      window.startIso,
      window.endIso,
      stage
    );
    const durationMs = Date.now() - startedMs;
    const source = received.find((bar) => bar.source)?.source ?? supplier.name;
    const sourceBars = barsFromSource(received, source).sort((a, b) => a.timestamp - b.timestamp);
    const coverage = evaluateHistoricalBarCoverage(sourceBars, supplier.name, Date.now());
    coverage.barCount = sourceBars.length;
    coverage.earliestBarTs = sourceBars[0]?.timestamp ?? null;
    coverage.latestBarTs = sourceBars[sourceBars.length - 1]?.timestamp ?? null;
    coverage.fetchDurationMs = durationMs;

    // D3: carry the provider's honest REQUEST STATUS. Refine `complete` by REAL coverage so
    // a successful request that delivered sparse/partial bars becomes `partial` — a request
    // is NEVER labelled complete merely because it returned bars.
    const providerStatus = supplier.getHistoricalRequestStatus?.(sym, '1m') ?? null;
    let requestStatus: HistoricalRequestStatusValue =
      providerStatus?.status ?? (sourceBars.length > 0 ? 'complete' : 'empty');
    if (requestStatus === 'complete' && !coverage.complete) requestStatus = 'partial';
    coverage.requestStatus = requestStatus;
    coverage.requestDetail = providerStatus?.detail;

    const scores = this.historicalCoverageScores.get(sym) ?? new Map<string, number>();
    scores.set(supplier.name, Math.min(100, coverage.score / 120));
    this.historicalCoverageScores.set(sym, scores);
    const durations = this.historicalFetchDurationsBySymbol.get(sym) ?? new Map<string, number>();
    durations.set(supplier.name, durationMs);
    this.historicalFetchDurationsBySymbol.set(sym, durations);

    rtLog(
      'boundary-7.provider_coverage',
      `${sym} provider=${supplier.name} stage=${stage} received=${sourceBars.length} ` +
        `earliest=${coverage.earliestBarTs !== null ? new Date(coverage.earliestBarTs).toISOString() : 'none'} ` +
        `latest=${coverage.latestBarTs !== null ? new Date(coverage.latestBarTs).toISOString() : 'none'} ` +
        `pm=${coverage.premarketBars} rth=${coverage.regularBars} ah=${coverage.afterHoursBars} ` +
        `days=${coverage.regularUsableDays}/${coverage.requestedTradingDays} pmDays=${coverage.pmUsableDays} ahDays=${coverage.ahUsableDays} ` +
        `complete=${coverage.complete} reqStatus=${requestStatus}` +
        `${coverage.requestDetail ? ` detail=${coverage.requestDetail}` : ''} duration=${durationMs}ms window=${window.limit}`
    );
    return { supplier, source, bars: sourceBars, coverage, durationMs, requestStatus };
  }

  /**
   * Winner selection from already-settled probes. A MANUAL Bars pin is authoritative:
   * the pinned provider wins when it delivers, otherwise the load fails â€” a request
   * failure is surfaced, never silently replaced by another provider. AUTO prefers
   * complete-extended coverage (streaming-capable first), then pure coverage score, and
   * breaks score ties by the MEASURED real duration so identical coverage paints faster.
   */
  private pickHistoricalWinner(
    sym: string,
    settled: HistoricalProbeOutcome[],
    attemptErrors: string[],
    attempted: string[],
    manualPin: boolean
  ): HistoricalProbeOutcome | null {
    if (manualPin) {
      const pinned = settled.find((o) => !o.error);
      if (pinned) return pinned;
      const firstError = settled.find((o) => o.error)?.error;
      if (!firstError) return null;
      this.recordFailedCoverage(sym, attemptErrors, attempted);
      throw new Error(firstError);
    }

    const successes = settled.filter((o) => !o.error);
    const hadError = settled.some((o) => o.error);
    if ((successes.length === 0 || successes.every((o) => o.bars.length === 0)) && hadError) {
      this.recordFailedCoverage(sym, attemptErrors, attempted);
      const firstError = settled.find((o) => o.error)?.error;
      throw new Error(firstError ?? 'Historical backfill failed');
    }

    const completeSuccesses = successes.filter((o) => o.coverage.complete);
    const completeStream = completeSuccesses.filter((o) => o.supplier.getCapabilities().streamingBars);
    const streamCapable = successes.filter((o) => o.supplier.getCapabilities().streamingBars);
    const eligible = completeStream.length > 0
      ? completeStream
      : completeSuccesses.length > 0
        ? completeSuccesses
        : streamCapable.length > 0
          ? streamCapable
          : successes;
    return eligible.reduce<HistoricalProbeOutcome | null>((best, item) => {
      if (!best) return item;
      // Precedence: COVERAGE first (deterministic, and a real data gain outranks a
      // latency gain). On equal coverage a HEALTHY request outranks a degraded one (D3):
      // a GetKL-rescued fallback must not win a tie against a full success.
      if (item.coverage.score > best.coverage.score) return item;
      if (item.coverage.score < best.coverage.score) return best;
      const itemRank = statusRank(item.coverage.requestStatus);
      const bestRank = statusRank(best.coverage.requestStatus);
      if (itemRank > bestRank) return item;
      if (itemRank < bestRank) return best;
      if (item.coverage.premarketBars > best.coverage.premarketBars) return item;
      if (
        item.coverage.premarketBars === best.coverage.premarketBars &&
        best.durationMs - item.durationMs > COVERAGE_TIE_LATENCY_MARGIN_MS
      ) {
        return item;
      }
      return best;
    }, null);
  }

  /** Records an honest ERROR coverage (request failures, not fabricated emptiness). */
  private recordFailedCoverage(
    sym: string,
    attemptErrors: string[],
    attempted: string[]
  ): void {
    const failedCoverage = evaluateHistoricalBarCoverage([], 'ERROR', Date.now(), attempted);
    failedCoverage.attemptErrors = attemptErrors;
    failedCoverage.fallbackUsed = attempted.length > 1;
    this.intradayCoverageBySymbol.set(sym, failedCoverage);
    rtLog('boundary-7.intraday_coverage', `${sym} provider=ERROR bars=0 tried=${attempted.join(',')} errors=${attemptErrors.join(' | ')}`);
  }

  /**
   * Runs DEEP enrichment for `supplier` only after any earlier deep walk against the SAME
   * provider has settled. Same-provider walks are serialised so a shared pacer queue never
   * grows past depth one.
   *
   * Why this is the fix for the deep-history deadline: the seed deadline
   * (`SEED_REQUEST_TIMEOUT_MS`) exists so a SLOW provider cannot hold up the paint of a fast
   * healthy competitor. It is a per-request budget, and it is measured from the moment the
   * request starts. A quota-paced provider (Moomoo/OpenD: 60 requests per rolling 30s, a
   * sustained 800ms gap, up to 18 pages for the 21-day walk) bounds its own rate, so a
   * SINGLE deep walk finishes well inside the budget. What overran it was CONCURRENCY: every
   * watched symbol launched its own deep walk at the same provider, so all of them queued
   * behind ONE shared pacer. With six symbols that is ~6 x 18 = 108 paced requests, and the
   * last walk in each queue sat behind the others' pages long past the deadline â€” the walk
   * was cancelled mid-flight and reported as a provider error.
   *
   * Serialising per provider puts the pacer queue back at depth one, so each walk executes
   * with nothing of its own ahead of it and completes on its own budget. The request RATE is
   * untouched (the pacer is unchanged, and serialising can only lower it), the deadline is
   * untouched, and the deep phase is still fire-and-forget, so fast paint stays fast and any
   * already-displayed bars stay on screen for the whole enrichment.
   *
   * The gate wraps the walk itself, NOT the surrounding bookkeeping: a failed walk never
   * blocks the queue, the per-symbol single-flight and generation guards are unchanged, and
   * nothing here can let one provider's walk delay another provider's.
   */
  private readonly deepGateByProvider = new Map<MarketDataProvider, Promise<unknown>>();

  private runDeepExclusively<T>(
    supplier: MarketDataProvider,
    work: () => Promise<T>
  ): Promise<T> {
    const prior = this.deepGateByProvider.get(supplier) ?? Promise.resolve();
    // `then(work, work)`: the walk runs whether the previous one resolved or rejected, so a
    // failed walk can never wedge the queue for this provider.
    const run = prior.then(work, work);
    const chained = run.then(
      () => undefined,
      () => undefined
    );
    this.deepGateByProvider.set(supplier, chained);
    // Drop the entry once this walk is the last one queued, so the map cannot retain a
    // provider reference indefinitely.
    void chained.then(() => {
      if (this.deepGateByProvider.get(supplier) === chained) {
        this.deepGateByProvider.delete(supplier);
      }
    });
    return run;
  }

  /**
   * DEEP PHASE — SINGLE-PROVIDER ENRICHMENT.
   *
   * The 21-day walk runs against the SAME provider that supplied the canonical fast series,
   * so fast paint and deep enrichment normally share one source and the chart is never
   * rebuilt from a different provenance. Other eligible providers are consulted only as a
   * BOUNDED FALLBACK, and only after a genuine failure or an inadequate delivery, so a
   * concurrent Moomoo+Webull comparison walk is no longer paid for on every seed.
   *
   * The provider switch that may follow is explicit: `pickHistoricalWinner` still ranks the
   * outcomes, and the series is replaced (never blended) only when the incoming dataset is
   * genuinely better per the existing `intradaySeriesAtLeastAsGood` integrity gate, which
   * keeps the recorded source identity accurate.
   */
  private async backfillIntradayHistory(
    symbol: string,
    gen: number,
    fastSupplier: MarketDataProvider,
    timing: SeedPaintTiming
  ): Promise<void> {
    const sym = this.normalize(symbol);
    if (!this.watchedSymbols.has(sym)) return;
    if (this.deepBackfillInFlight.has(sym)) return; // single-flight: never double-probe
    this.deepBackfillInFlight.add(sym);
    // The deep phase starts HERE, after the chart was already painted. Timed separately from
    // the fast phase so "first paint was late" and "enrichment was slow" stay distinguishable
    // instead of collapsing into one unactionable number.
    if (timing.deepStartMs === null) timing.deepStartMs = Date.now() - timing.requestStartMs;
    try {
      const histOverride = this.routing.getOverride('historicalBars');
      const manualPin = Boolean(histOverride && histOverride !== AUTO_OVERRIDE);
      // The fast winner leads; remaining eligible providers are fallback-only. A manual pin
      // has exactly one candidate, so it can neither fall through nor be compared.
      const candidates = manualPin
        ? [fastSupplier]
        : [
            fastSupplier,
            ...this.autoCandidateOrder('historicalBars', sym).filter(
              (provider) =>
                provider !== fastSupplier &&
                !this.providerCapabilityErrors.get(provider)?.get(sym)?.['streamingBars']
            )
          ];
      if (candidates.length === 0) return;

      const deepWindow = historical1mRequestWindow(Date.now());
      const startedMs = Date.now();
      const outcomes: HistoricalProbeOutcome[] = [];
      let attempts = 0;

      // Walk the fast winner FIRST and stop as soon as it delivers an adequate dataset. Only
      // a genuine failure or an inadequate delivery escalates to the next provider, which is
      // what keeps this bounded instead of a concurrent comparison race.
      for (const provider of candidates) {
        if (!this.watchedSymbols.has(sym) || !this.isCurrentGeneration(sym, gen)) break;
        attempts += 1;
        let outcome: HistoricalProbeOutcome | null = null;
        try {
          outcome = await this.runDeepExclusively(provider, () =>
            this.probeHistorical(provider, sym, deepWindow, 'deep')
          );
        } catch (err) {
          rtLog('boundary-3.manager_error', `${sym} deep via ${provider.name} ERR ${this.errorMessage(err)}`);
        }
        if (!outcome || outcome.bars.length === 0) continue;
        const adequate = isDeepDeliveryAdequate(outcome.coverage);
        outcomes.push(outcome);
        if (adequate) {
          rtLog(
            'boundary-7.deep_backfill',
            `${sym} deep_stop provider=${provider.name} adequate=true attempts=${attempts} ` +
              `complete=${outcome.coverage.complete} days=${outcome.coverage.regularUsableDays}/${outcome.coverage.requestedTradingDays}`
          );
          break;
        }
        rtLog(
          'boundary-7.deep_backfill',
          `${sym} deep_escalate provider=${provider.name} adequate=false ` +
            `received=${outcome.bars.length} complete=${outcome.coverage.complete} ` +
            `days=${outcome.coverage.regularUsableDays}/${outcome.coverage.requestedTradingDays} ` +
            `— trying the next eligible provider`
        );
      }

      if (outcomes.length === 0) {
        rtLog(
          'boundary-7.deep_backfill',
          `${sym} ABORT no candidate returned bars (candidates=[${candidates
            .map((p) => p.name)
            .join(',')}]) — fetched history is DISCARDED, store left untouched`
        );
        return;
      }
      if (!this.isCurrentGeneration(sym, gen) || !this.watchedSymbols.has(sym)) {
        rtLog(
          'boundary-7.deep_backfill',
          `${sym} ABORT stale generation (gen_ok=${this.isCurrentGeneration(
            sym,
            gen
          )} watched=${this.watchedSymbols.has(sym)}) with ${
            outcomes[0]?.bars.length ?? 0
          } fetched bar(s) DISCARDED`
        );
        return;
      }

      const winner = this.pickHistoricalWinner(sym, outcomes, [], [], manualPin);
      if (!winner) {
        rtLog(
          'boundary-7.deep_backfill',
          `${sym} ABORT no winner among ${outcomes.length} outcome(s) carrying ` +
            `[${outcomes
              .map((o) => `${o.supplier.name}/${o.source}:${o.bars.length}`)
              .join(' ')}] — fetched history is DISCARDED`
        );
        return;
      }
      const deepBars = retainRecentTradingDays(winner.bars);
      const currentProvider = this.intradayHistoryProviderBySymbol.get(sym);
      const currentSource = this.intradayHistorySourceBySymbol.get(sym);
      this.lastDeepAtBySymbol.set(sym, Date.now());
      if (!this.intradaySeriesAtLeastAsGood(sym, winner.source, deepBars, manualPin, winner.coverage.requestStatus)) {
        rtLog(
          'boundary-7.deep_backfill',
          `${sym} KEEP stored ${currentProvider?.name ?? 'NONE'}/${currentSource ?? 'NONE'} series: ` +
            `deep winner ${winner.supplier.name}/${winner.source} ` +
            `${formatExtendedHistorySummary(deepBars)} would downgrade coverage`
        );
        // D7: keep it useful — MERGE the incoming SAME-SOURCE bars into the stored series
        // (union by timestamp, newest cap) instead of discarding them, so older history
        // coexists with the newer stored bars WITHOUT overwriting them. A FOREIGN source is
        // never merged (no cross-provider contamination of a single-source series).
        if (
          winner.source &&
          winner.source === currentSource &&
          deepBars.length > 0 &&
          this.isCurrentGeneration(sym, gen)
        ) {
          const existing = this.barsBySymbol.get(sym) ?? {};
          const beforeMerge = (existing['1m'] ?? []).length;
          existing['1m'] = mergeBoundedMinuteBars(
            deepBars,
            barsFromSource(existing['1m'] ?? [], winner.source),
            HISTORICAL_1M_MAX_BARS,
            winner.source
          );
          this.barsBySymbol.set(sym, existing);
          this.seriesWriteLog(sym, 'deep_backfill_merge', beforeMerge, gen);
          this.touchLastData(sym, 'historicalBars');
        }
        return;
      }
      const upgraded = winner.supplier !== currentProvider || winner.source !== currentSource;
      if (winner.source !== currentSource) {
        this.tradeComposedMinuteBySymbol.delete(sym);
        this.officialMinuteBySymbol.delete(sym);
      }
      this.intradayHistoryProviderBySymbol.set(sym, winner.supplier);
    this.historicalOwnedSinceBySymbol.set(sym, Date.now());
    // A measured DEEP winner is also canonical ownership: realign the router.
    this.autoRouter.adoptOwner('historicalBars', winner.supplier);
      this.intradayHistorySourceBySymbol.set(sym, winner.source);
      const fastReport = this.intradayCoverageBySymbol.get(sym);
      if (fastReport) {
        winner.coverage.attemptedProviders = fastReport.attemptedProviders;
        winner.coverage.attemptErrors = fastReport.attemptErrors;
        winner.coverage.fallbackUsed = fastReport.fallbackUsed;
      }
      this.intradayCoverageBySymbol.set(sym, winner.coverage);
      this.subscriptions.get(sym)?.set('historicalBars', winner.supplier);
      const existing = this.barsBySymbol.get(sym) ?? {};
      const beforeDeep = (existing['1m'] ?? []).length;
      let deepMerged: CandleBar[];
      if (upgraded) {
        deepMerged = mergeBoundedMinuteBars(deepBars, [], HISTORICAL_1M_MAX_BARS, winner.source);
        existing['1m'] = deepMerged;
      } else if (currentSource) {
        deepMerged = mergeBoundedMinuteBars(
          deepBars,
          barsFromSource(existing['1m'] ?? [], winner.source),
          HISTORICAL_1M_MAX_BARS,
          winner.source
        );
        existing['1m'] = deepMerged;
      } else {
        deepMerged = deepBars;
        existing['1m'] = deepBars;
      }
      this.barsBySymbol.set(sym, existing);
      this.seriesWriteLog(sym, 'deep_backfill', beforeDeep, gen);
      this.intradaySeedCache.set(sym, {
        supplier: winner.supplier,
        source: winner.source,
        bars: deepBars,
        coverage: winner.coverage,
        fetchedAtMs: Date.now(),
      });
      this.touchLastData(sym, 'historicalBars');
      this.alignStreamingBarsOwner(sym, winner.supplier);
      rtLog(
        'boundary-7.deep_backfill',
        `${sym} provider=${winner.supplier.name} source=${winner.source} received=${winner.coverage.barCount} ` +
          `retained=${deepBars.length} ${formatExtendedHistorySummary(deepBars)} ` +
          `days=${winner.coverage.regularUsableDays}/${winner.coverage.requestedTradingDays} ` +
          `pmDays=${winner.coverage.pmUsableDays} ahDays=${winner.coverage.ahUsableDays} complete=${winner.coverage.complete} ` +
          `upgraded=${upgraded} attempts=${attempts} duration=${winner.durationMs}ms ` +
          `deepCompleteMs=${Date.now() - startedMs} sinceRequestStartMs=${Date.now() - timing.requestStartMs}`
      );
      // Deep-phase boundaries for the seed record. These are what make it provable that a
      // slow deep walk did NOT delay the visible chart: `deepStartMs` is measured after the
      // paint, so any value here is time the chart already had bars.
      timing.deepCompleteMs = Date.now() - timing.requestStartMs;
      timing.barsAtDeepComplete = deepBars.length;
      rtLog(
        'boundary-7.seed_phase_timings',
        `${sym} fastCompleteMs=${timing.fastCompleteMs ?? -1} firstPaintMs=${timing.firstPaintMs ?? -1} ` +
          `deepStartMs=${timing.deepStartMs ?? -1} deepCompleteMs=${timing.deepCompleteMs ?? -1} ` +
          `barsAtFirstPaint=${timing.barsAtFirstPaint ?? -1} barsAtDeepComplete=${timing.barsAtDeepComplete ?? -1} ` +
          `provider=${winner.supplier.name}`
      );
      this.emitSupply();
    } catch (err) {
      rtLog('boundary-3.manager_error', `${sym} deep backfill ERR ${this.errorMessage(err)}`);
    } finally {
      this.deepBackfillInFlight.delete(sym);
    }
  }

  /**
   * Runtime audit for EVERY write to the stored/displayed 1m series (the root-cause
   * evidence trail for disappearing extended history): symbol, provider, source, reason,
   * generation, before/after bar count, before/after earliest/latest ET timestamp, and
   * whole-series PRE/RTH/AH bar counts.
   */
  private seriesWriteLog(
    symbol: string,
    reason: string,
    before: number,
    gen?: number
  ): void {
    const sym = this.normalize(symbol);
    const series = this.barsBySymbol.get(sym)?.['1m'] ?? [];
    if (series.length === 0 && before === 0) return; // empty-to-empty: nothing to audit
    const provider = this.intradayHistoryProviderBySymbol.get(sym)?.name ?? 'NONE';
    const source =
      this.intradayHistorySourceBySymbol.get(sym) ?? series[0]?.source ?? 'NONE';
    const stamp = (ts: number | null | undefined) =>
      ts === undefined || ts === null
        ? 'none'
        : ET_STAMP_FORMATTER.format(ts).replace(' ', 'T') + ' ET';
    let pma = 'pm=--- rth=--- ah=--- days=---';
    if (series.length > 0) {
      const cov = evaluateHistoricalBarCoverage(barsFromSource(series, source), source, Date.now());
      pma = `pm=${cov.premarketBars} rth=${cov.regularBars} ah=${cov.afterHoursBars} days=${cov.retainedTradingDays}`;
    }
    rtLog(
      'boundary-8.series_write',
      `${sym} reason=${reason} gen=${gen ?? this.dataGenBySymbol.get(sym) ?? 0} ` +
        `provider=${provider} source=${source} before=${before} after=${series.length} ` +
        `earliest=${stamp(series[0]?.timestamp)} latest=${stamp(series[series.length - 1]?.timestamp)} ${pma}`
    );
  }

  /** True when `gen` is still THIS symbol's current routing generation. */
  private isCurrentGeneration(symbol: string, gen: number): boolean {
    return (this.dataGenBySymbol.get(symbol) ?? 0) === gen;
  }

/**
 * Returns true when the INCOMING 1m series may replace/refresh the stored series for `sym`.
 *
 * D7 quality order (highest first): request health (`requestStatus`), RECENCY (newest ET
 * trading day present), CONTINUITY (no larger recent hole), then coverage score. So a larger
 * but OLDER dataset never outranks a smaller dataset with superior recent coverage, a
 * same-source refresh is quality-checked like any other (no unconditional bypass), and a
 * degraded (`fallback`/`failed`) request can never replace a healthier stored series.
 * Manual pins remain authoritative.
 */
  private intradaySeriesAtLeastAsGood(
    sym: string,
    incomingSource: string | null,
    incomingBars: readonly CandleBar[],
    manualPin = false,
    incomingStatus?: HistoricalRequestStatusValue
  ): boolean {
    if (!incomingSource) return true;
    // Adoption under a manual pin is unconditional, and that is correct: the incoming series
    // is the PINNED provider's, so it must be able to replace a stored series from some
    // other provider. The complementary rule — that a FOREIGN stored series may not survive
    // a pin at all — is enforced by enforceManualPinBarAuthority at the write boundaries.
    if (manualPin) return true;
    const stored = this.barsBySymbol.get(sym)?.['1m'] ?? [];
    const storedSource = this.intradayHistorySourceBySymbol.get(sym) ?? null;
    if (!storedSource || stored.length === 0) return true;
    if (incomingBars.length === 0) return false;
    const storedCov = evaluateHistoricalBarCoverage(
      barsFromSource(stored, storedSource),
      storedSource,
      Date.now()
    );
    const incomingCov = evaluateHistoricalBarCoverage(
      barsFromSource(incomingBars, incomingSource),
      incomingSource,
      Date.now()
    );
    // 1. Request health: a KNOWN degraded incoming must not replace a healthier stored
    //    series. An UNKNOWN incoming status is never silently treated as healthy, but it also
    //    does not block a genuine upgrade (providers such as Webull/Alpaca report none).
    const storedStatus = this.intradayCoverageBySymbol.get(sym)?.requestStatus;
    if (incomingStatus !== undefined && statusRank(incomingStatus) < statusRank(storedStatus)) {
      return false;
    }
    // 2. Recency: a MATERIALLY stale incoming (missing >= 2 recent weekdays the stored series
    //    already covers) never wins on row count, however many older days it carries.
    const storedLatest = storedCov.latestTradingDay ?? '';
    const incomingLatest = incomingCov.latestTradingDay ?? '';
    if (storedLatest && incomingLatest < storedLatest) {
      if (missingWeekdaysBetween(incomingLatest, storedLatest) >= 2) return false;
    }
    // 3. Continuity: an incomplete incoming with a LARGER recent hole than the stored series
    //    is a regression while it is not strictly newer (completeness remains dominant).
    if (
      !incomingCov.complete &&
      incomingLatest <= storedLatest &&
      incomingCov.maxTradingDayGap > storedCov.maxTradingDayGap
    ) {
      return false;
    }
    // 4. Coverage: adopt when complete, or when at least as good on the composite score.
    //    Same-source refreshes obey the SAME rule (there is no unconditional bypass).
    return incomingCov.complete || incomingCov.score >= storedCov.score;
  }

  // ---------------------------------------------------------------------------
  // Normalized fan-out (buffered for ALL watched symbols; UI emission only for the
  // DISPLAYED symbol so selection does not cross-contaminate other tickers)
  // ---------------------------------------------------------------------------

  private handleQuote(quote: Level1Quote, origin?: MarketDataProvider): void {
    const sym = this.normalize(quote.symbol);
    if (origin && this.subscriptions.get(sym)?.get('quotes') !== origin) {
      this.dropWrongOrigin(sym, 'quotes', quote.source ?? origin.name);
      return;
    }
    // FEED GATE (defense in depth): a row whose own feed stamp says it is not
    // full-market eligible never enters the canonical quote buffer, whatever the routing
    // map currently says. This makes 'no single-exchange last price / bid-ask on screen' a
    // property of the BUFFER, not merely of routing. Rejections are counted and reported,
    // never silently dropped.
    if (!this.admitCanonical(quote.feed, 'quotes', origin)) {
      this.rejectFeedRow(sym, 'quotes', quote.source ?? origin?.name ?? 'unknown', quote.feed);
      return;
    }
    countDataRateBoundary('manager.quoteState', sym);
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

  private handleBar(bar: CandleBar, origin?: MarketDataProvider): void {
    const sym = this.normalize(bar.symbol);
    const capability = bar.timeframe === 'D' ? 'historicalBars' : 'streamingBars';
    // Candle-pipeline audit, stage 1: a provider bar event arrived. No-op unless enabled.
    if (capability === 'streamingBars') recordPipelineAudit('provider', Date.now());
    if (origin && this.subscriptions.get(sym)?.get(capability) !== origin) {
      this.dropWrongOrigin(sym, capability, bar.source ?? origin.name);
      return;
    }
    // FEED GATE: a daily bar may legitimately arrive from a single-exchange feed (the
    // official daily OHLC is a consolidated statistic), but an intraday bar may not. This
    // is enforced per-row rather than per-provider, because one bootstrap payload can
    // carry both resolutions from the same feed.
    if (!this.admitCanonical(bar.feed, capability, origin, bar.timeframe)) {
      this.rejectFeedRow(sym, capability, bar.source ?? origin?.name ?? 'unknown', bar.feed, bar.timeframe);
      return;
    }
    if (bar.timeframe === '1m') countDataRateBoundary('manager.official1mState', sym);
    if (bar.timeframe === '1m') {
      const expectedSource = this.intradayHistorySourceBySymbol.get(sym);
      // FIX: Don't silently drop live bars when source mismatches. Instead, log the transition
      // and allow the new provider's bars through. The historical ownership gate handles
      // canonical source adoption; live bars must not be blocked by historical attribution.
      if (expectedSource && bar.source && bar.source !== expectedSource) {
        rtLog(
          'boundary-live.source_transition',
          `${sym} 1m live bar source=${bar.source} differs from historical source=${expectedSource} — accepting live bar`
        );
        // Allow the bar through; the historical ownership will re-sync on next recheck.
      }
      // An official provider bar owns this minute. A later print may still move
      // high/low/close, but must not add its size on top of the provider volume.
      const composed = this.tradeComposedMinuteBySymbol.get(sym);
      if (composed !== undefined && bar.timestamp >= composed) {
        this.tradeComposedMinuteBySymbol.delete(sym);
      }
      // FIX: Don't silently drop unsourced bars when expected source exists.
      // An unsourced bar from the current live provider is valid data.
      if (expectedSource && !bar.source) {
        const expectedProvider = this.intradayHistoryProviderBySymbol.get(sym);
        const liveProvider = this.subscriptions.get(sym)?.get('streamingBars') ?? null;
        if (expectedProvider && liveProvider && liveProvider !== expectedProvider) {
          rtLog(
            'boundary-live.source_transition',
            `${sym} 1m live bar unsourced but liveProvider=${liveProvider.name} differs from historical=${expectedProvider.name} — accepting`
          );
        }
      }
      const officialMinute = this.officialMinuteBySymbol.get(sym);
      if (officialMinute === undefined || bar.timestamp > officialMinute) {
        this.officialMinuteBySymbol.set(sym, bar.timestamp);
      }
    }
    // Candle-pipeline audit, stage 2: the row survived routing ownership and the feed
    // gate, so the subscription path — not the seed path — delivered it. No-op unless enabled.
    if (capability === 'streamingBars') recordPipelineAudit('subscription', Date.now());
    if (bar.timeframe === 'D') {
      // Daily history also lands here from any provider that streams day bars;
      // fold it into the day context series (seeded D history + live D bars).
      const merged = mergeDailySeries([bar], this.dailyBySymbol.get(sym) ?? []);
      this.dailyBySymbol.set(sym, merged);
      this.touchLastData(sym, 'historicalBars');
    }
    const series = this.barsBySymbol.get(sym) || {};
    const list = series[bar.timeframe] ? [...series[bar.timeframe]!] : [];
    if (bar.timeframe === '1m') {
      const cap = BAR_SERIES_CAP['1m'] ?? HISTORICAL_1M_MAX_BARS;
      const source = this.intradayHistorySourceBySymbol.get(sym) ?? bar.source;
      const beforeLive = list.length;
      const liveMerged = mergeBoundedMinuteBars(list, [bar], cap, source);
      series['1m'] = liveMerged;
      this.barsBySymbol.set(sym, series);
      this.seriesWriteLog(sym, 'live_bar', beforeLive);
    } else {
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
    }

    this.touchLastData(sym, 'streamingBars');
    // Candle-pipeline audit, stage 3: the store holds the bar. No-op unless enabled.
    if (bar.timeframe === '1m') recordPipelineAudit('store', Date.now(), bar.close, bar.timestamp);
    if (bar.timeframe === '1m') {
      this.watchedBarListeners.forEach((listener) => listener(bar));
    }
    if (this.selectedSymbol === sym) {
      if (bar.timeframe === '1m') {
        this.barListeners.forEach((listener) => listener(bar));
      }
      const key = `${sym}\u0000${bar.timeframe}`;
      const count = series[bar.timeframe]?.length ?? 0;
      const lastLogged = this.liveBarLogged.get(key) ?? 0;
      if (count >= lastLogged + 50) {
        this.liveBarLogged.set(key, count);
        rtLog('boundary-live.bar', `${sym} ${bar.timeframe} count=${count} source=${bar.source ?? 'unknown'}`);
      }
    }
  }

  /**
   * Move the current 1m candle from real prints. Alpaca's IEX stream delivers a completed
   * minute bar (`b`) about once a minute and no intra-minute bar updates (`u` = 0 in a
   * live capture), so a chart driven only by bar messages looks frozen between minutes.
   *
   * This does not invent OHLC: open/high/low/close/volume come only from prints that
   * actually arrived. When the provider later sends that minute's bar, `handleBar`
   * replaces the composed bar and clears the composed-minute flag so volume is not
   * double-counted. A print older than the series tail is ignored.
   */
  private applyTradeToFormingMinute(trade: MarketDataTrade): CandleBar | null {
    const sym = this.normalize(trade.symbol);
    if (!Number.isFinite(trade.price) || trade.price <= 0) return null;
    if (!Number.isFinite(trade.timestamp) || trade.timestamp <= 0) return null;

    const expectedSource = this.intradayHistorySourceBySymbol.get(sym);
    if (expectedSource && trade.source && trade.source !== expectedSource) return null;
    if (expectedSource && !trade.source) return null;

    const series = this.barsBySymbol.get(sym);
    const list = series?.['1m'];
    if (!list || list.length === 0) return null;

    const minuteTs = Math.floor(trade.timestamp / 60_000) * 60_000;
    const officialMinute = this.officialMinuteBySymbol.get(sym);
    if (officialMinute !== undefined && minuteTs <= officialMinute) return null;
    const last = list[list.length - 1];
    if (!Number.isFinite(last.timestamp) || minuteTs < last.timestamp) return null;
    if (expectedSource && last.source && last.source !== expectedSource) return null;

    const size = Number.isFinite(trade.size) && trade.size > 0 ? trade.size : 0;
    const source = expectedSource ?? trade.source ?? last.source;
    const composed = this.tradeComposedMinuteBySymbol.get(sym) === minuteTs;
    let nextBar: CandleBar;

    if (minuteTs === last.timestamp && composed) {
      nextBar = {
        ...last,
        high: Math.max(last.high, trade.price),
        low: Math.min(last.low, trade.price),
        close: trade.price,
        volume: last.volume + size,
        source: source ?? last.source,
      };
    } else if (minuteTs === last.timestamp) {
      const high = Math.max(last.high, trade.price);
      const low = Math.min(last.low, trade.price);
      if (high === last.high && low === last.low && last.close === trade.price) return null;
      nextBar = { ...last, high, low, close: trade.price };
    } else {
      nextBar = {
        symbol: sym,
        timeframe: '1m',
        timestamp: minuteTs,
        open: trade.price,
        high: trade.price,
        low: trade.price,
        close: trade.price,
        volume: size,
        source,
      };
      this.tradeComposedMinuteBySymbol.set(sym, minuteTs);
      rtLog(
        'boundary-live.forming',
        `${sym} minute=${new Date(minuteTs).toISOString()} px=${trade.price} sz=${size} src=${source ?? 'unknown'}`
      );
    }

    const cap = BAR_SERIES_CAP['1m'] ?? HISTORICAL_1M_MAX_BARS;
    const nextList = minuteTs === last.timestamp
      ? [...list.slice(0, -1), nextBar]
      : [...list, nextBar];
    series['1m'] = nextList.length > cap ? nextList.slice(-cap) : nextList;
    this.barsBySymbol.set(sym, series);
    this.touchLastData(sym, 'streamingBars');
    return nextBar;
  }

  private handleTrade(trade: MarketDataTrade, origin?: MarketDataProvider): void {
    const t0 = performance.now();
    const sym = this.normalize(trade.symbol);
    // T&S audit: every print that reaches the manager. No-op unless enabled.
    recordTsIncoming();
    if (origin && this.subscriptions.get(sym)?.get('trades') !== origin) {
      // Not this symbol's canonical trades supplier. A MONITORING provider is still a
      // legitimate sender: its prints are real price observations, explicitly wanted for
      // monitoring and preliminary strategy evaluation, so they are admitted to the
      // monitoring surface ONLY. Any other non-canonical sender is ignored exactly as
      // before. Routing refusal alone must not make real data unreachable.
      if (
        !origin.getStatus().connected ||
        origin.getCapabilities().trades !== true ||
        this.isPrimaryFeedEligible(origin, 'trades')
      ) {
        // Never reached any buffer: a canonical rejection. No-op unless enabled.
        recordTsRejected();
        return;
      }
      this.rejectFeedRow(
        sym,
        'trades',
        trade.source ?? origin.name,
        trade.feed ?? providerFeed(origin)
      );
      // Diverted to monitoring, not the canonical tape: a canonical rejection.
      recordTsRejected();
      this.recordMonitoringPrint(sym, trade);
      return;
    }
    // FEED GATE: the primary Time & Sales tape must be full-market. A single-exchange
    // print is still delivered to the clearly-labelled monitoring surface below, but it
    // never enters the canonical print buffer, never updates the forming candle, and
    // never touches a strategy input.
    if (!this.admitCanonical(trade.feed, 'trades', origin)) {
      this.rejectFeedRow(sym, 'trades', trade.source ?? origin?.name ?? 'unknown', trade.feed);
      // Canonical rejection (the print survives on the monitoring surface only).
      recordTsRejected();
      this.recordMonitoringPrint(sym, trade);
      return;
    }
    countDataRateBoundary('manager.tradeState', sym);
    // Bounded print buffer. FAST PATH: a print at or after the current tail is already in
    // chronological order, so the common case avoids a full sort. An out-of-order print
    // (rare) still sorts. Either way every admitted print is preserved; only the buffer is
    // capped.
    const existing = this.tradesBySymbol.get(sym) ?? [];
    const tail = existing[existing.length - 1];
    const appended = [...existing, trade];
    const list =
      tail === undefined || trade.timestamp >= tail.timestamp
        ? appended
        : appended.sort((a, b) => a.timestamp - b.timestamp);
    this.tradesBySymbol.set(sym, list.length > TRADE_PRINT_CAP ? list.slice(-TRADE_PRINT_CAP) : list);

    // T&S audit: the print entered the canonical buffer. No-op unless enabled.
    recordTsAccepted();
    this.touchLastData(sym, 'trades');
    recordTsStatus(this.watchedSymbols.has(sym), sym, trade.timestamp, Date.now());
    const forming = this.applyTradeToFormingMinute(trade);
    if (forming) countDataRateBoundary('manager.formingMutation', sym);
    const selected = this.selectedSymbol === sym;
    if (selected) {
      this.tradeListeners.forEach((listener) => listener(trade));
      if (forming) this.barListeners.forEach((listener) => listener(forming));
    }
    // Bounded proof that REAL prints reached the manager buffer (first print per symbol,
    // then every 50th) and whether they were forwarded to the T&S listeners.
    const seen = (this.liveTradeLogged.get(sym) ?? 0) + 1;
    this.liveTradeLogged.set(sym, seen);
    if (seen === 1 || seen % 50 === 0) {
      rtLog(
        'boundary-live.trade',
        `${sym} prints=${seen} buffered=${this.tradesBySymbol.get(sym)?.length ?? 0} source=${trade.source ?? 'unknown'} price=${trade.price} size=${trade.size} ts=${new Date(trade.timestamp).toISOString()} selected=${selected} forwarded=${selected}`
      );
    }
    try { recordPipelineLatency('aggregate', sym, performance.now() - t0); } catch {}
  }

  private handleDepth(depth: Level2Depth, origin?: MarketDataProvider): void {
    const sym = this.normalize(depth.symbol);
    if (origin && this.subscriptions.get(sym)?.get('depth') !== origin) return;
    if (!this.admitCanonical(undefined, 'depth', origin)) {
      this.rejectFeedRow(sym, 'depth', depth.source ?? origin?.name ?? 'unknown', origin ? providerFeed(origin) : undefined);
      return;
    }
    this.depthBySymbol.set(sym, depth);

    // L2 layer 2/3 measurement (observation only, no effect on routing/delivery).
    countDataRateBoundary('manager.depthState', sym);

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
    // Real data arrival is the opposite of "resolved empty" â€” clear the flag so the UI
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
   * intervention. Capped at a couple of attempts per symbol lifetime â€” a persistently
   * failing channel never storms the gateway, and a provider reconnect re-routes
   * through `reapplyHistorical` anyway.
   */
  private scheduleSeedRetry(symbol: string): void {
    if (this.seedRetryScheduled.has(symbol)) return;
    const attempts = this.seedRetryAttempts.get(symbol) ?? 0;
    if (attempts >= 2) return;
    this.seedRetryScheduled.add(symbol);
    this.seedRetryAttempts.set(symbol, attempts + 1);
    const handle = setTimeout(() => {
      this.seedRetryScheduled.delete(symbol);
      this.seedRetryTimers.delete(symbol);
      if (!this.watchedSymbols.has(symbol)) return;
      void this.seedSymbol(symbol);
    }, 8000);
    this.seedRetryTimers.set(symbol, handle);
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

function composeDaily(day: DayContextSnapshot | null): CandleBar[] {
  if (!day) return [];
  return [day.prevDailyBar, day.dailyBar]
    .filter((bar): bar is CandleBar => bar !== null)
    .sort((a, b) => a.timestamp - b.timestamp);
}

/** ET (America/New_York) calendar-day key, e.g. `YYYY-MM-DD`. */
const DAILY_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function etDayKeyForDaily(timestampMs: number): string {
  return DAILY_DAY_FORMATTER.format(new Date(timestampMs));
}

/** Merge daily backfill with day-context / live daily bars; later bars win per ET date. */
function mergeDailySeries(history: readonly CandleBar[], extra: readonly CandleBar[]): CandleBar[] {
  const byDay = new Map<string, CandleBar>();
  for (const bar of history) byDay.set(etDayKeyForDaily(bar.timestamp), bar);
  for (const bar of extra) byDay.set(etDayKeyForDaily(bar.timestamp), bar);
  return Array.from(byDay.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-(BAR_SERIES_CAP.D ?? 800));
}

/** Merge seed history with live bars; later live bars win on timestamp collision. */
function mergeCandleSeries(seed: readonly CandleBar[], live: readonly CandleBar[]): CandleBar[] {
  const byTs = new Map<number, CandleBar>();
  for (const bar of seed) byTs.set(bar.timestamp, bar);
  for (const bar of live) byTs.set(bar.timestamp, bar);
  const merged = Array.from(byTs.values())
    .sort((a, b) => a.timestamp - b.timestamp);
  return retainRecentTradingDays(merged);
}
