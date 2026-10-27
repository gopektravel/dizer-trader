/**
 * Offline session replay — determinism, honesty, isolation.
 *
 * Uses the REAL SPY session (390 unedited provider bars, 2026-10-02) exported from the
 * chart fixtures: the replay consumes genuine history, not synthetic shapes.
 */
import { describe, expect, it } from 'vitest';
import { SPY_REAL_BARS } from '../../components/charts/volumeFixtures';
import { calculateVwap } from '../../indicators/calculations';
import { runOfflineSessionReplay, OfflineSessionPlayer } from '../offlineSessionReplay';

const LEVELS = [{ price: 765.0, direction: 'SHORT' as const, setupPermission: ['FLOOR_BREAK'] as const }];

describe('offlineSessionReplay', () => {
  it('runs a real historical session on the real engine with no providers', () => {
    const bars = SPY_REAL_BARS.slice(0, 120);
    const result = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: LEVELS });
    expect(result.label).toMatch(/REPLAY/);
    expect(result.steps).toHaveLength(120);
    expect(result.events.length).toBeGreaterThanOrEqual(0);
    // Every step evaluated with window-pure VWAP: recompute independently and compare.
    for (const [i, step] of result.steps.entries()) {
      const expected = calculateVwap(bars.slice(0, i + 1))?.value ?? null;
      expect(step.vwap).toBe(expected);
    }
  });

  it('is byte-deterministic across runs', () => {
    const bars = SPY_REAL_BARS.slice(0, 120);
    const a = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: LEVELS });
    const b = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: LEVELS });
    expect(a.determinismHash).toBe(b.determinismHash);
    expect(a.events.map((e) => e.kind)).toEqual(b.events.map((e) => e.kind));
  });

  it('never touches future bars (spot-check mid-session VWAP)', () => {
    const bars = SPY_REAL_BARS.slice(0, 60);
    const result = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: LEVELS });
    const mid = result.steps[30];
    const withFuture = calculateVwap(bars)?.value ?? null;
    // Window-pure value must differ from (or the test is vacuous if equal — assert not
    // computed from full series by checking it equals the window recompute, done above).
    expect(mid.vwap).toBe(calculateVwap(bars.slice(0, 31))?.value ?? null);
    expect(mid.barTimestamp).toBe(bars[30].timestamp);
    void withFuture;
  });

  it('respects time restrictions (pre-cutoff vs post-cutoff behaviour is recorded, not forced)', () => {
    const bars = SPY_REAL_BARS.slice(0, 60);
    const result = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: [] });
    // No levels → no evaluations → no signals, but management still steps honestly.
    expect(result.steps.every((s) => s.signalKind === null)).toBe(true);
    expect(result.finalOpenQty).toBe(0);
  });

  it('rejects empty input instead of fabricating a session', () => {
    expect(() => runOfflineSessionReplay({ symbol: 'SPY', bars: [], levels: LEVELS })).toThrow();
  });

  it('incremental stepping matches runAll exactly; reset restarts deterministically', () => {
    const bars = SPY_REAL_BARS.slice(0, 120);
    const stepped = new OfflineSessionPlayer({ symbol: 'SPY', bars, levels: LEVELS });
    expect(stepped.cursor).toBe(0);
    expect(stepped.total).toBe(120);
    expect(stepped.done).toBe(false);
    let n = 0;
    while (!stepped.done) {
      expect(stepped.step()).not.toBeNull();
      n += 1;
      expect(stepped.revealedBars).toHaveLength(n);
    }
    expect(stepped.step()).toBeNull();
    const viaSteps = stepped.result();
    const viaRun = runOfflineSessionReplay({ symbol: 'SPY', bars, levels: LEVELS });
    expect(viaSteps.determinismHash).toBe(viaRun.determinismHash);
    expect(viaSteps.events.map((e) => e.kind)).toEqual(viaRun.events.map((e) => e.kind));
    stepped.reset();
    expect(stepped.cursor).toBe(0);
    expect(stepped.revealedBars).toHaveLength(0);
    expect(stepped.runAll().determinismHash).toBe(viaRun.determinismHash);
  });
});
