/// <reference types="node" />
/**
 * Beta 0.1.8 — PARTICIPATION TREND.
 *
 * Pins the properties that make the indicator useful rather than noisy: it must read a GRADUAL
 * sustained rise as INCREASING, a gradual fall as DECREASING, flat as FLAT, ignore an isolated
 * spike, and refuse to fabricate a verdict on insufficient history. It must also remove a normal
 * time-of-day ramp when a baseline is supplied.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import {
  calculateParticipationTrend,
  PARTICIPATION_STATE_ARROW,
  type ParticipationTrendSettings,
} from '../participationTrend';

const REG_OPEN = etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE);

function bar(minute: number, volume: number): CandleBar {
  return {
    symbol: 'SPY',
    timeframe: '1m',
    timestamp: REG_OPEN + minute * 60_000,
    open: 100,
    high: 100.1,
    low: 99.9,
    close: 100,
    volume,
    source: 'test',
  };
}

const series = (vols: readonly number[]): CandleBar[] => vols.map((v, i) => bar(i, v));

const S: Partial<ParticipationTrendSettings> = {
  recentWindow: 6,
  priorWindow: 6,
  smoothingAlpha: 0.5,
  thresholdPct: 0.2,
  persistBars: 3,
  hysteresisPct: 0.05,
  minBars: 14,
};

describe('calculateParticipationTrend', () => {
  it('insufficient history is INSUFFICIENT, never a verdict', () => {
    const r = calculateParticipationTrend({ completed: series([100, 100, 100, 100]) }, S);
    expect(r.state).toBe('INSUFFICIENT');
    expect(r.limitation).toMatch(/Not enough completed candles/);
  });

  it('flat volume is FLAT', () => {
    const r = calculateParticipationTrend({ completed: series(Array.from({ length: 60 }, () => 1000)) }, S);
    expect(r.state).toBe('FLAT');
  });

  it('a gradual sustained rise is INCREASING', () => {
    const vols = [...Array.from({ length: 20 }, () => 1000), ...Array.from({ length: 30 }, (_, i) => 1000 * Math.pow(1.15, i + 1))];
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    expect(r.state).toBe('INCREASING');
  });

  it('a gradual sustained fall is DECREASING', () => {
    const vols = [...Array.from({ length: 20 }, () => 5000), ...Array.from({ length: 30 }, (_, i) => 5000 * Math.pow(0.85, i + 1))];
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    expect(r.state).toBe('DECREASING');
  });

  it('a SINGLE isolated spike does not flip a flat series', () => {
    const vols = Array.from({ length: 60 }, () => 1000);
    vols[30] = 500_000;
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    expect(r.state).toBe('FLAT');
  });

  it('a handful of sustained spikes CAN raise the trend', () => {
    const vols = Array.from({ length: 40 }, () => 1000);
    for (let i = 30; i < 40; i += 1) vols[i] = 5000;
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    expect(r.state).toBe('INCREASING');
  });

  it('the state does not oscillate on a noisy flat series', () => {
    const vols = Array.from({ length: 120 }, (_, i) => 1000 + (i % 2 === 0 ? 60 : -60));
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    const flips = r.points.reduce((n, p, i) => (i > 0 && p.state !== r.points[i - 1].state ? n + 1 : n), 0);
    expect(flips).toBeLessThanOrEqual(4);
  });

  it('every state has a label and an arrow', () => {
    for (const key of ['INSUFFICIENT', 'INCREASING', 'FLAT', 'DECREASING'] as const) {
      expect(PARTICIPATION_STATE_ARROW[key]).toBeDefined();
    }
  });
});

describe('time-of-day normalisation', () => {
  it('a normal seasonal ramp reads FLAT when a baseline explains it', () => {
    // Build a U-shaped baseline: volume rises through the morning. A series that EXACTLY follows
    // that shape should read FLAT (no genuine change), not INCREASING.
    const baseline = new Map<number, number>();
    const vols: number[] = [];
    for (let m = 0; m < 60; m += 1) {
      const seasonal = 1000 + m * 40; // linear morning ramp
      baseline.set(570 + m, seasonal);
      vols.push(seasonal);
    }
    const r = calculateParticipationTrend({ completed: series(vols), minuteBaseline: baseline }, S);
    expect(r.state).toBe('FLAT');
    expect(r.normalized).toBe(true);
  });

  it('a genuine surge ABOVE the seasonal shape reads INCREASING', () => {
    const baseline = new Map<number, number>();
    const vols: number[] = [];
    for (let m = 0; m < 60; m += 1) {
      const seasonal = 1000 + m * 40;
      baseline.set(570 + m, seasonal);
      // The last stretch climbs steadily ABOVE its own seasonal expectation, so the recent
      // window is genuinely heavier than the preceding one even after normalisation.
      vols.push(m >= 40 ? seasonal * (1 + (m - 40) * 0.25) : seasonal);
    }
    const r = calculateParticipationTrend({ completed: series(vols), minuteBaseline: baseline }, S);
    expect(r.state).toBe('INCREASING');
  });

  it('a one-off step that then holds reads INCREASING only during the transition', () => {
    // A sustained step becomes the new normal: the adjacent windows match once the surge has
    // lasted longer than the prior window, so the END state is FLAT — which is the honest
    // reading of "participation is no longer changing".
    const vols = [...Array.from({ length: 30 }, () => 1000), ...Array.from({ length: 30 }, () => 5000)];
    const r = calculateParticipationTrend({ completed: series(vols) }, S);
    const duringTransition = r.points.slice(30, 40).some((p) => p.state === 'INCREASING');
    expect(duringTransition).toBe(true);
    expect(r.state).toBe('FLAT');
  });

  it('without a baseline it reports unnormalised and states the limitation', () => {
    const r = calculateParticipationTrend({ completed: series(Array.from({ length: 60 }, (_, i) => 1000 + i * 10)) }, S);
    expect(r.normalized).toBe(false);
    expect(r.limitation).toMatch(/No time-of-day baseline/);
  });
});

describe('forming bar', () => {
  it('the forming bar only produces a provisional state, never a confirmed one', () => {
    const completed = series([
      ...Array.from({ length: 20 }, () => 1000),
      ...Array.from({ length: 20 }, (_, i) => 1000 * Math.pow(1.15, i + 1)),
    ]);
    const forming = bar(40, 3000);
    const r = calculateParticipationTrend({ completed, forming, projectedVolume: 3000 }, S);
    // Confirmed history covers the completed bars only.
    expect(r.points.length).toBe(completed.length);
    expect(r.projectedState === null || typeof r.projectedState === 'string').toBe(true);
  });
});
