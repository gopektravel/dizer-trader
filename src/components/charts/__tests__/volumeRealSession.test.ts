/**
 * The REAL session, driven through the REAL overlay.
 *
 * Every other chart test builds its own synthetic bars, which is right for testing a RULE and
 * wrong for testing a PIPE: a rule can pass on data that is tidier than reality ever is. This file
 * takes the 390 unedited SPY one-minute bars committed to `volumeFixtures.tsx` — pulled through
 * production's own `history_kl_1m` route — and pushes them through the same
 * `buildVolume1mOverlay` the chart itself calls, then asserts the properties that must hold no
 * matter what the provider does.
 *
 * The rows are read out of the fixture source as text rather than imported. Importing would drag
 * React and `CandleChart` into a node-environment test for the sake of 390 tuples, and — more to
 * the point — it would let a broken fixture silently become the thing under test. Reading the
 * literal means the data in the file is the data being checked.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CandleBar, Timeframe } from '../../../types/marketData';
import { buildVolume1mOverlay, shouldRenderVolumeIndicators } from '../volume1mOverlay';
import { confirmationSettings } from '../volumeConfirmation';
import { percentileOf, volumeBarHeightPx, volumeDisplayScale, volumeExceedsCeiling } from '../chartMath';

const DIR = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(DIR, '..', 'volumeFixtures.tsx'), 'utf8');

type Row = [number, number, number, number, number, number];

const rows: Row[] = (() => {
  const open = source.indexOf('const SPY_REAL_ROWS');
  if (open < 0) throw new Error('SPY_REAL_ROWS is missing from volumeFixtures.tsx');
  const body = source.slice(open, source.indexOf('];', open));
  const tuple = /\[(\d+),\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(\d+)\]/g;
  const out: Row[] = [];
  let m: RegExpExecArray | null;
  while ((m = tuple.exec(body)) !== null) {
    out.push([
      Number(m[1]),
      Number(m[2]),
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    ]);
  }
  return out;
})();

const bars: CandleBar[] = rows.map(([timestamp, open_, high, low, close, volume]) => ({
  symbol: 'SPY',
  timeframe: '1m' as Timeframe,
  timestamp,
  open: open_,
  high,
  low,
  close,
  volume,
}));

const overlay = buildVolume1mOverlay(bars);
if (!overlay) throw new Error('buildVolume1mOverlay returned null for 390 real bars');

const PANE = 90; // px — a representative 1-minute volume pane at a normal workspace height
const scale = volumeDisplayScale(overlay.bars.map((b) => b.actualVolume));
/** Height on the scale this pane actually renders with. */
const heightOf = (v: number) => volumeBarHeightPx(v, scale.ceiling, PANE);
/** Height the same value would get on the old strict-maximum scale, for comparison. */
const heightOnStrictMax = (v: number) => volumeBarHeightPx(v, scale.visibleMax, PANE);

describe('the real session — the data as committed', () => {
  it('is 390 one-minute bars, minute by minute, with nothing invented', () => {
    expect(rows.length).toBe(390);
    expect(bars.length).toBe(390);
    for (let i = 1; i < bars.length; i += 1) {
      // A missing minute in the middle would silently shift every time-of-day bucket after it,
      // which is exactly the kind of error a hand-built fixture cannot have and this one can.
      expect(bars[i].timestamp - bars[i - 1].timestamp).toBe(60_000);
    }
    for (const b of bars) {
      expect(Number.isFinite(b.volume)).toBe(true);
      expect(b.volume).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(b.volume)).toBe(true);
      expect(b.high).toBeGreaterThanOrEqual(Math.max(b.open, b.close));
      expect(b.low).toBeLessThanOrEqual(Math.min(b.open, b.close));
      expect(b.high).toBeGreaterThanOrEqual(b.low);
    }
  });

  it('is anchored to 09:30 ET on 2026-10-02 — pinned because a constant was once four hours out', () => {
    // 09:30 ET == 13:30 UTC for this date (EDT). The label is derived, not hard-coded, so this
    // pins the WINDOW and not a copy of the same assumption twice.
    const etOf = (ts: number) => new Date(ts - 4 * 3_600_000).toISOString().slice(11, 16);
    const day = (ts: number) => new Date(ts - 4 * 3_600_000).toISOString().slice(0, 10);
    expect(day(bars[0].timestamp)).toBe('2026-10-02');
    expect(etOf(bars[0].timestamp)).toBe('09:30');
    expect(etOf(bars[bars.length - 1].timestamp)).toBe('15:59');
  });

  it('carries the dynamic range the scale has to cope with', () => {
    const volumes = bars.map((b) => b.volume).sort((a, b) => a - b);
    // Not an assertion about a threshold — a statement of what is in the file, so that a future
    // edit which quietly swaps in gentler data cannot also quietly retire the hard case. The
    // percentile is the LINEARLY INTERPOLATED one the implementation uses, not a floor-indexed
    // near-neighbour, so this and `scale.ceiling` below are measured the same way.
    expect(volumes[volumes.length - 1]).toBe(1_427_028);
    expect(percentileOf(volumes, 0.5)).toBe(65_912.5);
    expect(volumes.filter((v) => v < 1000)).toHaveLength(0); // a regular session: no thin minutes
    expect(percentileOf(volumes, 0.98)).toBeCloseTo(312_311.06, 2);
  });
});

describe('the real session — through the real overlay', () => {
  it('passes the 1-minute gate, so the case renders the panes under test', () => {
    expect(shouldRenderVolumeIndicators('1m')).toBe(true);
  });

  it('reports one overlay bar per input bar and invents no bar', () => {
    expect(overlay.bars).toHaveLength(390);
    for (let i = 0; i < bars.length; i += 1) {
      expect(overlay.bars[i].timestamp).toBe(bars[i].timestamp);
    }
  });

  it('carries the RAW volume through untouched — actual === the stored bar, for every bar', () => {
    // This is the load-bearing assertion of the whole pass: whatever the display does, the number
    // behind it is the provider's. No reconstruction, no projection, no normalisation.
    for (let i = 0; i < bars.length; i += 1) {
      expect(overlay.bars[i].actualVolume).toBe(bars[i].volume);
      expect(overlay.bars[i].actualSource).toBe('BAR');
      expect(overlay.bars[i].actualIsLowerBound).toBe(false);
    }
  });

  it('treats all 390 as closed and puts no projection on any of them', () => {
    // The window ends at 15:59 with no live state, so there is no forming candle. If this ever
    // fails, something is inferring "current minute" from data that is not current.
    expect(overlay.bars.filter((b) => b.isForming)).toHaveLength(0);
    for (const b of overlay.bars) {
      expect(b.projectedVolume).toBeNull();
      expect(b.projectedInteresting).toBeNull();
      expect(b.projectedAdditionalVolume).toBe(0);
      expect(b.projectionQuality).toBeNull();
    }
    expect(overlay.rvol.points.filter((p) => p.projectedRvol !== null)).toHaveLength(0);
  });

  it('keeps classification and RVOL derived from raw volume only', () => {
    // Every flagged bar must justify itself against a baseline of real shares, and every reported
    // RVOL point must either divide by a real median or admit that it could not.
    const gate = confirmationSettings('1m');
    for (const b of overlay.bars) {
      expect(b.climaxRatio).toBeGreaterThanOrEqual(0);
      expect(b.churnRatio).toBeGreaterThanOrEqual(0);
      if (b.interesting) {
        expect(b.medianVolume).toBeGreaterThanOrEqual(gate.minBaselineVolume);
        expect(b.status).toBe('OK');
        expect(b.reason).not.toBe('NONE');
        expect(Math.max(b.climaxRatio, b.churnRatio)).toBeGreaterThanOrEqual(gate.heavyVolumeRatio);
      }
    }
    expect(overlay.rvol.points).toHaveLength(390);
    for (const p of overlay.rvol.points) {
      if (p.referenceAvailable) {
        expect(p.status).toBe('OK');
        expect(p.baseline).toBeGreaterThan(0);
        expect(p.baselineSamples).toBeGreaterThanOrEqual(1);
      } else {
        // Honesty is the point: no point may claim a usable reference it does not have.
        expect(p.status).not.toBe('OK');
      }
    }
  });

  it('reports the thin-baseline status honestly on the bars that carry it', () => {
    // This window has no thin minutes, so no bar may be excused by one. If a bar is not flagged
    // it has to be because it measured as ordinary, not because a gate silenced it.
    const excused = overlay.bars.filter((b) => !b.interesting && b.status === 'THIN_BASELINE');
    expect(excused).toHaveLength(0);
    // And the reason vocabulary stays two-state-plus-status: no directional volume.
    for (const b of overlay.bars) {
      expect(['NONE', 'CLIMAX', 'CHURN', 'CLIMAX_AND_CHURN']).toContain(b.reason);
      expect(b.reasonLabel.length).toBeGreaterThan(0);
    }
  });
});

describe('the real session — what the display ceiling does to it', () => {
  it('agrees with the committed measurement, so the fixture caption cannot go stale', () => {
    expect(scale.percentile).toBe(0.98);
    expect(scale.ceiling).toBeCloseTo(312_311.06, 2);
    expect(scale.visibleMax).toBe(1_427_028);
    expect(scale.clippedCount).toBe(8);
    expect(scale.usable).toBe(true);
    // The ceiling is a percentile of THIS window's actual volumes — no bar value was altered to
    // reach it, and the raw maximum is still reported rather than quietly dropped.
    const above = bars.filter((b) => b.volume > scale.ceiling).length;
    expect(above).toBe(scale.clippedCount);
  });

  it('gives the median minute real height instead of the bottom twentieth of the pane', () => {
    const median = percentileOf(bars.map((b) => b.volume), 0.5);
    // Strict max would render it at 4.16px; the percentile ceiling at 18.99px. The whole
    // justification for the ceiling is that the second is worth having.
    expect(heightOnStrictMax(median)).toBeLessThan(PANE * 0.05);
    expect(heightOf(median)).toBeGreaterThan(PANE * 0.15);
    expect(heightOf(median) / heightOnStrictMax(median)).toBeCloseTo(4.57, 1);
  });

  it('preserves proportionality below the ceiling — 2x volume is 2x height', () => {
    const below = bars.filter((b) => b.volume <= scale.ceiling);
    expect(below.length).toBeGreaterThan(380);
    for (const b of below) {
      // Linear by construction: recompute the expected height independently of the clamp.
      const expected = Math.max(1, Math.min(PANE, (b.volume / scale.ceiling) * PANE));
      expect(volumeBarHeightPx(b.volume, scale.ceiling, PANE)).toBeCloseTo(expected, 9);
    }
    // Two sampled pairs, checked against the ratio rather than against a rounded pixel count.
    const sample = [10_000, 20_000, 50_000, 100_000];
    for (const v of sample) {
      expect(heightOf(v * 2) / heightOf(v)).toBeCloseTo(2, 6);
    }
  });

  it('marks exactly the bars above the ceiling, and never marks one below it', () => {
    for (const b of overlay.bars) {
      const marked = volumeExceedsCeiling(b.actualVolume, scale.ceiling);
      expect(marked).toBe(b.actualVolume > scale.ceiling);
    }
    // 8 of 390 = 2.05%, which is what a p98 over 390 points means. Anything else would mean the
    // percentile and the marker had drifted apart.
    expect(scale.clippedCount).toBe(8);
    expect(scale.clippedCount / 390).toBeCloseTo(0.02, 2);
  });

  it('never lets a clipped bar claim its height is its volume', () => {
    // The ceiling is a display limit only: a capped bar is at the pane height AND flagged, so no
    // reader can mistake the top of the pane for a volume reading.
    let capped = 0;
    let full = 0;
    for (const b of overlay.bars) {
      const h = volumeBarHeightPx(b.actualVolume, scale.ceiling, PANE);
      expect(h).toBeGreaterThanOrEqual(1);
      expect(h).toBeLessThanOrEqual(PANE);
      if (h === PANE) full += 1;
      if (b.actualVolume > scale.ceiling) {
        expect(h).toBe(PANE);
        capped += 1;
      } else {
        // Strictly below the ceiling a bar may not touch the top — otherwise the cap marker would
        // mean nothing, because everything would look capped.
        expect(h).toBeLessThan(PANE);
      }
    }
    // 8 capped, and exactly 8 bars touching the top: the two counts cannot drift apart.
    expect(capped).toBe(8);
    expect(full).toBe(capped);
  });
});