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
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    const settled = await invoke<AlpacaStreamSnapshot>('alpaca_state').catch(() => null);
    if (settled) {
      this.applyStreamSnapshot(settled);
    }
  }

  public async disconnect(): Promise<void> {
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

  /**
   * Historical bootstrap. Free-plan REST bars are capped at the latest ~15 minutes by
   * Alpaca; the chart fills forward from live streamed 1m bars and the derived 5m.
   */
  public async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    _startIso?: string,
    _endIso?: string
  ): Promise<CandleBar[]> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return [];

    const bootstrap = await invoke<AlpacaBarBootstrap>('alpaca_get_bars', { symbol: sym })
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
        return null;
      });
    if (!bootstrap) return [];

    const oneMinute = bootstrap.oneMinuteBars.map(barToCandle);
    const fiveMinute = bootstrap.fiveMinuteBars.map(barToCandle);
    const daily = bootstrap.dailyBars.map(barToCandle);
    rtLog(
      'boundary-6.alpaca_normalized',
      `${sym} 1m=${oneMinute.length} 5m=${fiveMinute.length} D=${daily.length}`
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
      dailyBar: snapshot.dailyBar ? barToCandle(snapshot.dailyBar) : null,
      prevDailyBar: snapshot.prevDailyBar ? barToCandle(snapshot.prevDailyBar) : null,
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
      const dailyBar = barToCandle(snapshot.dailyBar);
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
  }

  private onAlpacaQuote(quote: AlpacaQuote): void {
    const state = this.quoteStates.get(quote.symbol) || { ...EMPTY_QUOTE_STATE };
    state.lastQuote = quote;
    this.quoteStates.set(quote.symbol, state);
    this.emitComposedQuote(quote.symbol, state, this.daySnapshots.get(quote.symbol) || null);
  }

  private onAlpacaTrade(trade: AlpacaTrade): void {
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
    };
    this.tradeListeners.forEach((listener) => listener(print));
  }

  private onAlpacaBar(bar: AlpacaBar): void {
    const sym = bar.symbol;
    if (!sym) return;
    const timeframe = bar.timeframe === 'D' ? 'D' : bar.timeframe === '5m' ? '5m' : '1m';
    const series = this.barsBySymbol.get(sym) || {};
    const list = [...(series[timeframe] || [])];

    const existingIndex = list.findIndex((b) => b.timestamp === bar.timestamp);
    if (existingIndex >= 0) {
      list[existingIndex] = bar as CandleBar;
    } else {
      list.push(bar as CandleBar);
      list.sort((a, b) => a.timestamp - b.timestamp);
    }
    series[timeframe] = list.slice(-390);
    this.barsBySymbol.set(sym, series);
    this.barListeners.forEach((listener) => listener(bar as CandleBar));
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

function barToCandle(bar: AlpacaBar): CandleBar {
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
  };
}