import { describe, expect, it, vi } from 'vitest';
import type { QuoteCallback } from '../MarketDataProvider';
import { MoomooMarketDataProvider } from '../moomoo/MoomooMarketDataProvider';
import type { MoomooQuote } from '../moomoo/types';
import type { MarketDataTrade } from '../../types/marketData';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue([() => {}]),
  UnlistenFn: undefined,
}));

type TradePayload = {
  symbol: string;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  direction?: number;
  timestampMs: number;
};

const provider = () =>
  new MoomooMarketDataProvider() as unknown as {
    onTrade(cb: (t: MarketDataTrade) => void): () => void;
    onQuote(cb: QuoteCallback): () => void;
    onMoomooTrade(payload: TradePayload): void;
    onMoomooQuote(payload: MoomooQuote): void;
  };

describe('Moomoo/OpenD trade normalization (T&S)', () => {
  it('normalizes a backend ticker push into a MarketDataTrade preserving all metadata', () => {
    const p = provider();
    let seen: MarketDataTrade | null = null;
    p.onTrade((t) => {
      seen = t;
    });
    p.onMoomooTrade({
      symbol: 'NVDA',
      price: 225.02,
      size: 350,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestampMs: 1_234_600,
    });

    expect(seen).toEqual({
      symbol: 'NVDA',
      source: 'Moomoo/OpenD',
      price: 225.02,
      size: 350,
      exchange: undefined,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestamp: 1_234_600,
    });
  });

  it('never invents direction or condition when the feed omits them', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => {
      seen.push(t);
    });
    p.onMoomooTrade({
      symbol: 'AAPL',
      price: 341.07,
      size: 100,
      timestampMs: 55,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].direction).toBeUndefined();
    expect(seen[0].condition).toBeUndefined();
    expect(seen[0].exchange).toBeUndefined();
  });

  it('emits each print in order — a batch from the backend stays a batch', () => {
    const p = provider();
    const prices: number[] = [];
    p.onTrade((t) => prices.push(t.price));

    p.onMoomooTrade({ symbol: 'TSLA', price: 265.1, size: 10, timestampMs: 1 });
    p.onMoomooTrade({ symbol: 'TSLA', price: 265.15, size: 500, timestampMs: 2 });
    p.onMoomooTrade({ symbol: 'TSLA', price: 265.2, size: 75, timestampMs: 3 });

    expect(prices).toEqual([265.1, 265.15, 265.2]);
  });

  it('advances the L1 tape last price from a genuine trade (once the quote tape is seeded)', () => {
    const p = provider();
    const updated: number[] = [];
    p.onQuote((q) => updated.push(q.last));
    // Snapshot/live seed establishes the quote cell (real app: snapshot seeding).
    p.onMoomooQuote({ symbol: 'SOFI', bid: 19.84, ask: 19.86, bidSize: 50, askSize: 60, last: 19.85, lastSize: 0, timestampMs: 100 });
    p.onMoomooTrade({ symbol: 'SOFI', price: 19.87, size: 500, timestampMs: 999 });

    expect(updated).toEqual([19.86, 19.87]);
  });
});