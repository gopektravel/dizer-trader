import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteCallback } from '../MarketDataProvider';
import { AlpacaMarketDataProvider } from '../alpaca/AlpacaMarketDataProvider';
import type { AlpacaTrade } from '../alpaca/types';
import type { MarketDataTrade } from '../../types/marketData';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue([() => {}]),
  UnlistenFn: undefined,
}));
vi.mock('../../broker/tradezero/mappers', () => ({ isTauriRuntime: () => true }));

type InternalProvider = {
  onQuote(cb: QuoteCallback): () => void;
  onTrade(cb: (t: MarketDataTrade) => void): () => void;
  onAlpacaTrade(payload: AlpacaTrade): void;
  subscribeDepth(symbol: string): void;
  unsubscribeDepth(symbol: string): void;
  getSnapshot(symbol: string): Promise<unknown>;
};

const provider = () => new AlpacaMarketDataProvider() as unknown as InternalProvider;

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({});
});

describe('Alpaca capability honesty', () => {
  it('declares Level 1 + historical + streaming bars + trades, NEVER depth', () => {
    const p = provider() as unknown as { getCapabilities(): { [k: string]: boolean } };
    const caps = p.getCapabilities();
    expect(caps.quotes).toBe(true);
    expect(caps.historicalBars).toBe(true);
    expect(caps.streamingBars).toBe(true);
    expect(caps.trades).toBe(true);
    expect(caps.depth).toBe(false);
  });

  it('subscribeDepth is an honest no-op that never fabricates a book', () => {
    const p = provider();
    expect(() => p.subscribeDepth('NVDA')).not.toThrow();
    expect(() => p.unsubscribeDepth('NVDA')).not.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('Alpaca trade normalization (Time & Sales)', () => {
  it('normalizes a backend print into a MarketDataTrade preserving genuine metadata', () => {
    const p = provider();
    let seen: MarketDataTrade | null = null;
    p.onTrade((t) => {
      seen = t;
    });
    p.onAlpacaTrade({
      symbol: 'NVDA',
      tradeId: 31_567,
      price: 225.05,
      size: 100,
      exchange: 'V',
      tape: 'C',
      conditions: ['@', 'T'],
      timestampMs: 1_790_404_714_000,
      feed: 'iex',
    });

    expect(seen).toEqual({
      symbol: 'NVDA',
      source: 'Alpaca',
      price: 225.05,
      size: 100,
      exchange: 'V',
      condition: '@,T',
      timestamp: 1_790_404_714_000,
      // Feed identity travels with every print. A single-exchange (IEX) print must be
      // self-describing so it can never be read as a full-market execution signal, and so
      // the manager can refuse it from the primary tape while keeping it for monitoring.
      feed: 'IEX',
    });
  });

  it('stamps CONSOLIDATED on a print from a validated SIP feed (no IEX-only restriction)', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => {
      seen.push(t);
    });
    p.onAlpacaTrade({
      symbol: 'NVDA',
      tradeId: 31_568,
      price: 225.06,
      size: 100,
      exchange: 'P',
      tape: 'C',
      conditions: ['@'],
      timestampMs: 1_790_404_715_000,
      feed: 'sip',
    });
    // A separately validated consolidated feed must NOT be caught by the single-exchange
    // restriction: it normalizes to CONSOLIDATED and is therefore fully canonical-eligible.
    expect(seen[0]?.feed).toBe('CONSOLIDATED');
  });

  it('drops a REPLAYED trade id (reconnect resend) but keeps distinct ids', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    const base = {
      symbol: 'NVDA',
      price: 225.05,
      size: 100,
      exchange: 'V',
      tape: 'C',
      conditions: ['@'],
      timestampMs: 1_790_404_714_000,
      feed: 'iex',
    };
    p.onAlpacaTrade({ ...base, tradeId: 42 });
    p.onAlpacaTrade({ ...base, tradeId: 42 }); // replay of the SAME id
    p.onAlpacaTrade({ ...base, tradeId: 43 }); // genuinely new
    expect(seen).toHaveLength(2);
  });
});

describe('Alpaca snapshot seeding (real trade size, never ask size)', () => {
  it('seeds the L1 last size from the REAL latest trade, not the quote ask size', async () => {
    const p = provider();
    const quotes: Array<{ last: number; lastSize: number; bid: number; ask: number; volumeToday: number; dayHigh: number }> = [];
    p.onQuote((q) => quotes.push(q));

    const snapshot = {
      symbol: 'NVDA',
      lastTradePrice: 225.05,
      lastTradeTimeMs: 1_790_404_714_000,
      lastTradeSize: 100,
      lastQuote: {
        symbol: 'NVDA',
        bid: 225.05,
        ask: 230.53,
        bidSize: 10_000,
        askSize: 10_000,
        bidExchange: 'V',
        askExchange: 'V',
        tape: 'C',
        conditions: ['R'],
        timestampMs: 1_790_420_989_000,
        feed: 'iex',
      },
      minuteBar: null,
      dailyBar: {
        symbol: 'NVDA',
        timeframe: 'D',
        timestamp: 1_790_352_000_000,
        open: 225.2,
        high: 226.93,
        low: 223.15,
        close: 225.04,
        volume: 2_559_517,
        vwap: null,
        tradeCount: null,
      },
      prevDailyBar: null,
    };
    invokeMock.mockResolvedValue(snapshot);
    await p.getSnapshot('NVDA');

    expect(quotes.length).toBeGreaterThan(0);
    const q = quotes[quotes.length - 1];
    expect(q.last).toBe(225.05);
    // The register of truth is the last TRADE size (100), never the ask size (10000).
    expect(q.lastSize).toBe(100);
    expect(q.bid).toBe(225.05);
    expect(q.ask).toBe(230.53);
    expect(q.volumeToday).toBe(2_559_517);
    expect(q.dayHigh).toBe(226.93);
  });

  it('reports size 0 honestly when the snapshot carries no latest trade', async () => {
    const p = provider();
    const quotes: Array<{ lastSize: number }> = [];
    p.onQuote((q) => quotes.push(q));
    invokeMock.mockResolvedValue({
      symbol: 'FAKE',
      lastTradePrice: null,
      lastTradeTimeMs: null,
      lastTradeSize: null,
      lastQuote: {
        symbol: 'FAKE',
        bid: 1.0,
        ask: 1.1,
        bidSize: 100,
        askSize: 200,
        bidExchange: '',
        askExchange: '',
        tape: 'C',
        conditions: [],
        timestampMs: 1,
        feed: 'iex',
      },
      minuteBar: null,
      dailyBar: null,
      prevDailyBar: null,
    });

    await p.getSnapshot('FAKE');

    expect(quotes.length).toBeGreaterThan(0);
    expect(quotes[quotes.length - 1].lastSize).toBe(0);
  });
});