import { describe, expect, it } from 'vitest';
import type { CandleBar } from '../../types/marketData';
import { calculateAtr, calculateSessionIndicators, calculateVwap, calculateVwapHistory } from '../calculations';
import { etDayKey, etWallToMs, sessionFor } from '../session';
import { DEFAULT_INDICATOR_SETTINGS, mergeIndicatorSettings } from '../settings';

const ts = (day: number, hour: number, minute: number, month = 9, year = 2026) =>
  etWallToMs(year, month, day, hour, minute, 'America/New_York');

function bar(symbol: string, timestamp: number, values: Partial<CandleBar> = {}): CandleBar {
  return {
    symbol,
    timeframe: '1m',
    timestamp,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 100,
    ...values,
  };
}

describe('indicator calculations', () => {
  it('calculates volume-weighted values and emits cumulative points', () => {
    const result = calculateVwap([
      bar('AAA', 1, { high: 12, low: 10, close: 11, volume: 100 }),
      bar('AAA', 2, { high: 22, low: 20, close: 21, volume: 300 }),
    ])!;
    expect(result.value).toBeCloseTo((11 * 100 + 21 * 300) / 400);
    expect(result.points).toHaveLength(2);
    expect(result.points[0].value).toBeCloseTo(11);
  });

  it('calculates simple and Wilder ATR and reports insufficient history honestly', () => {
    const bars = [
      bar('AAA', 1, { high: 11, low: 9, close: 10 }),
      bar('AAA', 2, { high: 13, low: 10, close: 12 }), // TR 3
      bar('AAA', 3, { high: 14, low: 11, close: 12 }), // TR 3
      bar('AAA', 4, { high: 18, low: 12, close: 17 }), // TR 6
      bar('AAA', 5, { high: 18, low: 16, close: 17 }), // TR 2
    ];
    expect(calculateAtr(bars.slice(0, 2), 2, 'simple', '1m')).toBeNull();
    expect(calculateAtr(bars, 2, 'simple', '1m')?.value).toBeCloseTo(4);
    expect(calculateAtr(bars, 2, 'wilder', '1m')?.value).toBeCloseTo(3.25);
  });

  it('honors session boundaries, isolates current-day indicators, and computes RVOL', () => {
    const settings = mergeIndicatorSettings(DEFAULT_INDICATOR_SETTINGS, {
      atr: { period: 1 },
      vwap: { sessionWindow: 'regular' },
    });
    const now = ts(25, 10, 0);
    const session = sessionFor(now, settings.session);
    const today = [
      bar('AAA', ts(25, 8, 0), { high: 110, low: 90, close: 100, volume: 50 }),
      bar('AAA', ts(25, 9, 30), { high: 105, low: 98, close: 102, volume: 100 }),
      bar('AAA', ts(25, 9, 31), { high: 104, low: 99, close: 103, volume: 300 }),
      bar('AAA', ts(25, 16, 0), { high: 120, low: 80, close: 100, volume: 70 }),
    ];
    const prior = bar('AAA', ts(24, 15, 0), { high: 200, low: 1, volume: 1000, timeframe: 'D' });
    const daily = [
      prior,
      bar('AAA', ts(23, 16, 0), { timeframe: 'D', volume: 1000 }),
      bar('AAA', ts(25, 16, 0), { timeframe: 'D', volume: 5000 }), // today's partial daily bar excluded
    ];
    const values = calculateSessionIndicators(today, today, daily, session, settings, etDayKey);

    expect(values.sessionVolume).toBe(400);
    expect(values.hod?.price).toBe(105);
    expect(values.lod?.price).toBe(98);
    expect(values.premarketHigh?.price).toBe(110);
    expect(values.premarketLow?.price).toBe(90);
    expect(values.vwap?.value).toBeCloseTo((101.6666666667 * 100 + 102 * 300) / 400);
    expect(values.rvol?.averageDailyVolume).toBe(1000);
    expect(values.rvol?.value).toBeCloseTo(0.4);
  });

  it('allows configurable extended-session HOD/LOD and VWAP windows', () => {
    const settings = mergeIndicatorSettings(DEFAULT_INDICATOR_SETTINGS, {
      vwap: { sessionWindow: 'extended' },
      hodLod: { includeExtended: true },
    });
    const now = ts(25, 10, 0);
    const pm = bar('AAA', ts(25, 8, 0), { high: 110, low: 90, close: 100, volume: 50 });
    const regular = bar('AAA', ts(25, 9, 30), { high: 105, low: 98, close: 102, volume: 100 });
    const values = calculateSessionIndicators([pm, regular], [pm, regular], [], sessionFor(now, settings.session), settings, etDayKey);
    expect(values.hod?.price).toBe(110);
    expect(values.lod?.price).toBe(90);
    expect(values.vwap?.volume).toBe(150);
  });

  it('resets default VWAP at 04:00 ET and excludes every previous-session bar', () => {
    const settings = DEFAULT_INDICATOR_SETTINGS;
    const now = ts(25, 17, 0);
    const bars = [
      bar('AAA', ts(24, 19, 59), { high: 500, low: 400, close: 450, volume: 9000 }),
      bar('AAA', ts(25, 3, 59), { high: 300, low: 200, close: 250, volume: 5000 }),
      bar('AAA', ts(25, 4, 0), { high: 102, low: 100, close: 101, volume: 100 }),
      bar('AAA', ts(25, 9, 30), { high: 104, low: 102, close: 103, volume: 200 }),
      bar('AAA', ts(25, 16, 0), { high: 106, low: 104, close: 105, volume: 300 }),
    ];
    const values = calculateSessionIndicators(bars, bars, [], sessionFor(now, settings.session), settings, etDayKey);
    expect(values.vwap?.points.map((point) => point.barTs)).toEqual([
      ts(25, 4, 0), ts(25, 9, 30), ts(25, 16, 0),
    ]);
    expect(values.vwap?.volume).toBe(600);
    expect(values.vwap?.value).toBeCloseTo((101 * 100 + 103 * 200 + 105 * 300) / 600);
  });

  it('recomputes the selected previous day VWAP from that day’s own 04:00 ET bars', () => {
    const bars = [
      bar('AAA', ts(24, 3, 59), { high: 500, low: 400, close: 450, volume: 9000 }),
      bar('AAA', ts(24, 4, 0), { high: 102, low: 100, close: 101, volume: 100 }),
      bar('AAA', ts(24, 9, 30), { high: 104, low: 102, close: 103, volume: 200 }),
      bar('AAA', ts(24, 16, 0), { high: 106, low: 104, close: 105, volume: 300 }),
      bar('AAA', ts(25, 4, 0), { high: 202, low: 200, close: 201, volume: 100 }),
      bar('AAA', ts(25, 9, 30), { high: 204, low: 202, close: 203, volume: 100 }),
    ];
    const history = calculateVwapHistory(bars, 'America/New_York', DEFAULT_INDICATOR_SETTINGS.session.holidays);
    expect(history.map((day) => day.tradingDayKey)).toEqual(['2026-09-24', '2026-09-25']);
    expect(history[0].points[0]).toMatchObject({ barTs: ts(24, 4, 0), value: 101 });
    expect(history[0].value).toBeCloseTo((101 * 100 + 103 * 200 + 105 * 300) / 600);
    expect(history[1].points[0]).toMatchObject({ barTs: ts(25, 4, 0), value: 201 });
  });

  it('returns null rather than inventing VWAP without positive volume', () => {
    expect(calculateVwap([bar('AAA', 1, { volume: 0 })])).toBeNull();
  });
});
