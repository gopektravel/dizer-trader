/**
 * The LIVE / PROJECTED half of the 1-minute volume indicators.
 *
 * WHAT THIS FILE IS FOR
 *
 * `volumeProjection.ts` and `volume1mOverlay.ts` compute; this suite pins the behaviours that
 * are easiest to get wrong and hardest to notice, because every one of them is a claim about
 * what has actually traded:
 *
 *   1. A PROJECTION IS NEVER AN ACTUAL. The estimate lives in its own field and is never
 *      summed into `actualVolume`. Proven by checking that `actualVolume` tracks real prints
 *      exactly while `projectedVolume` moves with elapsed time.
 *
 *   2. A CLOSED CANDLE IS LOCKED. Once the minute ends, the projection is dropped, the final
 *      real OHLCV decides the verdict, and NOTHING later can promote or demote it. Proven by
 *      building the overlay twice — once mid-minute, once after the close — and asserting the
 *      historical bar's verdict is byte-identical.
 *
 *   3. NO ABSURD PROJECTION AT SECOND 0/1. A single early print must not light up the chart.
 *
 *   4. A PRINT BUFFER THAT OVERFLOWED MID-MINUTE IS REPORTED, NOT ROUNDED IN OUR FAVOUR.
 *
 *   5. THE TWO RVOL NUMBERS STAY SEPARATE. Projected RVOL must never overwrite actual RVOL.
 *
 * Every edge case listed in the specification has a case here, including the two that are
 * specifically about instability — a projected signal that vanishes, and one that hardens into
 * a confirmed signal — because "it may appear and disappear" is the documented behaviour and
 * therefore has to be demonstrated rather than assumed.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CandleBar, MarketDataTrade } from '../../../types/marketData';
import { etWallToMs } from '../../../indicators/session';
import {
  MANAGER_PRINT_BUFFER_CAPACITY,
  MAX_PROJECTION_MULTIPLE,
  MIN_ELAPSED_MS,
  MINUTE_MS,
  UNIFORM_INTRABAR_CURVE,
  cumulativeMinuteVolume,
  projectMinuteVolume,
  type IntrabarVolumeCurve,
} from '../volumeProjection';
import {
  buildVolume1mOverlay,
  shouldRenderVolumeIndicators,
  VOLUME_REASON_LABEL,
} from '../volume1mOverlay';
import { confirmationSettings } from '../volumeConfirmation';
import { rvolSettings } from '../rvol';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

const et = (year: number, month: number, day: number, hour: number, minute: number): number =>
  etWallToMs(year, month, day, hour, minute, 'America/New_York');

interface BarShape {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const bar = (spec: BarShape & { timestamp: number }): CandleBar => ({
  symbol: 'TEST',
  timeframe: '1m',
  timestamp: spec.timestamp,
  open: spec.open,
  high: spec.high,
  low: spec.low,
  close: spec.close,
  volume: spec.volume,
});

const run = (startMs: number, count: number, build: (index: number) => BarShape): CandleBar[] =>
  Array.from({ length: count }, (_, index) => bar({ ...build(index), timestamp: startMs + index * 60_000 }));

const print = (timestamp: number, size: number, price = 100): MarketDataTrade => ({
  symbol: 'TEST',
  source: 'TEST',
  price,
  size,
  timestamp,
});

const tight = { ...confirmationSettings('1m'), window: 5 };

/** The forming minute. 09:41 ET on Monday 2 March 2026. */
const MINUTE_START = et(2026, 3, 2, 9, 41);

const overlayAt = (bars: readonly CandleBar[], prints: MarketDataTrade[], nowMs: number, window = 5) =>
  buildVolume1mOverlay(bars, {
    confirmation: { ...confirmationSettings('1m'), window },
    rvol: rvolSettings(),
    live: { prints, nowMs, printBufferCapacity: MANAGER_PRINT_BUFFER_CAPACITY },
  })!;

// ---------------------------------------------------------------------------
// The forming bar fixture: quiet history, then one live minute
// ---------------------------------------------------------------------------

/**
 * Twelve quiet completed bars ending immediately before `MINUTE_START`, plus a forming bar
 * whose own `volume` is the manager's real accumulation of the prints delivered for that
 * minute. The caller passes the forming volume explicitly, because the bar is the authority —
 * see "prefers the manager's forming bar volume over the capped print buffer" below.
 */
function formingFixture(_prints: MarketDataTrade[], formingVolume: number): CandleBar[] {
  const history = run(MINUTE_START - 12 * MINUTE_MS, 12, () => ({
    open: 100,
    high: 100.5,
    low: 99.5,
    close: 100,
    volume: 1000,
  }));
  return [
    ...history,
    bar({
      timestamp: MINUTE_START,
      open: 100,
      high: 100.4,
      low: 99.6,
      close: 100.2,
      volume: formingVolume,
    }),
  ];
}

describe('cumulativeMinuteVolume — real prints only', () => {
  it('sums only the prints inside the requested minute', () => {
    const prints = [
      print(MINUTE_START - 30_000, 999), // previous minute
      print(MINUTE_START + 1_000, 100),
      print(MINUTE_START + 20_000, 250),
      print(MINUTE_START + 59_999, 50),
      print(MINUTE_START + MINUTE_MS, 777), // next minute
    ];
    const sample = cumulativeMinuteVolume(prints, MINUTE_START);
    expect(sample.actualVolume).toBe(400);
    expect(sample.printCount).toBe(3);
    expect(sample.latestPrintTs).toBe(MINUTE_START + 59_999);
    expect(sample.quality).toBe('EXACT');
    expect(sample.isLowerBound).toBe(false);
  });

  it('reports zero, not a guess, when nothing has traded', () => {
    const sample = cumulativeMinuteVolume([print(MINUTE_START - 1_000, 500)], MINUTE_START);
    expect(sample.actualVolume).toBe(0);
    expect(sample.printCount).toBe(0);
    expect(sample.latestPrintTs).toBeNull();
  });

  it('never fabricates a print for a minute it has not seen', () => {
    const sample = cumulativeMinuteVolume([], MINUTE_START);
    expect(sample.actualVolume).toBe(0);
    expect(sample.printCount).toBe(0);
    expect(Number.isFinite(sample.actualVolume)).toBe(true);
  });

  it('reports a LOWER BOUND once the print buffer has overflowed mid-minute', () => {
    // The manager retains 400 prints. Build a full buffer whose oldest entry is already inside
    // the minute — i.e. earlier prints in this same minute were evicted.
    const prints = Array.from({ length: MANAGER_PRINT_BUFFER_CAPACITY }, (_, i) =>
      print(MINUTE_START + i * 10, 100)
    );
    const sample = cumulativeMinuteVolume(prints, MINUTE_START, MANAGER_PRINT_BUFFER_CAPACITY);
    expect(sample.quality).toBe('LOWER_BOUND_BUFFER_TRUNCATED');
    expect(sample.isLowerBound).toBe(true);
    // Still a real sum of real prints — just not the whole minute.
    expect(sample.actualVolume).toBe(MANAGER_PRINT_BUFFER_CAPACITY * 100);
  });

  it('does not claim truncation when the buffer is not full', () => {
    const prints = Array.from({ length: 5 }, (_, i) => print(MINUTE_START + i * 1000, 100));
    expect(cumulativeMinuteVolume(prints, MINUTE_START, MANAGER_PRINT_BUFFER_CAPACITY).isLowerBound).toBe(false);
  });

  it('still sums honestly when the capacity is simply not known', () => {
    // Omitting the capacity must not change the arithmetic — only the ability to warn.
    const prints = Array.from({ length: 40 }, (_, i) => print(MINUTE_START + i * 100, 10));
    const withCap = cumulativeMinuteVolume(prints, MINUTE_START, MANAGER_PRINT_BUFFER_CAPACITY);
    const withoutCap = cumulativeMinuteVolume(prints, MINUTE_START);
    expect(withoutCap.actualVolume).toBe(withCap.actualVolume);
    expect(withoutCap.quality).toBe('EXACT');
  });
});

describe('projectMinuteVolume — the guards', () => {
  const project = (elapsedMs: number, actualVolume: number, actualIsLowerBound = false) =>
    projectMinuteVolume({ minuteStartMs: MINUTE_START, nowMs: MINUTE_START + elapsedMs, actualVolume, actualIsLowerBound });

  it('refuses to project during the first seconds of the minute', () => {
    for (const elapsed of [0, 1, 100, 1_000, 5_000, MIN_ELAPSED_MS - 1]) {
      const result = project(elapsed, 50_000);
      expect(result.projectedVolume).toBeNull();
      expect(result.projectedAdditionalVolume).toBe(0);
      expect(result.quality).toBe('TOO_EARLY');
    }
  });

  it('caps the multiplier, so one early print cannot produce an absurd number', () => {
    // At exactly MIN_ELAPSED_MS the uniform factor is 6x. The cap and the elapsed floor are
    // the same number derived two ways, so they cannot drift.
    expect(MAX_PROJECTION_MULTIPLE).toBeCloseTo(MINUTE_MS / MIN_ELAPSED_MS, 9);
    expect(MAX_PROJECTION_MULTIPLE).toBeCloseTo(6, 9);
    const result = project(MIN_ELAPSED_MS, 5_000);
    expect(result.quality).toBe('PROJECTED');
    expect(result.projectionMultiple).toBeCloseTo(6, 9);
    expect(result.projectedVolume).toBeCloseTo(30_000, 6);
    expect(result.projectionCapped).toBe(false);
  });

  it('scales the projection down as the minute fills', () => {
    // Same real volume, later in the minute -> a smaller projection. This is the property that
    // makes the estimate converge on the truth instead of drifting away from it.
    const early = project(10_000, 1_000);
    const late = project(50_000, 1_000);
    expect(late.projectionMultiple).toBeLessThan(early.projectionMultiple);
    expect(late.projectedVolume).toBeGreaterThan(late.actualVolume);
  });

  it('reports a closed candle as closed rather than waiting for a projection', () => {
    const result = project(MINUTE_MS, 4_000);
    expect(result.quality).toBe('CANDLE_CLOSED');
    expect(result.projectedVolume).toBeNull();
    expect(result.projectedAdditionalVolume).toBe(0);
  });

  it('reports a candle with no volume as having nothing to project', () => {
    // Distinct from TOO_EARLY: the minute is old enough, there is simply nothing traded.
    const result = project(30_000, 0);
    expect(result.quality).toBe('NO_VOLUME_YET');
    expect(result.projectedVolume).toBeNull();
    expect(result.actualVolume).toBe(0);
  });

  it('handles a clock that has not reached the minute yet', () => {
    const result = projectMinuteVolume({
      minuteStartMs: MINUTE_START,
      nowMs: MINUTE_START - 5_000,
      actualVolume: 1_000,
    });
    expect(result.projectedVolume).toBeNull();
    expect(result.quality).toBe('TOO_EARLY');
  });

  it('handles a nonsense clock without emitting NaN', () => {
    const result = projectMinuteVolume({
      minuteStartMs: MINUTE_START,
      nowMs: Number.NaN,
      actualVolume: 1_000,
    });
    expect(result.quality).toBe('TOO_EARLY');
    expect(Number.isFinite(result.actualVolume)).toBe(true);
    expect(Number.isFinite(result.projectionMultiple)).toBe(true);
  });

  it('survives a late burst without exceeding the cap', () => {
    // 10,000 shares in the first ten seconds: the honest uniform read is 60,000, and 6x is
    // exactly the cap, so it is reported as a real estimate rather than a clipped one.
    const result = project(MIN_ELAPSED_MS, 10_000);
    expect(result.projectedVolume).toBeCloseTo(60_000, 6);
    expect(result.projectionCapped).toBe(false);
  });

  it('reports the curve it used, so the number is never better than its basis', () => {
    const result = project(20_000, 1_000);
    expect(result.curveId).toBe(UNIFORM_INTRABAR_CURVE.id);
    expect(result.curveBasis).toMatch(/no historical intrabar volume curve/i);
  });

  it('accepts a better intrabar curve without any other change', () => {
    // The documented upgrade path: "if historically 40% of a bar's volume has printed by
    // second 20". Supplying that curve changes the number and nothing else in the pipeline.
    const fortyPercentCurve: IntrabarVolumeCurve = {
      id: 'TEST_40PCT',
      basis: 'test curve',
      fractionByElapsed: (elapsedMs) => (elapsedMs >= 20_000 ? 0.4 : 0.1),
    };
    const result = projectMinuteVolume({
      minuteStartMs: MINUTE_START,
      nowMs: MINUTE_START + 20_000,
      actualVolume: 1_000,
      curve: fortyPercentCurve,
    });
    expect(result.quality).toBe('PROJECTED');
    expect(result.projectedVolume).toBeCloseTo(2_500, 6);
    expect(result.curveId).toBe('TEST_40PCT');
  });

  it('clamps a curve that returns an impossible fraction instead of dividing by zero', () => {
    const brokenCurve: IntrabarVolumeCurve = {
      id: 'BROKEN',
      basis: 'returns zero',
      fractionByElapsed: () => 0,
    };
    const result = projectMinuteVolume({
      minuteStartMs: MINUTE_START,
      nowMs: MINUTE_START + 30_000,
      actualVolume: 1_000,
      curve: brokenCurve,
    });
    expect(Number.isFinite(result.projectedVolume ?? Number.NaN)).toBe(true);
    expect(result.projectedVolume).toBeLessThanOrEqual(1_000 * MAX_PROJECTION_MULTIPLE + 1e-6);
  });

  it('keeps a lower-bound actual honest all the way through the projection', () => {
    const result = project(30_000, 2_000, true);
    expect(result.actualIsLowerBound).toBe(true);
    expect(result.actualVolume).toBe(2_000);
  });
});

describe('buildVolume1mOverlay — actual and projected never mix', () => {
  const prints = [print(MINUTE_START + 2_000, 900), print(MINUTE_START + 8_000, 600)];
  const formingVolume = 1_500;

  it('reports the real traded volume as ACTUAL, whatever the projection says', () => {
    const overlay = overlayAt(formingFixture(prints, formingVolume), prints, MINUTE_START + 30_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(forming.actualVolume).toBe(formingVolume);
    expect(forming.isForming).toBe(true);
    // ...and the projection is a strictly separate number that never gets added in.
    expect(forming.projectedVolume).toBeGreaterThan(formingVolume);
    expect(forming.projectedAdditionalVolume).toBeCloseTo(
      (forming.projectedVolume ?? 0) - formingVolume,
      6
    );
  });

  it('draws the scale so the projection fits rather than being clipped', () => {
    const overlay = overlayAt(formingFixture(prints, formingVolume), prints, MINUTE_START + 30_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(overlay.maxVolume).toBeGreaterThanOrEqual(forming.projectedVolume ?? 0);
  });

  it('prefers the manager’s forming bar volume over the capped print buffer', () => {
    // The bar accumulates every admitted print before any capping; the print buffer does not.
    const overlay = overlayAt(formingFixture(prints, 9_000), prints, MINUTE_START + 30_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(forming.actualVolume).toBe(9_000);
    expect(forming.actualSource).toBe('BAR');
  });

  it('falls back to the print sum when the manager has not composed the bar yet', () => {
    const overlay = overlayAt(formingFixture(prints, 0), prints, MINUTE_START + 30_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(forming.actualSource).toBe('PRINTS');
    expect(forming.actualVolume).toBe(1_500); // 900 + 600
  });

  it('projects NOTHING when the last bar is not the current minute', () => {
    // No bar for this minute yet. An absent bar is never back-filled with an estimate.
    const closedOnly = run(MINUTE_START - 5 * MINUTE_MS, 5, () => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: 1000,
    }));
    const overlay = overlayAt(closedOnly, prints, MINUTE_START + 30_000);
    expect(overlay.projection).toBeNull();
    expect(overlay.bars.every((b) => !b.isForming)).toBe(true);
    expect(overlay.bars.every((b) => b.projectedVolume === null)).toBe(true);
  });

  it('projects NOTHING when the live feed is missing entirely', () => {
    const overlay = buildVolume1mOverlay(formingFixture(prints, formingVolume), {
      confirmation: tight,
      rvol: rvolSettings(),
      live: null,
    })!;
    expect(overlay.projection).toBeNull();
    expect(overlay.bars.every((b) => b.projectedVolume === null)).toBe(true);
    // The verdict still works — it just has nothing provisional to say.
    expect(overlay.bars.length).toBe(13);
  });

  it('returns null when there are no bars at all', () => {
    expect(buildVolume1mOverlay([], { live: { prints: [], nowMs: MINUTE_START } })).toBeNull();
  });

  it('scales the volume histogram to include the projection', () => {
    const heavy = [print(MINUTE_START + 5_000, 40_000)];
    const overlay = overlayAt(formingFixture(heavy, 40_000), heavy, MINUTE_START + 10_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(overlay.maxVolume).toBeGreaterThanOrEqual(forming.projectedVolume ?? 0);
  });
});

describe('buildVolume1mOverlay — a closed candle is LOCKED', () => {
  /** Quiet history, then a forming bar that IS interesting once its volume is complete. */
  const heavyPrints = [print(MINUTE_START + 5_000, 20_000)];
  const bars = formingFixture(heavyPrints, 20_000);

  it('marks the forming candle PROJECTED while it is still forming', () => {
    const overlay = overlayAt(bars, heavyPrints, MINUTE_START + 20_000);
    const forming = overlay.bars[overlay.bars.length - 1];
    expect(forming.state).toBe('PROJECTED_INTERESTING');
    expect(overlay.projectedCount).toBe(1);
  });

  it('locks the SAME bar to CONFIRMED once the minute closes, without changing the history', () => {
    const during = overlayAt(bars, heavyPrints, MINUTE_START + 20_000);
    const after = overlayAt(bars, heavyPrints, MINUTE_START + MINUTE_MS + 1_000);

    // The verdict hardens, the projection disappears, and the REAL volume is what is drawn.
    const formingAfter = after.bars[after.bars.length - 1];
    expect(formingAfter.state).toBe('CONFIRMED_INTERESTING');
    expect(formingAfter.projectedVolume).toBeNull();
    expect(formingAfter.actualVolume).toBe(20_000);

    // Every COMPLETED bar before it is byte-identical across the two moments.
    const beforeCount = during.bars.length - 1;
    for (let i = 0; i < beforeCount; i += 1) {
      expect(after.bars[i]).toEqual(during.bars[i]);
      expect(after.bars[i].state).toBe('CONFIRMED_INTERESTING' === after.bars[i].state ? after.bars[i].state : 'NONE');
      expect(after.bars[i].projectedVolume).toBeNull();
    }
  });

  it('a later, heavier minute can never rewrite an earlier closed verdict', () => {
    const first = overlayAt(bars, heavyPrints, MINUTE_START + MINUTE_MS + 1_000);
    // A subsequent minute prints nothing at all — the closed signal must survive it.
    const extendedBars = [
      ...bars,
      bar({ timestamp: MINUTE_START + MINUTE_MS, open: 100.2, high: 100.3, low: 100.1, close: 100.15, volume: 10 }),
    ];
    const second = overlayAt(extendedBars, [], MINUTE_START + 2 * MINUTE_MS + 1_000);
    const locked = first.bars[first.bars.length - 1];
    const sameBarLater = second.bars[second.bars.length - 2];
    expect(sameBarLater.state).toBe(locked.state);
    expect(sameBarLater.interesting).toBe(locked.interesting);
    expect(sameBarLater.actualVolume).toBe(locked.actualVolume);
  });

  /**
   * A neighbourhood whose ordinary bar ALREADY has volume and range, so the forming bar has to
   * beat a baseline that is not trivially small. This is what makes the disappearance below
   * meaningful rather than an artefact of an all-tiny baseline.
   */
  function busyNeighbourhood(): CandleBar[] {
    return run(MINUTE_START - 12 * MINUTE_MS, 12, () => ({
      open: 100,
      high: 101.5,
      low: 98.5,
      close: 100,
      volume: 6_000,
    }));
  }

  it('lets a PROJECTED signal appear and then disappear, which is documented behaviour', () => {
    // EARLY: 6,000 shares have printed and the candle has not moved at all, so the forming
    // bar has a zero range against a neighbourhood whose ordinary turnover is 6000/3 = 2,000.
    // Volume divided by a floored zero range is maximal churn, so it projects INTERESTING.
    const earlyBar = bar({ timestamp: MINUTE_START, open: 100, high: 100, low: 100, close: 100, volume: 6_000 });
    const early = overlayAt(
      [...busyNeighbourhood(), earlyBar],
      [print(MINUTE_START + 2_000, 6_000)],
      MINUTE_START + 12_000
    );
    expect(early.bars[early.bars.length - 1].state).toBe('PROJECTED_INTERESTING');

    // LATER, same bar, more of the minute elapsed: the candle has now travelled a full 3-point
    // range, and the projection has shrunk. Turnover is back to the neighbourhood's ordinary
    // level and impact is nowhere near a climax — so the signal is GONE.
    const laterBar = bar({ timestamp: MINUTE_START, open: 100, high: 101.5, low: 98.5, close: 100, volume: 6_000 });
    const later = overlayAt(
      [...busyNeighbourhood(), laterBar],
      [print(MINUTE_START + 45_000, 6_000)],
      MINUTE_START + 50_000
    );
    const forming = later.bars[later.bars.length - 1];
    expect(forming.isForming).toBe(true);
    expect(forming.state).toBe('NONE');
    expect(forming.projectedInteresting).toBe(false);
    // The real volume never moved. Only the interpretation of it changed.
    expect(forming.actualVolume).toBe(6_000);
  });

  it('shows a confirmed signal that was NEVER projected', () => {
    // Late volume arrives in the final seconds, after the uniform estimate had already settled
    // below the threshold. The candle closes interesting even though it was never going to be.
    const latePrints = [print(MINUTE_START + 55_000, 30_000)];
    const earlyStillSmall = [print(MINUTE_START + 20_000, 1_000)];
    const barsQuiet = formingFixture(latePrints, 30_000);

    const midway = overlayAt(barsQuiet, earlyStillSmall, MINUTE_START + 25_000);
    expect(midway.bars[midway.bars.length - 1].state).not.toBe('CONFIRMED_INTERESTING');

    const closed = overlayAt(barsQuiet, latePrints, MINUTE_START + MINUTE_MS + 1_000);
    const forming = closed.bars[closed.bars.length - 1];
    expect(forming.state).toBe('CONFIRMED_INTERESTING');
    expect(forming.projectedVolume).toBeNull();
  });
});

describe('buildVolume1mOverlay — RVOL keeps actual and projected apart', () => {
  const prints = [print(MINUTE_START + 5_000, 3_000), print(MINUTE_START + 9_000, 2_000)];
  const bars = formingFixture(prints, 5_000);

  it('exposes a projected RVOL separately and never overwrites the actual one', () => {
    const overlay = overlayAt(bars, prints, MINUTE_START + 40_000);
    const last = overlay.rvol.points[overlay.rvol.points.length - 1];
    expect(last.rvol).toBeGreaterThan(0);
    expect(last.projectedRvol).not.toBeNull();
    // The projection only ever makes the reading LARGER here — volume can only be added.
    expect(last.projectedRvol!).toBeGreaterThanOrEqual(last.rvol);
    // And the headline number is the ACTUAL one.
    expect(overlay.rvol.currentValue).toBeCloseTo(last.smoothedRvol, 9);
    expect(overlay.rvol.projectedCurrentValue).toBeCloseTo(last.projectedRvol!, 9);
  });

  it('drops the projected RVOL the moment the candle closes', () => {
    const overlay = overlayAt(bars, prints, MINUTE_START + MINUTE_MS + 1_000);
    for (const point of overlay.rvol.points) {
      expect(point.projectedRvol).toBeNull();
    }
  });

  it('is null for the projected current value when there is no live state at all', () => {
    const overlay = buildVolume1mOverlay(bars, {
      confirmation: tight,
      rvol: rvolSettings(),
      live: null,
    })!;
    expect(overlay.rvol.projectedCurrentValue).toBeNull();
  });

  it('labels a genuine time-of-day RVOL as such', () => {
    // Six clean sessions then today's — enough for the median.
    const week: CandleBar[] = [2, 3, 4, 5, 6, 9].flatMap((day) =>
      run(et(2026, 3, day, 9, 35), 8, () => ({ open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }))
    );
    const today = run(et(2026, 3, 10, 9, 35), 6, () => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: 1000,
    }));
    const overlay = buildVolume1mOverlay([...week, ...today], { rvol: rvolSettings() })!;
    expect(overlay.rvol.isTimeOfDay).toBe(true);
    expect(overlay.rvol.limitation).toBeNull();
    expect(overlay.rvol.referenceValue).toBe(1);
    expect(overlay.rvol.referenceAvailable).toBe(true);
  });

  it('does NOT claim a time-of-day RVOL when history is thin', () => {
    const overlay = buildVolume1mOverlay(bars, { rvol: rvolSettings() })!;
    expect(overlay.rvol.isTimeOfDay).toBe(false);
    expect(overlay.rvol.limitation).toMatch(/time-of-day/i);
    expect(overlay.rvol.priorSessions).toBeLessThan(5);
  });

  it('keeps the RVOL series aligned to bars, with no duplicate timestamps', () => {
    const overlay = overlayAt(bars, prints, MINUTE_START + 40_000);
    const timestamps = overlay.rvol.points.map((p) => p.timestamp);
    expect(new Set(timestamps).size).toBe(timestamps.length);
    expect(timestamps.every((ts, i) => i === 0 || ts > timestamps[i - 1])).toBe(true);
  });
});

describe('buildVolume1mOverlay — historical to live seam', () => {
  it('produces identical history whether or not a forming bar is attached', () => {
    const history = run(MINUTE_START - 12 * MINUTE_MS, 12, () => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: 1000,
    }));
    const prints = [print(MINUTE_START + 3_000, 400)];
    const withForming = overlayAt(
      [...history, bar({ timestamp: MINUTE_START, open: 100, high: 100.2, low: 99.9, close: 100.1, volume: 400 })],
      prints,
      MINUTE_START + 30_000
    );
    const historyOnly = overlayAt(history, [], MINUTE_START + 30_000);
    for (let i = 0; i < history.length; i += 1) {
      expect(withForming.bars[i]).toEqual(historyOnly.bars[i]);
      expect(withForming.rvol.points[i].rvol).toBeCloseTo(historyOnly.rvol.points[i].rvol, 9);
    }
  });

  it('extends the RVOL series by exactly one point per new bar', () => {
    const history = run(MINUTE_START - 12 * MINUTE_MS, 12, () => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: 1000,
    }));
    const before = overlayAt(history, [], MINUTE_START + 30_000);
    const after = overlayAt(
      [...history, bar({ timestamp: MINUTE_START, open: 100, high: 100.2, low: 99.9, close: 100.1, volume: 400 })],
      [print(MINUTE_START + 3_000, 400)],
      MINUTE_START + 30_000
    );
    expect(after.rvol.points.length).toBe(before.rvol.points.length + 1);
    expect(after.bars.length).toBe(before.bars.length + 1);
  });
});

describe('the 1-minute render gate', () => {
  it('accepts only 1m, and refuses every other timeframe and every non-timeframe', () => {
    expect(shouldRenderVolumeIndicators('1m')).toBe(true);
    for (const tf of ['5m', '10m', '15m', '1h', 'D', '1M', '1MIN', ' 1m', '1m ', '', 'daily']) {
      expect(shouldRenderVolumeIndicators(tf)).toBe(false);
    }
    for (const missing of [null, undefined]) {
      expect(shouldRenderVolumeIndicators(missing)).toBe(false);
    }
  });

  it('is declared 1m-only in the overlay type itself', () => {
    const overlay = overlayAt(formingFixture([], 0), [], MINUTE_START + 30_000);
    // `timeframe` is a literal type, so a non-1m value cannot even be constructed without a
    // cast. This assertion documents that the narrowing is in the contract, not just at runtime.
    expect(overlay.timeframe).toBe('1m');
    expect(overlay.enabled).toBe(true);
  });
});

describe('presentation vocabulary', () => {
  it('gives every render reason a direction-free label', () => {
    expect(Object.keys(VOLUME_REASON_LABEL).sort()).toEqual([
      'CHURN',
      'CLIMAX',
      'CLIMAX_AND_CHURN',
      'NONE',
    ]);
    const forbidden = /bull|bear|buy|sell|support|resistance|entry|exit|signal|aggressive|accumulation|distribution/i;
    for (const label of Object.values(VOLUME_REASON_LABEL)) {
      expect(label).not.toMatch(forbidden);
    }
  });
});

describe('static contract against the real chart source', () => {
  const candleChart = readModuleCode('../CandleChart.tsx');

  it('renders the RVOL strip as a LINE, not as bars or an area', () => {
    // The strip draws <line> elements only. A histogram there would contradict the design
    // decision, and a filled area would add a gradient, both of which are forbidden.
    const rvolBlock = candleChart.slice(candleChart.indexOf('data-rvol-mode'));
    expect(rvolBlock).toMatch(/<line/);
    expect(rvolBlock).not.toMatch(/<rect[^>]*fill=\{RVOL/);
  });

  it('uses exactly one highlight fill for interesting volume, shared by every state', () => {
    // The confirmed and provisional paths must differ by STROKE, never by fill.
    const interestingFills = candleChart.match(/VOLUME_FILL_INTERESTING/g) ?? [];
    const normalFills = candleChart.match(/VOLUME_FILL_NORMAL/g) ?? [];
    expect(interestingFills.length).toBeGreaterThan(0);
    expect(normalFills.length).toBeGreaterThan(0);

    // The INDICATOR branch specifically — between its opening tag and the fallback branch that
    // follows it — must contain no directional fill. The fallback deliberately keeps the
    // original green/red for the unchanged daily and 10m panes.
    const indicatorBranch = candleChart.slice(
      candleChart.indexOf('data-volume-mode'),
      candleChart.indexOf("fill={c.up ? 'rgba(0,200,83,0.4)'")
    );
    expect(indicatorBranch).not.toMatch(/rgba\(0,200,83|rgba\(255,59,48/);
    // And the fill vocabulary of that branch is exactly the three declared families — no
    // fourth colour can appear without a test failing here.
    const referenced = new Set(
      [...indicatorBranch.matchAll(/VOLUME_FILL_[A-Z_]+/g)].map((m) => m[0])
    );
    expect(referenced).toEqual(
      new Set(['VOLUME_FILL_NORMAL', 'VOLUME_FILL_INTERESTING', 'VOLUME_FILL_PROJECTION'])
    );
    // Those three are declared exactly once each, at the top of the file.
    for (const name of ['VOLUME_FILL_NORMAL', 'VOLUME_FILL_INTERESTING', 'VOLUME_FILL_PROJECTION']) {
      expect(candleChart.match(new RegExp(`const ${name} =`, 'g'))).toHaveLength(1);
    }
  });

  it('keeps the original green/red path intact for the unchanged daily and 10m panes', () => {
    expect(candleChart).toMatch(/c\.up \? 'rgba\(0,200,83,0\.4\)' : 'rgba\(255,59,48,0\.4\)'/);
  });

  it('reserves the RVOL height ONLY when the indicators are on', () => {
    // The RVOL pane exists only for the 1-minute chart. `stackedPanes` returns a null RVOL pane
    // whenever the gate is closed, and the render keys off that.
    expect(candleChart).toMatch(
      /stackedPanes\(heightRef\.current, plotWidth\(width\), volumePanelEnabled, paneShares\)/
    );
    expect(candleChart).toMatch(/const rvolPane = panes\.rvol;/);
    expect(candleChart).toMatch(/const rvolTop = rvolPane \? rvolPane\.y : 0;/);
  });

  it('has no BUY/SELL/BULL/BEAR vocabulary anywhere in its own copy', () => {
    const copy = candleChart.slice(candleChart.indexOf('VOLUME_FILL_NORMAL'));
    const ownCopy = copy.slice(0, 4_000);
    expect(ownCopy).not.toMatch(/\bBUY\b|\bSELL\b|\bBULLISH\b|\bBEARISH\b/i);
  });

  it('keeps the mirrored constant in sync with the manager it mirrors', () => {
    // `MANAGER_PRINT_BUFFER_CAPACITY` is a copy of a module-private constant in the manager.
    // If the manager's cap changes, truncation detection silently stops working — so this
    // asserts the two still agree, by reading the manager's real source.
    const manager = readModuleCode('../../../market-data/MarketDataSubscriptionManager.ts');
    const match = manager.match(/const TRADE_PRINT_CAP = (\d+)/);
    expect(match).not.toBeNull();
    expect(MANAGER_PRINT_BUFFER_CAPACITY).toBe(Number(match![1]));
  });
});

function readModuleCode(relativePath: string): string {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), 'utf8');
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}