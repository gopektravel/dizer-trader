/// <reference types="node" />
/**
 * REGRESSION COVER — Volume Momentum (VMOM).
 *
 * VMOM is ln(EMA(volume, fast) / EMA(volume, slow)) on PER-BAR volume, reset each ET day.
 * These tests compute the expected EMA and log-ratio INDEPENDENTLY (a separate, obviously
 * correct loop) and compare, so the implementation cannot drift from the formula.
 *
 * The candidate comparison (ratio vs log-ratio) and the behaviour on flat / ramp / spike /
 * alternating / zero / session-transition / partial-bar series are all pinned here.
 */

import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { calculateVmom, DEFAULT_VMOM_SETTINGS, type VmomSettings } from '../vmom';

/** Independent reference EMA: seeded at the first value, alpha = 2/(len+1). */
function refEma(values: readonly number[], length: number): number[] {
  const alpha = 2 / (length + 1);
  const out: number[] = [];
  let ema = 0;
  values.forEach((v, i) => {
    ema = i === 0 ? v : ema + alpha * (v - ema);
    out.push(ema);
  });
  return out;
}

const MON = { year: 2026, month: 9, day: 21 };
const TUE = { year: 2026, month: 9, day: 22 };
const et = (minute: number, day = MON): number =>
  etWallToMs(day.year, day.month, day.day, 9, 30, ET_TIME_ZONE) + minute * 60_000;

function bars(volumes: readonly number[], day = MON, startMinute = 0): CandleBar[] {
  return volumes.map((volume, i) => ({
    symbol: 'SPY',
    timeframe: '1m',
    timestamp: et(startMinute + i, day),
    open: 100,
    high: 100.1,
    low: 99.9,
    close: 100,
    volume,
    source: 'test',
  }));
}

const SMALL: Partial<VmomSettings> = { fastLength: 2, slowLength: 4, minSamples: 4 };

describe('calculateVmom — formula correctness (independent reference)', () => {
  it('matches the independently computed ln(EMA_fast / EMA_slow)', () => {
    const vols = [100, 120, 90, 200, 300, 250, 400, 500];
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const fast = refEma(vols, 2);
    const slow = refEma(vols, 4);
    out.points.forEach((point, i) => {
      if (point.status !== 'OK') return;
      const expected = Math.log(fast[i] / slow[i]);
      expect(point.value).toBeCloseTo(expected, 10);
      expect(point.ratio).toBeCloseTo(fast[i] / slow[i], 10);
      // Model B is the log of Model A — the two must agree exactly.
      expect(Math.exp(point.value as number)).toBeCloseTo(point.ratio as number, 10);
    });
  });

  it('a FLAT series has VMOM exactly 0 once warmed up', () => {
    const out = calculateVmom({ completed: bars([100, 100, 100, 100, 100, 100]) }, SMALL);
    const ok = out.points.filter((p) => p.status === 'OK');
    expect(ok.length).toBeGreaterThan(0);
    for (const point of ok) expect(point.value).toBeCloseTo(0, 12);
  });

  it('defaults are 3 / 12 with a zero reference', () => {
    expect(DEFAULT_VMOM_SETTINGS.fastLength).toBe(3);
    expect(DEFAULT_VMOM_SETTINGS.slowLength).toBe(12);
  });
});

describe('calculateVmom — directional behaviour', () => {
  it('a gradual INCREASE yields POSITIVE VMOM (recent rate above the slower baseline)', () => {
    const vols = Array.from({ length: 20 }, (_, i) => 100 + i * 50);
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const ok = out.points.filter((p) => p.status === 'OK');
    expect(ok.every((p) => (p.value as number) > 0)).toBe(true);
  });

  it('a gradual DECREASE yields negative VMOM', () => {
    const vols = Array.from({ length: 20 }, (_, i) => 1000 - i * 40);
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const last = out.points[out.points.length - 1];
    expect(last.status).toBe('OK');
    expect(last.value as number).toBeLessThan(0);
  });

  it('a SINGLE SPIKE spikes VMOM then RECOVERS toward 0', () => {
    const vols = [100, 100, 100, 100, 100, 10_000, 100, 100, 100, 100, 100, 100];
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const spike = out.points[5].value as number;
    const later = out.points[out.points.length - 1].value as number;
    expect(spike).toBeGreaterThan(0.3);
    expect(later).toBeLessThan(spike);
  });

  it('SUSTAINED elevated activity keeps VMOM positive', () => {
    const vols = [100, 100, 100, 100, 500, 500, 500, 500, 500, 500];
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const last = out.points[out.points.length - 1];
    expect(last.value as number).toBeGreaterThan(0);
  });

  it('ALTERNATING volume oscillates around 0', () => {
    const vols = [100, 1000, 100, 1000, 100, 1000, 100, 1000, 100, 1000];
    const out = calculateVmom({ completed: bars(vols) }, SMALL);
    const ok = out.points.filter((p) => p.status === 'OK').map((p) => p.value as number);
    expect(ok.some((v) => v > 0)).toBe(true);
    expect(ok.some((v) => v < 0)).toBe(true);
  });
});

describe('calculateVmom — data sufficiency and sessions', () => {
  it('WARMUP before the slow baseline has enough bars; value is null (never forced 0)', () => {
    const out = calculateVmom({ completed: bars([100, 100, 100]) }, SMALL);
    expect(out.currentStatus).toBe('WARMUP');
    expect(out.currentValue).toBeNull();
    expect(out.limitation).toContain('Waiting');
  });

  it('INSUFFICIENT_DATA on a zero/thin tape (no forced reading)', () => {
    const out = calculateVmom({ completed: bars([0, 0, 0, 0, 0, 0]) }, SMALL);
    expect(out.currentStatus).toBe('INSUFFICIENT_DATA');
    expect(out.currentValue).toBeNull();
  });

  it('RESETS at the ET day boundary (a prior day never seeds today)', () => {
    const monday = bars([500, 500, 500, 500, 500, 500], MON, 0);
    const tuesday = bars([100, 100, 100, 100, 100, 100], TUE, 0);
    const out = calculateVmom({ completed: [...monday, ...tuesday] }, SMALL);
    const tuesdayPoints = out.points.filter((p) => p.tradingDayKey === '2026-09-22');
    expect(tuesdayPoints[0].status).toBe('WARMUP');
    expect(tuesdayPoints[0].value).toBeNull();
    // ...and the last Tuesday reading is ~0 (flat 100s), not a carry-over of Monday's 500s.
    expect(tuesdayPoints[tuesdayPoints.length - 1].value as number).toBeCloseTo(0, 6);
  });
});

describe('calculateVmom — forming bar (projected volume)', () => {
  it('returns a provisional value WITHOUT changing the confirmed points', () => {
    const completed = bars([100, 100, 100, 100, 100]);
    const forming = bars([40], MON, 5)[0]; // the forming bar (next minute) has only 40 so far
    const plain = calculateVmom({ completed }, SMALL);
    const withProjection = calculateVmom({ completed, forming, projectedVolume: 100 }, SMALL);
    // Confirmed points are IDENTICAL — the forming bar never enters them.
    expect(withProjection.points).toEqual(plain.points);
    expect(withProjection.points).toHaveLength(5);
    // The provisional value is ~0 (projected volume 100 continues the flat tape).
    expect(withProjection.projectedValue).not.toBeNull();
    expect(withProjection.projectedValue as number).toBeCloseTo(0, 6);
  });

  it('a partial bar is NEVER compared as if it were complete: the provisional endpoint uses the PROJECTION', () => {
    const completed = bars([100, 100, 100, 100, 100]);
    const forming = bars([8], MON, 5)[0]; // 5s into the minute
    const withProjection = calculateVmom({ completed, forming, projectedVolume: 100 }, SMALL);
    // If the raw partial volume (8) were used, VMOM would plunge. It must not.
    expect(withProjection.projectedValue as number).toBeCloseTo(0, 6);
    // And the confirmed series is unaffected regardless of the partial volume.
    expect(withProjection.currentValue as number).toBeCloseTo(0, 6);
  });

  it('at 5s / 15s / 30s / 45s / 59s a steady tape keeps the provisional endpoint ~0', () => {
    const completed = bars([100, 100, 100, 100, 100]);
    const fractions = [5 / 60, 15 / 60, 30 / 60, 45 / 60, 59 / 60];
    for (const f of fractions) {
      const forming = bars([Math.max(1, Math.round(100 * f))], MON, 5)[0];
      const out = calculateVmom({ completed, forming, projectedVolume: 100 }, SMALL);
      expect(out.projectedValue as number).toBeCloseTo(0, 6);
    }
  });
});

describe('calculateVmom — determinism and purity', () => {
  it('is deterministic and does not mutate its input', () => {
    const completed = bars([100, 200, 150, 300, 250, 400]);
    const snapshot = JSON.stringify(completed);
    const a = calculateVmom({ completed }, SMALL);
    const b = calculateVmom({ completed }, SMALL);
    expect(a).toEqual(b);
    expect(JSON.stringify(completed)).toBe(snapshot);
  });
});
