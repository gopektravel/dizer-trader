/// <reference types="node" />
/**
 * REGRESSION COVER — chart reset targets.
 *
 * RESET/FIT TIME used to re-use the whole loaded session for the 10m/1m panes. These are now
 * recent-window targets per timeframe, clamped to the bars that actually exist.
 */

import { describe, expect, it } from 'vitest';
import { RESET_TIME_COUNT, resetTimeCountFor, timeframeOf } from '../chartReset';

describe('timeframeOf', () => {
  it('classifies the three permanent pane labels', () => {
    expect(timeframeOf('DAILY')).toBe('DAILY');
    expect(timeframeOf('10 MINUTE')).toBe('10 MINUTE');
    expect(timeframeOf('1 MINUTE')).toBe('1 MINUTE');
    expect(timeframeOf(undefined)).toBe('1 MINUTE');
  });
});

describe('resetTimeCountFor', () => {
  it('returns the per-timeframe recent-window target', () => {
    expect(resetTimeCountFor('DAILY', 1000)).toBe(RESET_TIME_COUNT.DAILY);
    expect(resetTimeCountFor('10 MINUTE', 1000)).toBe(RESET_TIME_COUNT['10 MINUTE']);
    expect(resetTimeCountFor('1 MINUTE', 1000)).toBe(RESET_TIME_COUNT['1 MINUTE']);
  });

  it('clamps to the bars available, never above and never zero for a non-empty series', () => {
    expect(resetTimeCountFor('DAILY', 10)).toBe(10);
    expect(resetTimeCountFor('1 MINUTE', 3)).toBe(3);
    expect(resetTimeCountFor('1 MINUTE', 0)).toBe(RESET_TIME_COUNT['1 MINUTE']);
  });

  it('the windows are recent, not whole-session', () => {
    // DAILY multi-month, 10m multi-session, 1m one session — all far below a whole retained
    // 10-day series (which can be thousands of 1m bars).
    expect(RESET_TIME_COUNT.DAILY).toBeLessThanOrEqual(200);
    expect(RESET_TIME_COUNT['10 MINUTE']).toBeLessThanOrEqual(400);
    expect(RESET_TIME_COUNT['1 MINUTE']).toBeLessThanOrEqual(500);
  });
});
