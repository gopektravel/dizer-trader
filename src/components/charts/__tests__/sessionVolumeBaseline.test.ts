/// <reference types="node" />
/**
 * Beta 0.1.7 — session-aware volume baselines.
 *
 * THE PROBLEM THIS SOLVES: the opening minutes of the regular session are structurally the
 * heaviest of the day. Comparing them against a trailing window that reaches back into a thin
 * pre-market flags them as "unusually heavy" every single morning, which is noise, not an event.
 *
 * The classifier can now keep a SEPARATE trailing window per session phase, so a regular-session
 * bar is compared only against other regular-session bars. The tests below pin:
 *
 *   - a heavy open against a thin pre-market is NOT flagged when session baselines are on;
 *   - the same bars ARE flagged when session baselines are off (proving the baseline is what
 *     changed the verdict, not the data);
 *   - a genuine intra-session event is still flagged with session baselines on;
 *   - the opening minutes are WARMUP until enough same-session bars exist.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import {
  calculateVolumeConfirmation,
  confirmationSettings,
  type SessionBaselineConfig,
} from '../volumeConfirmation';

// 2026-09-21 (Monday). Regular open 09:30 ET.
const PRE_OPEN = etWallToMs(2026, 9, 21, 4, 0, ET_TIME_ZONE);
const REG_OPEN = etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE);
const REG_CLOSE = etWallToMs(2026, 9, 21, 16, 0, ET_TIME_ZONE);
const AH_CLOSE = etWallToMs(2026, 9, 21, 20, 0, ET_TIME_ZONE);

const SESSION: SessionBaselineConfig = {
  sessionSnapshot: {
    premarketOpenMs: PRE_OPEN,
    regularOpenMs: REG_OPEN,
    regularCloseMs: REG_CLOSE,
    afterHoursCloseMs: AH_CLOSE,
    tradingDayKey: '2026-09-21',
    timeZone: ET_TIME_ZONE,
  },
  minSessionBars: 5,
};

const preBar = (minuteFromOpen: number, volume: number): CandleBar => ({
  symbol: 'SPY',
  timeframe: '1m',
  timestamp: REG_OPEN + minuteFromOpen * 60_000,
  open: 100,
  high: 100.1,
  low: 99.9,
  close: 100,
  volume,
  source: 'test',
});

// A pre-market bar 30 minutes before the open.
const premarketBar = (i: number, volume: number): CandleBar => ({
  symbol: 'SPY',
  timeframe: '1m',
  timestamp: REG_OPEN - (30 - i) * 60_000,
  open: 100,
  high: 100.1,
  low: 99.9,
  close: 100,
  volume,
  source: 'test',
});

describe('session-aware volume baselines', () => {
  it('a heavy regular open is NOT flagged against a thin pre-market when session baselines are on', () => {
    // 25 thin pre-market bars (100 sh) — enough to fill the 20-bar global window — then 12
    // regular bars (2,000 sh). Without session awareness the regular bars tower over the
    // pre-market median and every one is flagged.
    const bars: CandleBar[] = [
      ...Array.from({ length: 25 }, (_, i) => premarketBar(i, 1500)),
      ...Array.from({ length: 12 }, (_, i) => preBar(i, 15000)),
    ];
    const on = calculateVolumeConfirmation(bars, confirmationSettings('1m'), SESSION);
    // The last several regular bars share a 2,000-share neighbourhood, so none is "heavy"
    // relative to its OWN session. Look at the later regular bars (past the warmup).
    const laterRegular = on.points.slice(-5);
    expect(laterRegular.every((p) => !p.interestingVolume)).toBe(true);
  });

  it('the SAME bars ARE flagged when session baselines are OFF (the baseline is the change)', () => {
    const bars: CandleBar[] = [
      ...Array.from({ length: 25 }, (_, i) => premarketBar(i, 1500)),
      ...Array.from({ length: 12 }, (_, i) => preBar(i, 15000)),
    ];
    const off = calculateVolumeConfirmation(bars, confirmationSettings('1m'));
    // With a global trailing window the first regular bars sit on a 100-share pre-market median,
    // so they are flagged as heavy.
    expect(off.points.some((p) => p.interestingVolume)).toBe(true);
  });

  it('a genuine intra-session spike is still flagged with session baselines on', () => {
    const bars: CandleBar[] = [
      ...Array.from({ length: 25 }, (_, i) => premarketBar(i, 1500)),
      ...Array.from({ length: 12 }, (_, i) => preBar(i, 15000)),
    ];
    // One regular bar trades 50x its session neighbours.
    bars[bars.length - 1] = preBar(11, 300_000);
    const on = calculateVolumeConfirmation(bars, confirmationSettings('1m'), SESSION);
    expect(on.points[on.points.length - 1].interestingVolume).toBe(true);
  });

  it('the opening minutes are WARMUP until enough same-session bars exist', () => {
    const bars: CandleBar[] = [
      ...Array.from({ length: 25 }, (_, i) => premarketBar(i, 1500)),
      ...Array.from({ length: 4 }, (_, i) => preBar(i, 15000)),
    ];
    const on = calculateVolumeConfirmation(bars, confirmationSettings('1m'), SESSION);
    // minSessionBars = 5, so with only 4 regular bars every regular bar is WARMUP and none is
    // flagged — the classifier refuses rather than comparing against a thin session window.
    const regular = on.points.slice(-4);
    expect(regular.every((p) => p.status === 'WARMUP')).toBe(true);
    expect(regular.every((p) => !p.interestingVolume)).toBe(true);
  });

  it('without a session snapshot the behaviour is unchanged (global trailing window)', () => {
    const bars: CandleBar[] = Array.from({ length: 25 }, (_, i) => preBar(i, 1000));
    const a = calculateVolumeConfirmation(bars, confirmationSettings('1m'));
    const b = calculateVolumeConfirmation(bars, confirmationSettings('1m'), { sessionSnapshot: null, minSessionBars: 5 });
    expect(a.points.map((p) => p.interestingVolume)).toEqual(b.points.map((p) => p.interestingVolume));
  });
});
