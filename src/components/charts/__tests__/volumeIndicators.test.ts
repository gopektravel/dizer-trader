/**
 * `volumeConfirmation` + `rvol` — the two pure calculations behind the 1-minute volume
 * indicators.
 *
 * WHAT THESE TESTS ARE FOR
 *
 * These two modules are the part of the feature that future strategy code is meant to read
 * directly, without a DOM or a colour. That makes them the part with the most expensive
 * possible failure mode: a plausible-looking number that quietly means something else. So
 * the assertions here are mostly about what the numbers CANNOT be — not about whether they
 * are large enough.
 *
 * Specifically, the suite rules out:
 *
 *   1. CANDLE DIRECTION REACHING THE VERDICT. `interestingVolume` must be a function of
 *      volume, range and the trailing window only. If `close >= open` could influence it,
 *      the indicator would be a disguised momentum signal wearing a volume costume.
 *
 *   2. THE RAINBOW-MISTAKE OF A RELATIVE RULE. `volume > 2x average` is not implemented and
 *      must stay unimplemented; the tests pin the rolling-median behaviour that replaced it,
 *      including the outlier resistance that a mean could never have.
 *
 *   3. LOOKAHEAD. Each bar's baseline is built only from bars strictly before it. Proven by
 *      mutating the FUTURE and asserting the past does not move.
 *
 *   4. SILENT REWRITING OF INPUTS. The caller's bars must come out of every function exactly
 *      as they went in, including their order.
 *
 *   5. A DISHONEST RVOL. When there are not enough prior sessions for a time-of-day
 *      baseline, the module must SAY SO through a named fallback method, not quietly compute
 *      something else and keep the name.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CandleBar, Timeframe } from '../../../types/marketData';
import { etWallToMs } from '../../../indicators/session';
import {
  CONFIRMATION_WINDOW_BY_TIMEFRAME,
  DEFAULT_CHURN_RATIO,
  DEFAULT_CLIMAX_RATIO,
  calculateVolumeConfirmation,
  confirmationSettings,
  flooredRange,
  median,
  volumeConfirmationState,
  type VolumeConfirmationSettings,
} from '../volumeConfirmation';
import {
  MIN_TOD_SESSIONS,
  calculateRvol,
  groupSessionsByEtDay,
  rvolSettings,
  rollingSlope,
  smoothRvol,
} from '../rvol';
import { FORBIDDEN_VOLUME_LANGUAGE, VOLUME_CONFIRMATION_STATES } from '../volumeProjection';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** A bar's shape, before a timestamp is assigned. */
interface BarShape {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timeframe?: Timeframe;
}

const bar = (spec: BarShape & { timestamp: number }): CandleBar => ({
  symbol: 'TEST',
  timeframe: spec.timeframe ?? '1m',
  timestamp: spec.timestamp,
  open: spec.open,
  high: spec.high,
  low: spec.low,
  close: spec.close,
  volume: spec.volume,
});

/** Absolute ms for an ET wall-clock instant. */
const et = (year: number, month: number, day: number, hour: number, minute: number): number =>
  etWallToMs(year, month, day, hour, minute, 'America/New_York');

/** Evenly spaced 1m timestamps starting at `startMs`. */
const run = (startMs: number, count: number, build: (index: number) => BarShape): CandleBar[] =>
  Array.from({ length: count }, (_, index) => bar({ ...build(index), timestamp: startMs + index * 60_000 }));

/** Settings with a short window, so tests do not each need 20 bars of padding. */
const tight = (overrides: Partial<VolumeConfirmationSettings> = {}): VolumeConfirmationSettings => ({
  ...confirmationSettings('1m'),
  window: 5,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const T0 = et(2026, 3, 2, 9, 35); // Monday, 09:35 ET

/** Steady, unremarkable volume. Nothing here should ever be flagged. */
const QUIET = run(T0, 12, () => ({ open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }));

/** Quiet narrow bars, then one heavy bar that ALSO travelled a long way -> CLIMAX. */
const CLIMAX_BOOK = run(T0, 12, (i) =>
  i === 11
    ? { open: 100, high: 104, low: 100, close: 103.9, volume: 6000 }
    : { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }
);

/** Quiet WIDE bars, then one heavy bar that went NOWHERE -> CHURN. */
const CHURN_BOOK = run(T0, 12, (i) =>
  i === 11
    ? { open: 100, high: 100.25, low: 99.75, close: 100.1, volume: 6000 }
    : { open: 95, high: 105, low: 95, close: 105, volume: 1000 }
);

describe('volumeConfirmation — the classifier', () => {
  it('leaves ordinary volume alone', () => {
    const series = calculateVolumeConfirmation(QUIET, tight());
    expect(series.interestingCount).toBe(0);
    // The quiet book still produces real diagnostics — the answer is "ordinary", not "unknown".
    for (const point of series.points.filter((p) => p.status === 'OK')) {
      expect(point.reason).toBe('NONE');
      expect(point.interestingVolume).toBe(false);
      expect(point.volumeRatio).toBeGreaterThan(0);
      expect(point.volumeRatio).toBeLessThan(1.5);
    }
  });

  it('flags a heavy bar that also moved price as CLIMAX', () => {
    const series = calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    const last = series.points[series.points.length - 1];
    expect(last.interestingVolume).toBe(true);
    expect(last.reason).toBe('CLIMAX');
    expect(last.climaxRatio).toBeGreaterThanOrEqual(DEFAULT_CLIMAX_RATIO);
    // The same bar is NOT churn: its turnover barely moved. This is the distinction that
    // `volume > 2x average` throws away entirely.
    expect(last.churnRatio).toBeLessThan(DEFAULT_CHURN_RATIO);
  });

  it('flags a heavy bar that did not move price as CHURN', () => {
    const series = calculateVolumeConfirmation(CHURN_BOOK, tight());
    const last = series.points[series.points.length - 1];
    expect(last.interestingVolume).toBe(true);
    expect(last.reason).toBe('CHURN');
    expect(last.churnRatio).toBeGreaterThanOrEqual(DEFAULT_CHURN_RATIO);
    expect(last.climaxRatio).toBeLessThan(DEFAULT_CLIMAX_RATIO);
  });

  it('reproduces Better Volume criterion 3 exactly: turnover against its trailing median', () => {
    // Hand-checkable numbers, so a regression in the churn maths cannot hide behind a
    // threshold change. Baseline turnover is 1000/10 = 100 on every quiet bar; the event bar
    // is 6000/0.5 = 12,000, i.e. 120x.
    const series = calculateVolumeConfirmation(CHURN_BOOK, tight());
    const last = series.points[series.points.length - 1];
    expect(last.range).toBeCloseTo(0.5, 6);
    expect(last.turnover).toBeCloseTo(6000 / 0.5, 6);
    expect(last.churnRatio).toBeCloseTo(120, 6);
  });

  it('treats a flat bar carrying real volume as maximal churn rather than dividing by zero', () => {
    // high === low. Real absorption: two sides meeting on one price.
    const book = run(T0, 8, (i) =>
      i === 7
        ? { open: 100, high: 100, low: 100, close: 100, volume: 4000 }
        : { open: 95, high: 105, low: 95, close: 105, volume: 1000 }
    );
    const series = calculateVolumeConfirmation(book, tight());
    const last = series.points[series.points.length - 1];
    expect(Number.isFinite(last.turnover)).toBe(true);
    expect(last.churnRatio).toBeGreaterThan(DEFAULT_CHURN_RATIO);
    expect(last.interestingVolume).toBe(true);
  });

  it('reports low volume as a diagnostic without treating it as an event', () => {
    const book = run(T0, 8, (i) =>
      i === 7
        ? { open: 100, high: 100.5, low: 99.5, close: 100, volume: 80 }
        : { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }
    );
    const series = calculateVolumeConfirmation(book, tight());
    const last = series.points[series.points.length - 1];
    // Better Volume's "low volume" is a real reading and is exposed...
    expect(last.lowVolumeRatio).toBeLessThan(0.2);
    // ...but the UI contract is binary NORMAL / INTERESTING, so it is not a highlight.
    expect(last.interestingVolume).toBe(false);
    expect(last.reason).toBe('NONE');
  });

  it('stays OUTSTANDING against one prior outlier, which a mean-based rule could not do', () => {
    // The failure mode this replaces: `volume > 2 x average` is contaminated by the very
    // event it is trying to find. A 40,000-share bar inside the window drags a 20-bar mean
    // far above the 9,000-share bar that is genuinely extreme today, so the real event is
    // the one that gets missed. Against a MEDIAN the window sits at 1,000 and the event bar
    // reads 18x.
    const book = run(T0, 12, (i) => {
      if (i === 2) return { open: 100, high: 101, low: 99, close: 100, volume: 40_000 };
      if (i === 11) return { open: 100, high: 102, low: 100, close: 101.9, volume: 9000 };
      return { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 };
    });
    const series = calculateVolumeConfirmation(book, tight());
    const last = series.points[series.points.length - 1];
    expect(last.climaxRatio).toBeCloseTo(18, 6);
    expect(last.interestingVolume).toBe(true);
  });

  it('keeps a quiet book quiet even when its own largest bar is the book maximum', () => {
    // A flat book must not manufacture an alarm. If the rule were absolute, the biggest bar
    // of an uneventful book would always look like an event.
    const book = run(T0, 12, (i) => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: i === 11 ? 1200 : 1000,
    }));
    const series = calculateVolumeConfirmation(book, tight());
    expect(series.interestingCount).toBe(0);
  });

  it('starts in WARMUP and reports how many bars it had', () => {
    const series = calculateVolumeConfirmation(QUIET, tight({ window: 5 }));
    expect(series.points.slice(0, 5).every((p) => p.status === 'WARMUP')).toBe(true);
    expect(series.points[4].samples).toBe(4);
    expect(series.points[5].samples).toBe(5);
    expect(series.points[5].status).toBe('OK');
    expect(series.firstVerdictIndex).toBe(5);
  });

  it('rejects a bar with non-finite OHLCV instead of propagating NaN', () => {
    const book = [
      ...QUIET,
      bar({ timestamp: T0 + 12 * 60_000, open: NaN, high: 1, low: 1, close: 1, volume: 1 }),
    ];
    const series = calculateVolumeConfirmation(book, tight());
    const last = series.points[series.points.length - 1];
    expect(last.status).toBe('INVALID_BAR');
    expect(last.interestingVolume).toBe(false);
    expect(Number.isFinite(last.climaxRatio)).toBe(true);
  });

  it('reports ratio 1 rather than Infinity when the trailing window has no denominator', () => {
    // A run of zero-volume bars has a median of 0. Dividing by it would flag the next
    // ordinary bar as an infinite event.
    const book = run(T0, 8, (i) => ({
      open: 100,
      high: 100.5,
      low: 99.5,
      close: 100,
      volume: i < 7 ? 0 : 500,
    }));
    const series = calculateVolumeConfirmation(book, tight());
    const last = series.points[series.points.length - 1];
    expect(last.climaxRatio).toBe(1);
    expect(last.churnRatio).toBe(1);
    expect(last.interestingVolume).toBe(false);
  });

  it('is timeframe-aware through a centralised window table', () => {
    expect(CONFIRMATION_WINDOW_BY_TIMEFRAME['1m']).toBe(20);
    expect(CONFIRMATION_WINDOW_BY_TIMEFRAME.D).toBe(20);
    expect(confirmationSettings('10m').window).toBe(confirmationSettings('1m').window);
    expect(confirmationSettings('1m')).not.toBe(confirmationSettings('D'));
    // Every timeframe in the table, so a new one cannot be forgotten.
    for (const tf of ['1m', '5m', '10m', '15m', '1h', 'D'] as Timeframe[]) {
      expect(Number.isFinite(confirmationSettings(tf).window)).toBe(true);
    }
  });
});

describe('volumeConfirmation — direction independence', () => {
  it('gives an identical verdict to the mirror image of the same bar', () => {
    // Same high, low, volume and therefore the same range; only open/close are swapped. If
    // direction could reach the answer these two would disagree.
    const up = run(T0, 8, (i) =>
      i === 7
        ? { open: 100, high: 104, low: 100, close: 103.9, volume: 6000 }
        : { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }
    );
    const down = up.map((b, i) => (i === 7 ? { ...b, open: b.close, close: b.open } : b));

    const upPoint = calculateVolumeConfirmation(up, tight()).points[7];
    const downPoint = calculateVolumeConfirmation(down, tight()).points[7];

    expect(upPoint.interestingVolume).toBe(downPoint.interestingVolume);
    expect(upPoint.reason).toBe(downPoint.reason);
    expect(upPoint.climaxRatio).toBe(downPoint.climaxRatio);
    expect(upPoint.churnRatio).toBe(downPoint.churnRatio);
    expect(up[7].close).not.toBe(down[7].close);
  });

  it('can flag a positive candle and a negative candle at the same time', () => {
    const bullish = calculateVolumeConfirmation(CLIMAX_BOOK, tight()).points[11];
    const bearish = calculateVolumeConfirmation(
      CHURN_BOOK.map((b, i) => (i === 11 ? { ...b, open: b.close, close: b.open } : b)),
      tight()
    ).points[11];
    expect(bullish.close).toBeGreaterThan(bullish.open);
    expect(bearish.close).toBeLessThan(bearish.open);
    expect(bullish.interestingVolume).toBe(true);
    expect(bearish.interestingVolume).toBe(true);
  });

  it('can flag a rejection candle — swept low, closed back up, heavy volume', () => {
    const book = run(T0, 8, (i) =>
      i === 7
        ? { open: 100, high: 100.2, low: 96, close: 100.1, volume: 6000 }
        : { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }
    );
    const last = calculateVolumeConfirmation(book, tight()).points[7];
    expect(last.low).toBeLessThan(last.open);
    expect(last.close).toBeGreaterThan(last.open);
    expect(last.interestingVolume).toBe(true);
  });

  it('never reads candle direction in the shipped code', () => {
    // A static guarantee about CODE, not about prose: comments are stripped first, because
    // this suite's own module docblock legitimately explains that the direction comparison
    // must not exist. The guarantee is that no executable line contains it.
    const source = readModuleCode('../volumeConfirmation.ts');
    expect(source).not.toMatch(/close\s*>=\s*open/);
    expect(source).not.toMatch(/close\s*>\s*open/);
    expect(source).not.toMatch(/\bisUp\b/);
    expect(source).not.toMatch(/\bup\b\s*[:=]/);
  });
});

describe('volumeConfirmation — determinism, purity and lookahead', () => {
  it('produces identical output for identical input', () => {
    const a = calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    const b = calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    expect(JSON.stringify(a.points)).toBe(JSON.stringify(b.points));
  });

  it('does not change earlier verdicts when FUTURE bars change', () => {
    const base = calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    const mutated = CLIMAX_BOOK.map((b, i) =>
      i > 8 ? { ...b, volume: 9_999_999, high: b.high * 3, low: b.low / 3 } : b
    );
    const after = calculateVolumeConfirmation(mutated, tight());
    for (let i = 0; i <= 8; i += 1) {
      expect(after.points[i].interestingVolume).toBe(base.points[i].interestingVolume);
      expect(after.points[i].climaxRatio).toBe(base.points[i].climaxRatio);
      expect(after.points[i].churnRatio).toBe(base.points[i].churnRatio);
    }
    // ...and the mutation did take effect, so the assertion above is not vacuous.
    expect(after.points[9].climaxRatio).not.toBe(base.points[9].climaxRatio);
  });

  it('does not let a bar raise its own threshold', () => {
    // The window must be built from bars STRICTLY BEFORE the one being judged: a million-share
    // bar at index 7 must not be in the baseline of index 8, and the median must shrug off it.
    const book = run(T0, 10, (i) =>
      i === 7
        ? { open: 100, high: 110, low: 90, close: 109, volume: 1_000_000 }
        : { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000 }
    );
    const series = calculateVolumeConfirmation(book, tight({ window: 5 }));
    expect(series.points[8].interestingVolume).toBe(false);
    expect(series.points[9].interestingVolume).toBe(false);
    expect(series.points[8].climaxRatio).toBeCloseTo(1, 9);
  });

  it('leaves the caller’s bars completely untouched', () => {
    const before = JSON.parse(JSON.stringify(CLIMAX_BOOK));
    const shuffledInput = [...CLIMAX_BOOK].reverse();
    const orderedSnapshot = JSON.parse(JSON.stringify(shuffledInput));
    calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    calculateVolumeConfirmation(shuffledInput, tight());
    expect(JSON.stringify(CLIMAX_BOOK)).toBe(JSON.stringify(before));
    expect(JSON.parse(JSON.stringify(shuffledInput))).toEqual(orderedSnapshot);
  });

  it('echoes raw OHLCV back out unchanged', () => {
    const series = calculateVolumeConfirmation(CLIMAX_BOOK, tight());
    for (let i = 0; i < CLIMAX_BOOK.length; i += 1) {
      const point = series.points[i];
      const source = CLIMAX_BOOK[i];
      expect(point.timestamp).toBe(source.timestamp);
      expect(point.open).toBe(source.open);
      expect(point.high).toBe(source.high);
      expect(point.low).toBe(source.low);
      expect(point.close).toBe(source.close);
      expect(point.volume).toBe(source.volume);
    }
  });

  it('keeps every calculation module free of React, CSS, clocks and randomness', () => {
    for (const file of [
      '../volumeConfirmation.ts',
      '../rvol.ts',
      '../volumeProjection.ts',
      '../volume1mOverlay.ts',
    ]) {
      const source = readModuleCode(file);
      expect(source).not.toMatch(/from\s+'react'/);
      expect(source).not.toMatch(/from\s+'react-dom'/);
      expect(source).not.toMatch(/\.css/);
      expect(source).not.toMatch(/Date\.now\(\)|new Date\(\)/);
      expect(source).not.toMatch(/Math\.random/);
      expect(source).not.toMatch(/document\.|window\./);
    }
  });
});

describe('volumeConfirmation — vocabulary', () => {
  it('exposes only the two-state vocabulary plus one provisional state', () => {
    expect([...VOLUME_CONFIRMATION_STATES]).toEqual([
      'NONE',
      'PROJECTED_INTERESTING',
      'CONFIRMED_INTERESTING',
    ]);
  });

  it('keeps a projection from ever promoting a closed bar', () => {
    // The whole point of the `isClosed` flag: a projected verdict is structurally unable to
    // reach a completed candle, no matter what the caller passes.
    expect(volumeConfirmationState(false, true, true)).toBe('NONE');
    expect(volumeConfirmationState(true, true, true)).toBe('CONFIRMED_INTERESTING');
    expect(volumeConfirmationState(true, null, true)).toBe('CONFIRMED_INTERESTING');
    expect(volumeConfirmationState(false, true, false)).toBe('PROJECTED_INTERESTING');
    expect(volumeConfirmationState(true, true, false)).toBe('PROJECTED_INTERESTING');
    expect(volumeConfirmationState(true, null, false)).toBe('NONE');
  });

  it('names no direction, intent or outcome in its vocabulary', () => {
    for (const word of FORBIDDEN_VOLUME_LANGUAGE) {
      expect(VOLUME_CONFIRMATION_STATES.join(' ')).not.toContain(word);
    }
    // And the render reasons a chart can pick from are equally direction-free.
    for (const reason of ['NONE', 'CLIMAX', 'CHURN', 'CLIMAX_AND_CHURN']) {
      for (const word of FORBIDDEN_VOLUME_LANGUAGE) {
        expect(reason).not.toContain(word);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// RVOL fixtures — several ET sessions at the SAME wall-clock minutes
// ---------------------------------------------------------------------------

/**
 * Consecutive NYSE weekdays in March 2026, so the fixtures never accidentally rely on a
 * Saturday or Sunday being counted as a session.
 */
const WEEKDAYS = [2, 3, 4, 5, 6, 9, 10] as const; // Mon Tue Wed Thu Fri Mon Tue
const TODAY = WEEKDAYS[6]; // 2026-03-10

/** One session: `count` 1m bars from 09:35 ET. */
const sessionOn = (day: number, count: number, volumePerBar: (index: number) => number): CandleBar[] =>
  run(et(2026, 3, day, 9, 35), count, (i) => ({
    open: 100,
    high: 100.5,
    low: 99.5,
    close: 100,
    volume: volumePerBar(i),
  }));

/** N identical clean sessions. Six by default, which is `MIN_TOD_SESSIONS` for the next one. */
const cleanHistory = (sessions = 6, count = 5): CandleBar[] =>
  WEEKDAYS.slice(0, sessions).flatMap((day) => sessionOn(day, count, () => 1000));

describe('rvol — session grouping', () => {
  it('groups bars into ET trading days and skips weekends', () => {
    const buckets = groupSessionsByEtDay([
      ...sessionOn(6, 3, () => 1000), // Friday
      ...run(et(2026, 3, 7, 10, 0), 3, () => ({ open: 100, high: 101, low: 99, close: 100, volume: 500 })), // Sat
      ...run(et(2026, 3, 8, 10, 0), 3, () => ({ open: 100, high: 101, low: 99, close: 100, volume: 500 })), // Sun
      ...sessionOn(9, 3, () => 1000), // Monday
    ]);
    expect(buckets.map((b) => b.tradingDayKey)).toEqual(['2026-03-06', '2026-03-09']);
  });

  it('excludes supplied holidays from the session count', () => {
    expect(groupSessionsByEtDay(cleanHistory(6, 3), rvolSettings())).toHaveLength(6);
    const buckets = groupSessionsByEtDay(cleanHistory(6, 3), rvolSettings(), new Set(['2026-03-04']));
    expect(buckets.map((b) => b.tradingDayKey)).not.toContain('2026-03-04');
    expect(buckets).toHaveLength(5);
  });

  it('does not reorder the caller’s array', () => {
    const input = sessionOn(2, 3, () => 1000).reverse();
    const snapshot = JSON.parse(JSON.stringify(input));
    groupSessionsByEtDay(input);
    expect(input).toEqual(snapshot);
  });
});

describe('rvol — time-of-day normalisation', () => {
  it('approaches 1.0 across the session when history is identical', () => {
    const series = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 5, () => 1000)],
      rvolSettings()
    );
    expect(series.method).toBe('TIME_OF_DAY');
    expect(series.status).toBe('OK');
    expect(series.limitation).toBeNull();
    expect(series.priorSessions).toBeGreaterThanOrEqual(MIN_TOD_SESSIONS);
    for (const point of series.points) {
      expect(point.rvol).toBeCloseTo(1, 6);
    }
  });

  it('measures participation against the SAME wall-clock minute, not the whole day', () => {
    // Today's 09:36 bar triples. The denominator for 09:36 is the historical CUMULATIVE
    // volume through 09:36 (2,000), not the historical daily total — so this is a genuine
    // time-of-day comparison and the ratio is a readable 2.5.
    const series = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 3, (i) => (i === 1 ? 4000 : 1000))],
      rvolSettings()
    );
    const today = series.points.filter((p) => p.tradingDayKey === '2026-03-10');
    expect(today[0].rvol).toBeCloseTo(1, 6);
    expect(today[1].rvol).toBeCloseTo(2.5, 6);
    expect(today[1].rvol).toBeGreaterThan(1);
  });

  it('moves DOWN when participation contracts', () => {
    const series = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 3, (i) => (i === 1 ? 200 : 1000))],
      rvolSettings()
    );
    const today = series.points.filter((p) => p.tradingDayKey === '2026-03-10');
    expect(today[1].rvol).toBeLessThan(1);
    expect(today[1].rvol).toBeCloseTo(0.6, 6);
  });

  it('never uses a future session as a baseline', () => {
    // The final session is 9x heavier than all history. If LATER sessions could leak
    // backwards, or if the calm days ahead of it were allowed to dilute the baseline, the
    // reading would not be 9x.
    const series = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 5, () => 9000)],
      rvolSettings()
    );
    const first = series.points.find((p) => p.tradingDayKey === '2026-03-10');
    expect(first).toBeDefined();
    expect(first!.rvol).toBeCloseTo(9, 6);
  });

  it('does not move an earlier point when a later session is appended', () => {
    const before = calculateRvol(cleanHistory(6, 5), rvolSettings());
    const after = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 5, () => 7777)],
      rvolSettings()
    );
    const cut = before.points.length;
    for (let i = 0; i < cut; i += 1) {
      expect(after.points[i].rvol).toBeCloseTo(before.points[i].rvol, 9);
      expect(after.points[i].smoothedRvol).toBeCloseTo(before.points[i].smoothedRvol, 9);
    }
  });

  it('exposes the per-bar form alongside the cumulative one', () => {
    // Both were considered; the cumulative form is drawn, the per-bar form is reported so the
    // judgement call in the module docblock is reversible without a rewrite.
    const series = calculateRvol(
      [...cleanHistory(6, 5), ...sessionOn(TODAY, 3, (i) => (i === 1 ? 4000 : 1000))],
      rvolSettings()
    );
    const today = series.points.filter((p) => p.tradingDayKey === '2026-03-10');
    expect(today[1].barRvolRatio).toBeCloseTo(4, 6);
    expect(today[1].baselineSamples).toBe(6);
  });
});

describe('rvol — insufficiency is reported, never disguised', () => {
  it('falls back to a NAMED local trend when there are too few prior sessions', () => {
    const series = calculateRvol([...sessionOn(2, 6, () => 1000), ...sessionOn(3, 6, () => 1000)], rvolSettings());
    expect(series.method).toBe('FALLBACK_LOCAL_TREND');
    expect(series.status).not.toBe('OK');
    expect(series.limitation).toBeTruthy();
    expect(series.limitation).toMatch(/time-of-day/i);
    expect(series.priorSessions).toBeLessThan(MIN_TOD_SESSIONS);
  });

  it('does NOT call the fallback a time-of-day RVOL anywhere', () => {
    const series = calculateRvol(sessionOn(2, 6, () => 1000), rvolSettings());
    expect(series.method).not.toBe('TIME_OF_DAY');
    expect(series.limitation).toMatch(/LOCAL volume trend/i);
  });

  it('still produces a usable local trend, because a shape is the point', () => {
    const rising = calculateRvol(sessionOn(2, 20, (i) => 1000 + i * 200), rvolSettings());
    const falling = calculateRvol(sessionOn(2, 20, (i) => 5000 - i * 200), rvolSettings());
    const lastRising = rising.points[rising.points.length - 1];
    const lastFalling = falling.points[falling.points.length - 1];
    expect(lastRising.smoothedRvol).toBeGreaterThan(1);
    expect(lastFalling.smoothedRvol).toBeLessThan(1);
    expect(lastRising.slope).toBeGreaterThan(0);
    expect(lastFalling.slope).toBeLessThan(0);
  });

  it('reports NO_DATA rather than throwing on an empty series', () => {
    const series = calculateRvol([], rvolSettings());
    expect(series.status).toBe('NO_DATA');
    expect(series.points).toEqual([]);
    expect(series.limitation).toBeTruthy();
  });
});

describe('rvol — smoothing, change and slope', () => {
  it('seeds the EMA with the first real reading instead of easing up from zero', () => {
    const smoothed = smoothRvol([2, 2, 2], 0.3);
    expect(smoothed[0]).toBe(2);
    expect(smoothed[2]).toBeCloseTo(2, 9);
  });

  it('is deterministic and stays inside the input range', () => {
    const values = [1, 1.4, 0.8, 2.2, 1.1];
    const a = smoothRvol(values, 0.3);
    const b = smoothRvol(values, 0.3);
    expect(a).toEqual(b);
    for (const value of a) {
      expect(value).toBeGreaterThanOrEqual(Math.min(...values) - 1e-9);
      expect(value).toBeLessThanOrEqual(Math.max(...values) + 1e-9);
    }
  });

  it('responds within a few bars rather than over-smoothing momentum away', () => {
    // A heavy EMA would still be below 1.2 here; a light one is already well past it.
    const smoothed = smoothRvol([1, 1, 1, 1, 4], 0.3);
    expect(smoothed[4]).toBeGreaterThan(1.5);
  });

  it('clamps an absurd alpha instead of dividing by zero', () => {
    expect(smoothRvol([1, 2], 0)).toEqual(smoothRvol([1, 2], 0.01));
    expect(Number.isFinite(smoothRvol([1, 2], 5)[1])).toBe(true);
  });

  it('reports positive change and slope for a rising sequence', () => {
    const series = calculateRvol(sessionOn(2, 20, (i) => 1000 + i * 300), rvolSettings());
    const last = series.points[series.points.length - 1];
    expect(last.change).toBeGreaterThan(0);
    expect(last.slope).toBeGreaterThan(0);
  });

  it('reports negative change and slope for a falling sequence', () => {
    const series = calculateRvol(sessionOn(2, 20, (i) => 7000 - i * 300), rvolSettings());
    const last = series.points[series.points.length - 1];
    expect(last.change).toBeLessThan(0);
    expect(last.slope).toBeLessThan(0);
  });

  it('computes a zero slope for a flat sequence', () => {
    const series = calculateRvol(sessionOn(2, 6, () => 1000), rvolSettings());
    const last = series.points[series.points.length - 1];
    expect(last.slope).toBeCloseTo(0, 9);
    expect(last.change).toBeCloseTo(0, 9);
  });

  it('needs only two points for a slope, and reports zero before that', () => {
    expect(rollingSlope([], 10)).toEqual([]);
    expect(rollingSlope([1], 10)).toEqual([0]);
    expect(rollingSlope([1, 2, 3], 10)[2]).toBeCloseTo(1, 9);
    expect(rollingSlope([3, 2, 1], 10)[2]).toBeCloseTo(-1, 9);
  });

  it('exposes baseline and sample information on every point', () => {
    const series = calculateRvol(cleanHistory(4, 5), rvolSettings());
    expect(series.points.length).toBeGreaterThan(0);
    for (const point of series.points) {
      expect(Number.isFinite(point.baseline)).toBe(true);
      expect(Number.isFinite(point.barBaseline)).toBe(true);
      expect(point.minuteOfDay).toBeGreaterThanOrEqual(0);
      expect(point.minuteOfDay).toBeLessThan(1440);
      expect(point.tradingDayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // A 1.0 reference is only claimed where the baseline behind it is genuinely thick enough
      // to compare against. Four sessions cannot clear `minTodSessions` (5) at any point, so this
      // series has no honest reference ANYWHERE — which is the correct answer, and is exactly what
      // the previous hardcoded `true` got wrong.
      expect(point.referenceAvailable).toBe(false);
    }
  });

  it('claims a 1.0 reference only where the baseline really supports it', () => {
    // 7 sessions of 30 bars each: the LAST session has 6 prior sessions, above `minTodSessions`.
    const series = calculateRvol(cleanHistory(7, 30), rvolSettings());
    const minTod = rvolSettings().minTodSessions;
    const firstSession = series.points[0];
    expect(firstSession.tradingDayKey).toBe(series.points[0].tradingDayKey);
    // The very first bar of the chart has NO prior session at its minute of day at all.
    expect(firstSession.baseline).toBe(0);
    expect(firstSession.baselineSamples).toBe(0);
    expect(firstSession.referenceAvailable).toBe(false);
    expect(firstSession.status).toBe('WARMUP');
    // Its `rvol` is still a finite number the line can draw — it is simply not claimed to be true.
    expect(Number.isFinite(firstSession.rvol)).toBe(true);
    expect(firstSession.rvol).toBe(1);

    const lastPoint = series.points[series.points.length - 1];
    expect(lastPoint.baselineSamples).toBeGreaterThanOrEqual(minTod);
    expect(lastPoint.baseline).toBeGreaterThan(0);
    expect(lastPoint.referenceAvailable).toBe(true);
    expect(lastPoint.status).toBe('OK');
  });

  it('says out loud, per point, when the baseline is too thin', () => {
    const series = calculateRvol(cleanHistory(4, 5), rvolSettings());
    const thin = series.points.find((point) => point.status === 'WARMUP');
    expect(thin).toBeDefined();
    expect(thin?.limitation).toMatch(/prior intraday sessions/i);
    expect(thin?.limitation).toContain(String(rvolSettings().minTodSessions));
  });
});

describe('helpers', () => {
  it('median sorts a copy and handles an even count', () => {
    const input = [5, 1, 3];
    expect(median(input)).toBe(3);
    expect(input).toEqual([5, 1, 3]);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  it('range floor is relative, so it behaves the same for a $3 and a $900 stock', () => {
    const cheap = flooredRange(bar({ timestamp: 0, open: 3, high: 3, low: 3, close: 3, volume: 1 }), 1e-6);
    const dear = flooredRange(bar({ timestamp: 0, open: 900, high: 900, low: 900, close: 900, volume: 1 }), 1e-6);
    expect(cheap).toBeCloseTo(3e-6, 12);
    expect(dear).toBeCloseTo(9e-4, 9);
  });
});

// ---------------------------------------------------------------------------
// Static read of a sibling module, for the "no React / no clock" guarantee
// ---------------------------------------------------------------------------

/**
 * Read the real shipped source with comments removed.
 *
 * Asserting against the actual file — rather than a re-export or a test double — is the
 * point: this is a guarantee about the module as shipped. Comments are stripped because the
 * prose in these modules deliberately DISCUSSES the patterns being banned; only executable
 * lines are evidence.
 */
function readModuleCode(relativePath: string): string {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), 'utf8');
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}
