/**
 * Historical integrity tests (D3 + D7).
 *
 * Deterministic: controlled providers / controlled series, no live OpenD. These exercise the
 * REAL `MarketDataSubscriptionManager` acceptance comparator, the REAL coverage model, and the
 * REAL merge helpers used by the production historical path.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { CapabilityRoutingController } from '../CapabilityRouting';
import { FakeProvider } from './FakeProvider';
import {
  barsFromSource,
  evaluateHistoricalBarCoverage,
  mergeBoundedMinuteBars,
  missingWeekdaysBetween,
  type HistoricalBarCoverage,
} from '../historicalBars';
import type { HistoricalRequestStatus } from '../MarketDataProvider';
import type { CandleBar } from '../../types/marketData';

afterEach(() => vi.useRealTimers());

/** Full 04:00-19:59 ET session (960 bars) for a September 2026 day, stamped with `source`. */
function dayBars(day: number, source: string): CandleBar[] {
  const base = Date.UTC(2026, 8, day, 8, 0, 0); // 04:00 ET (EDT = UTC-4)
  const out: CandleBar[] = [];
  for (let i = 0; i < 960; i++) {
    out.push({
      symbol: 'SPY', timeframe: '1m', timestamp: base + i * 60_000,
      open: 100, high: 101, low: 99, close: 100.5, volume: 500, source,
    });
  }
  return out;
}
function days(list: number[], source: string): CandleBar[] {
  return list.flatMap((d) => dayBars(d, source)).sort((a, b) => a.timestamp - b.timestamp);
}

/** Provider that can report an explicit D3 request status. */
class StatusFake extends FakeProvider {
  report: HistoricalRequestStatus | null = null;
  getHistoricalRequestStatus(): HistoricalRequestStatus | null {
    return this.report;
  }
}

// ---------------------------------------------------------------------------
// D3 — explicit historical request status reaches the manager
// ---------------------------------------------------------------------------

async function seedWith(
  report: HistoricalRequestStatus | null,
  bars: CandleBar[]
): Promise<MarketDataSubscriptionManager> {
  const registry = new MarketDataProviderRegistry();
  const p = new StatusFake('Moomoo/OpenD', bars);
  p.report = report;
  registry.register(p);
  const routing = new CapabilityRoutingController();
  routing.setOverride('historicalBars', 'Moomoo/OpenD'); // deterministic single source
  const manager = new MarketDataSubscriptionManager(registry, routing);
  await manager.watchSymbol('SPY');
  return manager;
}

const COMPLETE_DAYS = [17, 18, 21, 22, 23, 24, 25, 28, 29, 30];

describe('D3 explicit historical request status', () => {
  it('reports a rescued fallback as DEGRADED, never as ordinary success', async () => {
    const manager = await seedWith(
      { status: 'fallback', detail: 'GetHistoryKL 1m ret=-1 msg=Invalid time period.; GetKL fallback', bars: 1000 },
      days(COMPLETE_DAYS, 'Moomoo/OpenD')
    );
    const cov = manager.getHistoricalCoverage('SPY');
    expect(cov?.requestStatus).toBe('fallback');
    expect(cov?.requestDetail).toContain('Invalid time period');
    // Bars are still genuine and usable — the series is populated, only its STATUS is degraded.
    expect(manager.getBarSeries('SPY', '1m').length).toBeGreaterThan(0);
    await manager.resetForTest();
  }, 30_000);

  it('reports a full success as complete', async () => {
    const manager = await seedWith(
      { status: 'complete', bars: 9600 },
      days(COMPLETE_DAYS, 'Moomoo/OpenD')
    );
    expect(manager.getHistoricalCoverage('SPY')?.requestStatus).toBe('complete');
    await manager.resetForTest();
  }, 30_000);

  it('never labels a sparse request complete — successful bars with partial coverage become partial', async () => {
    const manager = await seedWith(
      { status: 'complete', bars: 960 },
      days([30], 'Moomoo/OpenD') // 1 day: complete=false
    );
    expect(manager.getHistoricalCoverage('SPY')?.requestStatus).toBe('partial');
    await manager.resetForTest();
  }, 30_000);

  it('derives partial (not complete) when the provider cannot report a status', async () => {
    const manager = await seedWith(null, days([30], 'Moomoo/OpenD'));
    expect(manager.getHistoricalCoverage('SPY')?.requestStatus).toBe('partial');
    await manager.resetForTest();
  }, 30_000);

  it('reports zero data as empty', async () => {
    const manager = await seedWith({ status: 'empty', bars: 0 }, []);
    expect(manager.getHistoricalCoverage('SPY')?.requestStatus).toBe('empty');
    await manager.resetForTest();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// D7 — historical quality comparator + same-source quality check
// ---------------------------------------------------------------------------

type InternalManager = {
  barsBySymbol: Map<string, Record<string, CandleBar[]>>;
  intradayHistorySourceBySymbol: Map<string, string>;
  intradayCoverageBySymbol: Map<string, HistoricalBarCoverage>;
  intradaySeriesAtLeastAsGood: (
    sym: string,
    src: string | null,
    bars: readonly CandleBar[],
    pin?: boolean,
    status?: HistoricalRequestStatus['status']
  ) => boolean;
};

function comparatorHarness(
  storedBars: CandleBar[],
  storedSource: string | null,
  storedStatus?: HistoricalRequestStatus['status']
): { m: InternalManager; manager: MarketDataSubscriptionManager } {
  vi.useFakeTimers();
  const registry = new MarketDataProviderRegistry();
  registry.register(new FakeProvider('Fake', []));
  const manager = new MarketDataSubscriptionManager(registry);
  const m = manager as unknown as InternalManager;
  m.barsBySymbol.set('SPY', { '1m': storedBars });
  if (storedSource) m.intradayHistorySourceBySymbol.set('SPY', storedSource);
  if (storedStatus) {
    m.intradayCoverageBySymbol.set('SPY', {
      provider: storedSource ?? 'X',
      requestStatus: storedStatus,
    } as HistoricalBarCoverage);
  }
  return { m, manager };
}

describe('D7 historical quality comparator', () => {
  it('a materially stale larger dataset cannot displace superior recent coverage', async () => {
    const recent = days([28, 29], 'Moomoo/OpenD');
    const oldComplete = days([8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22], 'Moomoo/OpenD'); // latest 22
    const { m, manager } = comparatorHarness(recent, 'Moomoo/OpenD', 'partial');
    expect(m.intradaySeriesAtLeastAsGood('SPY', 'Moomoo/OpenD', oldComplete)).toBe(false);
    await manager.resetForTest();
  }, 30_000);

  it('same-source refreshes are quality-checked (there is NO unconditional bypass)', async () => {
    const storedRecent = days(COMPLETE_DAYS, 'Moomoo/OpenD'); // complete, latest 30
    const incomingOlder = days([8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22], 'Moomoo/OpenD'); // latest 22
    const { m, manager } = comparatorHarness(storedRecent, 'Moomoo/OpenD', 'complete');
    expect(m.intradaySeriesAtLeastAsGood('SPY', 'Moomoo/OpenD', incomingOlder)).toBe(false);
    await manager.resetForTest();
  }, 30_000);

  it('a genuine complete upgrade is still allowed (completeness beats a shallow recent paint)', async () => {
    const shallow = days([21], 'Shallow');
    const deep = days([3, 4, 8, 9, 10, 11, 14, 15, 16, 17], 'Deep-feed'); // complete, latest 17
    const { m, manager } = comparatorHarness(shallow, 'Shallow', 'partial');
    expect(m.intradaySeriesAtLeastAsGood('SPY', 'Deep-feed', deep)).toBe(true);
    await manager.resetForTest();
  }, 30_000);

  it('a degraded incoming request never overwrites a healthier stored series', async () => {
    const stored = days([28, 29], 'Moomoo/OpenD');
    const incoming = days([28], 'Moomoo/OpenD');
    const { m, manager } = comparatorHarness(stored, 'Moomoo/OpenD', 'complete');
    // same recency, but the incoming request is a degraded fallback
    expect(m.intradaySeriesAtLeastAsGood('SPY', 'Moomoo/OpenD', incoming, false, 'fallback')).toBe(false);
    await manager.resetForTest();
  }, 30_000);

  it('an incomplete incoming with a larger recent hole is rejected while not newer', async () => {
    const stored = days([24, 25, 28, 29], 'Moomoo/OpenD'); // latest 29, no hole
    const gapped = days([22, 23, 29], 'Moomoo/OpenD'); // hole + latest 29 (not newer)
    const { m, manager } = comparatorHarness(stored, 'Moomoo/OpenD', 'partial');
    expect(m.intradaySeriesAtLeastAsGood('SPY', 'Moomoo/OpenD', gapped)).toBe(false);
    await manager.resetForTest();
  }, 30_000);

  it('coverage exposes recency + continuity (the signals the comparator uses)', () => {
    const gapped = days([17, 18, 24, 25], 'X');
    const cov = evaluateHistoricalBarCoverage(gapped, 'X');
    expect(cov.earliestTradingDay).toBe('2026-09-17');
    expect(cov.latestTradingDay).toBe('2026-09-25');
    expect(cov.maxTradingDayGap).toBe(3); // weekdays 21, 22, 23 missing
    expect(missingWeekdaysBetween('2026-09-17', '2026-09-21')).toBe(1); // Fri -> Mon
    expect(missingWeekdaysBetween('2026-09-17', '2026-09-25')).toBe(5); // 18,21,22,23,24
  });

  it('cross-provider merge never blends two sources into one series', () => {
    const storedA = days([28], 'Moomoo/OpenD');
    const incomingB = days([29], 'Webull');
    const merged = mergeBoundedMinuteBars(incomingB, barsFromSource(storedA, 'Webull'), 10_000, 'Webull');
    expect(merged.every((b) => b.source === 'Webull')).toBe(true);
    expect(merged.some((b) => b.source === 'Moomoo/OpenD')).toBe(false);
  });

  it('merging older same-source bars preserves newer stored bars (history coexists)', () => {
    const older = days([8, 9], 'Moomoo/OpenD');
    const newer = days([28, 29], 'Moomoo/OpenD');
    const merged = mergeBoundedMinuteBars(older, barsFromSource(newer, 'Moomoo/OpenD'), 10_000, 'Moomoo/OpenD');
    const stamps = new Set(merged.map((b) => b.timestamp));
    expect(stamps.has(older[0].timestamp)).toBe(true);
    expect(stamps.has(newer[newer.length - 1].timestamp)).toBe(true);
    expect(merged.every((b) => b.source === 'Moomoo/OpenD')).toBe(true);
  });
});
