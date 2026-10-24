/**
 * HISTORICAL FAST-PAINT OPTIMIZATION — behavioral proof.
 *
 * These tests pin the three behaviors the optimization exists to deliver, and measure the
 * latency they change instead of asserting the change only in prose:
 *
 *  1. ADEQUACY-BASED SETTLEMENT. A probe that merely REPLIES first no longer releases the
 *     fast race. Only a dataset that could actually be painted (real bars, a usable most
 *     recent COMPLETE ET session, genuine freshness) ends the wait. So a fast-but-thin reply
 *     never pre-empts a slightly slower complete one — and, once an adequate winner exists,
 *     the chart is painted WITHOUT waiting for the slow straggler.
 *  2. SINGLE-PROVIDER DEEP ENRICHMENT. The 21-day walk runs against the fast winner; another
 *     eligible provider is consulted only as a bounded fallback after a genuine failure or
 *     inadequate coverage.
 *  3. LATE COMPLETIONS DO NOT REPLACE THE CANONICAL SOURCE. A straggler that finishes after
 *     the paint cannot displace the already-adopted single-source series.
 *
 * Everything here is DETERMINISTIC TEST VERIFIED using the REAL manager with controlled
 * provider latencies (fake timers drive both `Date.now()` and the providers' setTimeout
 * delays), and the reported millisecond figures are read back from the manager's own
 * `boundary-7.fast_paint_timing` runtime log — not hand-computed.
 */

import { describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, MarketDataCapabilities, Timeframe } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import {
  evaluateFastPaintAdequacy,
  evaluateHistoricalBarCoverage,
  isDeepDeliveryAdequate,
} from '../historicalBars';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';

const FULL_CAPS: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true,
};

/** A complete dense ET session (04:00–20:00) for `day` of 2026-09. */
function denseDayBars(source: string, day: number): CandleBar[] {
  const bars: CandleBar[] = [];
  for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
    bars.push({
      symbol: SYM,
      timeframe: '1m',
      timestamp: etWallToMs(2026, 9, day, Math.floor(minute / 60), minute % 60, 'America/New_York'),
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 500,
      source,
    });
  }
  return bars;
}

function denseDaysBars(source: string, days: number[]): CandleBar[] {
  return days.flatMap((day) => denseDayBars(source, day));
}

/**
 * Ten deep sessions (3–17) PLUS the most recent complete session (Fri 18) and the live one
 * (Mon 21). Deep-complete AND fast-adequate at the fixed "now" below.
 */
const BENCH_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21];

/** A few bars from the live session only: real, non-empty, but a thin / incomplete dataset. */
function thinBars(source: string): CandleBar[] {
  return denseDayBars(source, 21).slice(0, 8);
}

/** Provider with a controlled FAST/DEEP response latency and honest call counters. */
class LatencyFake extends FakeProvider {
  private readonly bars: CandleBar[];
  private readonly delayMs: number;
  private readonly windowed: boolean;
  private readonly caps: MarketDataCapabilities;
  fastCalls = 0;
  deepCalls = 0;

  constructor(
    name: string,
    bars: CandleBar[],
    options: { delayMs?: number; windowed?: boolean; caps?: Partial<MarketDataCapabilities> } = {}
  ) {
    super(name, []);
    this.bars = bars;
    this.delayMs = options.delayMs ?? 0;
    this.windowed = options.windowed ?? false;
    this.caps = { ...FULL_CAPS, ...options.caps };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...this.caps };
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m') return [];
    const spanDays =
      startIso && endIso ? (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 : 0;
    if (spanDays > 5) this.deepCalls += 1;
    else this.fastCalls += 1;
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    let out = this.bars;
    if (this.windowed && startIso && endIso) {
      const start = Date.parse(startIso);
      const end = Date.parse(endIso);
      out = out.filter((bar) => bar.timestamp >= start && bar.timestamp <= end);
    }
    return out;
  }

  override async getDaySnapshot(): Promise<null> {
    return null;
  }
}

/**
 * Stalls the FIRST fast 1m request forever (a route that is connected but not yet eligible),
 * then serves the same dataset normally. Models the live cold-start gap where the seed runs
 * before the provider's historicalBars route is eligible and nothing is ever re-attempted.
 */
class StallsFirstFastProbeFake extends LatencyFake {
  private stalled = false;

  constructor(name: string, bars: CandleBar[]) {
    super(name, bars, { delayMs: 0 });
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const spanDays =
      startIso && endIso ? (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 : 0;
    if (timeframe === '1m' && spanDays <= 5 && !this.stalled) {
      this.stalled = true;
      return new Promise<CandleBar[]>(() => undefined);
    }
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}

/** Fixed "now": Monday 2026-09-21 12:00 ET, inside a running REGULAR session. */
function fixedNow(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
}

interface CapturedLogs {
  lines: string[];
  restore: () => void;
}

function captureLogs(): CapturedLogs {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  });
  return { lines, restore: () => spy.mockRestore() };
}

function timingMs(lines: string[], key: string): number | null {
  const line = lines.find((entry) => entry.includes('[boundary-7.fast_paint_timing]'));
  if (!line) return null;
  const match = line.match(new RegExp(`${key}=(-?\\d+)`));
  return match ? Number(match[1]) : null;
}

function winningProvider(lines: string[]): string | null {
  const line = lines.find((entry) => entry.includes('[boundary-7.fast_paint_timing]'));
  if (!line) return null;
  const match = line.match(/winningProvider=([^ ]+)/);
  return match ? match[1] : null;
}

describe('fast-paint adequacy (a quick thin reply never pre-empts a slower complete one)', () => {
  it('holds the race until the ADEQUATE dataset arrives, then paints THAT provider', async () => {
    fixedNow();
    const logs = captureLogs();
    try {
      const registry = new MarketDataProviderRegistry();
      // The thin provider answers at 10ms and is registered FIRST, so "first reply" and
      // "registry order" both favour it. Neither may win.
      const thin = new LatencyFake('Thin', thinBars('Thin'), { delayMs: 10 });
      const rich = new LatencyFake('Rich', denseDaysBars('Rich', BENCH_DAYS), { delayMs: 200 });
      registry.register(thin);
      registry.register(rich);
      const manager = new MarketDataSubscriptionManager(registry);

      const watch = manager.watchSymbol(SYM);
      await vi.advanceTimersByTimeAsync(60);

      // The thin reply has settled (a real response) but it is genuinely inadequate, so the
      // race is still open and NOTHING has been painted from it.
      expect(thin.fastCalls).toBeGreaterThan(0);
      expect(manager.getBarSeries(SYM, '1m')).toHaveLength(0);
      expect(manager.getHistoricalCoverage(SYM)?.provider ?? null).not.toBe('Thin');

      await vi.advanceTimersByTimeAsync(260);
      await watch;

      // The complete provider is the canonical source...
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Rich');
      const series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBeGreaterThan(0);
      expect(series.every((bar) => bar.source === 'Rich')).toBe(true);
      // ...and no thin bar ever entered the single-source series.
      expect(series.some((bar) => bar.source === 'Thin')).toBe(false);

      // Measured: the paint happened at the ADEQUATE provider's latency, not the thin one's.
      expect(winningProvider(logs.lines)).toBe('Rich');
      expect(timingMs(logs.lines, 'firstPaintMs')).toBeGreaterThanOrEqual(190);
      expect(timingMs(logs.lines, 'recentCoverageCompleteMs')).toBeGreaterThanOrEqual(190);
      await manager.resetForTest();
    } finally {
      logs.restore();
      vi.useRealTimers();
    }
  }, 30_000);

  it('paints at the first adequate reply instead of waiting for a slow straggler', async () => {
    fixedNow();
    const logs = captureLogs();
    try {
      const registry = new MarketDataProviderRegistry();
      const fast = new LatencyFake('Fast-Adequate', denseDaysBars('Fast-Adequate', BENCH_DAYS), {
        delayMs: 30,
      });
      // Also adequate — but four seconds slower. The chart must not wait for it.
      const slow = new LatencyFake('Slow-Adequate', denseDaysBars('Slow-Adequate', BENCH_DAYS), {
        delayMs: 4_000,
      });
      registry.register(fast);
      registry.register(slow);
      const manager = new MarketDataSubscriptionManager(registry);

      const watch = manager.watchSymbol(SYM);
      await vi.advanceTimersByTimeAsync(120);

      // Painted, well before the slow straggler has even replied.
      expect(manager.getBarSeries(SYM, '1m').length).toBeGreaterThan(0);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Fast-Adequate');
      expect(timingMs(logs.lines, 'firstPaintMs')).not.toBeNull();
      expect(timingMs(logs.lines, 'firstPaintMs')!).toBeLessThan(120);

      await watch;

      // Let the straggler finish: it may not displace the canonical source.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Fast-Adequate');
      // Exactly one paint line — the straggler did not trigger a second adoption.
      expect(logs.lines.filter((line) => line.includes('[boundary-7.fast_paint_timing]'))).toHaveLength(1);
      await manager.resetForTest();
    } finally {
      logs.restore();
      vi.useRealTimers();
    }
  }, 30_000);

  it('a losing fast response completing LATER cannot replace the canonical source', async () => {    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      const winner = new LatencyFake('Winner-Src', denseDaysBars('Winner-Src', BENCH_DAYS), {
        delayMs: 20,
      });
      const loser = new LatencyFake('Loser-Src', denseDaysBars('Loser-Src', BENCH_DAYS), {
        delayMs: 500,
      });
      registry.register(loser); // registry order favours the LOSER
      registry.register(winner);
      const manager = new MarketDataSubscriptionManager(registry);

      const watch = manager.watchSymbol(SYM);
      await vi.advanceTimersByTimeAsync(80);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Winner-Src');
      const before = manager.getBarSeries(SYM, '1m').map((bar) => bar.source);
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((source) => source === 'Winner-Src')).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);
      await watch;
      const after = manager.getBarSeries(SYM, '1m');
      expect(after.every((bar) => bar.source === 'Winner-Src')).toBe(true);
      expect(after.some((bar) => bar.source === 'Loser-Src')).toBe(false);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Winner-Src');
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('schedules a bounded retry when the fast phase produces NO usable bars', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      const stalls = new StallsFirstFastProbeFake('Stalls', denseDaysBars('Stalls', BENCH_DAYS));
      registry.register(stalls);
      const manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
        fastPatienceMs: 50
      });

      // The provider is connected but its first fast probe never answers, so the race runs
      // out of patience with ZERO usable bars. That is not a request error, yet nothing was
      // paintable - the seed must still re-attempt (bounded) rather than settle for good.
      const watch = manager.watchSymbol(SYM);
      await vi.advanceTimersByTimeAsync(120);
      await watch.catch(() => undefined);
      const attempts = (
        manager as unknown as { seedRetryAttempts: Map<string, number> }
      ).seedRetryAttempts.get(SYM);
      expect(attempts).toBe(1);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);
});

describe('deep enrichment is single-provider with a bounded fallback', () => {
  it('walks the FAST winner only while it can deliver complete coverage', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      const winner = new LatencyFake('Deep-Winner', denseDaysBars('Deep-Winner', BENCH_DAYS), {
        delayMs: 0,
      });
      const other = new LatencyFake('Deep-Other', denseDaysBars('Deep-Other', BENCH_DAYS), {
        delayMs: 0,
      });
      registry.register(winner);
      registry.register(other);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      for (let i = 0; i < 200 && winner.deepCalls === 0; i += 1) await Promise.resolve();

      expect(winner.deepCalls).toBe(1);
      // The fast winner delivered complete deep coverage, so no second provider was walked.
      expect(other.deepCalls).toBe(0);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('escalates ONCE to another eligible provider when the winner cannot deliver deep coverage', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      // Wins the FAST race (its recent bars fill the 3-day window) but its deep window only
      // reaches the same two recent days, so its 21-day coverage is thin.
      const shallow = new LatencyFake('Shallow', denseDaysBars('Shallow', [18, 21]), {
        delayMs: 0,
        windowed: true,
      });
      // Empty inside the fast window (its history is older), complete across the 21-day one.
      const full = new LatencyFake('Full', denseDaysBars('Full', [3, 4, 8, 9, 10, 11, 14, 15, 16, 17]), {
        delayMs: 0,
        windowed: true,
      });
      registry.register(shallow);
      registry.register(full);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      let coverage = manager.getHistoricalCoverage(SYM);
      for (let i = 0; i < 300 && coverage?.provider !== 'Full'; i += 1) {
        await Promise.resolve();
        coverage = manager.getHistoricalCoverage(SYM);
      }
      expect(shallow.deepCalls).toBe(1);
      expect(full.deepCalls).toBe(1);
      expect(coverage?.provider).toBe('Full');
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('adequacy metrics (pure)', () => {
  it('is inadequate for a thin live-only dataset and adequate for a complete fresh one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
    try {
      const thin = evaluateFastPaintAdequacy(thinBars('Thin'));
      expect(thin.adequate).toBe(false);

      const complete = evaluateFastPaintAdequacy(denseDaysBars('Rich', BENCH_DAYS));
      expect(complete.adequate).toBe(true);
      expect(complete.completeSessionDate).toBe('2026-09-18');

      // A dataset that is dense but STOPS three days ago is stale for a running session.
      const stale = evaluateFastPaintAdequacy(denseDaysBars('Stale', [3, 4, 8, 9, 10, 11, 14, 15, 16, 17]));
      expect(stale.adequate).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats only non-empty, complete coverage as an adequate DEEP delivery', () => {
    const none = evaluateCoverage([]);
    expect(isDeepDeliveryAdequate(none)).toBe(false);
    const partial = evaluateCoverage(denseDaysBars('P', [18, 21]));
    expect(isDeepDeliveryAdequate(partial)).toBe(false);
    const complete = evaluateCoverage(denseDaysBars('C', BENCH_DAYS));
    expect(isDeepDeliveryAdequate(complete)).toBe(true);
  });
});

// Local bridge to the REAL coverage evaluator, keeping the pure test above honest.
function evaluateCoverage(bars: CandleBar[]): ReturnType<typeof evaluateHistoricalBarCoverage> {
  return evaluateHistoricalBarCoverage(bars, 'Bench', Date.now());
}
