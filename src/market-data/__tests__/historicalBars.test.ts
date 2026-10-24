import { describe, expect, it } from 'vitest';
import type { CandleBar } from '../../types/marketData';
import {
  evaluateHistoricalBarCoverage,
  HISTORICAL_1M_MAX_BARS,
  mergeBoundedMinuteBars,
  latestCompleteEtDateRange,
  summarizeExtendedHistory,
  historical1mFastRequestWindow,
  historical1mRequestWindow,
} from '../historicalBars';
import { etWallToMs } from '../../indicators/session';

const sessionBar = (day: number, hour: number, minute: number, source = 'Moomoo/OpenD'): CandleBar => ({
  symbol: 'TEST',
  timeframe: '1m',
  timestamp: etWallToMs(2026, 9, day, hour, minute, 'America/New_York'),
  open: 10,
  high: 11,
  low: 9,
  close: 10.5,
  volume: 100,
  source,
});

function tenOrElevenSessions(days: number): CandleBar[] {
  const result: CandleBar[] = [];
  // Sep 8–22, 2026 contains eleven weekdays and excludes the Sep 7 NYSE holiday.
  const dates = [8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22].slice(0, days);
  for (const day of dates) {
    for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
      result.push(sessionBar(day, Math.floor(minute / 60), minute % 60));
    }
  }
  return result;
}

describe('bounded extended-hours 1m history', () => {
  it('retains approximately ten full trading days in a fixed-size buffer', () => {
    const source = tenOrElevenSessions(11);
    const retained = mergeBoundedMinuteBars(source, [], HISTORICAL_1M_MAX_BARS);
    expect(retained).toHaveLength(9_600); // 10 trading days × 16 extended-hours minutes per hour
    const coverage = evaluateHistoricalBarCoverage(retained, 'Moomoo/OpenD');
    expect(coverage.regularDays).toBe(10);
    expect(coverage.premarketDays).toBe(10);
    expect(coverage.afterHoursDays).toBe(10);
    expect(coverage.tradingDayKeys).toHaveLength(10);
    expect(coverage.complete).toBe(true);
    expect(retained[0].timestamp).toBeLessThan(retained[retained.length - 1].timestamp);
    const summary = summarizeExtendedHistory(retained, etWallToMs(2026, 9, 27, 12, 0, 'America/New_York'));
    expect(summary.totalBars).toBe(9_600);
    expect(summary.tradingDates).toBe(10);
    expect(summary.latestCompleteDate).toBe('2026-09-22');
    expect(summary.latestCompleteDatePremarketBars).toBe(330);
    expect(summary.latestCompleteDateRegularBars).toBe(390);
    expect(summary.latestCompleteDateAfterHoursBars).toBe(240);
    expect(summary.latestCompleteDateFirstTimestamp).toBe(sessionBar(22, 4, 0).timestamp);
    expect(summary.latestCompleteDateLastTimestamp).toBe(sessionBar(22, 19, 59).timestamp);
    const fit = latestCompleteEtDateRange(retained, etWallToMs(2026, 9, 27, 12, 0, 'America/New_York'));
    expect(fit).toEqual({ date: '2026-09-22', start: 8_640, count: 960 });
    expect(retained.slice(fit!.start, fit!.start + fit!.count)[0].timestamp).toBe(sessionBar(22, 4, 0).timestamp);
    const fitBars = retained.slice(fit!.start, fit!.start + fit!.count);
    expect(fitBars[fitBars.length - 1]?.timestamp).toBe(sessionBar(22, 19, 59).timestamp);
  });

  it('preserves actual premarket and after-hours candles and excludes weekends', () => {
    const source = [
      sessionBar(8, 3, 59),
      sessionBar(8, 4, 0),
      sessionBar(8, 9, 29),
      sessionBar(8, 9, 30),
      sessionBar(8, 15, 59),
      sessionBar(8, 16, 0),
      sessionBar(8, 19, 59),
      sessionBar(12, 8, 0), // Saturday: never counts as a trading day
      sessionBar(8, 20, 0),
    ];
    const coverage = evaluateHistoricalBarCoverage(source, 'Moomoo/OpenD');
    expect(coverage.tradingDayKeys).toEqual(['2026-09-08']);
    expect(coverage.premarketBars).toBe(2);
    expect(coverage.regularBars).toBe(2);
    expect(coverage.afterHoursBars).toBe(2);
  });

  it('keeps chronological order, de-duplicates seed/live overlap, and appends live bars', () => {
    const history = [sessionBar(8, 9, 31), sessionBar(8, 9, 30)];
    const replacement = { ...sessionBar(8, 9, 31), close: 12, source: 'Moomoo/OpenD' };
    const later = sessionBar(8, 9, 32);
    const result = mergeBoundedMinuteBars(history, [replacement, later], 10, 'Moomoo/OpenD');
    expect(result.map((bar) => bar.timestamp)).toEqual([history[1].timestamp, history[0].timestamp, later.timestamp].sort((a, b) => a - b));
    expect(result.find((bar) => bar.timestamp === replacement.timestamp)?.close).toBe(12);
  });

  it('does not mix a live bar from another known provider into the seeded series', () => {
    const result = mergeBoundedMinuteBars(
      [sessionBar(8, 9, 30, 'Alpaca')],
      [sessionBar(8, 9, 31, 'Moomoo/OpenD')],
      10,
      'Alpaca'
    );
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('Alpaca');
  });
});

describe('FIT range (latest complete ET session) for both 1m and the derived 10m series', () => {
  /** 10m bar of one full ET session split: 04:00→PRE, 09:30→RTH, 16:00→AH, last 19:50. */
  const tenMinuteBar = (day: number, i: number): CandleBar => {
    const minute = 4 * 60 + i * 10; // 10-minute bucket start, 04:00–19:50 ET
    return {
      symbol: 'SPY',
      timeframe: '10m',
      timestamp: etWallToMs(2026, 9, day, Math.floor(minute / 60), minute % 60, 'America/New_York'),
      open: 100, high: 101, low: 99, close: 100.5, volume: 1000, source: 'Moomoo/OpenD',
    };
  };

  it('selects one complete ET session from a 10m multi-day series (not every day at once)', () => {
    const days = [17, 18, 21]; // Thu/Fri/Mon, Monday in progress (today = Mon)
    const bars = days.flatMap((day) =>
      Array.from({ length: 96 }, (_, i) => tenMinuteBar(day, i))
    );
    const fit = latestCompleteEtDateRange(bars, etWallToMs(2026, 9, 21, 12, 0, 'America/New_York'));
    expect(fit).toEqual({ date: '2026-09-21', start: 192, count: 96 });
    const fitBars = bars.slice(fit!.start, fit!.start + fit!.count);
    expect(fitBars[0]?.timestamp).toBe(etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'));
    expect(fitBars[fitBars.length - 1]?.timestamp).toBe(etWallToMs(2026, 9, 21, 19, 50, 'America/New_York'));
    expect(fitBars.every((bar) => bar.timeframe === '10m')).toBe(true);
  });

  it('still selects a complete session from a plain 1m multi-day series', () => {
    const oneMinuteBar = (day: number, minute: number): CandleBar => ({
      ...sessionBar(day, Math.floor(minute / 60), minute % 60),
      timeframe: '1m',
    });
    const bars = [17, 18, 21].flatMap((day) =>
      Array.from({ length: 960 }, (_, i) => oneMinuteBar(day, 4 * 60 + i))
    );
    const fit = latestCompleteEtDateRange(bars, etWallToMs(2026, 9, 21, 12, 0, 'America/New_York'));
    expect(fit).toEqual({ date: '2026-09-21', start: 1920, count: 960 });
  });

  describe('pre-market request window opens at the 04:00 ET session open', () => {
    const ET = 'America/New_York';
    /** Eastern wall-clock hour/minute of an ISO instant, for readable assertions. */
    const etParts = (iso: string): { hour: number; minute: number } => {
      const probe = new Date(iso).toLocaleString('en-US', { timeZone: ET, hour12: false });
      const [, time] = probe.split(' ');
      const [hour, minute] = time.split(':').map(Number);
      return { hour, minute };
    };

    // REGRESSION GUARD for the measured extended-hours defect. The live run sent Moomoo a
    // window cursor of `2026-09-25 06:27 ET` and got back a session starting 06:28 ET with
    // complete(PRE/RTH/ATH)=182/390/228 -- the 04:00-06:27 pre-market was NEVER REQUESTED,
    // because the lookback is a wall-clock subtraction and lands at the current time of day.
    const liveCapturedNow = etWallToMs(2026, 9, 28, 6, 41, ET);

    it('floors the fast window to 04:00 ET so pre-market is actually requested', () => {
      const w = historical1mFastRequestWindow(liveCapturedNow);
      expect(etParts(w.startIso)).toEqual({ hour: 4, minute: 0 });
    });

    it('floors the 21-day deep window to 04:00 ET', () => {
      const w = historical1mRequestWindow(liveCapturedNow);
      expect(etParts(w.startIso)).toEqual({ hour: 4, minute: 0 });
    });

    it('never NARROWS the requested window (flooring can only add pre-market)', () => {
      for (const now of [liveCapturedNow, etWallToMs(2026, 7, 15, 13, 7, ET), etWallToMs(2026, 1, 5, 9, 3, ET)]) {
        expect(new Date(historical1mRequestWindow(now).startIso).getTime())
          .toBeLessThanOrEqual(now - 21 * 24 * 60 * 60 * 1000);
      }
    });

    it('starts on the ET calendar date the lookback lands on, not a day off', () => {
      // A late-evening ET lookback can cross midnight in UTC; the floor must stay on the
      // correct ET date so exactly the intended number of sessions is requested.
      const w = historical1mFastRequestWindow(etWallToMs(2026, 9, 28, 23, 30, ET));
      expect(new Date(w.startIso).toLocaleDateString('en-CA', { timeZone: ET })).toBe('2026-09-25');
      expect(etParts(w.startIso)).toEqual({ hour: 4, minute: 0 });
    });

    it('stays correct across the US DST boundary (EDT in July, EST in January)', () => {
      for (const [month, day] of [[7, 15], [1, 15]] as const) {
        const w = historical1mRequestWindow(etWallToMs(2026, month, day, 10, 0, ET));
        expect(etParts(w.startIso)).toEqual({ hour: 4, minute: 0 });
      }
    });

    it('keeps the 10k bar ceiling, so a floored window still fits the newest-10 retention', () => {
      // Ten sessions x 960 one-minute slots is 9,600; the ceiling must leave headroom for
      // the extra pre-market hours the floor can now request.
      expect(historical1mRequestWindow(liveCapturedNow).limit).toBe(HISTORICAL_1M_MAX_BARS);
      expect(10 * 960).toBeLessThan(HISTORICAL_1M_MAX_BARS);
    });
  });
});
