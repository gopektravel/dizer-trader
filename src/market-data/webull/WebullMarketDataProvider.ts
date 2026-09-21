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
 * ROLE (informational advertising): Webull is the pre-market/backup LEVEL 1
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
  MarketDataCapabilities,
  MarketDataProviderStatus,
  Timeframe,
} from '../../types/marketData';
import {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  QuoteCallback,
} from '../MarketDataProvider';
import {
  WebullBar,
  WebullBarBootstrap,
  WebullQuote,
  WebullStreamSnapshot,
  WebullTrade,
} from './types';
import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../../broker/tradezero/mappers';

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
  private quoteListeners = new Set<QuoteCallback>();
  private statusListeners = new Set<(status: MarketDataProviderStatus) => void>();

  public async connect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.setStatus({
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: 'Webull backend unreachable. Run inside the Tauri shell.',
      });
      return;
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
    if (!isTauriRuntime()) return;
    const snapshot = await invoke<WebullStreamSnapshot>('webull_disconnect').catch(() => null);
    if (snapshot) this.applyStreamSnapshot(snapshot);
  }

  public getStatus(): MarketDataProviderStatus {
    return { ...this.status, symbolsSubscribed: [...this.status.symbolsSubscribed] };
  }

  public getCapabilities(): MarketDataCapabilities {
    // Honest declaration: Level 1 + historical bars only. The Webull backend module
    // does not exist yet in this milestone, so streaming bars and trade prints are NOT
    // declared (the frontend binds no webull:bar / webull:trade events) and Level 2
    // is never fabricated. Routing never falls back to Webull for those capabilities.
    return {
      quotes: true,
      historicalBars: true,
      streamingBars: false,
      trades: false,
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
    void invoke('webull_unsubscribe', { symbol: sym }).catch(() => undefined);
  }

  public subscribeBars(symbol: string, _timeframe: Timeframe): void {
    this.subscribeQuotes(symbol);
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
    // Honest timeframes: only 1m/5m are offered by the bootstrap. Never pretend to
    // backfill 10m/15m/1h/D (those require later aggregation and are never fabricated).
    let result: CandleBar[];
    if (timeframe === '5m') {
      result = fiveMinute;
    } else if (timeframe === '1m') {
      result = oneMinute;
    } else {
      return [];
    }
    return limit ? result.slice(-limit) : result;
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

  public onStatusChange(callback: (status: MarketDataProviderStatus) => void): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  private applyStreamSnapshot(snapshot: WebullStreamSnapshot): void {
    const connected = snapshot.state === 'CONNECTED' || snapshot.state === 'CONNECTING';
    this.setStatus({
      connected,
      dataQuality: connected ? 'DELAYED' : 'DISCONNECTED',
      symbolsSubscribed: snapshot.subscribedSymbols,
      errorMessage: snapshot.errorMessage ?? undefined,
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
  };
}
