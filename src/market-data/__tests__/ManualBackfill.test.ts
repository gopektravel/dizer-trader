/**
 * Paper Party — MANUAL HISTORICAL BACKFILL RETRY (Ctrl+B) — manager contract tests.
 *
 * What these cases pin down, in the order the requirements state them:
 *  1. SUCCESS            a routed fetch lands in the buffered series.
 *  2. MERGE              existing candles are preserved and the union is duplicate-free
 *                        (same timestamp written once, the ORIGINAL candle wins).
 *  3. REPEATED PRESSES   single-flight: a second call attaches to the attempt already in
 *                        flight — the provider is hit exactly ONCE and both callers still
 *                        receive a real terminal status.
 *  4. FAILURE            the provider's own error surfaces verbatim and the series is
 *                        left exactly as it was; the flag clears so a retry is possible.
 *  5. UNAVAILABLE HISTORY a genuine empty answer reports `empty` and invents nothing.
 *  6. NO SYMBOL          an honest failure rather than a silent no-op.
 *
 * The chart-facing side of the same contract (the four feedback labels, and the shortcut
 * that must never steal Ctrl+K / Alt+B) lives in `useHistoricalBackfill.test.ts` and
 * `backfillKeys.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, Timeframe } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';
const SOURCE = 'Backfill-Provider';

/**
 * A provider whose HISTORICAL channel can be driven per test: a fixed answer, a thrown
 * error, or a request that stays pending until the test releases it (the only way to observe
 * single-flight behaviour while an attempt is genuinely in flight).
 */
class BackfillProvider extends FakeProvider {
  /** Every `getHistoricalBars('…','1m')` the manager routed to this provider. */
  historicalCalls = 0;
  /** When set, the next 1m request returns exactly this (possibly empty) array. */
  nextBars: CandleBar[] | null = null;
  /** When set, the next 1m request rejects with it. */
  nextError: Error | null = null;
  /** When true, the next 1m request PENDS until `release` is called. */
  holdNext = false;
  private release: ((bars: CandleBar[]) => void) | null = null;

  /** Hands the held request its answer (or its error) and lets the attempt settle. */
  releaseHeld(bars: CandleBar[] = []): void {
    const resolve = this.release;
    this.release = null;
    resolve?.(bars);
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number
  ): Promise<CandleBar[]> {
    this.historicalCalls += 1;
    if (this.holdNext) {
      this.holdNext = false;
      return new Promise<CandleBar[]>((resolve) => {
        this.release = resolve;
      });
    }
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
    // Scripted answers are timeframe-agnostic on purpose: a test that pins a `D` answer
    // must not be silently downgraded to the base class's 1m-only seed contract.
    if (this.nextBars !== null) {
      const bars = this.nextBars;
      this.nextBars = null;
      return bars;
    }
    return super.getHistoricalBars(symbol, timeframe, limit);
  }
}

/** A 1m bar at `minutes` past 10:00 ET on Tue 2026-09-21, carrying its own `close`. */
function minuteBar(minutes: number, close: number, source: string = SOURCE): CandleBar {
  return {
    symbol: SYM,
    timeframe: '1m',
    timestamp: etWallToMs(2026, 9, 21, 10, minutes, 'America/New_York'),
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 100,
    source,
  };
}

function harness(seedBars: CandleBar[] = []): {
  manager: MarketDataSubscriptionManager;
  provider: BackfillProvider;
} {
  const registry = new MarketDataProviderRegistry();
  const provider = new BackfillProvider(SOURCE, seedBars);
  registry.register(provider);
  const manager = new MarketDataSubscriptionManager(registry);
  // Pin the route so the outcome is this provider's answer and nothing else's: the same
  // determinism `HistoricalIntegrity` relies on for a single-source 1m series.
  manager.setCapabilityOverride('historicalBars', SOURCE);
  return { manager, provider };
}

function timestamps(bars: readonly CandleBar[]): number[] {
  return bars.map((bar) => bar.timestamp);
}

describe('manual historical backfill retry (Ctrl+B)', () => {
  it('routes through the pinned provider and lands the bars in the buffered series', async () => {
    const { manager, provider } = harness([minuteBar(0, 100), minuteBar(1, 101)]);

    const result = await manager.requestHistoricalBackfill(SYM, '1m');

    expect(result.status).toBe('completed');
    expect(result.symbol).toBe(SYM);
    expect(result.timeframe).toBe('1m');
    expect(result.bars).toBe(2);
    expect(result.error).toBeUndefined();
    expect(provider.historicalCalls).toBe(1);

    const series = manager.getBarSeries(SYM, '1m');
    expect(series).toHaveLength(2);
    expect(timestamps(series)).toEqual(timestamps(provider.seedBars));
  });

  it('preserves existing candles and merges new history WITHOUT duplicate timestamps', async () => {
    const { manager, provider } = harness();

    // First retry establishes the stored series: minutes 0..4 at closes 100..104.
    provider.nextBars = [0, 1, 2, 3, 4].map((m) => minuteBar(m, 100 + m));
    await manager.requestHistoricalBackfill(SYM, '1m');
    const before = manager.getBarSeries(SYM, '1m');
    expect(before).toHaveLength(5);

    // Second retry overlaps minute 3 with a DIFFERENT close (a provider refresh attempt),
    // repeats minute 4, and adds two genuinely older bars (09:58 / 09:59).
    provider.nextBars = [
      minuteBar(3, 999),
      minuteBar(4, 1004),
      minuteBar(-2, 98),
      minuteBar(-1, 99),
    ];
    const result = await manager.requestHistoricalBackfill(SYM, '1m');
    expect(result.status).toBe('completed');
    expect(result.bars).toBe(4);

    const after = manager.getBarSeries(SYM, '1m');
    const seen = timestamps(after);
    expect(new Set(seen).size).toBe(seen.length); // no duplicates, ever
    expect(after).toHaveLength(7); // 5 held + 2 new, the 2 overlaps collapsed

    // Every candle that was already held is still there, byte for byte.
    for (const held of before) {
      const current = after.find((bar) => bar.timestamp === held.timestamp);
      expect(current).toEqual(held);
    }
    // ...and the two new older candles were inserted CHRONOLOGICALLY, not appended after
    // newer data — the series stays a valid time-ordered buffer.
    expect(seen).toEqual([
      minuteBar(-2, 98).timestamp,
      minuteBar(-1, 99).timestamp,
      ...timestamps(before),
    ]);
  });

  it('never launches a duplicate concurrent request: a repeated press attaches and still settles', async () => {
    const { manager, provider } = harness();
    provider.holdNext = true;

    const first = manager.requestHistoricalBackfill(SYM, '1m');
    // The attempt is registered synchronously, so the SECOND press can answer with the
    // current status before any await — and must not hit the provider again.
    expect(manager.isBackfillInFlight(SYM, '1m')).toBe(true);
    const second = manager.requestHistoricalBackfill(SYM, '1m');
    expect(manager.isBackfillInFlight(SYM, '1m')).toBe(true);

    provider.releaseHeld([minuteBar(0, 100), minuteBar(1, 101)]);
    const [a, b] = await Promise.all([first, second]);

    expect(provider.historicalCalls).toBe(1); // ONE request, not two
    expect(a.status).toBe('completed');
    expect(b.status).toBe('completed');
    expect(a.coalesced).toBeFalsy(); // the original caller started it
    expect(b.coalesced).toBe(true); // the repeat attached to it
    expect(manager.isBackfillInFlight(SYM, '1m')).toBe(false); // cleared: a retry is allowed

    // The flag is per symbol+timeframe: another symbol is never blocked by this one.
    expect(manager.isBackfillInFlight('OTHER', '1m')).toBe(false);
  });

  it('allows a fresh attempt once the previous one has settled', async () => {
    const { manager, provider } = harness();
    provider.nextBars = [minuteBar(0, 100)];
    await manager.requestHistoricalBackfill(SYM, '1m');
    expect(provider.historicalCalls).toBe(1);

    provider.nextBars = [minuteBar(1, 101)];
    const retry = await manager.requestHistoricalBackfill(SYM, '1m');

    expect(provider.historicalCalls).toBe(2);
    expect(retry.status).toBe('completed');
    expect(retry.coalesced).toBeFalsy();
    expect(manager.getBarSeries(SYM, '1m')).toHaveLength(2);
  });

  it('reports a FAILED request with the provider error and leaves the series untouched', async () => {
    const { manager, provider } = harness();
    provider.nextBars = [minuteBar(0, 100), minuteBar(1, 101)];
    await manager.requestHistoricalBackfill(SYM, '1m');
    const before = manager.getBarSeries(SYM, '1m');

    provider.nextError = new Error('rate limited by provider');
    const failed = await manager.requestHistoricalBackfill(SYM, '1m');

    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('rate limited by provider');
    expect(failed.bars).toBeUndefined();
    expect(manager.getBarSeries(SYM, '1m')).toEqual(before); // nothing written, nothing lost
    expect(manager.isBackfillInFlight(SYM, '1m')).toBe(false);

    // The failure cleared the single-flight flag, so the very next press really retries.
    provider.nextBars = [minuteBar(2, 102)];
    const retry = await manager.requestHistoricalBackfill(SYM, '1m');
    expect(retry.status).toBe('completed');
    expect(manager.getBarSeries(SYM, '1m')).toHaveLength(3);
  });

  it('reports genuinely unavailable history as `empty` and invents no candles', async () => {
    const { manager, provider } = harness();
    provider.nextBars = [minuteBar(0, 100)];
    await manager.requestHistoricalBackfill(SYM, '1m');
    const before = manager.getBarSeries(SYM, '1m');

    provider.nextBars = []; // the provider honestly has nothing for this window
    const empty = await manager.requestHistoricalBackfill(SYM, '1m');

    expect(empty.status).toBe('empty'); // NOT completed, NOT failed
    expect(empty.bars).toBe(0);
    expect(empty.error).toBeUndefined();
    expect(manager.getBarSeries(SYM, '1m')).toEqual(before); // no fabricated bars
  });

  it('merges non-1m timeframes by timestamp as well', async () => {
    const { manager, provider } = harness();
    provider.nextBars = [
      { symbol: SYM, timeframe: 'D', timestamp: 1_000, open: 1, high: 2, low: 1, close: 1.5, volume: 10, source: SOURCE },
      { symbol: SYM, timeframe: 'D', timestamp: 2_000, open: 2, high: 3, low: 2, close: 2.5, volume: 10, source: SOURCE },
    ];
    const first = await manager.requestHistoricalBackfill(SYM, 'D');
    expect(first.status).toBe('completed');
    expect(manager.getBarSeries(SYM, 'D')).toHaveLength(2);

    provider.nextBars = [
      { symbol: SYM, timeframe: 'D', timestamp: 2_000, open: 2, high: 9, low: 2, close: 2.5, volume: 10, source: SOURCE },
      { symbol: SYM, timeframe: 'D', timestamp: 3_000, open: 3, high: 4, low: 3, close: 3.5, volume: 10, source: SOURCE },
    ];
    const second = await manager.requestHistoricalBackfill(SYM, 'D');
    expect(second.status).toBe('completed');

    const series = manager.getBarSeries(SYM, 'D');
    expect(series.map((bar) => bar.timestamp)).toEqual([1_000, 2_000, 3_000]);
    // The already-held daily candle at 2_000 is preserved (its high stays 3, not 9).
    expect(series.find((bar) => bar.timestamp === 2_000)?.high).toBe(3);
  });

  it('fails honestly when there is no symbol to retry', async () => {
    const { manager, provider } = harness();
    const result = await manager.requestHistoricalBackfill('   ', '1m');

    expect(result.status).toBe('failed');
    expect(result.error).toBe('No symbol selected.');
    expect(provider.historicalCalls).toBe(0);
    expect(manager.isBackfillInFlight('   ', '1m')).toBe(false);
  });
});
