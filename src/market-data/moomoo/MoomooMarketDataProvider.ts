/**
 * Paper Party – Moomoo/OpenD Market Data Provider (PRIMARY LEVEL 2)
 *
 * Thin frontend client over the Rust backend (src-tauri/src/moomoo), which owns
 * the local Moomoo OpenD gateway (OpenD default 127.0.0.1:11111) and the
 * authenticated OpenD session.
 *
 *   commands: moomoo_connect / moomoo_disconnect / moomoo_state / moomoo_subscribe
 *             / moomoo_unsubscribe / moomoo_get_bars / moomoo_get_snapshot
 *             / moomoo_subscribe_depth / moomoo_unsubscribe_depth
 *   events:   moomoo:state, moomoo:quote, moomoo:trade, moomoo:bar, moomoo:depth
 *
 * HONESTY CONTRACT (identical to Alpaca/Moomoo discipline):
 *  - Credentials NEVER appear here or anywhere in the frontend; OpenD holds the
 *  - Level 2 depth is ONLY what OpenD's ORDER_BOOK entitlement actually pushed.
 *    This provider NEVER fabricates a book, NEVER invents order counts/exchanges,
 *    and NEVER pretends depth exists when it doesn't.
 *  - dataQuality is REALTIME/DELAYED/DISCONNECTED exactly what the backend
 *    self-reports; it is never synthesized, and Level 2 is never silently
 *    substituted with a Level 1 tape.
 *  - Level 2 depth is NEVER silently substituted with the Level 1 tape.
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
} from '../../types/marketData';
import {
  BarCallback,
  DepthCallback,
  HistoricalRequestStatus,
  MarketDataProvider,
  MarketDataStatusCallback,
  QuoteCallback,
  TradeCallback,
} from '../MarketDataProvider';
import {
  MoomooBar,
  MoomooBarBootstrap,
  MoomooBarChannelStatus,
  MoomooLevel2Depth,
  MoomooOpenDState,
  MoomooQuote,
  MoomooSnapshot,
  MoomooStreamSnapshot,
  MoomooTrade,
  normalizeOpdState,
} from './types';
import { BoundedReconnect } from '../reconnect';
import { classifyProviderFailure, HealthDiagnosis } from '../providerHealth';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../../broker/tradezero/mappers';
import { rtLog } from '../rtLog';
import { countDataRateBoundary } from '../dataRateProbe';
import { formatExtendedHistorySummary } from '../historicalBars';

interface MoomooQuoteState {
  symbol: string;
  lastQuote: MoomooQuote | null;
  lastTrade: MoomooTrade | null;
  lastTradePrice: number | null;
  lastTradeSize: number | null;
}

const EMPTY_MOOMOO_QUOTE_STATE: MoomooQuoteState = {
  symbol: '',
  lastQuote: null,
  lastTrade: null,
  lastTradePrice: null,
  lastTradeSize: null,
};

export class MoomooMarketDataProvider implements MarketDataProvider {
  public readonly name = 'Moomoo/OpenD';

  private quoteStates = new Map<string, MoomooQuoteState>();
  private barsBySymbol = new Map<string, Record<Timeframe, CandleBar[]>>();
  private daySnapshots = new Map<string, MoomooSnapshot>();
  /**
   * D3: per-symbol, per-timeframe REQUEST STATUS of the last historical fetch. Kept so the
   * manager can ask whether the bars it just received were a full success or a degraded
   * GetKL rescue — "returned bars" is not the same as "a complete request".
   */
  private readonly lastHistoricalStatuses = new Map<string, MoomooBarChannelStatus[]>();
  private quoteListeners = new Set<QuoteCallback>();
  private barListeners = new Set<BarCallback>();
  private depthListeners = new Set<DepthCallback>();
  private tradeListeners = new Set<TradeCallback>();
  private statusListeners = new Set<MarketDataStatusCallback>();

  /** symbol → last depth-subscription REQUEST failure (cleared on real depth / success). */
  private readonly depthSubErrors = new Map<string, string>();
  /** symbol → bounded retry timer for a failed depth subscription. */
  private readonly depthRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** L2 measurement counters (observation only, no effect on delivery). */
  private depthSeen = 0;
  private depthFirstTs: number | null = null;

  /**
   * symbol → count of ticker events REJECTED from the canonical tape because the provider
   * declared them non-executions (or this build could not classify them).
   *
   * Kept because a silent rejection is indistinguishable from a quiet market — the exact
   * failure mode the whole execution gate would otherwise hide.
   */
  private readonly moomooNonExecutions = new Map<string, number>();

  private listening = false;
  private bindPromise: Promise<UnlistenFn[]> | null = null;
  private unlistenFns: UnlistenFn[] = [];

  /**
   * M7 self-healing: bounded backoff reconnect loop, armed only inside the Tauri
   * runtime. The backend RESTARTS the OpenD gateway itself; this TS regime exists to
   * re-invoke `moomoo_connect` (idempotent) so the frontend cycle also heals after any
   * runtime failure — never spawning a second transport (backend `opend_lock` re-probe
   * guarantees a single OpenD instance).
   */
  private reconnectRegime: BoundedReconnect | null = null;
  /** DESIRED live subscriptions (what we asked for) — re-asserted after reconnect. */
  private readonly desiredQuoteSymbols = new Set<string>();
  private readonly desiredBarSymbols = new Set<string>();
  private readonly desiredDepthSymbols = new Set<string>();

  public status: MarketDataProviderStatus = {
    connected: false,
    providerName: 'Moomoo/OpenD',
    dataQuality: 'DISCONNECTED',
    symbolsSubscribed: [],
    errorMessage:
      'Moomoo OpenD backend in standby. Paper Party starts the OpenD gateway automatically; reconnecting will relaunch it if it stopped.',
    role: 'PRIMARY_L2',
    depthCapable: false,
  };

  private streamSnapshot: MoomooStreamSnapshot | null = null;
  /** Last logged subscribed-symbol signature (dedupes the CONNECTED state log). */
  private lastLoggedSubscribed = '';

  /**
   * Last surfaced non-CONNECTED OpenD gateway signal, as `state detail subscribed`.
   *
   * The backend re-publishes a stream snapshot on every poll, so a gateway that sits in
   * one non-CONNECTED state (typically `WAITING_FOR_LOGIN`, which waits on a HUMAN and is
   * deliberately never re-armed) arrives again and again with identical content. Acting on
   * every one of those was measured in the running app as a hot loop: 4,620 identical
   * `boundary-live.moomoo_state` lines out of 20,212 total, each one also pushing a fresh
   * status object through every listener and so re-rendering the UI. Re-surfacing an
   * unchanged state adds no information, so it is deduped here. The retry ARMING below is
   * deliberately still evaluated on every snapshot, because an unchanged state can become
   * actionable once its cooldown expires.
   */
  private lastSurfacedOpendSignal = '';

  async connect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage:
          'Moomoo OpenD gateway unreachable. Run via `npm run tauri dev` to reach the Rust data backend.',
      });
      return;
    }
    const healthy = await this.performConnectAttempt();
    if (!healthy) {
      // Boot-time failure (gateway down / not launched / connecting refused): keep
      // trying automatically with BOUNDED backoff. The regime re-arms itself after
      // every failed attempt and resets the moment the gateway is genuinely healthy.
      // WAITING_FOR_LOGIN is a human action and never re-armed (see performConnectAttempt).
      this.ensureReconnectRegime().schedule();
    }
  }

  /**
   * M7 recovery: manual [RETRY] bypassing any remaining backoff. Single-flight — a
   * concurrent automatic attempt coalesces onto the same in-flight connect.
   */
  async recoverConnection(): Promise<void> {
    if (!isTauriRuntime()) return;
    await this.ensureReconnectRegime().runNow();
  }

  /** True while reconnecting or waiting out an automatic bounded-backoff retry. */
  isRecovering(): boolean {
    return this.reconnectRegime?.active ?? false;
  }

  private ensureReconnectRegime(): BoundedReconnect {
    if (!this.reconnectRegime) {
      this.reconnectRegime = new BoundedReconnect(() => this.autoReconnectAttempt());
    }
    return this.reconnectRegime;
  }

  /**
   * ONE transport attempt: bind backend events, invoke `moomoo_connect` (idempotent —
   * never a second worker/OpenD), apply the authoritative snapshot. Returns true only
   * when genuinely healthy (gateway CONNECTED stream; OFFLINE/LOGIN-REQUIRED/RETRYING
   * all count as "still failing").
   */
  private async performConnectAttempt(): Promise<boolean> {
    await this.bindBackendEvents();
    const snapshot = await invoke<MoomooStreamSnapshot>('moomoo_connect').catch((err) => {
      const msg = this.errorMessage(err);
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: msg,
        statusLabel: opendLabelFromMessage(msg),
      });
      return null;
    });
    if (snapshot) this.applyStreamSnapshot(snapshot);
    return snapshot !== null && this.status.connected;
  }

  /** Auto-retry attempt: reconnect and re-assert every DESIRED subscription. */
  private async autoReconnectAttempt(): Promise<boolean> {
    const healthy = await this.performConnectAttempt();
    if (healthy) {
      this.reassertDesiredSubscriptions();
      this.reconnectRegime?.reset();
    }
    return healthy;
  }

  /**
   * All desired subscriptions are tracked in `desired*Symbols` and the backend restores
   * its own `sh.subscribed` on reconnect; re-asserting here is belt-and-braces so a
   * backend that lost its session state still recovers the EXACT set we want. All
   * re-issues are idempotent (backend dedupes per symbol).
   *
   * The outcome is reported as DELIVERED-OF-ATTEMPTED, never as the desired count. The
   * previous version logged the size of `desired*Symbols` while discarding every rejection
   * with `.catch(() => undefined)`, so a reconnect in which nothing was actually restored
   * still printed `restored 2 quotes/2 bars/2 depth`. That false success is what let the
   * stale-recovery loop run 70 times against a gateway that was not logged in: the log
   * said recovery worked, so nothing escalated, and the feed stayed empty.
   */
  private reassertDesiredSubscriptions(): void {
    interface Attempt {
      kind: 'quotes' | 'bars' | 'depth';
      symbol: string;
      promise: Promise<MoomooStreamSnapshot>;
    }
    const attempts: Attempt[] = [
      ...[...this.desiredQuoteSymbols].map((symbol) => ({
        kind: 'quotes' as const,
        symbol,
        promise: invoke<MoomooStreamSnapshot>('moomoo_subscribe', { args: { symbol } }),
      })),
      ...[...this.desiredBarSymbols].map((symbol) => ({
        kind: 'bars' as const,
        symbol,
        promise: invoke<MoomooStreamSnapshot>('moomoo_subscribe_bars', { args: { symbol } }),
      })),
      ...[...this.desiredDepthSymbols].map((symbol) => ({
        kind: 'depth' as const,
        symbol,
        promise: invoke<MoomooStreamSnapshot>('moomoo_subscribe_depth', { args: { symbol } }),
      })),
    ];
    if (attempts.length === 0) return;

    const done = { quotes: 0, bars: 0, depth: 0 } as Record<Attempt['kind'], number>;
    const wanted = { quotes: 0, bars: 0, depth: 0 } as Record<Attempt['kind'], number>;
    const failures: string[] = [];
    for (const a of attempts) wanted[a.kind] += 1;

    void Promise.all(
      attempts.map((a) =>
        a.promise
          .then((s) => {
            done[a.kind] += 1;
            this.applyStreamSnapshot(s);
          })
          .catch((e: unknown) => {
            failures.push(`${a.symbol}:${this.errorMessage(e)}`);
          })
      )
    ).then(() => {
      const summary =
        `restored ${done.quotes}/${wanted.quotes} quotes, ` +
        `${done.bars}/${wanted.bars} bars, ` +
        `${done.depth}/${wanted.depth} depth`;
      if (failures.length > 0) {
        rtLog(
          'boundary-live.moomoo_resub',
          `${summary} — ${failures.length} FAILED (${failures.slice(0, 3).join(' | ')})`
        );
      } else {
        rtLog('boundary-live.moomoo_resub', summary);
      }
    });
  }

  async disconnect(): Promise<void> {
    this.reconnectRegime?.cancel();
    this.depthSubErrors.clear();
    for (const t of this.depthRetryTimers.values()) clearTimeout(t);
    this.depthRetryTimers.clear();
    if (!isTauriRuntime()) {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        symbolsSubscribed: [],
      });
      return;
    }
    await invoke<MoomooStreamSnapshot>('moomoo_disconnect')
      .then((s) => this.applyStreamSnapshot(s))
      .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
    if (this.bindPromise) {
      try { await this.bindPromise; } catch { /* listeners already unbound */ }
    }
    if (this.listening) {
      this.unlistenFns.forEach((fn) => fn());
      this.unlistenFns = [];
      this.listening = false;
    }
  }

  getStatus(): MarketDataProviderStatus {
    return { ...this.status, symbolsSubscribed: [...this.status.symbolsSubscribed] };
  }

  getCapabilities(): MarketDataCapabilities {
    return {
      quotes: true,
      historicalBars: true,
      streamingBars: true,
      trades: true,
      depth: true,
    };
  }

  /**
   * Moomoo/OpenD serves consolidated US market data through the broker's own feed, so
   * every capability it declares is full-market eligible.
   */
  getFeed(): MarketDataFeed {
    return 'CONSOLIDATED';
  }

  getWarningMessage(): string | undefined {
    return this.streamSnapshot?.warningMessage ?? undefined;
  }

  /**
   * D3: the honest REQUEST STATUS of the last historical fetch for (symbol, timeframe).
   * `fallback`/`failed` are degraded and must not be treated as ordinary success. Returns
   * `null` when nothing has been fetched yet for the symbol.
   */
  getHistoricalRequestStatus(symbol: string, timeframe: Timeframe): HistoricalRequestStatus | null {
    const sym = symbol.trim().toUpperCase();
    const list = this.lastHistoricalStatuses.get(sym);
    if (!list || list.length === 0) return null;
    const key = timeframe === 'D' ? 'D' : timeframe === '5m' ? '5m' : '1m';
    const found = list.find((s) => s.timeframe === key);
    if (!found) return null;
    return { status: found.status, detail: found.detail, bars: found.bars };
  }

  /**
   * Current OpenD gateway lifecycle (normalized enum — handles both the backend's
   * space-form labels and the underscore form). 'CONNECTED' is the default until a
   * snapshot says otherwise, so the chip never alarms before the first backend contact.
   */
  getOpenDState(): MoomooOpenDState {
    return normalizeOpdState(
      this.streamSnapshot?.opendState ??
        this.status.statusLabel ??
        'CONNECTED'
    );
  }

  subscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredQuoteSymbols.add(sym);
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
    }
    void invoke<MoomooStreamSnapshot>('moomoo_subscribe', { args: { symbol: sym } })
      .then((s) => this.applyStreamSnapshot(s))
      .catch((err) =>
        this.recordCapabilityFailure(this.errorMessage(err), 'quotes')
      );
  }

  unsubscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredQuoteSymbols.delete(sym);
    this.quoteStates.delete(sym);
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe', { args: { symbol: sym } })
      .then((s) => this.applyStreamSnapshot(s))
      .catch(() => undefined);
  }

  subscribeBars(symbol: string, timeframe: Timeframe): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (timeframe === '1m' || timeframe === '5m') {
      this.desiredBarSymbols.add(sym);
      this.subscribeQuotes(symbol);
      // KL subscription unlocks QOT_GET_KL (recent bars) and QOT_UPDATE_KL live pushes.
      void invoke<MoomooStreamSnapshot>('moomoo_subscribe_bars', { args: { symbol: sym } })
        .then((s) => this.applyStreamSnapshot(s))
        .catch((err) =>
          // KL subscription rejection. A session-scoped decline here must NOT poison the
          // bars capability: the historical REST path is independent of the live KL
          // subscription, so a rejected live push must never surrender historical ownership.
          this.recordCapabilityFailure(this.errorMessage(err), 'streamingBars')
        );
    }
  }

  unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (timeframe === '1m' || timeframe === '5m') {
      this.desiredBarSymbols.delete(sym);
      this.unsubscribeQuotes(symbol);
      void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe_bars', { args: { symbol: sym } })
        .catch(() => undefined);
    }
  }

  subscribeDepth(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredDepthSymbols.add(sym);
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
    }
    void this.openDepth(sym, 0);
  }

  /**
   * Opens the ORDER_BOOK subscription with a BOUNDED retry: a temporary gateway blip
   * must not permanently kill the ladder. A persistent failure is recorded so the
   * supply layer can honestly surface the depth subscription ERROR.
   */
  private async openDepth(sym: string, attempt: number): Promise<void> {
    try {
      const s = await invoke<MoomooStreamSnapshot>('moomoo_subscribe_depth', {
        args: { symbol: sym },
      });
      this.applyStreamSnapshot(s);
      this.clearDepthError(sym);
      // ORDER_BOOK is healthy again for this symbol, so any prior session decline or
      // capability error on the depth scope is genuinely resolved.
      this.clearCapabilityFailure('depth');
    } catch (err) {
      const msg = this.errorMessage(err);
      // D18 ROOT CAUSE FIX. A session-scoped decline ("Failed to retrieve US stock
      // overnight session status.") MUST NOT be written as a provider error: doing so
      // sailed through `shouldYieldHistoricalOwnership`'s `incumbent-reports-error` and
      // surrendered canonical historical ownership — stopping the current-day 1m channel
      // — because an overnight LADDER subscription was politely declined.
      //
      // The failure is still recorded per-symbol for honest UI, and the diagnosis drives
      // whether the provider status is marked as a fault at all.
      const diagnosis = this.recordCapabilityFailure(msg, 'depth');
      if (diagnosis.isFault) {
        this.depthSubErrors.set(sym, msg);
      } else {
        // Not a fault: keep the per-symbol detail for the ladder's own messaging, but do
        // not let it read as a provider failure.
        this.depthSubErrors.set(sym, msg);
      }
      // Retry only for a genuinely retryable condition. A session decline is retryable,
      // but retrying it immediately buys nothing — eligibility changes with the SESSION,
      // not with a 4s timer — so it is left to the session-driven re-assert instead of
      // consuming three attempts and three log lines per symbol.
      if (diagnosis.isFault && attempt < 2 && this.status.connected) {
        const timer = setTimeout(() => {
          this.depthRetryTimers.delete(sym);
          void this.openDepth(sym, attempt + 1);
        }, 4000);
        this.depthRetryTimers.set(sym, timer);
      } else {
        this.depthRetryTimers.delete(sym);
      }
    }
  }

  /** Last depth-subscription FAILURE for `symbol`, or undefined when healthy. */
  getDepthError(symbol: string): string | undefined {
    const sym = symbol.trim().toUpperCase();
    return this.depthSubErrors.get(sym) ?? undefined;
  }

  private clearDepthError(sym: string): void {
    this.depthSubErrors.delete(sym);
    const t = this.depthRetryTimers.get(sym);
    if (t) {
      clearTimeout(t);
      this.depthRetryTimers.delete(sym);
    }
  }

  unsubscribeDepth(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredDepthSymbols.delete(sym);
    this.clearDepthError(sym);
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe_depth', { args: { symbol: sym } })
      .then((s) => this.applyStreamSnapshot(s))
      .catch(() => undefined);
  }

  async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return [];
    // Request ONLY the channel this call returns. Every channel costs its own paced OpenD
    // round trip, and the intraday chart derives 10m from 1m, so fetching 5m alongside a 1m
    // paint is paid-for-and-discarded work that also consumes history quota the 21-day deep
    // walk needs. Callers of '5m' and of non-native timeframes keep the full bootstrap.
    const requestedKey: string = timeframe === 'D' ? 'D' : timeframe === '5m' ? '5m' : '1m';
    const channelFilter =
      timeframe === '1m' ? ['1m'] : timeframe === 'D' ? ['D'] : undefined;
    const bootstrap = await invoke<MoomooBarBootstrap>('moomoo_get_bars', {
      args: {
        symbol: sym,
        ...(startIso ? { startIso } : {}),
        ...(endIso ? { endIso } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(channelFilter ? { timeframes: channelFilter } : {}),
      },
    })
      .then((b) => {
        rtLog(
          'boundary-4.moomoo_request_ok',
          `${sym} 1m=${b.oneMinuteBars.length} 5m=${b.fiveMinuteBars.length} D=${b.dailyBars.length}`
        );
        return b;
      })
      .catch((err) => {
        const msg = this.errorMessage(err);
        rtLog('boundary-4.moomoo_request_err', `${sym} ERR ${msg}`);
        this.setStatus({ errorMessage: msg });
        throw new Error(msg);
      });
    const failed = new Map((bootstrap.errors ?? []).map((e) => [e.timeframe, e.detail]));
    this.lastHistoricalStatuses.set(sym, bootstrap.statuses ?? []);
    const one = bootstrap.oneMinuteBars.map(moomooBarToCandle);
    const five = bootstrap.fiveMinuteBars.map(moomooBarToCandle);
    const daily = bootstrap.dailyBars.map(moomooBarToCandle);
    rtLog(
      'boundary-6.moomoo_normalized',
      `${sym} ${formatExtendedHistorySummary(one)} 5m=${five.length} D=${daily.length} errors=${bootstrap.errors?.length ?? 0}`
    );
    const series: Record<Timeframe, CandleBar[]> =
      this.barsBySymbol.get(sym) || ({} as Record<Timeframe, CandleBar[]>);
    // A filtered bootstrap leaves the channels it did not request EMPTY (honest "skipped"),
    // so only overwrite a channel this call actually fetched — otherwise a narrow 1m request
    // would erase genuinely cached 5m/D bars.
    if (one.length > 0) series['1m'] = one;
    if (five.length > 0) series['5m'] = five;
    if (daily.length > 0) series['D'] = daily;
    this.barsBySymbol.set(sym, series);
    // Honest timeframes: the bootstrap offers 1m/5m/D only; anything else (10m/15m/1h)
    // requires later client-side aggregation and is never fabricated.
    let result: CandleBar[];
    if (timeframe === '5m') {
      result = five;
    } else if (timeframe === 'D') {
      result = daily;
    } else if (timeframe === '1m') {
      result = one;
    } else {
      return [];
    }
    if (limit) result = result.slice(-limit);
    // A REQUEST FAILURE for the requested channel must surface as ERROR, never as an
    // honest "no data" ([]) — the manager treats throws as errors and keeps NO DATA for
    // genuinely-empty deliveries only.
    const failure = result.length === 0 ? failed.get(requestedKey) : undefined;
    if (failure) {
      const msg = `${sym} ${requestedKey} backfill failed: ${failure}`;
      rtLog('boundary-4.moomoo_request_err', `${msg}`);
      this.setStatus({ errorMessage: msg });
      throw new Error(msg);
    }
    return result;
  }

  /**
   * Day context (daily + previous daily bars) from the OpenD snapshot. Parses the
   * normalized snapshot into a DAILY-series seed; honest nulls when the gateway has
   * not delivered a daily bar yet.
   */
  async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return null;
    const cached = this.daySnapshots.get(sym);
    if (cached) {
      return {
        dailyBar: cached.dailyBar ? moomooBarToCandle(cached.dailyBar) : null,
        prevDailyBar: cached.prevDailyBar ? moomooBarToCandle(cached.prevDailyBar) : null,
      };
    }
    const snapshot = await invoke<MoomooSnapshot | null>('moomoo_get_snapshot', { args: { symbol: sym } })
      .then((s) => {
        rtLog(
          'boundary-4.moomoo_snapshot',
          `${sym} dailyBar=${s?.dailyBar ? 'yes' : 'no'} prevDailyBar=${s?.prevDailyBar ? 'yes' : 'no'} lastQuote=${s?.lastQuote ? 'yes' : 'no'}`
        );
        return s;
      })
      .catch((err) => {
        const msg = this.errorMessage(err);
        rtLog('boundary-4.moomoo_snapshot_err', `${sym} ERR ${msg}`);
        this.setStatus({ errorMessage: msg });
        return null;
      });
    if (!snapshot) return null;
    this.daySnapshots.set(sym, snapshot);
    // Seed the L1 tape with the snapshot's last-known quote when no live push has
    // arrived yet (outside a live session OpenD pushes only blank BASIC_QOT frames,
    // so without this the tape would sit at '--' forever even though the gateway
    // snapshot carries real bid/ask/last). A genuine realtime push overwrites it.
    if (snapshot.lastQuote) {
      if (!this.quoteStates.has(sym)) {
        this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
      }
      const state = this.quoteStates.get(sym)!;
      if (!state.lastQuote) state.lastQuote = snapshot.lastQuote;
      const composed = this.composeQuote(sym, state);
      if (composed) this.quoteListeners.forEach((l) => l(composed));
    }
    return {
      dailyBar: snapshot.dailyBar ? moomooBarToCandle(snapshot.dailyBar) : null,
      prevDailyBar: snapshot.prevDailyBar ? moomooBarToCandle(snapshot.prevDailyBar) : null,
    };
  }

  onQuote(callback: QuoteCallback): () => void {
    this.quoteListeners.add(callback);
    return () => this.quoteListeners.delete(callback);
  }

  onBar(callback: BarCallback): () => void {
    this.barListeners.add(callback);
    return () => this.barListeners.delete(callback);
  }

  onDepth(callback: DepthCallback): () => void {
    this.depthListeners.add(callback);
    return () => this.depthListeners.delete(callback);
  }

  public onStatusChange(callback: MarketDataStatusCallback): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  public onTrade(callback: TradeCallback): () => void {
    this.tradeListeners.add(callback);
    return () => this.tradeListeners.delete(callback);
  }

  private async bindBackendEvents(): Promise<void> {
    if (!this.listening) {
      this.listening = true;
      try {
        this.bindPromise = Promise.all([
          listen<MoomooStreamSnapshot>('moomoo:state', (e) => this.applyStreamSnapshot(e.payload)),
          listen<MoomooQuote>('moomoo:quote', (e) => this.onMoomooQuote(e.payload)),
          listen<MoomooTrade>('moomoo:trade', (e) => this.onMoomooTrade(e.payload)),
          listen<MoomooBar>('moomoo:bar', (e) => this.onMoomooBar(e.payload)),
          listen<MoomooLevel2Depth>('moomoo:depth', (e) => this.onMoomooDepth(e.payload)),
        ]);
        this.unlistenFns = await this.bindPromise;
        this.bindPromise = null;
      } catch (err) {
        this.listening = false;
        void err;
      }
    }
  }

  private applyStreamSnapshot(snapshot: MoomooStreamSnapshot): void {
    this.streamSnapshot = snapshot;
    const sig = (snapshot.subscribedSymbols ?? []).join(',');
    if (snapshot.state === 'CONNECTED' && sig !== this.lastLoggedSubscribed) {
      this.lastLoggedSubscribed = sig;
      rtLog('boundary-live.moomoo_state', `CONNECTED subscribed=[${sig || 'none'}]`);
    }
    // OpenD gateway lifecycle is the provider's lifeline: below feeds flow only after
    // the gateway is CONNECTED *and* logged in. Until then surface the backend's honest
    // lifecycle states (OPEN D OFFLINE / STARTING OPEN D / OPEN D RETRYING /
    // WAITING FOR LOGIN) instead of pretending a DISCONNECTED feed is merely unverified.
    const raw = snapshot.opendState ?? 'CONNECTED';
    const opend = normalizeOpdState(raw);
    if (opend !== 'CONNECTED') {
      const detail =
        snapshot.opendDetail ??
        'The Moomoo OpenD gateway is not delivering data yet.';
      // Dedupe: an unchanged gateway state is surfaced ONCE, not on every poll. The
      // snapshot is re-published continuously, and `setStatus` has no dedupe of its own, so
      // without this a gateway parked in one state drives an unbounded log-and-render loop.
      const signal = `${raw} ${detail} ${sig}`;
      if (signal !== this.lastSurfacedOpendSignal) {
        this.lastSurfacedOpendSignal = signal;
        this.setStatus({
          connected: false,
          dataQuality: 'DISCONNECTED',
          symbolsSubscribed: snapshot.subscribedSymbols,
          errorMessage:
            opend === 'WAITING_FOR_LOGIN'
              ? (snapshot.opendDetail ?? 'MOOMOO — LOGIN REQUIRED: complete the OpenD interactive login in the OpenD console window, then reconnect.')
              : opend === 'OPEN_D_RETRYING'
                ? (snapshot.opendDetail ?? 'OPEN D RETRYING — Moomoo OpenD gateway exited; Paper Party is automatically relaunching it with bounded backoff.')
                : opend === 'OPEN_D_OFFLINE'
                  ? (snapshot.opendDetail ?? 'OPEN D OFFLINE — Moomoo OpenD gateway not reachable. Start OpenD or check its installation.')
                  : (snapshot.opendDetail ?? 'STARTING OPEN D — launching the local gateway…'),
          statusLabel: raw,
          role: 'PRIMARY_L2',
          depthCapable: false,
        });
        if (opend !== 'STARTING_OPEN_D') {
          rtLog('boundary-live.moomoo_state', `${opend} ${detail}`);
        }
      }
      // M7 self-healing: a DEAD or RETRYING gateway is a recoverable failure — schedule
      // a bounded-backoff connect (the backend relaunches OpenD itself; re-invoking
      // `moomoo_connect` re-arms the lifecycle, never a duplicate instance). A gateway
      // WAITING FOR LOGIN is a HUMAN action and STARTING is already progressing — never
      // a retry target, so this can never storm a login screen or a live launch.
      //
      // Deliberately OUTSIDE the dedupe: an already-surfaced state can still become
      // actionable once `ensureReconnectRegime`'s cooldown expires, so arming must keep
      // being evaluated rather than being skipped as "already seen".
      if (opend === 'OPEN_D_OFFLINE' || opend === 'OPEN_D_RETRYING') {
        this.ensureReconnectRegime().schedule();
      }
      return;
    }
    // A recovered gateway clears the dedupe, so if the SAME failure returns later it is
    // surfaced again rather than silently swallowed as "already seen".
    this.lastSurfacedOpendSignal = '';
    // A snapshot-level errorMessage describes the CONNECTED gateway as a whole, so it is
    // classified against the provider scope. A session decline carried here must not become
    // a provider fault either.
    const snapshotMessage = snapshot.errorMessage ?? undefined;
    const snapshotDiagnosis = classifyProviderFailure(snapshotMessage, {
      connected: snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING',
    });
    this.setStatus({
      connected: snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING',
      dataQuality: snapshot.state === 'CONNECTED'
        ? 'REALTIME'
        : snapshot.state === 'CONNECTING'
          ? 'DELAYED'
          : 'DISCONNECTED',
      symbolsSubscribed: snapshot.subscribedSymbols,
      // A session decline is surfaced as a state, never as an error message, so it cannot
      // reach the routing penalty or the historical-ownership gate as though it were a fault.
      errorMessage: snapshotDiagnosis.isFault ? snapshotMessage : undefined,
      healthState: snapshotDiagnosis.isFault ? snapshotDiagnosis.state : undefined,
      healthScope: snapshotDiagnosis.isFault ? undefined : undefined,
      healthRetryable: snapshotDiagnosis.isFault ? snapshotDiagnosis.retryable : undefined,
      statusLabel: undefined,
      role: 'PRIMARY_L2',
      depthCapable: snapshot.orderBookCapable ?? false,
    });
    // Genuinely healthy: cancel any armed retry and reset the backoff counter so the
    // next failure restarts from the short delay.
    this.reconnectRegime?.reset();
  }

  private onMoomooQuote(quote: MoomooQuote): void {
    const state = this.quoteStates.get(quote.symbol) || {
      ...EMPTY_MOOMOO_QUOTE_STATE,
      symbol: quote.symbol,
    };
    state.lastQuote = quote;
    this.quoteStates.set(quote.symbol, state);
    const composed = this.composeQuote(quote.symbol, state);
    if (composed) this.quoteListeners.forEach((l) => l(composed));
  }

  private onMoomooTrade(trade: MoomooTrade): void {
    // PROVIDER-SPECIFIC EXECUTION GATE (defense in depth).
    //
    // An OpenD Ticker push is not necessarily a trade: `NONE_AUTOMATCH` and the auction/
    // reference/derived-price types are provider-declared NON-executions. The backend already
    // admits only `EXECUTION` entries, and this is the second, independent check at the
    // normalization boundary — the place the brief requires the decision to live, so no
    // downstream consumer ever needs to understand Moomoo enums.
    //
    // Fails safe: an absent `kind` is treated as NOT verified-execution and is not emitted,
    // because admitting a non-trade fabricates a tape print and corrupts the forming candle,
    // whereas rejecting one only loses a print that the backend has already counted.
    if (trade.kind !== 'EXECUTION') {
      this.countMoomooNonExecution(trade);
      return;
    }
    const state = this.quoteStates.get(trade.symbol) || {
      ...EMPTY_MOOMOO_QUOTE_STATE,
      symbol: trade.symbol,
    };
    state.lastTrade = trade;
    state.lastTradePrice = trade.price;
    state.lastTradeSize = trade.size;
    this.quoteStates.set(trade.symbol, state);
    const composed = this.composeQuote(trade.symbol, state);
    if (composed) this.quoteListeners.forEach((l) => l(composed));
    const print: MarketDataTrade = {
      symbol: trade.symbol,
      source: 'Moomoo/OpenD',
      price: trade.price,
      size: trade.size,
      exchange: trade.exchange,
      condition: trade.condition,
      direction: trade.direction as number | undefined,
      timestamp: trade.timestampMs,
    };
    this.tradeListeners.forEach((l) => l(print));
  }

  /**
   * Records a rejected ticker event as a BOUNDED counter, never a per-event log line.
   *
   * A silent rejection is indistinguishable from a quiet tape, so the count is kept; but a
   * busy feed can produce thousands per minute, so only the first and every 500th are logged.
   * The raw `tickerType` is included so an unmapped provider value is diagnosable.
   */
  private countMoomooNonExecution(trade: MoomooTrade): void {
    const key = trade.symbol || 'UNKNOWN';
    const next = (this.moomooNonExecutions.get(key) ?? 0) + 1;
    this.moomooNonExecutions.set(key, next);
    if (next === 1 || next % 500 === 0) {
      rtLog(
        'boundary-live.moomoo_non_execution',
        `${key} rejected=${next} kind=${trade.kind ?? 'MISSING'} rawTickerType=${trade.tickerType ?? 'none'} ` +
          `price=${trade.price} size=${trade.size} (not an execution; excluded from the canonical tape)`
      );
    }
  }

  /** Rejected non-execution ticker events per symbol (diagnostics/tests). */
  getNonExecutionCount(symbol: string): number {
    return this.moomooNonExecutions.get(symbol.trim().toUpperCase()) ?? 0;
  }

  private onMoomooBar(bar: MoomooBar): void {
    const sym = bar.symbol;
    if (!sym) return;
    const timeframe: Timeframe = bar.timeframe === '5m' ? '5m' : bar.timeframe === 'D' ? 'D' : '1m';
    const series: Record<Timeframe, CandleBar[]> =
      this.barsBySymbol.get(sym) || ({} as Record<Timeframe, CandleBar[]>);
    const list = series[timeframe] || [];
    list.push(moomooBarToCandle(bar));
    list.sort((a, b) => a.timestamp - b.timestamp);
    series[timeframe] = list.slice(-390);
    this.barsBySymbol.set(sym, series);
    this.barListeners.forEach((l) => l(moomooBarToCandle(bar)));
  }

  private onMoomooDepth(depth: MoomooLevel2Depth): void {
    this.clearDepthError(depth.symbol);
    const normalized: Level2Depth = {
      symbol: depth.symbol,
      bids: depth.bids,
      asks: depth.asks,
      timestamp: depth.timestamp,
      source: 'Moomoo/OpenD',
    };
    // L2 layer 1/3 measurement (observation only). Counts the normalized depth the
    // backend ACTUALLY produced, and records the book shape so a stale-level or
    // crossed-book regression is visible in the log rather than inferred.
    countDataRateBoundary('provider.moomoo.depth', depth.symbol);
    this.depthSeen += 1;
    this.depthFirstTs ??= depth.timestamp;
    if (this.depthSeen === 1 || this.depthSeen % 50 === 0) {
      const bestBid = normalized.bids[0] ?? null;
      const bestAsk = normalized.asks[0] ?? null;
      rtLog(
        'boundary-10.l2_provider',
        `n=${this.depthSeen} sym=${normalized.symbol} bidLevels=${normalized.bids.length} askLevels=${normalized.asks.length} ` +
          `bestBid=${bestBid ? `${bestBid.price}x${bestBid.size}` : 'none'} bestAsk=${bestAsk ? `${bestAsk.price}x${bestAsk.size}` : 'none'} ` +
          `crossed=${bestBid && bestAsk ? bestBid.price >= bestAsk.price : 'n/a'} provider_ts=${new Date(depth.timestamp).toISOString()} ` +
          `ageMs=${Date.now() - depth.timestamp}`
      );
    }
    this.depthListeners.forEach((l) => l(normalized));
  }

  private composeQuote(symbol: string, state: MoomooQuoteState): Level1Quote | null {
    const quote = state.lastQuote;
    if (!quote) return null;
    const last = state.lastTradePrice ?? quote.ask;
    const lastSize = state.lastTradeSize ?? 0;
    const dailyBar = this.daySnapshots.get(symbol)?.dailyBar ?? null;
    const prevDailyBar = this.daySnapshots.get(symbol)?.prevDailyBar ?? null;
    const previousClose = prevDailyBar ? prevDailyBar.close : dailyBar ? dailyBar.open : 0;
    const changeAmount = previousClose > 0 ? last - previousClose : 0;
    const changePercent = previousClose > 0 ? (changeAmount / previousClose) * 100 : 0;

    return {
      symbol,
      bid: quote.bid,
      ask: quote.ask,
      bidSize: quote.bidSize,
      askSize: quote.askSize,
      last,
      lastSize,
      spread: quote.ask - quote.bid,
      volumeToday: dailyBar ? dailyBar.volume : 0,
      dayHigh: dailyBar ? dailyBar.high : 0,
      dayLow: dailyBar ? dailyBar.low : 0,
      dayOpen: dailyBar ? dailyBar.open : 0,
      previousClose,
      changeAmount,
      changePercent,
      timestamp: quote.timestampMs,
      source: 'Moomoo/OpenD',
    };
  }

  private setStatus(partial: Partial<MarketDataProviderStatus>): void {
    this.status = { ...this.status, ...partial };
    this.statusListeners.forEach((l) => l({ ...this.status }));
  }

  /**
   * Records a provider failure WITH its classification, for one capability scope.
   *
   * This is the single funnel for "something failed" in this provider. It exists so the
   * distinction between a session decline and a genuine fault is made exactly once, at the
   * point of failure where the raw message is still available, and is then carried
   * structurally to every consumer.
   *
   * A session decline deliberately does NOT become a provider fault:
   *  - `errorMessage` is NOT set, so `CapabilityRouting`'s -500 penalty and
   *    `shouldYieldHistoricalOwnership`'s `incumbent-reports-error` are both not triggered;
   *  - `connected`/`dataQuality` are left untouched, because the provider genuinely is up;
   *  - only `healthState` is set, so the condition is still honestly surfaced and can clear
   *    on its own when the session changes.
   *
   * A genuine fault behaves exactly as before, so failover is unchanged.
   */
  private recordCapabilityFailure(
    message: string,
    scope: MarketDataCapability,
    options?: { reconnectable?: boolean }
  ): HealthDiagnosis {
    const diagnosis = classifyProviderFailure(message, {
      connected: this.status.connected,
      scope,
    });
    if (!diagnosis.isFault) {
      // Session-scoped decline: honest, retryable, and NOT a fault anywhere downstream.
      this.setStatus({
        healthState: diagnosis.state,
        healthScope: scope,
        healthRetryable: true,
      });
      rtLog(
        'boundary-live.moomoo_session_ineligible',
        `${this.status.providerName} ${scope} NOT_ELIGIBLE_THIS_SESSION — "${message}" ` +
          `(provider stays healthy; ownership must not yield)`
      );
      return diagnosis;
    }
    this.setStatus({
      errorMessage: message,
      healthState: diagnosis.state,
      healthScope: scope,
      healthRetryable: diagnosis.retryable,
    });
    rtLog(
      'boundary-live.moomoo_capability_error',
      `${this.status.providerName} ${scope} ${diagnosis.state} — "${message}"`
    );
    void options;
    return diagnosis;
  }

  /**
   * Clears a previously recorded failure for `scope`, including a session decline.
   *
   * Recovery must be symmetric: a capability that becomes eligible again (the session
   * rolled over, the gateway came back) has to be able to return to HEALTHY, otherwise the
   * failure handling would be exactly the "too sticky" behaviour that is forbidden.
   */
  private clearCapabilityFailure(scope: MarketDataCapability): void {
    if (this.status.healthScope && this.status.healthScope !== scope) return;
    this.setStatus({
      errorMessage: undefined,
      healthState: undefined,
      healthScope: undefined,
      healthRetryable: undefined,
    });
  }

  private errorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

function moomooBarToCandle(bar: MoomooBar): CandleBar {
  return {
    symbol: bar.symbol,
    timeframe: bar.timeframe as CandleBar['timeframe'],
    timestamp: bar.timestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    vwap: bar.vwap ?? undefined,
    tradeCount: bar.tradeCount ?? undefined,
    source: 'Moomoo/OpenD',
  };
}

/**
 * Best-effort OpenD lifecycle label from a connect error message (used until the
 * backend's own `moomoo:state` snapshot lands with the authoritative `opendState`).
 */
function opendLabelFromMessage(msg: string): MoomooOpenDState | undefined {
  if (msg.includes('LOGIN REQUIRED')) return 'WAITING_FOR_LOGIN';
  if (msg.includes('STARTING OPEN D')) return 'STARTING_OPEN_D';
  if (msg.includes('OPEN D RETRYING')) return 'OPEN_D_RETRYING';
  if (msg.includes('OPEN D OFFLINE')) return 'OPEN_D_OFFLINE';
  return undefined;
}
