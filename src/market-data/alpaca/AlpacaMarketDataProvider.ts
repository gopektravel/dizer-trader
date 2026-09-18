/**
 * Paper Party — Alpaca Market Data Provider (Abstraction Stub)
 * 
 * Provides an independent market data stream via Alpaca's Market Data v2 API / WebSockets.
 * Feeds Level 1 quotes and minute bars into the UI, Charting, and Indicator engines
 * without coupling the application to Alpaca.
 */

import {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  MarketDataStatusCallback,
  QuoteCallback,
} from '../MarketDataProvider';
import {
  CandleBar,
  MarketDataProviderStatus,
  Timeframe,
} from '../../types/marketData';

export interface AlpacaMarketDataConfig {
  keyId: string;
  secretKey: string;
  streamUrl: string;
  baseUrl: string;
}

export class AlpacaMarketDataProvider implements MarketDataProvider {
  public readonly name = 'Alpaca';

  private config: AlpacaMarketDataConfig;
  private status: MarketDataProviderStatus = {
    connected: false,
    providerName: 'Alpaca',
    dataQuality: 'DISCONNECTED',
    symbolsSubscribed: [],
    errorMessage: 'Alpaca Data Feed in standby. Credentials not yet configured.',
  };

  private quoteListeners = new Set<QuoteCallback>();
  private barListeners = new Set<BarCallback>();
  private depthListeners = new Set<DepthCallback>();
  private statusListeners = new Set<MarketDataStatusCallback>();

  private subscribedSymbols = new Set<string>();

  constructor(config?: Partial<AlpacaMarketDataConfig>) {
    this.config = {
      keyId: config?.keyId || '',
      secretKey: config?.secretKey || '',
      streamUrl: config?.streamUrl || 'wss://stream.data.alpaca.markets/v2/iex',
      baseUrl: config?.baseUrl || 'https://data.alpaca.markets',
    };
  }

  public async connect(): Promise<void> {
    if (!this.config.keyId || !this.config.secretKey) {
      this.status = {
        ...this.status,
        connected: false,
        dataQuality: 'DISCONNECTED',
        errorMessage: 'Alpaca API credentials not configured in local environment.',
      };
      this.notifyStatusChange();
      return;
    }

    // Future Alpaca WebSocket authentication & channel subscription logic goes here.
    this.status = {
      ...this.status,
      connected: true,
      dataQuality: 'REALTIME',
      errorMessage: undefined,
    };
    this.notifyStatusChange();
  }

  public async disconnect(): Promise<void> {
    this.status = {
      ...this.status,
      connected: false,
      dataQuality: 'DISCONNECTED',
    };
    this.notifyStatusChange();
  }

  public getStatus(): MarketDataProviderStatus {
    return {
      ...this.status,
      symbolsSubscribed: Array.from(this.subscribedSymbols),
    };
  }

  public subscribeQuotes(symbol: string): void {
    const sym = symbol.toUpperCase();
    this.subscribedSymbols.add(sym);
    console.info(`[Alpaca Market Data] Subscribed quotes for: ${sym}`);
    this.notifyStatusChange();
  }

  public unsubscribeQuotes(symbol: string): void {
    const sym = symbol.toUpperCase();
    this.subscribedSymbols.delete(sym);
    console.info(`[Alpaca Market Data] Unsubscribed quotes for: ${sym}`);
    this.notifyStatusChange();
  }

  public subscribeBars(symbol: string, timeframe: Timeframe): void {
    console.info(`[Alpaca Market Data] Subscribed ${timeframe} bars for: ${symbol.toUpperCase()}`);
  }

  public unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    console.info(`[Alpaca Market Data] Unsubscribed ${timeframe} bars for: ${symbol.toUpperCase()}`);
  }

  public subscribeDepth(symbol: string): void {
    console.info(`[Alpaca Market Data] Depth subscription placeholder for: ${symbol.toUpperCase()}`);
  }

  public unsubscribeDepth(symbol: string): void {
    console.info(`[Alpaca Market Data] Depth unsubscription placeholder for: ${symbol.toUpperCase()}`);
  }

  public async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    _limit: number = 100
  ): Promise<CandleBar[]> {
    console.info(`[Alpaca Market Data] Historical bars request: ${symbol} ${timeframe}`);
    return [];
  }

  // Event Listeners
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

  public onStatusChange(callback: MarketDataStatusCallback): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  private notifyStatusChange(): void {
    const current = this.getStatus();
    this.statusListeners.forEach((listener) => listener(current));
  }
}
