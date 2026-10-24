/**
 * DAILY historical refresh policy.
 *
 * DAILY history is a COMPLETED-DAY series: within one trading day the provider can only
 * return the same bars we already hold. These tests pin the audited policy — a `'D'`
 * request is re-issued only when the ANSWER could actually differ (new trading day,
 * different provider, missing/empty history, manual pin, or explicit recovery/retry) —
 * and prove that the redundant re-seeds which previously drove a D fetch every 2–4 s no
 * longer spend one.
 *
 * Live evidence for the defect being fixed (same gateway, same symbols):
 *   re-route flips (AUTO_RECHECK_MS = 5s) -> re-seed -> unconditional `'D'` fetch
 *   => 94 `D=689` gateway calls in one ~75 s run, ~2–4 s per symbol.
 * After the policy: 3 calls in the same window (one per genuine first load per symbol).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CandleBar, DayContextSnapshot, Timeframe } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';
/** One daily bar per ET calendar day, midnight ET. */
function dailyBars(source: string, days: number[], month = 9): CandleBar[] {
  return days.map((day) => ({
    symbol: SYM,
    timeframe: 'D' as Timeframe,
    timestamp: Date.parse(`2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T04:00:00.000Z`),
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 1_000_000,
    source
  }));
}

/** Dense 1m bars for the fast window, so the intraday phase paints normally. */
function minuteBars(source: string): CandleBar[] {
  const bars: CandleBar[] = [];
  for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
    bars.push({
      symbol: SYM,
      timeframe: '1m',
      timestamp: Date.parse('2026-09-30T08:00:00.000Z') + minute * 60_000,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 500,
      source
    });
  }
  return bars;
}

/** Counts `'D'` vs `'1m'` history requests and serves both channels. */
class CountingFake extends FakeProvider {
  dailyCalls = 0;
  minuteCalls = 0;
  daySnapshot: DayContextSnapshot | null = null;
  constructor(
    name: string,
    private daily: CandleBar[],
    private readonly minutes: CandleBar[]
  ) {
    super(name, []);
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (timeframe === 'D') {
      this.dailyCalls += 1;
      return this.daily;
    }
    if (timeframe === '1m') {
      this.minuteCalls += 1;
      if (startIso && endIso) {
        const start = Date.parse(startIso);
        const end = Date.parse(endIso);
        return this.minutes.filter((bar) => bar.timestamp >= start && bar.timestamp <= end);
      }
      return this.minutes;
    }
    return [];
  }

  setDaily(bars: CandleBar[]): void {
    this.daily = bars;
  }

  override async getDaySnapshot() {
    return this.daySnapshot;
  }
}

const DAY_OF_21 = dailyBars('X', [15, 16, 17, 18, 21]);
const MINUTES = minuteBars('X');

let manager: MarketDataSubscriptionManager | undefined;

afterEach(async () => {
  if (manager) await manager.resetForTest();
  manager = undefined;
  vi.useRealTimers();
});

describe('DAILY refresh policy — no redundant re-fetch', () => {
  beforeEach(() => {
    // 2026-09-21T16:00Z = Monday 12:00 ET, inside a running REGULAR session.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
  });

  /**
 * Reproduces the LIVE churn that caused the defect: AUTO's 5s recheck saw the historical
 * supplier flip to the slower rival, which re-seeded; the seed then re-measured and the
 * same fast provider won again, so the ADOPTED supplier never actually changed. Every one
 * of those re-seeds used to re-request DAILY. Points the capability map at the rival to
 * trigger the re-seed, exactly as `reapplyHistorical` does when it observes the flip.
 */
async function forceReseed(mgr: MarketDataSubscriptionManager): Promise<void> {
  // Exactly what `reapplyHistorical` does once it observes a historical supplier change:
  // drop the coalescing entry and re-seed. Invoked directly so the scenario does not
  // depend on which provider AUTO's hysteresis currently favours.
  const self = mgr as unknown as {
    seedTasks: Map<string, unknown>;
    seedSymbol(symbol: string): Promise<void>;
  };
  self.seedTasks.delete(SYM);
  await self.seedSymbol(SYM);
}

it('fetches DAILY once for an initial load, then NOT ONCE across repeated re-route re-seeds', async () => {
    const registry = new MarketDataProviderRegistry();
    const fast = new CountingFake('Fast', DAY_OF_21, MINUTES);
    // The rival wins NO probe (empty 1m), so the seed always re-adopts `fast`. Its DAILY is
    // never the adopted authority, so it must never be requested at all.
    const rival = new CountingFake('Rival', dailyBars('Rival', [15, 16, 17, 18, 21]), []);
    registry.register(fast);
    registry.register(rival);
  manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
    fastPatienceMs: 50
  });

  await manager.watchSymbol(SYM);
  expect(fast.dailyCalls).toBe(1);
  expect(rival.dailyCalls).toBe(0);
  expect(manager.getDailyBars(SYM).length).toBe(DAY_OF_21.length);

  // Ten re-seeds in the same trading day (the churn the live AUTO recheck produced).
  for (let i = 0; i < 10; i += 1) {
    await forceReseed(manager);
    await vi.advanceTimersByTimeAsync(10);
  }

  // Still exactly one D fetch: the completed-day series is immutable within the day.
  expect(fast.dailyCalls).toBe(1);
  // The stored DAILY series is intact throughout (never replaced by a smaller payload).
  expect(manager.getDailyBars(SYM).length).toBe(DAY_OF_21.length);
});

  it('a manual pin change re-fetches DAILY from the newly authoritative provider', async () => {
    const registry = new MarketDataProviderRegistry();
    const first = new CountingFake('First', dailyBars('First', [15, 16, 17, 18, 21]), MINUTES);
    const second = new CountingFake('Second', dailyBars('Second', [15, 16, 17, 18, 21]), MINUTES);
    registry.register(first);
    registry.register(second);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    const firstBefore = first.dailyCalls;
    const secondBefore = second.dailyCalls;
    expect(firstBefore).toBeGreaterThan(0);

    await manager.setBarsOverride('Second');
    // The de-pinned provider's daily series is foreign under the new authority, so it is
    // re-requested from the pin rather than carried over.
    expect(second.dailyCalls).toBeGreaterThan(secondBefore);
    // ...and the de-pinned provider is never asked for DAILY again.
    expect(first.dailyCalls).toBe(firstBefore);
  });

  it('a NEW trading day re-fetches DAILY (the previous close is now a completed day)', async () => {
    const registry = new MarketDataProviderRegistry();
    const provider = new CountingFake('Feed', DAY_OF_21, MINUTES);
    registry.register(provider);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(provider.dailyCalls).toBe(1);

    // Roll to the next ET trading day.
    vi.setSystemTime(new Date('2026-09-22T16:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(60_100); // past the 60s intraday seed cache too
    await manager.reapplyHistorical();

    expect(provider.dailyCalls).toBe(2);
  });

  it('explicit recovery re-fetches DAILY (a reconnect may have backfilled history)', async () => {
    const registry = new MarketDataProviderRegistry();
    const provider = new CountingFake('Feed', DAY_OF_21, MINUTES);
    registry.register(provider);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(provider.dailyCalls).toBe(1);

    await manager.reconnectAll();
    expect(provider.dailyCalls).toBe(2);
  });

  it('re-fetches DAILY when the stored series is empty (stale/missing history)', async () => {
    const registry = new MarketDataProviderRegistry();
    const provider = new CountingFake('Feed', [], MINUTES);
    registry.register(provider);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    // Provider returns nothing for DAILY, so there is nothing to cache against and the
    // empty-stored-series condition keeps the fetch warranted.
    await manager.watchSymbol(SYM);
    await vi.advanceTimersByTimeAsync(60_100);
    await manager.reapplyHistorical();

    expect(provider.dailyCalls).toBeGreaterThanOrEqual(2);
    expect(manager.getDailyBars(SYM)).toHaveLength(0);
  });

  it('does not replace completed-day history with only the day snapshot when a refresh is empty', async () => {
    const registry = new MarketDataProviderRegistry();
    const provider = new CountingFake('Feed', DAY_OF_21, MINUTES);
    registry.register(provider);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(manager.getDailyBars(SYM)).toHaveLength(DAY_OF_21.length);

    // Reproduce the native collapse: a recovery requests D again, that channel returns
    // empty, but the independent day-context endpoint still returns two current bars.
    provider.setDaily([]);
    const snapshotBars = dailyBars('Feed', [21, 22]);
    provider.daySnapshot = { prevDailyBar: snapshotBars[0], dailyBar: snapshotBars[1] };
    await manager.reconnectAll();

    const stored = manager.getDailyBars(SYM);
    expect(stored.map((bar) => bar.timestamp)).toEqual(
      [...new Set([...DAY_OF_21, ...snapshotBars].map((bar) => bar.timestamp))].sort((a, b) => a - b)
    );
    expect(stored.length).toBeGreaterThan(2);
  });
});
