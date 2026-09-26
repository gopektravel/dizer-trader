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
  MoomooBarBootstrap,
  MoomooLevel2Depth,
  MoomooQuote,
  MoomooSnapshot,
  MoomooStreamSnapshot,
  MoomooTrade,
} from './types';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../../broker/tradezero/mappers';
import { rtLog } from '../rtLog';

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

  /** symbol → last depth-subscription REQUEST failure (cleared on real depth / success). */
  private readonly depthSubErrors = new Map<string, string>();
  /** symbol → bounded retry timer for a failed depth subscription. */
  private readonly depthRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
  /** Last logged subscribed-symbol signature (dedupes the CONNECTED state log). */
  private lastLoggedSubscribed = '';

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

  getWarningMessage(): string | undefined {
    return this.streamSnapshot?.warningMessage ?? undefined;
  }

  subscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_MOOMOO_QUOTE_STATE, symbol: sym });
    }
    void invoke<MoomooStreamSnapshot>('moomoo_subscribe', { args: { symbol: sym } })
      .then((s) => this.applyStreamSnapshot(s))
      .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
  }

  unsubscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.quoteStates.delete(sym);
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe', { args: { symbol: sym } })
      .then((s) => this.applyStreamSnapshot(s))
      .catch(() => undefined);
  }

  subscribeBars(symbol: string, timeframe: Timeframe): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (timeframe === '1m' || timeframe === '5m') {
      this.subscribeQuotes(symbol);
      // KL subscription unlocks QOT_GET_KL (recent bars) and QOT_UPDATE_KL live pushes.
      void invoke<MoomooStreamSnapshot>('moomoo_subscribe_bars', { args: { symbol: sym } })
        .then((s) => this.applyStreamSnapshot(s))
        .catch((err) => this.setStatus({ errorMessage: this.errorMessage(err) }));
    }
  }

  unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (timeframe === '1m' || timeframe === '5m') {
      this.unsubscribeQuotes(symbol);
      void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe_bars', { args: { symbol: sym } })
        .catch(() => undefined);
    }
  }

  subscribeDepth(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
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
    } catch (err) {
      const msg = this.errorMessage(err);
      this.depthSubErrors.set(sym, msg);
      this.setStatus({ errorMessage: msg });
      if (attempt < 2 && this.status.connected) {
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
    this.clearDepthError(sym);
    void invoke<MoomooStreamSnapshot>('moomoo_unsubscribe_depth', { args: { symbol: sym } })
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
    const bootstrap = await invoke<MoomooBarBootstrap>('moomoo_get_bars', {
      args: { symbol: sym },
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
        return null;
      });
    if (!bootstrap) return [];
    const failed = new Map((bootstrap.errors ?? []).map((e) => [e.timeframe, e.detail]));
    const one = bootstrap.oneMinuteBars.map(moomooBarToCandle);
    const five = bootstrap.fiveMinuteBars.map(moomooBarToCandle);
    const daily = bootstrap.dailyBars.map(moomooBarToCandle);
    rtLog(
      'boundary-6.moomoo_normalized',
      `${sym} 1m=${one.length} 5m=${five.length} D=${daily.length} errors=${bootstrap.errors?.length ?? 0}`
    );
    const series: Record<Timeframe, CandleBar[]> =
      this.barsBySymbol.get(sym) || ({} as Record<Timeframe, CandleBar[]>);
    series['1m'] = one;
    series['5m'] = five;
    series['D'] = daily;
    this.barsBySymbol.set(sym, series);
    // Honest timeframes: the bootstrap offers 1m/5m/D only; anything else (10m/15m/1h)
    // requires later client-side aggregation and is never fabricated.
    let result: CandleBar[];
    const requestedKey: string =
      timeframe === 'D' ? 'D' : timeframe === '5m' ? '5m' : '1m';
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
      direction: trade.direction as number | undefined,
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
    this.clearDepthError(depth.symbol);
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
      source: 'Moomoo/OpenD',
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
