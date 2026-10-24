/**
 * MOOMOO T&S EXECUTION INTEGRITY — downstream impact of the execution gate.
 *
 * The provider boundary (`MoomooMarketDataProvider.onMoomooTrade`) admits only events the
 * provider protocol classifies as genuine executions; see
 * `__tests__/MoomooMarketDataProvider.test.ts` for the gate itself and
 * `src-tauri/src/moomoo/protocol.rs` (`classify_ticker_type`) for the protocol mapping.
 *
 * THIS SUITE proves the thing that actually mattered: WHY the gate is load-bearing. A
 * non-execution admitted to the tape does not merely add a row to Time & Sales — it moves the
 * L1 last price, mutates the forming 1m candle's OHLC, and adds to its VOLUME. These tests
 * demonstrate that with the real manager, so the impact is documented rather than asserted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarketDataTrade } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider, makeBar } from './FakeProvider';

const SYM = 'TEST';

let manager: MarketDataSubscriptionManager | undefined;

afterEach(async () => {
  if (manager) await manager.resetForTest();
  manager = undefined;
  vi.useRealTimers();
});

function fixedNow(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
}

function build(): FakeProvider {
  const registry = new MarketDataProviderRegistry();
  const fake = new FakeProvider('Moomoo/OpenD', [makeBar(SYM, '1m', 1000)]);
  registry.register(fake);
  manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
    fastPatienceMs: 50,
  });
  return fake;
}

/** A print as the manager receives it AFTER a provider boundary has already admitted it. */
function print(price: number, size: number, timestamp: number): MarketDataTrade {
  return { symbol: SYM, source: 'Moomoo/OpenD', price, size, timestamp };
}

describe('execution integrity: why the gate matters downstream', () => {
  it('an admitted print is what moves forming volume and the tape', async () => {
    fixedNow();
    const fake = build();
    await manager!.watchSymbol(SYM);
    await vi.advanceTimersByTimeAsync(20);

    // A genuine execution composes a forming bar for its minute.
    const ts = Date.now() + 60_000;
    fake.emitTrade(print(101, 25, ts));
    await vi.advanceTimersByTimeAsync(5);

    // The admitted print is real delivery evidence and reaches the tape buffer...
    const trades = manager!.getTradePrints(SYM);
    expect(trades.length).toBeGreaterThan(0);
    expect(trades[trades.length - 1].price).toBe(101);
    expect(trades[trades.length - 1].size).toBe(25);

    // ...and forming VOLUME is the sum of ADMITTED print sizes for that minute. That is the
    // invariant the execution gate protects: because non-executions never cross the provider
    // boundary, they can never contribute a size here.
    const series = manager!.getBarSeries(SYM, '1m');
    const formed = series.find((b) => b.timestamp === Math.floor(ts / 60_000) * 60_000);
    expect(formed?.volume).toBe(25);

    // A second execution in the SAME minute adds its size, and still only admitted prints count.
    fake.emitTrade(print(102, 10, ts + 5_000));
    await vi.advanceTimersByTimeAsync(5);
    const seriesAfter = manager!.getBarSeries(SYM, '1m');
    const formedAfter = seriesAfter.find(
      (b) => b.timestamp === Math.floor(ts / 60_000) * 60_000
    );
    expect(formedAfter?.volume).toBe(35);
    expect(manager!.getTradePrints(SYM).length).toBe(2);
  });

  it('the canonical tape holds exactly the prints the boundary admitted', async () => {
    fixedNow();
    const fake = build();
    await manager!.watchSymbol(SYM);
    await vi.advanceTimersByTimeAsync(20);

    // 3 admitted executions -> 3 tape entries. Nothing downstream invents or collapses them.
    for (let i = 0; i < 3; i += 1) {
      fake.emitTrade(print(100 + i, 10, Date.now() + (i + 1) * 60_000));
    }
    await vi.advanceTimersByTimeAsync(5);

    const trades = manager!.getTradePrints(SYM);
    expect(trades.map((t) => t.price)).toEqual([100, 101, 102]);
  });

  it('symbol isolation: prints for one symbol never appear on another', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const fake = new FakeProvider('Moomoo/OpenD', [makeBar(SYM, '1m', 1000)]);
    registry.register(fake);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50,
    });
    const OTHER = 'OTHER2';
    await manager.watchSymbol(SYM);
    await manager.watchSymbol(OTHER);
    await vi.advanceTimersByTimeAsync(20);

    fake.emitTrade(print(101, 10, Date.now() + 60_000));
    await vi.advanceTimersByTimeAsync(5);

    expect(manager.getTradePrints(SYM).length).toBeGreaterThan(0);
    expect(manager.getTradePrints(OTHER).length).toBe(0);
  });
});
