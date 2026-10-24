/// <reference types="node" />
/**
 * Beta 0.1.8 — the cached overlay must be BYTE-IDENTICAL to the uncached one.
 *
 * The base cache reuses the completed-bar classification/RVOL across ticks of a forming minute.
 * If that ever changed a number, the chart would silently lie. This builds the same series with
 * and without the cache, across a simulated sequence of forming-bar ticks, and asserts the two
 * outputs are deeply equal every time.
 */
import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { buildVolume1mOverlay, type VolumeOverlayCache } from '../volume1mOverlay';

const REG_OPEN = etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE);

function bar(minute: number, volume: number, close = 100): CandleBar {
  return {
    symbol: 'SPY',
    timeframe: '1m',
    timestamp: REG_OPEN + minute * 60_000,
    open: close - 0.05,
    high: close + 0.1,
    low: close - 0.1,
    close,
    volume,
    source: 'test',
  };
}

/** A couple of sessions of history plus a forming last minute. */
function series(formingVolume: number): CandleBar[] {
  const out: CandleBar[] = [];
  for (let d = 0; d < 3; d += 1) {
    for (let m = 0; m < 60; m += 1) {
      out.push(bar(m - d * 1440, 800 + ((m * 37) % 400) + (m === 35 ? 4000 : 0)));
    }
  }
  out.push(bar(60, formingVolume, 100.2));
  return out;
}

describe('overlay cache equivalence', () => {
  it('cached and uncached builds are identical across forming-bar ticks', () => {
    const cache: VolumeOverlayCache = { key: '', base: null };
    const nowMs = REG_OPEN + 60 * 60_000 + 30_000; // 30s into the forming minute
    for (const formingVolume of [10, 500, 2000, 9000, 1500]) {
      const bars = series(formingVolume);
      const uncached = buildVolume1mOverlay(bars, { live: { prints: [], nowMs } });
      const cached = buildVolume1mOverlay(bars, { live: { prints: [], nowMs } }, cache);
      expect(cached).toEqual(uncached);
    }
  });

  it('a new completed bar invalidates the cache and still matches', () => {
    const cache: VolumeOverlayCache = { key: '', base: null };
    const nowMs = REG_OPEN + 60 * 60_000 + 30_000;
    const a = buildVolume1mOverlay(series(100), { live: { prints: [], nowMs } }, cache);
    expect(a).not.toBeNull();
    // Append a completed bar (n changes) -> the base must rebuild, not reuse.
    const longer = series(100);
    longer.push(bar(61, 1234, 100.3));
    const nowMs2 = REG_OPEN + 61 * 60_000 + 20_000;
    const cached = buildVolume1mOverlay(longer, { live: { prints: [], nowMs: nowMs2 } }, cache);
    const uncached = buildVolume1mOverlay(longer, { live: { prints: [], nowMs: nowMs2 } });
    expect(cached).toEqual(uncached);
  });

  it('no forming bar (no live state) matches too', () => {
    const cache: VolumeOverlayCache = { key: '', base: null };
    const bars = series(0).slice(0, -1);
    const cached = buildVolume1mOverlay(bars, {}, cache);
    const uncached = buildVolume1mOverlay(bars, {});
    expect(cached).toEqual(uncached);
  });
});
