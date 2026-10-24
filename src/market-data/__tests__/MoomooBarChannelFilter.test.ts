/**
 * Moomoo/OpenD bar-channel filter — fast-path work removal.
 *
 * Each OpenD bar channel is a separate, quota-paced round trip. Before the filter, EVERY
 * `moomoo_get_bars` call asked for all three channels (1m + 5m + D), so:
 *   - a fast INTRADAY paint paid for 5m bars it never reads (the manager only ever requests
 *     '1m' and derives 10m from it), and
 *   - the DAILY seed re-ran the whole paged 10-day 1m walk plus 5m, then discarded both.
 *
 * These tests pin the request SHAPE the provider now emits. They are the deterministic proof
 * that the discarded work is no longer requested at all (rather than fetched and thrown away).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { MoomooMarketDataProvider } from '../moomoo/MoomooMarketDataProvider';
import type { MoomooBar, MoomooBarBootstrap } from '../moomoo/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue([() => {}]),
  UnlistenFn: undefined,
}));
// The provider refuses to call the gateway outside the Tauri shell; this suite is inside it.
vi.mock('../../broker/tradezero/mappers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../broker/tradezero/mappers')>();
  return { ...actual, isTauriRuntime: () => true };
});

function bar(timestamp: number): MoomooBar {
  return {
    symbol: 'SPY',
    timeframe: '1m',
    timestamp,
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: 100,
    vwap: null,
    tradeCount: null
  };
}

/** Echoes back only the channels that were actually requested (what the Rust filter now does). */
function backend(bars: number) {
  return (cmd: string, args: unknown): MoomooBarBootstrap => {
    const requested = (args as { timeframes?: string[] } | undefined)?.timeframes;
    const want = (tf: string): boolean => !requested || requested.includes(tf);
    void cmd;
    return {
      symbol: 'SPY',
      oneMinuteBars: want('1m')
        ? Array.from({ length: bars }, (_unused, index) => bar(1_780_000_000_000 + index * 60_000))
        : [],
      fiveMinuteBars: want('5m') ? [bar(1_780_000_000_000)] : [],
      dailyBars: want('D') ? [bar(1_770_000_000_000)] : [],
      errors: [],
      statuses: []
    };
  };
}

function mockInvoke(fn: (cmd: string, args: unknown) => MoomooBarBootstrap): void {
  (invoke as unknown as { mockImplementation: (f: unknown) => void }).mockImplementation(
    async (cmd: string, args: unknown) => fn(cmd, args)
  );
}

/** Every `moomoo_get_bars` argument object, in call order. */
function barsArgs(): Array<Record<string, unknown>> {
  return (invoke as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .filter((call) => call[0] === 'moomoo_get_bars')
    .map((call) => ((call[1] ?? {}) as { args?: Record<string, unknown> }).args ?? {});
}

/** The channel filter of the most recent `moomoo_get_bars` call, or `undefined` when absent. */
function lastChannelFilter(): unknown {
  const all = barsArgs();
  return all[all.length - 1]?.timeframes;
}

afterEach(() => {
  (invoke as unknown as { mockReset: () => void }).mockReset();
});

describe('Moomoo bar-channel filter', () => {
  it('a 1m intraday request asks for the 1m channel ONLY', async () => {
    mockInvoke(backend(600));
    const provider = new MoomooMarketDataProvider();
    const bars = await provider.getHistoricalBars('SPY', '1m', 600);

    expect(bars).toHaveLength(600);
    // The channel filter is what removes the paid-for-and-discarded 5m + D walks.
    expect(lastChannelFilter()).toEqual(['1m']);
  });

  it('a DAILY request asks for the D channel ONLY (no 1m walk is re-paid)', async () => {
    mockInvoke(backend(600));
    const provider = new MoomooMarketDataProvider();
    const bars = await provider.getHistoricalBars('SPY', 'D', 200);

    expect(bars).toHaveLength(1);
    expect(lastChannelFilter()).toEqual(['D']);
  });

  it("an explicit '5m' request keeps the full bootstrap (no channel is silently dropped)", async () => {
    mockInvoke(backend(600));
    const provider = new MoomooMarketDataProvider();
    await provider.getHistoricalBars('SPY', '5m', 600);

    // No narrow filter -> the backend fetches everything, exactly as before.
    expect(lastChannelFilter()).toBeUndefined();
  });

  it('a narrow request never overwrites genuinely cached bars from another channel', async () => {
    mockInvoke(backend(600));
    const provider = new MoomooMarketDataProvider();
    // Populate the cache with a genuine D request.
    await provider.getHistoricalBars('SPY', 'D', 200);
    const cached = (provider as unknown as { barsBySymbol: Map<string, Record<string, unknown[]>> })
      .barsBySymbol.get('SPY');
    expect(cached?.D ?? []).toHaveLength(1);

    // A filtered 1m request leaves 1m EMPTY (honest "not requested"); it must not erase the
    // genuinely cached daily series.
    mockInvoke(() => ({
      symbol: 'SPY',
      oneMinuteBars: [],
      fiveMinuteBars: [],
      dailyBars: [],
      errors: [],
      statuses: []
    }));
    await provider.getHistoricalBars('SPY', '1m', 600);

    const after = (provider as unknown as { barsBySymbol: Map<string, Record<string, unknown[]>> })
      .barsBySymbol.get('SPY');
    expect(after?.D ?? []).toHaveLength(1);
  });
});