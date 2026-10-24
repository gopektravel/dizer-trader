/**
 * FAST-PAINT LATENCY BENCH (opt-in).
 *
 * Runs only when `FASTPAINT_BENCH=1` so it never adds noise to the normal suite. It drives the
 * REAL manager with controlled provider latencies under fake timers and prints the manager's
 * own measured time-to-first-paint, so the BEFORE/AFTER comparison is an actual measurement of
 * the pipeline's settlement behaviour rather than a hand-computed number.
 *
 *   AFTER : as shipped (adequacy releases the fast race early).
 *   BEFORE: the same file with the fast race forced to wait for every probe
 *           (`waitForFastProbes(tasks, () => false)`), which is exactly the pre-change
 *           all-settle contract — see `old_adequacy.txt` in the recovery folder.
 */
import { describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, MarketDataCapabilities, Timeframe } from '../../types/marketData';
import type { MarketDataProvider } from '../MarketDataProvider';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

declare const process: {
  env: Record<string, string | undefined>;
  stdout: { write(chunk: string): void };
};

const RUN = process.env.FASTPAINT_BENCH === '1';
const SYM = 'BENCH';

const FULL_CAPS: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true,
};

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
const BENCH_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21];

class LatencyFake extends FakeProvider {
  private readonly bars: CandleBar[];
  private readonly delayMs: number;
  private readonly caps: MarketDataCapabilities;
  constructor(name: string, bars: CandleBar[], delayMs: number, caps: Partial<MarketDataCapabilities> = {}) {
    super(name, []);
    this.bars = bars;
    this.delayMs = delayMs;
    this.caps = { ...FULL_CAPS, ...caps };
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
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    let out = this.bars;
    if (startIso && endIso) {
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

interface Scenario {
  name: string;
  build: () => MarketDataProvider[];
}

const SCENARIOS: Scenario[] = [
  {
    name: 'slow-adequate-straggler',
    build: () => [
      new LatencyFake('Fast-Adequate', denseDaysBars('Fast-Adequate', BENCH_DAYS), 30),
      new LatencyFake('Slow-Adequate', denseDaysBars('Slow-Adequate', BENCH_DAYS), 4_000),
    ],
  },
  {
    name: 'slow-inadequate-straggler',
    build: () => [
      new LatencyFake('Fast-Adequate', denseDaysBars('Fast-Adequate', BENCH_DAYS), 30),
      new LatencyFake('Slow-Thin', denseDayBars('Slow-Thin', 21).slice(0, 8), 4_000),
    ],
  },
  {
    name: 'thin-first-complete-later',
    build: () => [
      new LatencyFake('Thin-First', denseDayBars('Thin-First', 21).slice(0, 8), 10),
      new LatencyFake('Rich-Later', denseDaysBars('Rich-Later', BENCH_DAYS), 200),
    ],
  },
];

describe.skipIf(!RUN)('fast-paint latency bench', () => {
  for (const scenario of SCENARIOS) {
    it(`scenario ${scenario.name}`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => String(a)).join(' '));
      });
      try {
        const registry = new MarketDataProviderRegistry();
        for (const provider of scenario.build()) registry.register(provider);
        const manager = new MarketDataSubscriptionManager(registry);
        const watch = manager.watchSymbol(SYM);
        await vi.advanceTimersByTimeAsync(120);
        const early = manager.getBarSeries(SYM, '1m').length;

        await vi.advanceTimersByTimeAsync(6_000);
        await watch;

        const line = lines.find((l) => l.includes('[boundary-7.fast_paint_timing]'));
        const pick = (key: string): number => {
          const m = line?.match(new RegExp(`${key}=(-?\\d+)`));
          return m ? Number(m[1]) : -1;
        };
        const provider = line?.match(/winningProvider=([^ ]+)/)?.[1] ?? 'NONE';
        // eslint-disable-next-line no-console
        process.stdout.write(
          `BENCH ${scenario.name} firstPaintMs=${pick('firstPaintMs')} ` +
            `firstUsableMs=${pick('firstUsableMs')} recentCoverageCompleteMs=${pick('recentCoverageCompleteMs')} ` +
            `barsAtFirstPaint=${pick('barsAtFirstPaint')} winningProvider=${provider} paintedBy120ms=${early > 0}\n`
        );
        expect(manager.getBarSeries(SYM, '1m').length).toBeGreaterThan(0);
        await manager.resetForTest();
      } finally {
        spy.mockRestore();
        vi.useRealTimers();
      }
    }, 30_000);
  }
});
