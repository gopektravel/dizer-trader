/**
 * Paper Party — premarket availability reporting tests
 *
 * The critical property is NEGATIVE: the helper must never invent a pre-market bar.
 * A feed that supplies none must report zero, and the badge must say so.
 */

import { describe, expect, it } from 'vitest';
import { ET_TIME_ZONE, etWallToMs } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { isPremarketInstant, isRegularInstant, premarketBadgeText, reportPremarket } from '../premarket';

/** Build an ET instant from a wall-clock time, in the app's own ET time zone. */
function et(hour: number, minute: number, day = 26, month = 9, year = 2026): number {
  return etWallToMs(year, month, day, hour, minute, ET_TIME_ZONE);
}

function bar(timestamp: number, close = 100): CandleBar {
  return {
    symbol: 'TEST',
    timeframe: '1m',
    timestamp,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000,
    source: 'test',
  };
}

describe('isPremarketInstant', () => {
  it('accepts the 04:00-09:29 ET window and rejects the boundaries around it', () => {
    expect(isPremarketInstant(et(4, 0))).toBe(true);
    expect(isPremarketInstant(et(7, 15))).toBe(true);
    expect(isPremarketInstant(et(9, 29))).toBe(true);
    expect(isPremarketInstant(et(3, 59))).toBe(false);
    expect(isPremarketInstant(et(9, 30))).toBe(false);
    expect(isPremarketInstant(et(12, 0))).toBe(false);
    expect(isPremarketInstant(et(19, 0))).toBe(false);
  });
});

describe('isRegularInstant', () => {
  it('spans 09:30-16:00 ET only', () => {
    expect(isRegularInstant(et(9, 30))).toBe(true);
    expect(isRegularInstant(et(15, 59))).toBe(true);
    expect(isRegularInstant(et(9, 29))).toBe(false);
    expect(isRegularInstant(et(16, 0))).toBe(false);
  });
});

describe('reportPremarket', () => {
  it('reports nothing for an empty series rather than guessing', () => {
    const report = reportPremarket([]);
    expect(report.etDayKey).toBe('');
    expect(report.barCount).toBe(0);
    expect(report.firstIndex).toBeNull();
    expect(report.regularOpenIndex).toBeNull();
    expect(premarketBadgeText(report)).toBe('NO DATA');
  });

  it('counts the real premarket bars of the newest ET day', () => {
    const bars = [et(4, 1), et(4, 2), et(4, 3), et(9, 30), et(10, 0)].map((ts) => bar(ts));
    const report = reportPremarket(bars);
    expect(report.etDayKey).toBe('2026-09-26');
    expect(report.barCount).toBe(3);
    expect(report.firstIndex).toBe(0);
    expect(report.regularOpenIndex).toBe(3);
    expect(premarketBadgeText(report)).toBe('PRE 3');
  });

  it('reports ZERO for a feed that supplies no premarket bars, and says NO PRE DATA', () => {
    // Regular session only: nothing may be synthesized to fill the gap.
    const bars = [et(9, 30), et(9, 31), et(10, 0)].map((ts) => bar(ts));
    const report = reportPremarket(bars);
    expect(report.barCount).toBe(0);
    expect(report.firstIndex).toBeNull();
    expect(report.regularOpenIndex).toBe(0);
    expect(premarketBadgeText(report)).toBe('NO PRE DATA');
  });

  it('reports ZERO when only after-hours bars exist (the market is closed to regular)', () => {
    const bars = [et(16, 0), et(17, 30), et(19, 59)].map((ts) => bar(ts));
    const report = reportPremarket(bars);
    expect(report.barCount).toBe(0);
    expect(premarketBadgeText(report)).toBe('NO PRE DATA');
  });

  it('ignores premarket bars from an OLDER day instead of inflating the badge', () => {
    // Yesterday (Sep 25) had a full pre-market; today (Sep 26) has none.
    const bars = [
      ...[et(4, 5, 25), et(4, 6, 25), et(4, 7, 25)].map((ts) => bar(ts)), // Sep 25 pre-market
      ...[et(9, 35, 25), et(15, 0, 25)].map((ts) => bar(ts)), // Sep 25 regular
      ...[et(9, 30, 26), et(9, 31, 26)].map((ts) => bar(ts)), // Sep 26 regular only
    ];
    const report = reportPremarket(bars);
    expect(report.etDayKey).toBe('2026-09-26');
    expect(report.barCount).toBe(0);
    expect(premarketBadgeText(report)).toBe('NO PRE DATA');
  });

  it('picks the newest ET day by calendar date, not by array position', () => {
    // Deliberately out of order: the newest day is NOT last in the array.
    const bars = [
      ...[et(4, 10, 26), et(4, 11, 26), et(9, 30, 26)].map((ts) => bar(ts)), // Sep 26
      ...[et(4, 0, 25), et(9, 30, 25)].map((ts) => bar(ts)), // Sep 25
    ];
    const report = reportPremarket(bars);
    expect(report.etDayKey).toBe('2026-09-26');
    expect(report.barCount).toBe(2);
  });

  it('handles a partial premarket in progress (only what exists so far)', () => {
    // 04:00-04:02 ET on Sep 26 — the pre-market just opened, three bars exist.
    const bars = [et(4, 0), et(4, 1), et(4, 2)].map((ts) => bar(ts));
    const report = reportPremarket(bars);
    expect(report.barCount).toBe(3);
    expect(report.regularOpenIndex).toBeNull();
    expect(premarketBadgeText(report)).toBe('PRE 3');
  });

  it('treats daily-style aggregation as having no intraday premarket segment', () => {
    // One bar per day, one timestamp each. A daily candle cannot be split into
    // sessions, so the honest answer is zero — not a fabricated count.
    const bars = [et(16, 0, 25), et(16, 0, 26)].map((ts) => bar(ts));
    const report = reportPremarket(bars);
    expect(report.barCount).toBe(0);
    expect(premarketBadgeText(report)).toBe('NO PRE DATA');
  });
});
