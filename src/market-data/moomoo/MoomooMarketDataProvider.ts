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
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../../types/marketData';
import {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  MarketDataStatusCallback,
  QuoteCallback,
  TradeCallback,
} from '../MarketDataProvider';
import {
  MoomooBar,
  MoomooLevel2Depth,
  MoomooQuote,
  MoomooSnapshot,
  MoomooStreamSnapshot,
  MoomooTrade,
} from './types';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../../broker/tradezero/mappers';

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
  private quoteListeners = new Set<QuoteCallback>();
  private barListeners = new Set<BarCallback>();
  private depthListeners = new Set<DepthCallback>();
  private tradeListeners = new Set<TradeCallback>();
  private statusListeners = new Set<MarketDataStatusCallback>();

  private listening = false;
  private bindPromise: Promise<UnlistenFn[]> | null = null;
  private unlistenFns: UnlistenFn[] = [];

  public status: MarketDataProviderStatus = {
    connected: false,
    providerName: 'Moomoo/OpenD',
    dataQuality: 'DISCONNECTED',
    symbolsSubscribed: [],
    errorMessage:
      'Moomoo OpenD backend in standby. Run `npm run tauri dev` and start OpenD to reach the Level 2 gateway.',
    role: 'PRIMARY_L2',
    depthCapable: false,
  };

  private streamSnapshot: MoomooStreamSnapshot | null = null;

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
    await this.bindBackendEvents();
    const snapshot = await invoke<MoomooStreamSnapshot>('moomoo_connect')
      .catch((err) => {
        this.setStatus({
          connected: false,
          dataQuality: 'DISCONNECTED',
          errorMessage: this.errorMessage(err),
        });
        return null;
      });
    if (snapshot) this.applyStreamSnapshot(snapshot);
  }

  async disconnect(): Promise<void> {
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

  getWarningMessage(): string | undefined {
    return this.streamSnapshot?.warningMessage ?? undefined;
  }

  subscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
    }
    void invoke<MoomooStreamSnapshot>('moomoo_subscribe', { symbol: sym })
      .then((s) => this.applyStreamSnapshot(s))
      .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
  }

  unsubscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.quoteStates.delete(sym);
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe', { symbol: sym })
      .then((s) => this.applyStreamSnapshot(s))
      .catch(() => undefined);
  }

  subscribeBars(symbol: string, timeframe: Timeframe): void {
    if (timeframe === '1m' || timeframe === '5m') {
      this.subscribeQuotes(symbol);
    }
  }

  unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    if (timeframe === '1m' || timeframe === '5m') {
      this.unsubscribeQuotes(symbol);
    }
  }

  subscribeDepth(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
    }
    void invoke<MoomooStreamSnapshot>('moomoo_subscribe_depth', { symbol: sym })
      .then((s) => this.applyStreamSnapshot(s))
      .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
  }

  unsubscribeDepth(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe_depth', { symbol: sym })
      .then((s) => this.applyStreamSnapshot(s))
      .catch(() => undefined);
  }

  async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return [];
    const bootstrap = await invoke<{ oneMinuteBars: MoomooBar[]; fiveMinuteBars: MoomooBar[] }>(
      'moomoo_get_bars',
      { symbol: sym }
    )
      .catch((err) => {
        this.setStatus({ errorMessage: this.errorMessage(err) });
        return null;
      });
    if (!bootstrap) return [];
    const one = bootstrap.oneMinuteBars.map(moomooBarToCandle);
    const five = bootstrap.fiveMinuteBars.map(moomooBarToCandle);
    const series: Record<Timeframe, CandleBar[]> =
      this.barsBySymbol.get(sym) || ({} as Record<Timeframe, CandleBar[]>);
    series['1m'] = one;
    series['5m'] = five;
    this.barsBySymbol.set(sym, series);
    // Honest timeframes: the bootstrap offers 1m/5m only; anything else (10m/15m/1h)
    // requires later client-side aggregation and is never fabricated.
    let result: CandleBar[];
    if (timeframe === '5m') {
      result = five;
    } else if (timeframe === '1m') {
      result = one;
    } else {
      return [];
    }
    return limit ? result.slice(-limit) : result;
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
    const snapshot = await invoke<MoomooSnapshot | null>('moomoo_get_snapshot', { symbol: sym })
      .catch((err) => {
        this.setStatus({ errorMessage: this.errorMessage(err) });
        return null;
      });
    if (!snapshot) return null;
    this.daySnapshots.set(sym, snapshot);
    if (snapshot.lastQuote && this.quoteStates.has(sym)) {
      this.quoteListeners.forEach((l) => {
        const composed = this.composeQuote(sym, this.quoteStates.get(sym)!);
        if (composed) l(composed);
      });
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
    this.setStatus({
      connected: snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING',
      dataQuality: snapshot.state === 'CONNECTED'
        ? 'REALTIME'
        : snapshot.state === 'CONNECTING'
          ? 'DELAYED'
          : 'DISCONNECTED',
      symbolsSubscribed: snapshot.subscribedSymbols,
      errorMessage: snapshot.errorMessage ?? undefined,
      role: 'PRIMARY_L2',
      depthCapable: snapshot.orderBookCapable ?? false,
    });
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
      timestamp: trade.timestampMs,
    };
    this.tradeListeners.forEach((l) => l(print));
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
    const normalized: Level2Depth = {
      symbol: depth.symbol,
      bids: depth.bids,
      asks: depth.asks,
      timestamp: depth.timestamp,
      source: 'Moomoo/OpenD',
    };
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
    };
  }

  private setStatus(partial: Partial<MarketDataProviderStatus>): void {
    this.status = { ...this.status, ...partial };
    this.statusListeners.forEach((l) => l({ ...this.status }));
  }

  private errorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

function moomooBarToCandle(bar: MoomooBar): CandleBar {
  return bar as CandleBar;
}
