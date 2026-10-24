/**
 * M8 — Daily-chart current-day premarket candle tests.
 *
 * Deterministic suite for the special current-trading-day behavior of the DAILY chart:
 *  - during PREMARKET (04:00–09:30 America/New_York) on a trading day, ONE in-progress
 *    TODAY candle derived ONLY from today's real premarket intraday bars — every OHLCV
 *    value comes from actual market data, nothing is fabricated;
 *  - at 09:30 the derived candle stops and the normal current-day Daily candle data
 *    (provider D bars / day snapshot) takes over — no duplicate dates, no extra
 *    synthetic candle;
 *  - historical Daily bars are never rebuilt from intraday and pass through untouched;
 *  - weekends / NYSE holidays / overnight / closed produce no candle;
 *  - missing premarket data produces no candle;
 *  - after hours produces no separate candle and preserves the day's normal Daily bar.
 *
 * All instants are fixed ET wall-clock times, so the suite is fully deterministic:
 * 2026-09-21 is a Monday, 2026-09-26 a Saturday, 2026-09-07 a NYSE holiday, and the
 * market is in EDT (UTC-4) throughout September.
 */

import { describe, expect, it } from 'vitest';
import { etDayKey, etWallToMs, sessionFor } from '../../indicators/session';
import type { CandleBar, Timeframe } from '../../types/marketData';
import {
  applyCurrentDayDisplayCandle,
  DEFAULT_CURRENT_DAY_SESSION_OPTIONS,
  deriveCurrentDayDisplayCandle,
} from '../dailyCurrentDayCandle';
import { FakeProvider } from './FakeProvider';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';

/** Fixed ET instants around the Monday 2026-09-21 trading day. */
const MON = { year: 2026, month: 9, day: 21 };
const et = (hour: number, minute = 0, d = MON): number =>
  etWallToMs(d.year, d.month, d.day, hour, minute, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone);
const MIDNIGHT = et(0, 0); // ET midnight of Monday 2026-09-21 (canonical daily timestamp)

function pmBar(
  ts: number,
  o: number,
  h: number,
  l: number,
  c: number,
  volume = 100
): CandleBar {
  return { symbol: 'AAPL', timeframe: '1m', timestamp: ts, open: o, high: h, low: l, close: c, volume, source: 'Webull' };
}

function dayBar(ts: number, close: number, source = 'Webull'): CandleBar {
  return { symbol: 'AAPL', timeframe: 'D', timestamp: ts, open: close, high: close, low: close, close, volume: 1_000_000, source };
}

function sessionAt(nowMs: number) {
  return sessionFor(nowMs, DEFAULT_CURRENT_DAY_SESSION_OPTIONS);
}

describe('deriveCurrentDayDisplayCandle — premarket current-day candle', () => {
  it('builds today\'s candle from real premarket bars (open/high/low/close/volume all real)', () => {
    const now = et(8, 45);
    const bars = [
      pmBar(et(7, 0), 148.0, 149.0, 147.5, 148.5, 120), // first real AM bar
      pmBar(et(7, 3), 148.5, 150.2, 148.2, 150.0, 80),
      pmBar(et(7, 5), 150.0, 151.4, 149.8, 151.0, 60),
    ];
    const candle = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', bars);
    expect(candle).not.toBeNull();
    expect(candle).toMatchObject({
      symbol: 'AAPL',
      timeframe: 'D',
      open: 148.0, // first available real premarket open
      high: 151.4, // current premarket high
      low: 147.5, // current premarket low
      close: 151.0, // latest premarket close
      volume: 260, // rolled up from real bars
      source: 'Webull',
      intradayDerived: true,
    });
    expect(candle!.timestamp).toBe(MIDNIGHT); // canonical daily slot for today
    expect(etDayKey(candle!.timestamp)).toBe('2026-09-21');
  });

  it('excludes overnight (pre-04:00) bars and new bars only count up to now', () => {
    const now = et(8, 45);
    const bars = [
      pmBar(et(3, 0), 100, 101, 99, 100), // overnight — NOT premarket, excluded
      pmBar(et(7, 0), 148.0, 149.0, 147.5, 148.5),
      pmBar(et(9, 0), 150.0, 151.4, 149.8, 151.0), // after now — future, excluded
    ];
    const candle = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', bars);
    expect(candle).toMatchObject({ open: 148.0, high: 149.0, low: 147.5, close: 148.5, volume: 100 });
  });

  it('returns null for the 09:30 boundary onward — the normal Daily candle takes over', () => {
    const bars = [pmBar(et(7, 0), 148, 149, 147.5, 148.5)];
    expect(deriveCurrentDayDisplayCandle(et(9, 29), sessionAt(et(9, 29)), 'AAPL', bars)).not.toBeNull();
    expect(deriveCurrentDayDisplayCandle(et(9, 30), sessionAt(et(9, 30)), 'AAPL', bars)).toBeNull();
    expect(deriveCurrentDayDisplayCandle(et(9, 31), sessionAt(et(9, 31)), 'AAPL', bars)).toBeNull();
    expect(deriveCurrentDayDisplayCandle(et(14, 0), sessionAt(et(14, 0)), 'AAPL', bars)).toBeNull();
  });

  it('returns null for missing premarket data (never fabricates)', () => {
    const now = et(8, 45);
    const session = sessionAt(now);
    expect(deriveCurrentDayDisplayCandle(now, session, 'AAPL', [])).toBeNull();
    // Only OTHER-day bars (tomorrow) present:
    const tomorrow = { year: 2026, month: 9, day: 22 };
    expect(
      deriveCurrentDayDisplayCandle(now, session, 'AAPL', [
        pmBar(etWallToMs(tomorrow.year, tomorrow.month, tomorrow.day, 7, 0, session.timeZone), 10, 11, 9, 10),
      ])
    ).toBeNull();
    // Only pre-04:00 (overnight) bars present — not part of the premarket session:
    expect(deriveCurrentDayDisplayCandle(now, session, 'AAPL', [pmBar(et(3, 30), 10, 11, 9, 10)])).toBeNull();
    // Only future-timestamped bars present:
    expect(deriveCurrentDayDisplayCandle(now, session, 'AAPL', [pmBar(et(8, 50), 10, 11, 9, 10)])).toBeNull();
  });

  it('returns null on weekends, NYSE holidays, and overnight (closed sessions)', () => {
    const bars = [pmBar(et(7, 0), 148, 149, 147.5, 148.5)];
    const saturday = { year: 2026, month: 9, day: 26 };
    const laborDay = { year: 2026, month: 9, day: 7 };
    const sat = etWallToMs(saturday.year, saturday.month, saturday.day, 8, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone);
    const holiday = etWallToMs(laborDay.year, laborDay.month, laborDay.day, 8, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone);
    expect(sessionAt(sat).phase).toBe('CLOSED');
    expect(sessionAt(holiday).phase).toBe('CLOSED');
    expect(sessionAt(et(3, 0)).phase).toBe('CLOSED');
    expect(deriveCurrentDayDisplayCandle(sat, sessionAt(sat), 'AAPL', bars)).toBeNull();
    expect(deriveCurrentDayDisplayCandle(holiday, sessionAt(holiday), 'AAPL', bars)).toBeNull();
    expect(deriveCurrentDayDisplayCandle(et(3, 0), sessionAt(et(3, 0)), 'AAPL', bars)).toBeNull();
  });

  it('returns null after hours and never creates a separate after-hours candle', () => {
    const now = et(18, 30);
    const session = sessionAt(now);
    expect(session.phase).toBe('AFTER_HOURS');
    const bars = [pmBar(et(7, 0), 148, 149, 147.5, 148.5)];
    expect(deriveCurrentDayDisplayCandle(now, session, 'AAPL', bars)).toBeNull();
  });
});

describe('applyCurrentDayDisplayCandle — series composition', () => {
  const prev = dayBar(etWallToMs(2026, 9, 18, 0, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone), 200); // Fri
  const oldA = dayBar(etWallToMs(2026, 9, 17, 0, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone), 195); // Thu

  it('replaces today\'s provider bar with the derived candle — exactly one bar per date', () => {
    const now = et(8, 45);
    const history = [oldA, prev, dayBar(et(9, 30), 210)]; // provider today bar at 09:30 ET
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [
      pmBar(et(7, 0), 208, 209, 207.5, 208.5),
    ]);
    const series = applyCurrentDayDisplayCandle(history, derived, sessionAt(now));
    const todayBars = series.filter((b) => etDayKey(b.timestamp) === '2026-09-21');
    expect(todayBars).toHaveLength(1); // NO duplicate current date
    expect(todayBars[0].intradayDerived).toBe(true);
    expect(todayBars[0].open).toBe(208);
    // Historical bars preserved by reference (never rebuilt / re-derived):
    expect(series).toContain(oldA);
    expect(series).toContain(prev);
    expect(series).toHaveLength(3);
  });

  it('keeps historical Daily bars untouched and in order', () => {
    const now = et(8, 45);
    const history = [oldA, prev];
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)]);
    const series = applyCurrentDayDisplayCandle(history, derived, sessionAt(now));
    expect(series[0]).toBe(oldA); // reference identity — historical truth untouched
    expect(series[1]).toBe(prev);
    expect(series[2].intradayDerived).toBe(true);
    expect(series.map((b) => b.timestamp)).toEqual([...series.map((b) => b.timestamp)].sort((a, b) => a - b));
  });

  it('passes the series through unchanged when there is no derived candle', () => {
    const now = et(9, 31); // regular session
    const history = [oldA, prev, dayBar(et(9, 30), 210)];
    const series = applyCurrentDayDisplayCandle(history, null, sessionAt(now));
    expect(series).toEqual(history); // normal current-day Daily candle preserved
    expect(series.some((b) => b.intradayDerived)).toBe(false);
  });

  it('collapses multiple same-date provider bars into one current-day slot', () => {
    const now = et(8, 45);
    // A completed prior day gives the chart real history; two provider bars for TODAY must
    // still collapse to the single derived slot.
    const history = [prev, dayBar(MIDNIGHT, 205), dayBar(et(9, 30), 210)];
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)]);
    const series = applyCurrentDayDisplayCandle(history, derived, sessionAt(now));
    const todayBars = series.filter((b) => etDayKey(b.timestamp) === '2026-09-21');
    expect(todayBars).toHaveLength(1);
    expect(todayBars[0].intradayDerived).toBe(true);
    expect(series).toContain(prev);
  });

  it('NEVER renders a lone derived candle as a daily chart (empty history)', () => {
    const now = et(8, 45);
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)]);
    expect(applyCurrentDayDisplayCandle([], derived, sessionAt(now))).toEqual([]);
  });

  it('NEVER renders a lone derived candle when the provider returned only today', () => {
    const now = et(8, 45);
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)]);
    const series = applyCurrentDayDisplayCandle([dayBar(et(9, 30), 210)], derived, sessionAt(now));
    expect(series).toEqual([]);
  });

  it('keeps completed history and appends the provisional candle', () => {
    const now = et(8, 45);
    const history = [oldA, prev];
    const derived = deriveCurrentDayDisplayCandle(now, sessionAt(now), 'AAPL', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)]);
    const series = applyCurrentDayDisplayCandle(history, derived, sessionAt(now));
    expect(series).toContain(oldA);
    expect(series).toContain(prev);
    expect(series.some((b) => b.intradayDerived)).toBe(true);
    expect(series).toHaveLength(3);
  });
});

describe('manager wiring — truthful daily states (no fake one-candle chart)', () => {
  /** A provider that serves DAILY bars but throws on request (provider failure). */
  class FailingDailyFake extends FakeProvider {
    async getHistoricalBars(_symbol: string, timeframe: Timeframe, _limit?: number): Promise<CandleBar[]> {
      if (timeframe === 'D') throw new Error('daily channel down');
      return super.getHistoricalBars(_symbol, timeframe, _limit);
    }
  }

  it('premarket with NO daily history yields an empty series, not one derived candle', async () => {
    const registry = new MarketDataProviderRegistry();
    // 1m premarket bars exist; daily returns empty.
    const fake = new FakeProvider('Feed', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)], null);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    expect(manager.getDailyChartSeries('AAPL', et(8, 45))).toEqual([]);
  });

  it('a failing daily channel yields an empty series, not a fabricated candle', async () => {
    const registry = new MarketDataProviderRegistry();
    const fake = new FailingDailyFake('Feed', [pmBar(et(7, 0), 208, 209, 207.5, 208.5)], null);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    expect(manager.getDailyBars('AAPL')).toEqual([]);
    expect(manager.getDailyChartSeries('AAPL', et(8, 45))).toEqual([]);
  });

  it('after hours (postmarket) serves the provider history unchanged', async () => {
    const registry = new MarketDataProviderRegistry();
    const daily = [0, 1, 2].map((i) => dayBar(etWallToMs(2026, 9, 16 + i, 0, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone), 100 + i, 'DailyFeed'));
    class DailyOnlyFake extends FakeProvider {
      async getHistoricalBars(_s: string, tf: Timeframe, _l?: number) {
        return tf === 'D' ? [...daily] : [];
      }
    }
    registry.register(new DailyOnlyFake('DailyFeed', [], null));
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    const afterHours = manager.getDailyChartSeries('AAPL', et(18, 30));
    expect(afterHours.some((b) => b.intradayDerived)).toBe(false);
    expect(afterHours.length).toBeGreaterThanOrEqual(3);
  });
});

describe('manager wiring — display-only, strategy truth intact', () => {
  async function seededManager() {
    const registry = new MarketDataProviderRegistry();
    const prev = dayBar(etWallToMs(2026, 9, 18, 0, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone), 200);
    const today = dayBar(et(9, 30), 210); // provider's normal current-day Daily bar
    const fake = new FakeProvider('FakeFeed', [
      pmBar(et(7, 0), 208, 209, 207.5, 208.5, 120),
      pmBar(et(7, 30), 208.5, 210, 208.2, 209.8, 90),
    ], { dailyBar: today, prevDailyBar: prev });
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');
    return { manager, prev, today };
  }

  it('serves the derived premarket candle to the DAILY chart only', async () => {
    const { manager, prev, today } = await seededManager();
    const now = et(8, 45);
    const chart = manager.getDailyChartSeries('AAPL', now);
    expect(chart.some((b) => b.intradayDerived)).toBe(true);
    const todayBars = chart.filter((b) => etDayKey(b.timestamp) === '2026-09-21');
    expect(todayBars).toHaveLength(1); // one current-day slot, no duplicate
    expect(todayBars[0]).toMatchObject({ open: 208, high: 210, low: 207.5, close: 209.8, volume: 210 });
    expect(chart).toContain(prev); // historical bar preserved by reference

    // Strategy/indicator truth (getDailyBars) never sees the derived candle:
    const truth = manager.getDailyBars('AAPL');
    expect(truth).toHaveLength(2);
    expect(truth).toContain(prev);
    expect(truth).toContain(today); // provider's current-day Daily bar intact
    expect(truth.some((b) => b.intradayDerived)).toBe(false);
  });

  it('transitions at 09:30 — regular session serves the provider\'s normal daily bars', async () => {
    const { manager, today } = await seededManager();
    const chart = manager.getDailyChartSeries('AAPL', et(9, 31));
    expect(chart.some((b) => b.intradayDerived)).toBe(false);
    expect(chart).toContain(today); // normal current-day Daily candle back
  });
});

/**
 * REGRESSION — the DAILY series must be fetched INDEPENDENTLY of the 1-minute winner.
 *
 * Root cause of the reported "daily chart shows one giant candle": the daily fetch was
 * gated on `effectiveSupplier` (the 1m history winner). When the intraday seed fails but
 * live 1m bars still flow, `effectiveSupplier` is null, `dailySeedNeedsFetch(null)` is
 * false, and the daily history is NEVER requested. During premarket the daily pane then
 * renders only the derived candle. Daily is a distinct capability with its own feed gate,
 * so it is now resolved on its own.
 */
describe('manager wiring — daily history is fetched independently of the 1m winner', () => {
  /** Serves DAILY bars but NO 1m history (so no 1m winner is ever adopted). */
  class DailyOnlyFake extends FakeProvider {
    private readonly daily: CandleBar[];
    constructor(name: string, daily: CandleBar[]) {
      super(name, [], null);
      this.daily = daily;
    }
    async getHistoricalBars(_symbol: string, timeframe: Timeframe, _limit?: number): Promise<CandleBar[]> {
      if (timeframe === 'D') return [...this.daily];
      return super.getHistoricalBars(_symbol, timeframe, _limit);
    }
  }

  it('still fetches multi-bar daily history with no intraday winner', async () => {
    const registry = new MarketDataProviderRegistry();
    const daily = [0, 1, 2, 3, 4].map((i) =>
      dayBar(etWallToMs(2026, 9, 15 + i, 0, 0, DEFAULT_CURRENT_DAY_SESSION_OPTIONS.timeZone), 100 + i, 'DailyFeed')
    );
    const fake = new DailyOnlyFake('DailyFeed', daily);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');

    // The daily history was requested and stored despite there being no 1m winner.
    expect(manager.getDailyBars('AAPL').length).toBeGreaterThanOrEqual(5);

    // And the DAILY chart is not a lone candle in premarket.
    const chart = manager.getDailyChartSeries('AAPL', et(8, 45));
    expect(chart.length).toBeGreaterThanOrEqual(5);
  });
});