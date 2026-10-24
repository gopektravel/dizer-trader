/**
 * Paper Party — Alpaca Market Data Provider (Rust Backend Client)
 *
 * Real Alpaca Market Data (IEX, free plan) is streamed by the Rust backend
 * (src-tauri/src/alpaca). This provider is a THIN frontend client over that backend:
 *
 *   commands:  alpaca_connect / alpaca_disconnect / alpaca_state / alpaca_subscribe
 *              / alpaca_unsubscribe / alpaca_get_bars / alpaca_get_snapshot
 *   events:    alpaca:state (StreamSnapshot), alpaca:quote, alpaca:trade, alpaca:bar
 *
 * Credentials NEVER appear here, in config, or anywhere in the JS bundle — the backend
 * consumes ALPACA_API_KEY / ALPACA_SECRET_KEY from the environment.
 *
 * Level 1 quotes are composed from the quote + latest trade + day snapshot (dailyBar /
 * prevDailyBar) so `Level1Quote` keeps its existing shape. Bid/ask sizes are already
 * normalized to shares by the backend.
 */

import {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  MarketDataStatusCallback,
  QuoteCallback,
  TradeCallback,
} from '../MarketDataProvider';
import {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  MarketDataCapabilities,
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../../types/marketData';
import { isTauriRuntime } from '../../broker/tradezero/mappers';
import {
  AlpacaBar,
  AlpacaBarBootstrap,
  AlpacaQuote,
  AlpacaSnapshot,
  AlpacaStreamSnapshot,
  AlpacaTrade,
} from './types';

import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { rtLog } from '../rtLog';
import { normalizeFeed } from '../feedEligibility';
import type { MarketDataFeed } from '../../types/marketData';
import { formatExtendedHistorySummary } from '../historicalBars';
import { BoundedReconnect } from '../reconnect';
import { countDataRateBoundary } from '../dataRateProbe';
import { createTradeIdDeduper } from '../tradeDedup';

interface AlpacaQuoteState {
  lastQuote: AlpacaQuote | null;
  lastTrade: AlpacaTrade | null;
  lastTradePrice: number | null;
  lastTradeSize: number | null;
}

const EMPTY_QUOTE_STATE: AlpacaQuoteState = {
  lastQuote: null,
  lastTrade: null,
  lastTradePrice: null,
  lastTradeSize: null,
};

export class AlpacaMarketDataProvider implements MarketDataProvider {
  public readonly name = 'Alpaca';

  private status: MarketDataProviderStatus = {
    connected: false,
    providerName: 'Alpaca',
    dataQuality: 'DISCONNECTED',
    symbolsSubscribed: [],
    errorMessage: 'Alpaca data backend in standby. Start the app inside the Tauri shell.',
  };

  private streamSnapshot: AlpacaStreamSnapshot | null = null;

  private quoteListeners = new Set<QuoteCallback>();
  private barListeners = new Set<BarCallback>();
  private depthListeners = new Set<DepthCallback>();
  private tradeListeners = new Set<TradeCallback>();
  private statusListeners = new Set<MarketDataStatusCallback>();

  private unlistenFns: UnlistenFn[] = [];
  private listening = false;
  /** In-flight `bindBackendEvents` so `disconnect()` can await binding before unlistening. */
  private bindPromise: Promise<UnlistenFn[]> | null = null;

  private quoteStates = new Map<string, AlpacaQuoteState>();
  /** Seeded/streamed bars by symbol; keyed by timeframe. */
  private barsBySymbol = new Map<string, Partial<Record<Timeframe, CandleBar[]>>>();
  private daySnapshots = new Map<string, AlpacaSnapshot>();
  /** Last logged subscribed-symbol signature (dedupes the CONNECTED state log). */
  private lastLoggedSubscribed = '';

  /**
   * Provider-native trade-id de-duplication. Alpaca's `trade_id` is a stable per-feed id, so a
   * replayed batch after a reconnect is dropped rather than double-counted. Only a repeated
   * ID is dropped — never "same price/size/timestamp".
   */
  private readonly tradeDedup = createTradeIdDeduper();

  /**
   * M7 self-healing: bounded backoff reconnect loop (active only inside the Tauri
   * runtime). Re-invokes `alpaca_connect` (idempotent — the backend replaces its
   * websocket transport, never spawning duplicates) and re-asserts desired subs.
   */
  private reconnectRegime: BoundedReconnect | null = null;
  /** DESIRED Level 1 subscriptions — what we asked for, re-asserted after reconnect. */
  private readonly desiredQuoteSymbols = new Set<string>();

  public async connect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage:
          'Alpaca backend unreachable. Run via `npm run tauri dev` to reach the Rust data backend.',
      });
      return;
    }
    const healthy = await this.performConnectAttempt();
    if (!healthy) {
      // Automatic bounded-backoff recovery (M7): keeps re-attempting until the backend
      // is genuinely connected; resets as soon as a later attempt lands healthy.
      this.ensureReconnectRegime().schedule();
    }
  }

  /** M7 manual [RETRY] bypassing any armed backoff (single-flight). */
  public async recoverConnection(): Promise<void> {
    if (!isTauriRuntime()) return;
    await this.ensureReconnectRegime().runNow();
  }

  /** True while reconnecting or waiting out an automatic bounded-backoff retry. */
  public isRecovering(): boolean {
    return this.reconnectRegime?.active ?? false;
  }

  private ensureReconnectRegime(): BoundedReconnect {
    if (!this.reconnectRegime) {
      this.reconnectRegime = new BoundedReconnect(() => this.autoReconnectAttempt());
    }
    return this.reconnectRegime;
  }

  /**
   * ONE transport attempt: bind events, invoke `alpaca_connect` (idempotent — the
   * backend replaces its transport, never spawning duplicates), apply the snapshot,
   * then settle via `alpaca_state` (guards the dev StrictMode remount race). Returns
   * true only when the feed is genuinely connected afterwards.
   */
  private async performConnectAttempt(): Promise<boolean> {
    if (!this.listening) {
      await this.bindBackendEvents();
    }
    const snapshot = await invoke<AlpacaStreamSnapshot>('alpaca_connect').catch((err) => {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: this.errorMessage(err),
      });
      return null;
    });
    if (snapshot) {
      this.applyStreamSnapshot(snapshot);
    }
    // The backend keeps emitting `alpaca:state`, but a transmit/registration race (most
    // often the dev-mode StrictMode remount) can drop the CONNECTED event. Pull the
    // authoritative state once shortly after connecting so the UI converges regardless.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const settled = await invoke<AlpacaStreamSnapshot>('alpaca_state').catch(() => null);
    if (settled) {
      this.applyStreamSnapshot(settled);
    }
    return this.status.connected;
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

  /** Re-issue every desired quote subscription after a transport heals. Idempotent. */
  private reassertDesiredSubscriptions(): void {
    for (const sym of this.desiredQuoteSymbols) {
      void invoke<AlpacaStreamSnapshot>('alpaca_subscribe', { symbol: sym })
        .then((snapshot) => this.applyStreamSnapshot(snapshot))
        .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
    }
    if (this.desiredQuoteSymbols.size > 0) {
      rtLog('boundary-live.alpaca_resub', `restored ${this.desiredQuoteSymbols.size} quotes`);
    }
  }

  public async disconnect(): Promise<void> {
    this.reconnectRegime?.cancel();
    if (!isTauriRuntime()) {
      this.setStatus({ connected: false, dataQuality: 'DISCONNECTED', symbolsSubscribed: [] });
      return;
    }
    const snapshot = await invoke<AlpacaStreamSnapshot>('alpaca_disconnect').catch(() => null);
    if (snapshot) {
      this.applyStreamSnapshot(snapshot);
    }
    // Wait for any in-flight event binding to finish so its unlisteners are actually
    // registered before we call them; otherwise listeners leak and every backend event
    // gets processed twice after a StrictMode remount.
    if (this.bindPromise) {
      try {
        await this.bindPromise;
      } catch {
        /* listeners still become available via the assigned array below */
      }
    }
    if (this.listening) {
      this.unlistenFns.forEach((unlisten) => unlisten());
      this.unlistenFns = [];
      this.listening = false;
    }
  }

  public getStatus(): MarketDataProviderStatus {
    return { ...this.status, symbolsSubscribed: [...this.status.symbolsSubscribed] };
  }

  public getCapabilities(): MarketDataCapabilities {
    return {
      quotes: true,
      historicalBars: true,
      streamingBars: true,
      trades: true,
      depth: false,
    };
  }

  /**
   * Feed class actually serving this connection, read from the backend's own stream
   * snapshot ('iex' on the free plan, 'sip' on a consolidated feed). Reported BEFORE
   * connect it falls back to the configured default so routing never assumes a feed the
   * gateway is not actually serving. Eligibility is decided from this value, never from
   * the provider's name, so a validated SIP feed is automatically unrestricted.
   */
  public getFeed(): MarketDataFeed {
    return normalizeFeed(this.streamSnapshot?.feed);
  }

  public getWarningMessage(): string | undefined {
    return this.streamSnapshot?.warningMessage ?? undefined;
  }

  /** Raw backend stream snapshot (state, feed, session phase, warnings) for UI chrome. */
  public getStreamSnapshot(): AlpacaStreamSnapshot | null {
    return this.streamSnapshot;
  }

  public subscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredQuoteSymbols.add(sym);
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_QUOTE_STATE });
    }
    void invoke<AlpacaStreamSnapshot>('alpaca_subscribe', { symbol: sym })
      .then((snapshot) => this.applyStreamSnapshot(snapshot))
      .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
  }

  public unsubscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.desiredQuoteSymbols.delete(sym);
    this.quoteStates.delete(sym);
    void invoke<AlpacaStreamSnapshot>('alpaca_unsubscribe', { symbol: sym })
      .then((snapshot) => this.applyStreamSnapshot(snapshot))
      .catch(() => undefined);
  }

  public subscribeBars(symbol: string, timeframe: Timeframe): void {
    // The backend streams 1-minute bars + derives 5m for every subscribed symbol;
    // timeframe separation happens client-side. Subscribing quotes covers bars too.
    if (timeframe !== '1m' && timeframe !== '5m') {
      console.info(
        `[Alpaca Market Data] ${timeframe} bars are not streamed natively; using derived 1m/5m series.`
      );
    }
    this.subscribeQuotes(symbol);
  }

  public unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    if (timeframe === '1m' || timeframe === '5m') {
      this.unsubscribeQuotes(symbol);
    }
  }

  public subscribeDepth(_symbol: string): void {
    // Level 2 depth is not part of this milestone; never pretend to deliver it.
    console.info('[Alpaca Market Data] Level 2 depth is not available on the free IEX plan.');
  }

  public unsubscribeDepth(_symbol: string): void {
    // no-op (see subscribeDepth)
  }

  /** Historical bootstrap; explicit ranges/limits are passed through for coverage-aware 1m requests. */
  public async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return [];

    const bootstrap = await invoke<AlpacaBarBootstrap>('alpaca_get_bars', {
      symbol: sym,
      ...(startIso ? { startIso } : {}),
      ...(endIso ? { endIso } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
      .then((b) => {
        rtLog(
          'boundary-4.alpaca_request_ok',
          `${sym} 1m=${b.oneMinuteBars.length} 5m=${b.fiveMinuteBars.length} D=${b.dailyBars.length}`
        );
        return b;
      })
      .catch((err) => {
        const msg = this.errorMessage(err);
        rtLog('boundary-4.alpaca_request_err', `${sym} ERR ${msg}`);
        console.warn(`[Alpaca Market Data] historical bars failed for ${sym}:`, msg);
        this.setStatus({ errorMessage: msg });
        throw new Error(msg);
      });

    // Feed stamp comes from the connected stream snapshot when the backend does not report a
    // per-bar feed, so every row carries its real feed class rather than an assumption.
    const feedHint = this.streamSnapshot?.feed;
    const toCandle = (bar: AlpacaBar): CandleBar => barToCandle(bar, feedHint);
    const oneMinute = bootstrap.oneMinuteBars.map(toCandle);
    const fiveMinute = bootstrap.fiveMinuteBars.map(toCandle);
    const daily = bootstrap.dailyBars.map(toCandle);
    rtLog(
      'boundary-6.alpaca_normalized',
      `${sym} ${formatExtendedHistorySummary(oneMinute)} 5m=${fiveMinute.length} D=${daily.length}`
    );
    this.barsBySymbol.set(sym, { '1m': oneMinute, '5m': fiveMinute, D: daily });
    // Honest timeframes: the free IEX bootstrap offers 1m/5m/D. Never pretend the
    // provider can backfill other timeframes (10m/15m/1h require later aggregation).
    let result: CandleBar[];
    if (timeframe === '5m') {
      result = fiveMinute;
    } else if (timeframe === 'D') {
      result = daily;
    } else if (timeframe === '1m') {
      result = oneMinute;
    } else {
      return [];
    }
    return limit ? result.slice(-limit) : result;
  }

  /**
   * Day context (daily + previous daily bars) used to seed the DAILY chart series and
   * Level 1 day stats. Reuses the cached snapshot; fetches on demand if absent.
   */
  public async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return null;
    const cached = this.daySnapshots.get(sym);
    const snapshot = cached ?? (await this.getSnapshot(sym));
    if (!snapshot) return null;
    return {
      dailyBar: snapshot.dailyBar ? barToCandle(snapshot.dailyBar, this.streamSnapshot?.feed) : null,
      prevDailyBar: snapshot.prevDailyBar ? barToCandle(snapshot.prevDailyBar, this.streamSnapshot?.feed) : null,
    };
  }

  /**
   * Day-context snapshot (latest quote/trade, minute/daily bars). Seeds the Level 1
   * day stats (open, high, low, volume, previous close) that the free IEX plan does
   * not expose through history.
   */
  public async getSnapshot(symbol: string): Promise<AlpacaSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return null;
    const snapshot = await invoke<AlpacaSnapshot>('alpaca_get_snapshot', { symbol: sym }).catch(
      (err) => {
        console.warn(`[Alpaca Market Data] snapshot failed for ${sym}:`, this.errorMessage(err));
        this.setStatus({ errorMessage: this.errorMessage(err) });
        return null;
      }
    );
    if (!snapshot) return null;

    this.daySnapshots.set(sym, snapshot);
    if (snapshot.dailyBar) {
      const series = this.barsBySymbol.get(sym) || {};
      const existing = series['D'] || [];
      const dailyBar = barToCandle(snapshot.dailyBar, this.streamSnapshot?.feed);
      if (!existing.some((b) => b.timestamp === dailyBar.timestamp)) {
        series['D'] = [...existing, dailyBar]
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-400);
      }
      this.barsBySymbol.set(sym, series);
    }
    const state = this.quoteStates.get(sym) || { ...EMPTY_QUOTE_STATE };
    if (snapshot.lastQuote) {
      state.lastQuote = snapshot.lastQuote as AlpacaQuote;
    }
    if (snapshot.lastTradePrice !== null) {
      state.lastTradePrice = snapshot.lastTradePrice;
      // Real share size of the latest REST trade — never substituted with the ask size.
      state.lastTradeSize = snapshot.lastTradeSize ?? 0;
    }
    this.quoteStates.set(sym, state);
    this.emitComposedQuote(sym, state, snapshot);
    return snapshot;
  }

  public onQuote(callback: QuoteCallback): () => void {
    this.quoteListeners.add(callback);
    return () => this.quoteListeners.delete(callback);
  }

  public onBar(callback: BarCallback): () => void {
    this.barListeners.add(callback);
    return () => this.barListeners.delete(callback);
  }

  public onDepth(callback: DepthCallback): () => void {
    this.depthListeners.add(callback);
    return () => this.depthListeners.delete(callback);
  }

  public onTrade(callback: TradeCallback): () => void {
    this.tradeListeners.add(callback);
    return () => this.tradeListeners.delete(callback);
  }

  public onStatusChange(callback: MarketDataStatusCallback): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  // ---------------------------------------------------------------------------
  // Backend event binding
  // ---------------------------------------------------------------------------

  private async bindBackendEvents(): Promise<void> {
    // Serialize concurrent binds (StrictMode remount can fire connect twice fast).
    if (this.bindPromise) {
      await this.bindPromise;
      return;
    }
    this.listening = true;
    this.bindPromise = Promise.all([
      listen<AlpacaStreamSnapshot>('alpaca:state', (event) =>
        this.applyStreamSnapshot(event.payload)
      ),
      listen<AlpacaQuote>('alpaca:quote', (event) => this.onAlpacaQuote(event.payload)),
      listen<AlpacaTrade>('alpaca:trade', (event) => this.onAlpacaTrade(event.payload)),
      listen<AlpacaBar>('alpaca:bar', (event) => this.onAlpacaBar(event.payload)),
    ]);
    try {
      this.unlistenFns = await this.bindPromise;
    } finally {
      this.bindPromise = null;
    }
  }

  private applyStreamSnapshot(snapshot: AlpacaStreamSnapshot): void {
    this.streamSnapshot = snapshot;
    const sig = (snapshot.subscribedSymbols ?? []).join(',');
    if (snapshot.state === 'CONNECTED' && sig !== this.lastLoggedSubscribed) {
      this.lastLoggedSubscribed = sig;
      rtLog('boundary-live.alpaca_state', `CONNECTED subscribed=[${sig || 'none'}]`);
    }
    const connected = snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING';
    const dataQuality = snapshot.state === 'CONNECTED' ? 'REALTIME' : 'DISCONNECTED';
    let errorMessage: string | undefined;
    if (snapshot.errorMessage) {
      errorMessage = snapshot.errorMessage;
    } else if (snapshot.state === 'ERROR') {
      errorMessage = 'Alpaca stream error (see backend log).';
    }
    this.setStatus({
      connected,
      dataQuality,
      symbolsSubscribed: snapshot.subscribedSymbols,
      errorMessage,
      sessionPhase: snapshot.sessionPhase,
    });
    // M7 self-healing: an ERROR/RECONNECTING backend means the transport dropped —
    // schedule a bounded-backoff reconnect (resets the moment the stream heals).
    // DISCONNECTED (idle/unsubscribed) and CONNECTING (backend already retrying) never
    // schedule, so a clean teardown or an in-progress backend cannot trigger a storm.
    if (snapshot.state === 'CONNECTED') {
      this.reconnectRegime?.reset();
    } else if (snapshot.state === 'ERROR' || snapshot.state === 'RECONNECTING') {
      this.ensureReconnectRegime().schedule();
    }
  }

  private onAlpacaQuote(quote: AlpacaQuote): void {
    countDataRateBoundary('provider.quote', quote.symbol);
    const state = this.quoteStates.get(quote.symbol) || { ...EMPTY_QUOTE_STATE };
    state.lastQuote = quote;
    this.quoteStates.set(quote.symbol, state);
    this.emitComposedQuote(quote.symbol, state, this.daySnapshots.get(quote.symbol) || null);
  }

  private onAlpacaTrade(trade: AlpacaTrade): void {
    // De-duplicate by the provider's own trade id BEFORE anything else, so a replayed batch
    // after a reconnect cannot double-count the print or the forming-candle volume.
    if (!this.tradeDedup.admit(trade.symbol, trade.tradeId)) return;
    countDataRateBoundary('provider.trade', trade.symbol);
    const state = this.quoteStates.get(trade.symbol) || { ...EMPTY_QUOTE_STATE };
    state.lastTrade = trade;
    state.lastTradePrice = trade.price;
    state.lastTradeSize = trade.size;
    this.quoteStates.set(trade.symbol, state);
    this.emitComposedQuote(trade.symbol, state, this.daySnapshots.get(trade.symbol) || null);
    const print: MarketDataTrade = {
      symbol: trade.symbol,
      source: 'Alpaca',
      price: trade.price,
      size: trade.size,
      exchange: trade.exchange,
      condition: trade.conditions.length > 0 ? trade.conditions.join(',') : undefined,
      timestamp: trade.timestampMs,
      // Feed identity on every print: an IEX print must never be readable as a
      // full-market execution signal.
      feed: normalizeFeed(trade.feed ?? this.streamSnapshot?.feed),
    };
    this.tradeListeners.forEach((listener) => listener(print));
  }

  private onAlpacaBar(bar: AlpacaBar): void {
    const sym = bar.symbol;
    if (!sym) return;
    countDataRateBoundary('provider.official1m', sym);
    // Stamp source here. The websocket payload is shape-compatible with CandleBar but
    // does not carry `source`; casting it through left live bars as source=unknown and
    // let them disagree with the Alpaca historical series.
    const candle = barToCandle(bar, this.streamSnapshot?.feed);
    const timeframe = candle.timeframe;
    const series = this.barsBySymbol.get(sym) || {};
    const list = [...(series[timeframe] || [])];

    const existingIndex = list.findIndex((b) => b.timestamp === candle.timestamp);
    if (existingIndex >= 0) {
      list[existingIndex] = candle;
    } else {
      list.push(candle);
      list.sort((a, b) => a.timestamp - b.timestamp);
    }
    series[timeframe] = list.slice(-390);
    this.barsBySymbol.set(sym, series);
    this.barListeners.forEach((listener) => listener(candle));
  }

  private emitComposedQuote(
    symbol: string,
    state: AlpacaQuoteState,
    snapshot: AlpacaSnapshot | null
  ): void {
    const quote = state.lastQuote;
    if (!quote) return;
    const last = state.lastTradePrice ?? quote.ask;
    const lastSize = state.lastTradeSize ?? 0;
    const dailyBar = snapshot?.dailyBar ?? null;
    const prevDailyBar = snapshot?.prevDailyBar ?? null;
    const previousClose = prevDailyBar ? prevDailyBar.close : dailyBar ? dailyBar.open : last;

    const changeAmount = previousClose > 0 ? last - previousClose : 0;
    const changePercent = previousClose > 0 ? (changeAmount / previousClose) * 100 : 0;

    const composed: Level1Quote = {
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
      source: 'Alpaca',
      // Feed identity on the quote: keeps a single-exchange last price from ever being
      // read as the market's last price.
      feed: normalizeFeed(quote.feed ?? this.streamSnapshot?.feed),
    };
    this.quoteListeners.forEach((listener) => listener(composed));
  }

  // ---------------------------------------------------------------------------
  // Status plumbing
  // ---------------------------------------------------------------------------

  private setStatus(partial: Partial<MarketDataProviderStatus>): void {
    this.status = { ...this.status, ...partial };
    this.notifyStatusChange();
  }

  private notifyStatusChange(): void {
    const current = this.getStatus();
    this.statusListeners.forEach((listener) => listener(current));
  }

  private errorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

function barToCandle(bar: AlpacaBar, feedHint?: string): CandleBar {
  return {
    symbol: bar.symbol,
    timeframe: bar.timeframe,
    timestamp: bar.timestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    vwap: bar.vwap ?? undefined,
    tradeCount: bar.tradeCount ?? undefined,
    source: 'Alpaca',
    // Feed identity travels with every row. On the free plan this is IEX (a
    // single-exchange feed); a separately validated SIP feed normalizes to CONSOLIDATED
    // and is therefore NOT subject to the single-exchange routing restriction.
    // The backend's own per-bar `feed` wins when present, else the connected stream's feed.
    feed: normalizeFeed(bar.feed ?? feedHint),
  };
}
