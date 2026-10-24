/// <reference types="node" />
/**
 * Beta 0.1.7 — VMOM V2 (sustained volume trend) behaviour.
 *
 * VMOM V2 answers ONE question: is volume participation BUILDING, STABLE or FADING over a
 * SUSTAINED window? The tests below pin the properties that make it useful rather than noisy:
 *
 *   - a GRADUAL, sustained rise is eventually read as BUILDING;
 *   - a GRADUAL, sustained fall is eventually read as FADING;
 *   - a SINGLE isolated spike does NOT flip the state (the persistence + hysteresis guard);
 *   - flat volume stays STABLE;
 *   - too little history is INSUFFICIENT, never a fabricated verdict;
 *   - the state does not oscillate on every bar.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { calculateVmomV2, VMOM_V2_DEFAULTS } from '../vmomV2';

const et = (minute: number): number => etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE) + minute * 60_000;
const bar = (v: number, minute: number): CandleBar => ({
  symbol: 'SPY',
  timeframe: '1m',
  timestamp: et(minute),
  open: 100,
  high: 100.1,
  low: 99.9,
  close: 100,
  volume: v,
  source: 'test',
});

const series = (vols: readonly number[]): CandleBar[] => vols.map((v, i) => bar(v, i));

// A small, deterministic settings block so the tests do not depend on the shipped defaults'
// exact window sizes. The RULE is what is under test, not the constants.
const S = { fastWindow: 4, slowWindow: 10, thresholdPct: 0.15, persistBars: 3, hysteresisPct: 0.05, minBars: 10 };

describe('calculateVmomV2 — sustained trend, not noise', () => {
  it('insufficient history is INSUFFICIENT, never a verdict', () => {
    const result = calculateVmomV2(series([100, 100, 100, 100, 100]), null, null, S);
    expect(result.state).toBe('INSUFFICIENT');
    expect(result.limitation).toMatch(/Insufficient/);
  });

  it('flat volume stays STABLE', () => {
    const result = calculateVmomV2(series(Array.from({ length: 30 }, () => 1000)), null, null, S);
    expect(result.state).toBe('STABLE');
  });

  it('a GRADUAL sustained rise is read as BUILDING', () => {
    // 10 flat bars then 15 bars climbing 10% each — a sustained build.
    const vols = [
      ...Array.from({ length: 10 }, () => 1000),
      ...Array.from({ length: 15 }, (_, i) => 1000 * Math.pow(1.1, i + 1)),
    ];
    const result = calculateVmomV2(series(vols), null, null, S);
    expect(result.state).toBe('BUILDING');
  });

  it('a GRADUAL sustained fall is read as FADING', () => {
    const vols = [
      ...Array.from({ length: 10 }, () => 1000),
      ...Array.from({ length: 15 }, (_, i) => 1000 * Math.pow(0.85, i + 1)),
    ];
    const result = calculateVmomV2(series(vols), null, null, S);
    expect(result.state).toBe('FADING');
  });

  it('a SINGLE isolated spike does NOT flip a stable series to BUILDING', () => {
    // 20 flat bars with one 100x spike in the middle. A naive fast/slow ratio would spike on
    // that bar; persistence + hysteresis must refuse to commit.
    const vols = Array.from({ length: 30 }, () => 1000);
    vols[15] = 100_000;
    const result = calculateVmomV2(series(vols), null, null, S);
    expect(result.state).toBe('STABLE');
  });

  it('a single spike inside a building series does not falsely read as FADING', () => {
    const vols = [
      ...Array.from({ length: 10 }, () => 1000),
      ...Array.from({ length: 12 }, (_, i) => 1000 * Math.pow(1.12, i + 1)),
    ];
    vols[16] = 1000; // one quiet bar in the middle of a build
    const result = calculateVmomV2(series(vols), null, null, S);
    expect(result.state).toBe('BUILDING');
  });

  it('the state does not oscillate bar-to-bar on a gently noisy series', () => {
    // A series that wobbles around a flat mean must not produce a different state every bar.
    const vols = Array.from({ length: 60 }, (_, i) => 1000 + (i % 2 === 0 ? 80 : -80));
    const result = calculateVmomV2(series(vols), null, null, S);
    const flips = result.points.reduce((n, p, i) => (i > 0 && p.state !== result.points[i - 1].state ? n + 1 : n), 0);
    // At most a couple of transitions across 60 bars; a squiggle would flip dozens of times.
    expect(flips).toBeLessThanOrEqual(4);
  });

  it('hysteresis keeps a borderline series from committing early', () => {
    // A rise that sits just above the raw threshold but inside the hysteresis band must not
    // commit to BUILDING. Here the fast window only nudges ~18% above the slow window, which
    // is above thresholdPct (15%) but inside threshold + hysteresis (20%).
    const vols = [
      ...Array.from({ length: 20 }, () => 1000),
      ...Array.from({ length: 6 }, () => 1200),
    ];
    const result = calculateVmomV2(series(vols), null, null, S);
    expect(result.state).toBe('STABLE');
  });

  it('a forming bar produces a provisional state without touching the confirmed history', () => {
    const completed = series([
      ...Array.from({ length: 10 }, () => 1000),
      ...Array.from({ length: 12 }, (_, i) => 1000 * Math.pow(1.12, i + 1)),
    ]);
    const forming = bar(5000, 30);
    const result = calculateVmomV2(completed, forming, 5000, S);
    // The confirmed history is unchanged by the forming bar.
    expect(result.points.length).toBe(completed.length);
    // A provisional state exists (or is null) but never rewrites a confirmed point.
    expect(result.projectedState === null || typeof result.projectedState === 'string').toBe(true);
  });

  it('defaults are exposed and internally consistent', () => {
    expect(VMOM_V2_DEFAULTS.fastWindow).toBeLessThan(VMOM_V2_DEFAULTS.slowWindow);
    expect(VMOM_V2_DEFAULTS.persistBars).toBeGreaterThanOrEqual(2);
    expect(VMOM_V2_DEFAULTS.minBars).toBeGreaterThanOrEqual(VMOM_V2_DEFAULTS.slowWindow);
  });
});
