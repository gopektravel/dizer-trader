/**
 * Fake market-data provider for M6 manager tests.
 *
 * Implements the full `MarketDataProvider` contract with honest counters so tests can
 * assert EXACT subscription bookkeeping: no duplicate subscribes, no churn on
 * reconcile, released/unwatched symbols unsubscribed, per-symbol buffering.
 */

import type {
  BarCallback,
  DepthCallback,
  MarketDataProvider,
  MarketDataStatusCallback,
  QuoteCallback,
  TradeCallback,
} from '../MarketDataProvider';
import type {
  CandleBar,
  DayContextSnapshot,
  Level1Quote,
  Level2Depth,
  MarketDataCapabilities,
  MarketDataProviderStatus,
  MarketDataTrade,
  Timeframe,
} from '../../types/marketData';

const ALL_CAPABILITIES: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true,
};

export class FakeProvider implements MarketDataProvider {
  readonly name: string;
  readonly seedBars: CandleBar[];
  readonly day: DayContextSnapshot | null;

  status: MarketDataProviderStatus;

  private readonly quoteListeners = new Set<QuoteCallback>();
  private readonly barListeners = new Set<BarCallback>();
  private readonly depthListeners = new Set<DepthCallback>();
  private readonly tradeListeners = new Set<TradeCallback>();
  private readonly statusListeners = new Set<MarketDataStatusCallback>();

  readonly subscribeQuotesCount = new Map<string, number>();
  readonly subscribeDepthCount = new Map<string, number>();
  readonly subscribeBarsCount = new Map<string, Partial<Record<Timeframe, number>>>();

  readonly unsubscribeQuotesCount = new Map<string, number>();
  readonly unsubscribeDepthCount = new Map<string, number>();
  readonly unsubscribeBarsCount = new Map<string, Partial<Record<Timeframe, number>>>();

  readonly openQuotes = new Set<string>();
  readonly openDepth = new Set<string>();
  readonly openBars = new Map<Timeframe, Set<string>>();

  constructor(name: string, seedBars: CandleBar[] = [], day: DayContextSnapshot | null = null) {
    this.name = name;
    this.seedBars = seedBars;
    this.day = day;
    this.status = {
      connected: true,
      providerName: name,
      dataQuality: 'REALTIME',
      symbolsSubscribed: [],
      role: 'PRIMARY_L2',
      depthCapable: true,
    };
  }

  getCapabilities(): MarketDataCapabilities {
    return { ...ALL_CAPABILITIES };
  }

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  getStatus(): MarketDataProviderStatus {
    return this.status;
  }

  setConnected(connected: boolean): void {
    this.status = { ...this.status, connected };
    this.statusListeners.forEach((listener) => listener(this.status));
  }

  /** M7: session-phase override — controls session-aware STALE/recovery gating. */
  setSessionPhase(phase: 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS' | undefined): void {
    this.status = { ...this.status, sessionPhase: phase };
    this.statusListeners.forEach((listener) => listener(this.status));
  }

  /** M7: counts recoverConnection calls (single-flight lives in manager/providers). */
  recoverConnectionCount = 0;
  /** When true the next recovery attempt throws (manager must report it as failed). */
  recoverFails = false;
  private recoveringFlag = false;

  isRecovering(): boolean {
    return this.recoveringFlag;
  }

  async recoverConnection(): Promise<void> {
    this.recoverConnectionCount += 1;
    this.recoveringFlag = true;
    this.statusListeners.forEach((listener) => listener(this.status));
    if (this.recoverFails) {
      this.recoveringFlag = false;
      this.statusListeners.forEach((listener) => listener(this.status));
      throw new Error('recovery failed');
    }
    await Promise.resolve();
    this.recoveringFlag = false;
    this.status = { ...this.status, connected: true, errorMessage: undefined };
    // Provider-side restoration: re-assert every DESIRED subscription (as the real
    // Moomoo/Alpaca/Webull clients do after a transport heals).
    for (const sym of this.openQuotes) this.subscribeQuotes(sym);
    for (const [tf, syms] of this.openBars) {
      for (const sym of syms) this.subscribeBars(sym, tf);
    }
    for (const sym of this.openDepth) this.subscribeDepth(sym);
    this.statusListeners.forEach((listener) => listener(this.status));
  }

  subscribeQuotes(symbol: string): void {
    this.subscribeQuotesCount.set(symbol, (this.subscribeQuotesCount.get(symbol) ?? 0) + 1);
    this.openQuotes.add(symbol);
  }

  unsubscribeQuotes(symbol: string): void {
    this.unsubscribeQuotesCount.set(symbol, (this.unsubscribeQuotesCount.get(symbol) ?? 0) + 1);
    this.openQuotes.delete(symbol);
  }

  subscribeBars(symbol: string, timeframe: Timeframe): void {
    const counts = this.subscribeBarsCount.get(symbol) ?? {};
    counts[timeframe] = (counts[timeframe] ?? 0) + 1;
    this.subscribeBarsCount.set(symbol, counts);
    const open = this.openBars.get(timeframe) ?? new Set<string>();
    open.add(symbol);
    this.openBars.set(timeframe, open);
  }

  unsubscribeBars(symbol: string, timeframe: Timeframe): void {
    const counts = this.unsubscribeBarsCount.get(symbol) ?? {};
    counts[timeframe] = (counts[timeframe] ?? 0) + 1;
    this.unsubscribeBarsCount.set(symbol, counts);
    const open = this.openBars.get(timeframe);
    open?.delete(symbol);
  }

  subscribeDepth(symbol: string): void {
    this.subscribeDepthCount.set(symbol, (this.subscribeDepthCount.get(symbol) ?? 0) + 1);
    this.openDepth.add(symbol);
  }

  unsubscribeDepth(symbol: string): void {
    this.unsubscribeDepthCount.set(symbol, (this.unsubscribeDepthCount.get(symbol) ?? 0) + 1);
    this.openDepth.delete(symbol);
  }

  async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number
  ): Promise<CandleBar[]> {
    if (this.hangHistorical) {
      // Simulates a backbone socket that is dead while the process lives: the request
      // NEVER settles, so the manager's 65s bound must surface it as a capability ERROR
      // instead of leaving the chart on LOADING forever.
      return new Promise<CandleBar[]>(() => undefined);
    }
    return timeframe === '1m' ? [...this.seedBars] : [];
  }

  /** M7: when true, getHistoricalBars never settles (dead-backbone simulation). */
  hangHistorical = false;

  async getDaySnapshot(_symbol: string): Promise<DayContextSnapshot | null> {
    return this.day;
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

  onTrade(callback: TradeCallback): () => void {
    this.tradeListeners.add(callback);
    return () => this.tradeListeners.delete(callback);
  }

  onStatusChange(callback: MarketDataStatusCallback): () => void {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  // --- test emission helpers ---

  emitQuote(quote: Level1Quote): void {
    this.quoteListeners.forEach((listener) => listener(quote));
  }

  emitBar(bar: CandleBar): void {
    this.barListeners.forEach((listener) => listener(bar));
  }

  emitDepth(depth: Level2Depth): void {
    this.depthListeners.forEach((listener) => listener(depth));
  }

  emitTrade(trade: MarketDataTrade): void {
    this.tradeListeners.forEach((listener) => listener(trade));
  }
}

export function makeQuote(symbol: string, price: number): Level1Quote {
  return {
    symbol,
    bid: price - 0.01,
    ask: price + 0.01,
    bidSize: 10,
    askSize: 12,
    last: price,
    lastSize: 1,
    spread: 0.02,
    volumeToday: 1000,
    dayHigh: price + 1,
    dayLow: price - 1,
    dayOpen: price,
    previousClose: price,
    changeAmount: 0,
    changePercent: 0,
    timestamp: Date.now(),
  };
}

export function makeBar(symbol: string, timeframe: Timeframe, timestamp: number): CandleBar {
  return {
    symbol,
    timeframe,
    timestamp,
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 500,
  };
}

export function makeDepth(symbol: string): Level2Depth {
  return {
    symbol,
    bids: [
      { price: 99.99, size: 100 },
      { price: 99.98, size: 200 },
    ],
    asks: [
      { price: 100.01, size: 150 },
      { price: 100.02, size: 250 },
    ],
    timestamp: Date.now(),
    source: 'FakeProvider',
  };
}

export function makeTrade(symbol: string, price: number): MarketDataTrade {
  return {
    symbol,
    source: 'FakeProvider',
    price,
    size: 25,
    timestamp: Date.now(),
  };
}