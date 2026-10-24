import { describe, expect, it } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

/** Tue–Fri, Tue–Fri, Mon 2026-09 — the ten ET trading days these fixtures cover. */
const FIXTURE_DAYS = [8, 9, 10, 11, 14, 15, 16, 17, 18, 21];

/**
 * The 04:00–19:59 ET minute grid (index `i` == minute `4*60 + i`) for every fixture day,
 * built ONCE per process.
 *
 * Every fixture in this file spans the same days on the same minute grid and differs only
 * in `source`, so the ET→epoch conversion (two `Intl.formatToParts` per bar) was previously
 * redone for all ~58k bars this file builds. Caching the timestamps yields byte-identical
 * fixtures for a fraction of the cost — the 10-day retention, PRE/RTH/ATH density and
 * fuller-history routing contracts are all still exercised against full-size data.
 */
let minuteGrid: number[][] | null = null;
function fullMinuteGrid(): number[][] {
  if (!minuteGrid) {
    minuteGrid = FIXTURE_DAYS.map((day) => {
      const stamps: number[] = [];
      for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
        stamps.push(etWallToMs(2026, 9, day, Math.floor(minute / 60), minute % 60, 'America/New_York'));
      }
      return stamps;
    });
  }
  return minuteGrid;
}

/**
 * Full honest ET sessions: 330 PM slots (04:00–09:29), 390 RTH slots (09:30–15:59),
 * 240 AH slots (16:00–19:59) — 960 one-minute bars per day. Only this density counts
 * as USEFUL coverage (a day with one stray bar is never premarket/after-hours covered).
 */
function fullSessionBars(source: string, extended: boolean): CandleBar[] {
  // Slices of the shared grid: extended covers 04:00–19:59 (all 960 slots),
  // RTH-only covers 09:30–15:59 (390 slots). Same instants as before, computed once.
  const from = extended ? 0 : 9 * 60 + 30 - 4 * 60;
  const to = extended ? 20 * 60 - 4 * 60 : 16 * 60 - 4 * 60;
  const bars: CandleBar[] = [];
  for (const stamps of fullMinuteGrid()) {
    for (let i = from; i < to; i += 1) {
      bars.push({
        symbol: 'TEST', timeframe: '1m',
        timestamp: stamps[i],
        open: 10, high: 11, low: 9, close: 10.5, volume: 100, source,
      });
    }
  }
  return bars;
}

/** 3 stray bars per day (1 PM + 1 RTH + 1 AH) — raw bars exist but NO session is density-covered. */
function strayBars(source: string): CandleBar[] {
  const bars: CandleBar[] = [];
  for (const stamps of fullMinuteGrid()) {
    for (const [hour, minute] of [[4, 0], [10, 0], [17, 0]] as Array<[number, number]>) {
      bars.push({
        symbol: 'TEST', timeframe: '1m',
        timestamp: stamps[hour * 60 + minute - 4 * 60],
        open: 10, high: 11, low: 9, close: 10.5, volume: 100, source,
      });
    }
  }
  return bars;
}

/**
 * Explicit budget for THIS file only — the global Vitest default is left untouched.
 *
 * These cases genuinely need full-size history to be meaningful: ten ET trading-day
 * retention, PRE/RTH/ATH session-density honesty, and fuller-history fallback routing all
 * depend on ~9,600 real bars per provider. They legitimately take ~1.5s, and under the
 * suite's 22-file parallel run that inflates several-fold, which is how they were tripping
 * the generic 5s default. This is a fixture-scale allowance, not a behavioural relaxation:
 * every assertion below still has to hold, and a wrong route or dropped bar fails the test
 * rather than the clock.
 */
const HEAVY_FIXTURE_TIMEOUT_MS = 30_000;

describe('coverage-aware Bars AUTO routing', () => {
  it('falls back to fuller extended history, aligns live bars to its source, and records usable coverage', async () => {
    const registry = new MarketDataProviderRegistry();
    const rthOnly = new FakeProvider('RTH-only', fullSessionBars('RTH-only', false));
    const extended = new FakeProvider('Extended-feed', fullSessionBars('Extended-feed', true));
    registry.register(rthOnly);
    registry.register(extended);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol('TEST');

    const coverage = manager.getHistoricalCoverage('TEST');
    expect(coverage?.provider).toBe('Extended-feed');
    expect(coverage?.complete).toBe(true);
    expect(coverage?.regularUsableDays).toBe(10);
    expect(coverage?.pmUsableDays).toBe(10);
    expect(coverage?.ahUsableDays).toBe(10);
    expect(coverage?.premarketBars).toBe(330 * 10);
    expect(coverage?.regularBars).toBe(390 * 10);
    expect(coverage?.afterHoursBars).toBe(240 * 10);
    expect(coverage?.earliestBarTs).not.toBeNull();
    expect(coverage?.latestBarTs).not.toBeNull();
    expect(coverage?.fallbackUsed).toBe(true);
    expect(coverage?.attemptedProviders).toContain('RTH-only');
    expect(coverage?.attemptedProviders).toContain('Extended-feed');
    expect(manager.getSupplyStatus('TEST').find((item) => item.capability === 'historicalBars')?.supplier)
      .toBe('Extended-feed');
    expect(manager.getBarSeries('TEST', '1m').every((bar) => bar.source === 'Extended-feed')).toBe(true);

    const appended: CandleBar = {
      symbol: 'TEST', timeframe: '1m',
      timestamp: etWallToMs(2026, 9, 21, 17, 1, 'America/New_York'),
      open: 10.5, high: 11, low: 10, close: 10.7, volume: 50, source: 'Extended-feed',
    };
    extended.emitBar(appended);
    rthOnly.emitBar({ ...appended, timestamp: appended.timestamp + 60_000, source: 'RTH-only' });

    const series = manager.getBarSeries('TEST', '1m');
    // The appended LIVE bar keeps its exact identity and stays on its source series —
    // presence, not "last", since the deep backfill may legitimately hold later AH bars.
    expect(series.some((bar) => bar.timestamp === appended.timestamp && bar.source === 'Extended-feed' && bar.close === 10.7)).toBe(true);
    expect(series.some((bar) => bar.source === 'RTH-only')).toBe(false);
    const newestEtDate = series.filter((bar) => bar.timestamp >= etWallToMs(2026, 9, 21, 0, 0, 'America/New_York'));
    expect(newestEtDate.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'))).toBe(true);
    expect(newestEtDate.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 19, 59, 'America/New_York'))).toBe(true);
    await manager.resetForTest();
  }, HEAVY_FIXTURE_TIMEOUT_MS);

  it('manual Moomoo history reaches the exact manager series used as chart input with PRE and ATH intact', async () => {
    const registry = new MarketDataProviderRegistry();
    const moomoo = new FakeProvider('Moomoo/OpenD', fullSessionBars('Moomoo/OpenD', true));
    const alpaca = new FakeProvider('Alpaca', fullSessionBars('Alpaca', false));
    registry.register(moomoo);
    registry.register(alpaca);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.setBarsOverride('Moomoo/OpenD');
    await manager.activateSelection('TEST');

    const chartInput = manager.getBarSeries('TEST', '1m');
    expect(chartInput).toHaveLength(9_600);
    expect(chartInput.every((bar) => bar.source === 'Moomoo/OpenD')).toBe(true);
    expect(chartInput.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'))).toBe(true);
    expect(chartInput.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 9, 30, 'America/New_York'))).toBe(true);
    expect(chartInput.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 16, 0, 'America/New_York'))).toBe(true);
    expect(chartInput.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 19, 59, 'America/New_York'))).toBe(true);
    expect(manager.getHistoricalCoverage('TEST')?.provider).toBe('Moomoo/OpenD');
    await manager.resetForTest();
  }, HEAVY_FIXTURE_TIMEOUT_MS);

  it('does NOT call a date with a few stray extended bars "covered" (density honesty)', async () => {
    const registry = new MarketDataProviderRegistry();
    const sparse = new FakeProvider('Sparse-feed', strayBars('Sparse-feed'));
    const dense = new FakeProvider('Dense-feed', fullSessionBars('Dense-feed', true));
    registry.register(sparse);
    registry.register(dense);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol('TEST');

    const coverage = manager.getHistoricalCoverage('TEST');
    // The sparse feed HAS raw PM/AH bars on every day but ZERO density-usable extended
    // days — it loses to the provider whose extended coverage is real.
    expect(coverage?.provider).toBe('Dense-feed');
    expect(coverage?.premarketBars).toBeGreaterThan(0);
    expect(coverage?.afterHoursBars).toBeGreaterThan(0);
    expect(coverage?.pmUsableDays).toBe(10);
    expect(coverage?.ahUsableDays).toBe(10);
    expect(coverage?.complete).toBe(true);
    await manager.resetForTest();
  }, HEAVY_FIXTURE_TIMEOUT_MS);

  // Regression guard for the contract the suite pins down elsewhere: a manual pin stays
  // decisive about WHICH provider is authoritative, so an equal-or-deeper pinned response
  // must still switch immediately (and may legitimately gain PRE + ATH that way).
  it('still switches a manual pin when the pinned response is equal-or-deeper', async () => {
    const registry = new MarketDataProviderRegistry();
    const rthOnly = new FakeProvider('RTH-feed', fullSessionBars('RTH-feed', false));
    const extended = new FakeProvider('Extended-feed', fullSessionBars('Extended-feed', true));
    registry.register(rthOnly);
    registry.register(extended);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.setBarsOverride('RTH-feed');
    await manager.activateSelection('TEST');
    expect(manager.getBarSeries('TEST', '1m')).toHaveLength(3_900);

    await manager.setBarsOverride('Extended-feed');
    await manager.activateSelection('TEST');

    const series = manager.getBarSeries('TEST', '1m');
    expect(series).toHaveLength(9_600);
    expect(series.every((bar) => bar.source === 'Extended-feed')).toBe(true);
    expect(series.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'))).toBe(true);
    expect(series.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 19, 59, 'America/New_York'))).toBe(true);
    await manager.resetForTest();
  }, HEAVY_FIXTURE_TIMEOUT_MS);
});
