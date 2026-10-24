/// <reference types="node" />
/**
 * Beta 0.1.8 — overlay cost REGRESSION GUARD.
 *
 * The live 1-minute overlay used to rebuild the whole series (classifier + two RVOL passes +
 * VMOM + VMOM V2) on EVERY market-data tick: measured at ~488 ms for a 4,000-bar series, which
 * was the dominant cause of the reported lag. It now reuses a cached completed-bar base and only
 * recomputes the forming bar's suffix: ~7 ms for the same series.
 *
 * The thresholds below are deliberately GENEROUS (they are an order of magnitude above the
 * measured figure) so they are not flaky on a loaded CI box, but they still fail loudly if the
 * cost regresses toward the old behaviour.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { buildVolume1mOverlay, type VolumeOverlayCache } from '../volume1mOverlay';

function makeSeries(n: number): CandleBar[] {
  const base = etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE);
  const out: CandleBar[] = [];
  for (let i = 0; i < n; i += 1) {
    const v = 1000 + Math.round(500 * Math.sin(i / 7)) + (i % 13 === 0 ? 5000 : 0);
    out.push({
      symbol: 'SPY',
      timeframe: '1m',
      timestamp: base + i * 60_000,
      open: 100,
      high: 100.2,
      low: 99.8,
      close: 100.05,
      volume: v,
      source: 'bench',
    });
  }
  return out;
}

function perBuildMs(n: number, cached: boolean): number {
  const bars = makeSeries(n);
  const nowMs = bars[bars.length - 1].timestamp + 30_000;
  const opts = { live: { prints: [], nowMs } };
  const cache: VolumeOverlayCache = { key: '', base: null };
  // Warm the caches / JIT.
  buildVolume1mOverlay(bars, opts, cached ? cache : undefined);
  const ITER = 30;
  const t0 = performance.now();
  for (let i = 0; i < ITER; i += 1) {
    buildVolume1mOverlay(bars, opts, cached ? cache : undefined);
  }
  return (performance.now() - t0) / ITER;
}

describe('volume overlay cost regression guard', () => {
  it('a cached rebuild of a 4,000-bar series stays well under a frame budget', () => {
    const per = perBuildMs(4000, true);
    // Measured ~7 ms. Fail only if it regresses an order of magnitude (toward the old ~488 ms).
    expect(per).toBeLessThan(80);
  });

  it('the cache is actually reused across ticks of the same completed history', () => {
    const bars = makeSeries(2000);
    const cache: VolumeOverlayCache = { key: '', base: null };
    const nowMs = bars[bars.length - 1].timestamp + 10_000;
    buildVolume1mOverlay(bars, { live: { prints: [], nowMs } }, cache);
    const firstKey = cache.key;
    expect(cache.base).not.toBeNull();
    // A second tick with the same completed history reuses the SAME base object.
    const baseRef = cache.base;
    buildVolume1mOverlay(bars, { live: { prints: [], nowMs: nowMs + 5_000 } }, cache);
    expect(cache.key).toBe(firstKey);
    expect(cache.base).toBe(baseRef);
  });
});
