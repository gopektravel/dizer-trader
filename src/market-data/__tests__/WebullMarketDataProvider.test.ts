import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteCallback } from '../MarketDataProvider';
import { WebullMarketDataProvider } from '../webull/WebullMarketDataProvider';
import type { WebullQuote, WebullSnapshot } from '../webull/types';
import type { MarketDataTrade } from '../../types/marketData';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue([() => {}]),
  UnlistenFn: undefined,
}));
vi.mock('../../broker/tradezero/mappers', () => ({ isTauriRuntime: () => true }));

type TradePayload = {
  symbol: string;
  tradeId: number;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  timestampMs: number;
};

const provider = () =>
  new WebullMarketDataProvider() as unknown as {
    onTrade(cb: (t: MarketDataTrade) => void): () => void;
    onQuote(cb: QuoteCallback): () => void;
    onWebullTrade(payload: TradePayload): void;
    onWebullQuote(payload: WebullQuote): void;
    getStatus(): { dataQuality: string };
    getDaySnapshot(symbol: string): Promise<unknown>;
    subscribeDepth(symbol: string): void;
    unsubscribeDepth(symbol: string): void;
  };

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({});
});

describe('Webull capability honesty', () => {
  it('declares Level 1 + historical bars + trades, NEVER depth or live bar streaming', () => {
    const p = provider() as unknown as { getCapabilities(): { [k: string]: boolean } };
    const caps = p.getCapabilities();
    expect(caps.quotes).toBe(true);
    expect(caps.historicalBars).toBe(true);
    expect(caps.trades).toBe(true);
    expect(caps.streamingBars).toBe(false);
    expect(caps.depth).toBe(false);
  });

  it('subscribeDepth is an honest no-op that never fabricates a book', () => {
    const p = provider();
    expect(() => p.subscribeDepth('NVDA')).not.toThrow();
    expect(() => p.unsubscribeDepth('NVDA')).not.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('Webull trade normalization (Time & Sales)', () => {
  it('labels freshness from genuine provider timestamps instead of assuming realtime', () => {
    const p = provider();
    p.onWebullTrade({
      symbol: 'SPY',
      tradeId: 1,
      price: 670,
      size: 10,
      exchange: 'WEBULL',
      timestampMs: Date.now(),
    });
    expect(p.getStatus().dataQuality).toBe('REALTIME');

    p.onWebullQuote({
      symbol: 'SPY',
      bid: 669.99,
      ask: 670.01,
      bidSize: 20,
      askSize: 30,
      last: 670,
      lastSize: 10,
      exchange: 'WEBULL',
      timestampMs: Date.now() - 61_000,
    });
    expect(p.getStatus().dataQuality).toBe('DELAYED');
  });

  it('normalizes a backend tick push into a MarketDataTrade preserving genuine metadata', () => {
    const p = provider();
    let seen: MarketDataTrade | null = null;
    p.onTrade((t) => {
      seen = t;
    });
    p.onWebullTrade({
      symbol: 'NVDA',
      tradeId: 0,
      price: 224.99,
      size: 200,
      exchange: 'WEBULL',
      condition: 'BUY',
      timestampMs: 1_234_500,
    });

    expect(seen).toEqual({
      symbol: 'NVDA',
      source: 'Webull',
      price: 224.99,
      size: 200,
      exchange: 'WEBULL',
      condition: 'BUY',
      timestamp: 1_234_500,
    });
  });

  it('drops a REPLAYED trade id but keeps distinct ids', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    const base = { symbol: 'NVDA', price: 224.99, size: 200, exchange: 'WEBULL', condition: 'BUY', timestampMs: 1_234_500 };
    p.onWebullTrade({ ...base, tradeId: 7 });
    p.onWebullTrade({ ...base, tradeId: 7 }); // replay
    p.onWebullTrade({ ...base, tradeId: 8 }); // new
    expect(seen).toHaveLength(2);
  });

  it('advances the L1 tape last price from a genuine print once the tape is seeded', async () => {
    const p = provider();
    const updated: number[] = [];
    p.onQuote((q) => updated.push(q.last));
    // Real-app flow: getDaySnapshot seeds the tape from the REST snapshot's lastQuote.
    const snapshot: WebullSnapshot = {
      symbol: 'SOFI',
      lastTradePrice: 19.85,
      lastTradeTimeMs: 100,
      lastQuote: { symbol: 'SOFI', bid: 19.84, ask: 19.86, bidSize: 50, askSize: 60, last: 19.85, lastSize: 0, exchange: 'WEBULL', timestampMs: 100 },
      open: 19.1,
      high: 19.9,
      low: 19.05,
      previousClose: 19.0,
      volume: 12_345_678,
      change: 0.85,
      changeRatio: 4.47,
    };
    invokeMock.mockResolvedValue(snapshot);
    await p.getDaySnapshot('SOFI');
    p.onWebullTrade({ symbol: 'SOFI', tradeId: 0, price: 19.87, size: 500, exchange: 'WEBULL', timestampMs: 999 });

    expect(updated).toContain(19.85); // seeded last
    expect(updated).toContain(19.87); // advanced by the genuine print
  });
});

describe('Webull day snapshot seeding (closed-market L1 + day stats)', () => {
  it('seeds bid/ask/last from the REST snapshot lastQuote and fills day stats from real values', async () => {
    const p = provider();
    const quotes: Array<{ bid: number; ask: number; last: number; dayHigh: number; previousClose: number; changePercent: number }> = [];
    p.onQuote((q) => quotes.push(q));
    const snapshot: WebullSnapshot = {
      symbol: 'AAPL',
      lastTradePrice: 337.68,
      lastTradeTimeMs: 1_790_001_669_825,
      lastQuote: { symbol: 'AAPL', bid: 337.67, ask: 337.69, bidSize: 10, askSize: 130, last: 337.68, lastSize: 0, exchange: 'WEBULL', timestampMs: 1_790_001_670_571 },
      open: 335.37,
      high: 338.215,
      low: 333.05,
      previousClose: 336.13,
      volume: 8_730_017,
      change: 1.55,
      changeRatio: 0.46,
    };
    invokeMock.mockResolvedValue(snapshot);

    const day = await p.getDaySnapshot('AAPL');

    expect(day).toEqual({ dailyBar: null, prevDailyBar: null });
    expect(quotes.length).toBeGreaterThan(0);
    const q = quotes[quotes.length - 1];
    expect(q.bid).toBe(337.67);
    expect(q.ask).toBe(337.69);
    expect(q.last).toBe(337.68);
    expect(q.dayHigh).toBe(338.215);
    expect(q.previousClose).toBe(336.13);
    expect(q.changePercent).toBe(0.46);
  });
});
