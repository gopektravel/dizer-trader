/**
 * Paper Party - Webull Market Data Provider (Backend Client, LEVEL 1 BACKUP)
 *
 * THIN frontend client over the Rust backend (src-tauri/src/webull), which owns
 * the Webull session + streaming feed. Frontend surface mirrors Alpaca (M3):
 *
 *   commands: webull_connect / webull_disconnect / webull_state / webull_subscribe
 *             / webull_unsubscribe / webull_get_bars / webull_get_snapshot
 *   events:   webull:state, webull:quote, webull:trade, webull:bar
 *
 * M6: the frontend NOW consumes `webull:quote` + `webull:trade` (Trades are
 * declared). Bars are NOT consumed: `streamingBars` stays false because a Webull
 * bar stream for the current session has not been observed delivering end-to-end,
 * so routing never claims it can — honest NOT VERIFIED / UNAVAILABLE instead.
 *
 * ROLE (informational advertising): Webull is the pre-market/backup LEVEL 1 + T&S
 * source. It is DEPTH-IGNORANT by design:
 *   - It NEVER fabricates Level 2 depth; on Webull consumer plans Level 2
 *     entitlement is not reliably available across sessions.
 *   - It never secretly substitutes its L1 tape for Moomoo's L2 book, and it
 *     never pretends depth exists when it doesn't.
 *   - dataQuality is only ever DELAYED (honest) or DISCONNECTED/UNAVAILABLE when
 *     the backend is unreachable - never synthesized to REALTIME.
 *
 * Credentials NEVER appear here or in any frontend config; the backend reads
 * WEBULL_* secrets from its own environment.
 */

import {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  MarketDataCapabilities,
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../../types/marketData';
import {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  QuoteCallback,
  TradeCallback,
} from '../MarketDataProvider';
import {
  WebullBar,
  WebullBarBootstrap,
  WebullQuote,
  WebullSnapshot,
  WebullStreamSnapshot,
  WebullTrade,
} from './types';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../../broker/tradezero/mappers';
import { rtLog } from '../rtLog';

export interface WebullQuoteState {
  lastQuote: WebullQuote | null;
  lastTrade: WebullTrade | null;
  lastTradePrice: number | null;
  lastTradeSize: number | null;
}

const EMPTY_WEBULL_QUOTE_STATE: WebullQuoteState = {
  lastQuote: null,
  lastTrade: null,
  lastTradePrice: null,
  lastTradeSize: null,
};

export class WebullMarketDataProvider implements MarketDataProvider {
  public readonly name = 'Webull';

  private status: MarketDataProviderStatus = {
    connected: false,
    providerName: 'Webull',
    dataQuality: 'DISCONNECTED',
    symbolsSubscribed: [],
    errorMessage: 'Webull Level 1 backup feed is not connected.',
    role: 'BACKUP_L1',
    depthCapable: false,
  };

  private quoteStates = new Map<string, WebullQuoteState>();
  /** Cached REST day-context snapshots per symbol (feed L1 day stats + tape seed). */
  private snapshots = new Map<string, WebullSnapshot>();
  private quoteListeners = new Set<QuoteCallback>();
  private tradeListeners = new Set<TradeCallback>();
  private statusListeners = new Set<(status: MarketDataProviderStatus) => void>();

  private unlistenFns: UnlistenFn[] = [];
  private listening = false;
  private bindPromise: Promise<UnlistenFn[]> | null = null;

  public async connect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: 'Webull backend unreachable. Run inside the Tauri shell.',
      });
      return;
    }
    if (!this.listening) {
      await this.bindBackendEvents();
    }
    const snapshot = await invoke<WebullStreamSnapshot>('webull_connect').catch((err) => {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: this.errorMessage(err),
      });
      return null;
    });
    if (snapshot) this.applyStreamSnapshot(snapshot);
  }

  public async disconnect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.setStatus({ connected: false, dataQuality: 'DISCONNECTED', symbolsSubscribed: [] });
      return;
    }
    const snapshot = await invoke<WebullStreamSnapshot>('webull_disconnect').catch(() => null);
    if (snapshot) this.applyStreamSnapshot(snapshot);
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
    // Honest declaration: Level 1 quotes + trade prints + historical bars. Streaming
    // bars are NOT declared (no observed webull:bar delivery end-to-end) and Level 2
    // is never fabricated. Routing never falls back to Webull for those capabilities.
    return {
      quotes: true,
      historicalBars: true,
      streamingBars: false,
      trades: true,
      depth: false,
    };
  }

  public subscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    if (!this.quoteStates.has(sym)) {
      this.quoteStates.set(sym, { ...EMPTY_WEBULL_QUOTE_STATE });
    }
    void invoke('webull_subscribe', { symbol: sym }).catch((err) =>
      this.setStatus({ errorMessage: this.errorMessage(err) })
    );
  }

  public unsubscribeQuotes(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    this.quoteStates.delete(sym);
    this.snapshots.delete(sym);
    void invoke('webull_unsubscribe', { symbol: sym }).catch(() => undefined);
  }

  public subscribeBars(_symbol: string, _timeframe: Timeframe): void {
    this.subscribeQuotes(_symbol);
  }

  public unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    if (timeframe === '1m' || timeframe === '5m') this.unsubscribeQuotes(symbol);
  }

  public subscribeDepth(_symbol: string): void {
    // Webull consumer plans do not reliably carry Level 2 entitlement; never
    // pretend depth is available. Honest no-op.
    console.info('[Webull Market Data] Level 2 depth is not available on this backup feed.');
  }

  public unsubscribeDepth(_symbol: string): void {
    // no-op (see subscribeDepth)
  }

  public async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return [];
    const bootstrap = await invoke<WebullBarBootstrap>('webull_get_bars', { symbol: sym }).catch(
      (err) => {
        this.setStatus({ errorMessage: this.errorMessage(err) });
        return null;
      }
    );
    if (!bootstrap) return [];
    const oneMinute = bootstrap.oneMinuteBars.map(webullBarToCandle);
    const fiveMinute = bootstrap.fiveMinuteBars.map(webullBarToCandle);
    const daily = bootstrap.dailyBars.map(webullBarToCandle);
    // Honest timeframes: only 1m/5m/D are offered by the bootstrap. Never pretend to
    // backfill 10m/15m/1h (those require later aggregation and are never fabricated).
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

  public async getDaySnapshot(symbol: string): Promise<DayContextSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    if (!sym || !isTauriRuntime()) return null;
    const cached = this.snapshots.get(sym);
    if (cached) return { dailyBar: null, prevDailyBar: null };
    const snapshot = await invoke<WebullSnapshot | null>('webull_get_snapshot', { symbol: sym })
      .then((s) => {
        rtLog(
          'boundary-4.webull_snapshot',
          `${sym} lastQuote=${s?.lastQuote ? 'yes' : 'no'} OHLC=${s?.open != null ? 'yes' : 'no'}`
        );
        return s;
      })
      .catch((err) => {
        const msg = this.errorMessage(err);
        rtLog('boundary-4.webull_snapshot_err', `${sym} ERR ${msg}`);
        this.setStatus({ errorMessage: msg });
        return null;
      });
    if (!snapshot) return null;
    this.snapshots.set(sym, snapshot);
    // Seed the Level 1 tape with the snapshot's genuine bid/ask/last when no live push
    // has arrived yet (outside a session the MQTT feed pushes nothing, so without this
    // the tape would sit empty even though the REST snapshot carries a real book). A
    // genuine realtime push overwrites it.
    if (snapshot.lastQuote) {
      if (!this.quoteStates.has(sym)) {
        this.quoteStates.set(sym, { ...EMPTY_WEBULL_QUOTE_STATE });
      }
      const state = this.quoteStates.get(sym)!;
      if (!state.lastQuote) state.lastQuote = snapshot.lastQuote;
      const composed = this.composeQuote(sym, state);
      if (composed) this.quoteListeners.forEach((listener) => listener(composed));
    }
    // The DAILY series is authoritative from the REST D1 history (webull_get_bars); the
    // snapshot's OHLC is used for Level 1 day stats only — never fabricated into a candle
    // that could duplicate today's real D bar. Honest nulls here.
    return { dailyBar: null, prevDailyBar: null };
  }

  public onQuote(callback: QuoteCallback): () => void {
    this.quoteListeners.add(callback);
    return () => this.quoteListeners.delete(callback);
  }

  public onBar(_callback: BarCallback): () => void {
    return () => undefined;
  }

  public onDepth(_callback: DepthCallback): () => void {
    return () => undefined;
  }

  public onTrade(callback: TradeCallback): () => void {
    this.tradeListeners.add(callback);
    return () => this.tradeListeners.delete(callback);
  }

  public onStatusChange(callback: (status: MarketDataProviderStatus) => void): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  // ---------------------------------------------------------------------------
  // Backend event binding
  // ---------------------------------------------------------------------------

  private async bindBackendEvents(): Promise<void> {
    if (this.bindPromise) {
      await this.bindPromise;
      return;
    }
    this.listening = true;
    this.bindPromise = Promise.all([
      listen<WebullStreamSnapshot>('webull:state', (event) =>
        this.applyStreamSnapshot(event.payload)
      ),
      listen<WebullQuote>('webull:quote', (event) => this.onWebullQuote(event.payload)),
      listen<WebullTrade>('webull:trade', (event) => this.onWebullTrade(event.payload)),
    ]);
    try {
      this.unlistenFns = await this.bindPromise;
    } finally {
      this.bindPromise = null;
    }
  }

  private onWebullQuote(quote: WebullQuote): void {
    const state = this.quoteStates.get(quote.symbol) || { ...EMPTY_WEBULL_QUOTE_STATE };
    state.lastQuote = quote;
    this.quoteStates.set(quote.symbol, state);
    const composed = this.composeQuote(quote.symbol, state);
    if (composed) this.quoteListeners.forEach((listener) => listener(composed));
  }

  private onWebullTrade(trade: WebullTrade): void {
    const state = this.quoteStates.get(trade.symbol) || { ...EMPTY_WEBULL_QUOTE_STATE };
    state.lastTrade = trade;
    state.lastTradePrice = trade.price;
    state.lastTradeSize = trade.size;
    this.quoteStates.set(trade.symbol, state);
    const composed = this.composeQuote(trade.symbol, state);
    if (composed) this.quoteListeners.forEach((listener) => listener(composed));
    const print: MarketDataTrade = {
      symbol: trade.symbol,
      source: 'Webull',
      price: trade.price,
      size: trade.size,
      exchange: trade.exchange,
      condition: trade.condition || undefined,
      timestamp: trade.timestampMs,
    };
    this.tradeListeners.forEach((listener) => listener(print));
  }

  private composeQuote(symbol: string, state: WebullQuoteState): Level1Quote | null {
    const quote = state.lastQuote;
    if (!quote) return null;
    const last = state.lastTradePrice ?? quote.last ?? quote.ask;
    const lastSize = state.lastTradeSize ?? quote.lastSize ?? 0;
    const snap = this.snapshots.get(symbol);
    return {
      symbol,
      bid: quote.bid,
      ask: quote.ask,
      bidSize: quote.bidSize,
      askSize: quote.askSize,
      last,
      lastSize,
      spread: quote.ask - quote.bid,
      // Day stats come straight from the REST day-context snapshot (real values); any
      // field the backend did not supply stays an honest 0 (unknown), never invented.
      volumeToday: snap?.volume ?? 0,
      dayHigh: snap?.high ?? 0,
      dayLow: snap?.low ?? 0,
      dayOpen: snap?.open ?? 0,
      previousClose: snap?.previousClose ?? 0,
      changeAmount: snap?.change ?? 0,
      changePercent: snap?.changeRatio ?? 0,
      timestamp: quote.timestampMs,
      source: 'Webull',
    };
  }

  private applyStreamSnapshot(snapshot: WebullStreamSnapshot): void {
    const connected = snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING';
    this.setStatus({
      connected,
      dataQuality: connected ? 'DELAYED' : 'DISCONNECTED',
      symbolsSubscribed: snapshot.subscribedSymbols,
      errorMessage: snapshot.errorMessage ?? undefined,
      sessionPhase: snapshot.sessionPhase,
    });
  }

  private setStatus(partial: Partial<MarketDataProviderStatus>): void {
    this.status = { ...this.status, ...partial };
    this.statusListeners.forEach((listener) => listener({ ...this.status }));
  }

  private errorMessage(err: unknown): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

function webullBarToCandle(bar: WebullBar): CandleBar {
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
    source: 'Webull',
  };
}