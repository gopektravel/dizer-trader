/**
 * `rvol` — "is participation expanding or contracting around the setup?", as a PURE
 * deterministic calculation over raw OHLCV.
 *
 * ---------------------------------------------------------------------------
 * WHY TIME-OF-DAY NORMALIZATION IS NOT OPTIONAL HERE
 * ---------------------------------------------------------------------------
 *
 * US intraday volume has a strong, structural, repeatable shape across a session: the opening
 * auction dwarfs everything, participation decays through midday, and there is a second,
 * smaller bump into the close. So a plain "this bar's volume vs the recent average" reading
 * answers a question nobody asked — it says "volume is falling" at 10:45 simply because
 * 10:45 is quieter than 09:35, every single day, with nothing whatsoever having happened in
 * the market.
 *
 * The fix is to compare like with like: a bar at 09:35 is compared against what THIS symbol
 * historically does at 09:35. The module implements that directly.
 *
 * ---------------------------------------------------------------------------
 * THE TWO FORMS CONSIDERED
 *
 * (A) PER-BAR RVOL — this bar's volume / median volume of the SAME minute-of-day across prior
 *     sessions. This is literally "09:35 vs historical 09:35". Correct in principle, but on a
 *     1m chart it is extremely noisy: minute-to-minute volume is dominated by whether a news
 *     headline happened to print, so the series flickers hard and the SHAPE — which is the
 *     thing worth looking at — is unreadable. A median over ~9 sessions is still a median over
 *     nine single observations.
 *
 * (B) CUMULATIVE RVOL — cumulative volume from the session open up to and including this
 *     minute-of-day / median of that same cumulative quantity across prior sessions. Still
 *     fully time-of-day normalized (the denominator for 09:35 is small, because historically
 *     09:35 has printed little), but far smoother, because cumulative volume integrates
 *     single-minute noise away.
 *
 * V1 SHIPS (B), and exposes (A) alongside it as `barRvolRatio` so the per-bar reading is
 * available without being what the line draws. This is the single genuine judgement call in
 * this file and it is reversible: both numbers come out of the same pass.
 *
 * ---------------------------------------------------------------------------
 * WHAT DATA IS ACTUALLY AVAILABLE
 *
 * `HISTORICAL_1M_MAX_BARS = 10_000` bounds the manager's retained 1m series, and the deep
 * backfill asks providers for ~10 trading days, so in practice there are usually ~9 PRIOR
 * sessions behind today's bars. That is enough for a median. It is also, honestly, not many:
 * nine samples is a median with real variance, and it is a figure that depends on the
 * provider and the routing pin. So the module does not assume it — it measures what it was
 * given and reports a status. See `RvolStatus`.
 *
 * ---------------------------------------------------------------------------
 * THE FALLBACK IS NAMED DIFFERENTLY ON PURPOSE
 *
 * When there are not enough prior sessions for a time-of-day baseline, this module does NOT
 * quietly substitute another metric and keep calling it RVOL. It switches to
 * `FALLBACK_LOCAL_TREND`, which compares each bar against the trailing window of TODAY'S OWN
 * bars so far. That is a legitimate local volume-trend metric and its shape is meaningful,
 * but it is NOT time-of-day normalized and it says nothing about whether 09:35 is unusual —
 * only about whether the last few minutes were heavier than the minutes before them.
 *
 * The two are reported through different `method` values and the chart draws them differently,
 * so the user is never misled about which one they are reading.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT
 *
 * Pure. Deterministic. No clock (every timestamp comes from the caller), no DOM, no React, no
 * CSS, no store, no randomness. No lookahead: today's bar is compared only against sessions
 * that had already ENDED before it. Raw OHLCV is never mutated — the bars array is copied
 * before it is sorted, and no field of any bar is written.
 */

import type { CandleBar, Timeframe } from '../../types/marketData';
import { ET_TIME_ZONE, etDayKey, etWall } from '../../indicators/session';
import { median } from './volumeConfirmation';

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Prior sessions required before a time-of-day baseline is considered usable.
 *
 * Five is the floor at which a median is worth trusting at all; three samples of a median is
 * the median of three, which says nothing. Dizer usually supplies ~9.
 */
export const MIN_TOD_SESSIONS = 5;

/**
 * EMA weight for `smoothedRvol`, centred and named so the chart and the tests cannot drift.
 *
 * Deliberately LIGHT. Momentum trading needs the turn to be visible on the bar it happens;
 * a heavy EMA would smooth precisely the expansion the user is trying to spot. 0.3 puts
 * roughly two-thirds of the weight on the newest sample.
 */
export const RVOL_SMOOTHING_ALPHA = 0.3;

/** Bars used for the least-squares slope of `smoothedRvol`. */
export const RVOL_SLOPE_WINDOW = 10;

/** Trailing bars used by the fallback's own local baseline. */
export const FALLBACK_LOCAL_WINDOW = 20;

export interface RvolSettings {
  /** Prior sessions required for `TIME_OF_DAY`. */
  minTodSessions: number;
  /** EMA weight for `smoothedRvol`, 0 < a <= 1. */
  smoothingAlpha: number;
  /** Bars in the least-squares slope window. */
  slopeWindow: number;
  /** Trailing bars for `FALLBACK_LOCAL_TREND`. */
  fallbackWindow: number;
  timeZone: string;
}

export function rvolSettings(): RvolSettings {
  return {
    minTodSessions: MIN_TOD_SESSIONS,
    smoothingAlpha: RVOL_SMOOTHING_ALPHA,
    slopeWindow: RVOL_SLOPE_WINDOW,
    fallbackWindow: FALLBACK_LOCAL_WINDOW,
    timeZone: ET_TIME_ZONE,
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Which calculation produced these numbers.
 *
 *   TIME_OF_DAY           — the real thing. Comparable point in the session vs the median of
 *                           that same point across prior sessions. A 1.0 reference line is
 *                           meaningful.
 *   FALLBACK_LOCAL_TREND  — NOT time-of-day normalized. Each bar vs the trailing median of
 *                           today's own bars. A 1.0 reference line is still meaningful (it is
 *                           "normal for the last N minutes") but it is a different fact, and
 *                           the chart labels it differently.
 */
export type RvolMethod = 'TIME_OF_DAY' | 'FALLBACK_LOCAL_TREND';

/** None / insufficient. Never silently downgraded: `method` is the honest label. */
export type RvolStatus = 'OK' | 'WARMUP' | 'NO_DATA';

export interface RvolPoint {
  /** Bar timestamp, echoed unchanged. The join key back to the input bar. */
  timestamp: number;
  timeframe: Timeframe;

  /** ET minute-of-day (0..1439) this bar sits in. The time-of-day bucket. */
  minuteOfDay: number;
  /** ET trading-day key ('YYYY-MM-DD'), echoed for the tooltip. */
  tradingDayKey: string;

  /** Volume actually accounted for at this point (bar volume, or the caller's override). */
  volume: number;
  /** Cumulative volume from the session open through this bar. */
  cumulativeVolume: number;

  /** The headline number. 1.0 = normal participation for this point in the session. */
  rvol: number;
  /** EMA of `rvol`. What the line draws. */
  smoothedRvol: number;
  /** `smoothedRvol` minus the previous `smoothedRvol`. Signed; 0 on the first point. */
  change: number;
  /** Least-squares slope of `smoothedRvol` over the trailing `slopeWindow` points. */
  slope: number;

  /** The per-bar (form A) reading: this bar / median of this minute-of-day, prior sessions. */
  barRvolRatio: number;
  /** Median cumulative volume of prior sessions at this same minute-of-day. The denominator. */
  baseline: number;
  /** Prior sessions that contributed to `baseline` at this point. */
  baselineSamples: number;
  /** Median volume of THIS minute-of-day across prior sessions — the form-A denominator. */
  barBaseline: number;

  method: RvolMethod;
  status: RvolStatus;
  /** True when a 1.0 reference line is a meaningful thing to draw at THIS point. */
  referenceAvailable: boolean;
  /**
   * Why this point cannot be trusted as a true time-of-day RVOL, in words fit for a tooltip. Null
   * when the point is a genuine comparison.
   */
  limitation: string | null;
}

export interface RvolSeries {
  timeframe: Timeframe;
  settings: RvolSettings;
  method: RvolMethod;
  status: RvolStatus;
  points: RvolPoint[];
  /** Prior sessions found in the input bars. The evidence behind `baselineSamples`. */
  sessionsFound: number;
  /** Prior sessions available to build a baseline (today's own session is excluded). */
  priorSessions: number;
  limitation: string | null;
  /**
   * Everything needed to derive ONE MORE point for a forming bar without re-running the whole
   * series. Beta 0.1.8: the live overlay used to re-run `calculateRvol` over the entire series
   * on every tick just to update the last point. This context makes that a constant-time
   * derivation. Absent when the series has no sessions.
   */
  live?: RvolLiveContext;
}

/**
 * The state a forming bar's RVOL point needs, captured from the last full pass.
 *
 * `lastSessionBaseline` is the time-of-day baseline used for the LAST session (built from the
 * sessions before it), `lastRunning` is that session's cumulative volume through its last
 * point, and `lastSessionVolumes` are its per-bar volumes (for the fallback local median).
 */
export interface RvolLiveContext {
  lastSessionBaseline: TodBaseline;
  lastSessionDayKey: string;
  lastRunning: number;
  lastSessionVolumes: number[];
  /** The last point's smoothed value, or null when the last point was a session start. */
  lastSmoothed: number | null;
  /** Index of the last session's first point, so a forming point knows if it starts a session. */
  lastSessionIsCurrentDay: boolean;
}

// ---------------------------------------------------------------------------
// Session grouping
// ---------------------------------------------------------------------------

interface SessionBucket {
  tradingDayKey: string;
  /**
   * RUNNING cumulative volume from the session open, keyed by ET minute-of-day.
   *
   * Sparse by design: a session may be missing bars, and a missing minute must contribute
   * nothing rather than an invented value. Sparse also means a reader must use
   * `cumulativeThrough` (exact lookup, flat across a gap) instead of assuming a value exists
   * for every minute of the day.
   */
  cumulativeByMinute: Map<number, number>;
  /** Per-minute volume keyed by ET minute-of-day. The form-A denominator. */
  volumeByMinute: Map<number, number>;
  /** Bars in chronological order. */
  bars: CandleBar[];
  totalVolume: number;
  /** Running total, carried across bars so `cumulativeByMinute` can store snapshots. */
  running: number;
}

function usable(bar: CandleBar | null | undefined): bar is CandleBar {
  if (!bar) return false;
  return (
    Number.isFinite(bar.timestamp) &&
    Number.isFinite(bar.volume) &&
    bar.volume >= 0 &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close)
  );
}

const minuteOfDay = (ts: number, timeZone: string): number => {
  const wall = etWall(ts, timeZone);
  return wall.hour * 60 + wall.minute;
};

/**
 * Group bars into ET trading days. Weekends and supplied holidays are dropped, matching the
 * existing `calculateVwapHistory` grouping so both indicators agree on what a session is.
 *
 * The input array is copied before sorting — the caller's bars are never reordered.
 */
export function groupSessionsByEtDay(
  bars: readonly CandleBar[],
  settings: RvolSettings = rvolSettings(),
  holidays: ReadonlySet<string> = new Set()
): SessionBucket[] {
  const ordered = bars.filter(usable).slice().sort((a, b) => a.timestamp - b.timestamp);
  const buckets = new Map<string, SessionBucket>();
  for (const bar of ordered) {
    const wall = etWall(bar.timestamp, settings.timeZone);
    if (wall.weekday === 0 || wall.weekday === 6) continue;
    const tradingDayKey = etDayKey(bar.timestamp, settings.timeZone);
    if (holidays.has(tradingDayKey)) continue;
    let bucket = buckets.get(tradingDayKey);
    if (!bucket) {
      bucket = {
        tradingDayKey,
        cumulativeByMinute: new Map(),
        volumeByMinute: new Map(),
        bars: [],
        totalVolume: 0,
        running: 0,
      };
      buckets.set(tradingDayKey, bucket);
    }
    const minute = wall.hour * 60 + wall.minute;
    bucket.totalVolume += bar.volume;
    // Bars arrive in chronological order, so a running total IS the cumulative figure for
    // this point in the session. Storing the snapshot (rather than the per-minute volume) is
    // what makes the denominator for 09:36 mean "everything printed up to 09:36".
    bucket.running += bar.volume;
    bucket.cumulativeByMinute.set(minute, bucket.running);
    bucket.volumeByMinute.set(minute, (bucket.volumeByMinute.get(minute) ?? 0) + bar.volume);
    bucket.bars.push(bar);
  }
  return [...buckets.values()].sort((a, b) => a.tradingDayKey.localeCompare(b.tradingDayKey));
}

/**
 * Cumulative volume of a session at `minute`.
 *
 * The snapshots are stored per minute that the session actually contains, so a lookup is an
 * exact read rather than a scan. A minute the session does not contain yields 0, which is the
 * honest answer: that minute genuinely printed nothing here, so it must not be interpolated
 * into a baseline.
 */
function cumulativeAt(bucket: SessionBucket, minute: number): number {
  return bucket.cumulativeByMinute.get(minute) ?? 0;
}

/**
 * Baseline profile across all PRIOR sessions: for each minute-of-day present in the current
 * session, the median cumulative volume of the prior sessions through that minute, plus the
 * sample count and the per-bar median.
 */
export interface TodBaseline {
  cumulativeByMinute: Map<number, number>;
  samplesByMinute: Map<number, number>;
  barByMinute: Map<number, number>;
  barSamplesByMinute: Map<number, number>;
  priorSessions: number;
}

function buildTodBaseline(prior: readonly SessionBucket[]): TodBaseline {
  const cumulativeLists = new Map<number, number[]>();
  const barLists = new Map<number, number[]>();
  const push = (target: Map<number, number[]>, key: number, value: number): void => {
    const existing = target.get(key);
    if (existing) existing.push(value);
    else target.set(key, [value]);
  };
  for (const bucket of prior) {
    for (const minute of bucket.cumulativeByMinute.keys()) {
      push(cumulativeLists, minute, cumulativeAt(bucket, minute));
      push(barLists, minute, bucket.volumeByMinute.get(minute) ?? 0);
    }
  }
  const baseline: TodBaseline = {
    cumulativeByMinute: new Map(),
    samplesByMinute: new Map(),
    barByMinute: new Map(),
    barSamplesByMinute: new Map(),
    priorSessions: prior.length,
  };
  for (const [minute, values] of cumulativeLists) {
    baseline.cumulativeByMinute.set(minute, median(values));
    baseline.samplesByMinute.set(minute, values.length);
  }
  for (const [minute, values] of barLists) {
    baseline.barByMinute.set(minute, median(values));
    baseline.barSamplesByMinute.set(minute, values.length);
  }
  return baseline;
}

// ---------------------------------------------------------------------------
// Series construction
// ---------------------------------------------------------------------------

export interface RvolOptions {
  /**
   * Volume to account for a given bar, instead of `bar.volume`.
   *
   * This is how the live/projected path works WITHOUT the series ever being rewritten: the
   * caller asks for a second pass with `projectedVolumeFor` to obtain a projected RVOL,
   * alongside the pass that uses the real `bar.volume` for the actual one. Returning `null`
   * means "use `bar.volume` for this bar".
   */
  volumeFor?: (bar: CandleBar) => number | null;
  holidays?: ReadonlySet<string>;
}

/**
 * EMA over the smoothed series, seeded with the first finite value so the line starts at the
 * real reading instead of easing up from zero.
 */
export function smoothRvol(values: readonly number[], alpha: number): number[] {
  return smoothRvolBySession(values, alpha, () => false);
}

/**
 * EMA that RESETS at every session boundary.
 *
 * WHY THE RESET IS A CORRECTNESS FIX, NOT A TASTE CHANGE — MEASURED
 *
 * Cumulative participation is not a continuous quantity: it restarts from near zero at the open of
 * every session. Smoothing the flattened series therefore carried yesterday's CLOSE into today's
 * OPEN and invented a move that never happened. On the real 1-minute SPY series, 9 of 11 sessions
 * opened on a smoothed value visibly different from their own raw value, and the invented opening
 * `change` reached -0.198 and +0.394 — on a line whose whole job is to say whether participation
 * is expanding or contracting, a fabricated drop at every open is worse than no line at all.
 *
 * `isBoundary(i)` marks the FIRST point of a session. Everything downstream — `change`, `slope`,
 * the pane domain — reads the reset series, so the artefact is removed once, here, rather than
 * compensated for in three places.
 */
export function smoothRvolBySession(
  values: readonly number[],
  alpha: number,
  isBoundary: (index: number) => boolean
): number[] {
  const weight = Math.min(1, Math.max(0.01, alpha));
  const out: number[] = [];
  let accumulator: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    if (isBoundary(i)) accumulator = null;
    const value = values[i];
    if (!Number.isFinite(value)) {
      out.push(accumulator ?? 0);
      continue;
    }
    accumulator = accumulator === null ? value : accumulator + weight * (value - accumulator);
    out.push(accumulator);
  }
  return out;
}

/**
 * Least-squares slope of the trailing window, never reaching across a session boundary.
 *
 * `isBoundary(i)` marks the first point of a session; at such an index the window starts fresh
 * there, so a fit can never include a point from a different trading day. Within a session this is
 * identical to `rollingSlope`.
 */
export function rollingSlopeWithinSessions(
  values: readonly number[],
  window: number,
  isBoundary: (index: number) => boolean
): number[] {
  const out = new Array(values.length).fill(0);
  const size = Math.max(2, Math.floor(window));
  for (let i = 0; i < values.length; i += 1) {
    let from = Math.max(0, i + 1 - size);
    if (isBoundary(i)) from = i;
    const slice = values.slice(from, i + 1);
    const n = slice.length;
    if (n < 2) continue;
    const meanX = (n - 1) / 2;
    const meanY = slice.reduce((total, value) => total + value, 0) / n;
    let numerator = 0;
    let denominator = 0;
    for (let k = 0; k < n; k += 1) {
      const dx = k - meanX;
      numerator += dx * (slice[k] - meanY);
      denominator += dx * dx;
    }
    out[i] = denominator === 0 ? 0 : numerator / denominator;
  }
  return out;
}

/** Least-squares slope of the trailing window. Requires 2 points; 0 when fewer. */
export function rollingSlope(values: readonly number[], window: number): number[] {
  const out: number[] = new Array(values.length).fill(0);
  const size = Math.max(2, Math.floor(window));
  for (let i = 0; i < values.length; i += 1) {
    const from = Math.max(0, i + 1 - size);
    const slice = values.slice(from, i + 1);
    const n = slice.length;
    if (n < 2) continue;
    const meanX = (n - 1) / 2;
    const meanY = slice.reduce((total, value) => total + value, 0) / n;
    let numerator = 0;
    let denominator = 0;
    for (let k = 0; k < n; k += 1) {
      const dx = k - meanX;
      numerator += dx * (slice[k] - meanY);
      denominator += dx * dx;
    }
    out[i] = denominator === 0 ? 0 : numerator / denominator;
  }
  return out;
}

/**
 * Build the RVOL series. One point per usable input bar, in chronological order.
 *
 * NO LOOKAHEAD: the baseline for a bar is built only from sessions whose bars all precede
 * that bar's timestamp. When bars from more than one session are present, each session is
 * processed against the sessions strictly before it, so navigating back through history
 * yields the same numbers it would have yielded live.
 */
export function calculateRvol(
  bars: readonly CandleBar[],
  settings: RvolSettings = rvolSettings(),
  options: RvolOptions = {}
): RvolSeries {
  const timeframe: Timeframe = bars[0]?.timeframe ?? '1m';
  const sessions = groupSessionsByEtDay(bars, settings, options.holidays ?? new Set());

  const points: RvolPoint[] = [];
  if (sessions.length === 0) {
    return {
      timeframe,
      settings: { ...settings },
      method: 'FALLBACK_LOCAL_TREND',
      status: 'NO_DATA',
      points,
      sessionsFound: 0,
      priorSessions: 0,
      limitation: 'No usable 1-minute bars to measure participation against.',
    };
  }

  const volumeOf = (bar: CandleBar): number => {
    const override = options.volumeFor?.(bar);
    return typeof override === 'number' && Number.isFinite(override) && override >= 0 ? override : bar.volume;
  };

  let method: RvolMethod = 'FALLBACK_LOCAL_TREND';
  let status: RvolStatus = 'WARMUP';
  // WHY the series is in the fallback, with the threshold that put it there. A limitation the
  // reader cannot check is a decoration; naming the number makes it falsifiable — if the tooltip
  // says "needs 5 prior sessions" and the chart has four, that is verifiable by counting.
  let limitation: string | null =
    `Not enough prior intraday sessions for a time-of-day baseline (needs ${settings.minTodSessions}, ` +
    `found ${sessions.length - 1}); showing a LOCAL volume trend against recent bars instead.`;
  let priorSessions = 0;

  // Decide the method ONCE, from the richest session's available history, so the whole line
  // is one thing. Switching method halfway through a chart would be worse than either.
  const richestPrior = sessions.length - 1;
  priorSessions = richestPrior;
  if (richestPrior >= settings.minTodSessions) {
    method = 'TIME_OF_DAY';
    status = 'OK';
    limitation = null;
  }

  const rawRvol: number[] = [];
  const barRatios: number[] = [];
  /** Index of the first point of each session, so smoothing/slope can refuse to cross it. */
  const sessionStartIndex = new Set<number>();

  // One baseline per session, built ONCE. Rebuilding it per bar is O(bars x sessions x
  // minutes) and turns a 10,000-bar series into tens of millions of map reads.
  const baselines = sessions.map((_, index) =>
    buildTodBaseline(sessions.slice(0, index).filter((s) => s.tradingDayKey < sessions[index].tradingDayKey))
  );

  // Session-local walk state, kept outside the point loop so each point is a pure read.
  let running = 0;
  let localTrail: number[] = [];

  for (let sessionIndex = 0; sessionIndex < sessions.length; sessionIndex += 1) {
    const bucket = sessions[sessionIndex];
    const baseline = baselines[sessionIndex];
    running = 0;
    localTrail = [];
    sessionStartIndex.add(rawRvol.length);
    for (const bar of bucket.bars) {
      const minute = minuteOfDay(bar.timestamp, settings.timeZone);
      const volume = volumeOf(bar);
      running += volume;

      let rvol: number;
      let barRatio: number;
      const denominator = baseline.cumulativeByMinute.get(minute) ?? 0;
      const samplesHere = baseline.samplesByMinute.get(minute) ?? 0;
      if (method === 'TIME_OF_DAY') {
        const barDenominator = baseline.barByMinute.get(minute) ?? 0;
        rvol = denominator > 0 ? running / denominator : 1;
        barRatio = barDenominator > 0 ? volume / barDenominator : 1;
      } else {
        const windowMedian = median(localTrail.slice(-settings.fallbackWindow));
        rvol = windowMedian > 0 ? volume / windowMedian : 1;
        barRatio = rvol;
      }
      localTrail.push(volume);

      // IS THIS POINT'S READING TRUSTWORTHY?
      //
      // The series-level `method` is decided once from the richest session, so early sessions in a
      // scrolled-back chart can be labelled `TIME_OF_DAY` while having almost no history to compare
      // against: on the real 10,000-bar SPY series, 4,800 points (48%) sat on a baseline built from
      // fewer than `minTodSessions` sessions, and 960 of them had NO prior session at that
      // minute-of-day at all — the denominator was literally 0 and `rvol` was forced to exactly
      // 1.0, i.e. "perfectly normal participation", for a point that had no baseline whatsoever.
      //
      // The NUMBER stays 1.0 because a line needs a finite value, but the point no longer claims to
      // be a true time-of-day reading. Absence is reported as absence instead of being dressed up
      // as normality.
      const baselineUsable =
        method !== 'TIME_OF_DAY' ? false : samplesHere >= settings.minTodSessions && denominator > 0;
      const pointStatus: RvolStatus = method !== 'TIME_OF_DAY' ? 'WARMUP' : baselineUsable ? 'OK' : 'WARMUP';

      rawRvol.push(rvol);
      barRatios.push(barRatio);
      points.push({
        timestamp: bar.timestamp,
        timeframe: bar.timeframe,
        minuteOfDay: minute,
        tradingDayKey: bucket.tradingDayKey,
        volume,
        cumulativeVolume: running,
        rvol,
        // Filled in below, once the whole raw series exists and can be smoothed as a unit.
        smoothedRvol: rvol,
        change: 0,
        slope: 0,
        barRvolRatio: barRatio,
        baseline: denominator,
        baselineSamples: samplesHere,
        barBaseline: baseline.barByMinute.get(minute) ?? 0,
        method,
        status: pointStatus,
        // A 1.0 reference only means something where the reading behind it is a genuine
        // time-of-day comparison. In FALLBACK_LOCAL_TREND the denominator is a trailing median of
        // PER-BAR volume, so 1.0 is a different quantity entirely and drawing the same hairline
        // would present a fallback as if it were the real thing.
        referenceAvailable: baselineUsable,
        limitation: pointStatus === 'WARMUP' && method === 'TIME_OF_DAY'
          ? `Fewer than ${settings.minTodSessions} prior sessions had data for this minute of day (${samplesHere} did); this reading is not a true time-of-day comparison.`
          : limitation,
      });
    }
  }

  const smoothed = smoothRvolBySession(rawRvol, settings.smoothingAlpha, (i) => sessionStartIndex.has(i));
  // Slope is computed inside sessions only. A least-squares fit that straddles two sessions is
  // fitting a discontinuity, which is the same defect as the cross-session EMA one level up.
  const slopes = rollingSlopeWithinSessions(smoothed, settings.slopeWindow, (i) => sessionStartIndex.has(i));
  for (let i = 0; i < points.length; i += 1) {
    points[i].smoothedRvol = smoothed[i];
    // `change` is 0 on a session's first point on purpose: there is no previous point IN this
    // session, and borrowing the previous session's close is exactly the artefact removed above.
    const previous = i > 0 && !sessionStartIndex.has(i) ? smoothed[i - 1] : null;
    points[i].change = previous === null ? 0 : smoothed[i] - previous;
    points[i].slope = slopes[i];
  }

  // Live context: enough to derive one more point for a forming bar in constant time.
  const lastSession = sessions[sessions.length - 1];
  const lastSessionPointCount = lastSession ? lastSession.bars.length : 0;
  const lastSmoothedIndex = points.length - 1;
  const live: RvolLiveContext | undefined = lastSession
    ? {
        lastSessionBaseline: baselines[baselines.length - 1],
        lastSessionDayKey: lastSession.tradingDayKey,
        lastRunning: lastSession.running,
        lastSessionVolumes: lastSession.bars.map((bar) => volumeOf(bar)),
        lastSmoothed:
          lastSmoothedIndex >= 0 && !sessionStartIndex.has(lastSmoothedIndex)
            ? smoothed[lastSmoothedIndex]
            : null,
        lastSessionIsCurrentDay: lastSessionPointCount > 0,
      }
    : undefined;

  return {
    timeframe,
    settings: { ...settings },
    method,
    status,
    points,
    sessionsFound: sessions.length,
    priorSessions,
    limitation,
    live,
  };
}

/**
 * Derive ONE RVOL point for a forming bar from a series' live context, without re-running the
 * whole series. Returns null when the forming bar's day does not extend the series' last session
 * (a genuinely new session needs a full pass — the baseline for a new day differs).
 *
 * Beta 0.1.8. This exists because the live overlay rebuilt the entire RVOL series on every
 * market-data tick to change a single point; RVOL is cumulative from the session open and the
 * forming bar is the last bar, so only that point can differ.
 */
export function rvolFormingPoint(
  series: RvolSeries,
  formingBar: CandleBar,
  settings: RvolSettings,
  volumeOverride: number | null = null
): RvolPoint | null {
  const live = series.live;
  if (!live) return null;
  const dayKey = etDayKey(formingBar.timestamp, settings.timeZone);
  if (dayKey !== live.lastSessionDayKey) return null;

  const minute = minuteOfDay(formingBar.timestamp, settings.timeZone);
  const volume =
    typeof volumeOverride === 'number' && Number.isFinite(volumeOverride) && volumeOverride >= 0
      ? volumeOverride
      : formingBar.volume;
  const running = live.lastRunning + volume;

  const baseline = live.lastSessionBaseline;
  const denominator = baseline.cumulativeByMinute.get(minute) ?? 0;
  const samplesHere = baseline.samplesByMinute.get(minute) ?? 0;
  const barDenominator = baseline.barByMinute.get(minute) ?? 0;

  let rvol: number;
  let barRatio: number;
  if (series.method === 'TIME_OF_DAY') {
    rvol = denominator > 0 ? running / denominator : 1;
    barRatio = barDenominator > 0 ? volume / barDenominator : 1;
  } else {
    const windowMedian = median(live.lastSessionVolumes.slice(-settings.fallbackWindow));
    rvol = windowMedian > 0 ? volume / windowMedian : 1;
    barRatio = rvol;
  }

  const baselineUsable =
    series.method !== 'TIME_OF_DAY' ? false : samplesHere >= settings.minTodSessions && denominator > 0;
  const pointStatus: RvolStatus = series.method !== 'TIME_OF_DAY' ? 'WARMUP' : baselineUsable ? 'OK' : 'WARMUP';

  const alpha = Math.min(1, Math.max(0.01, settings.smoothingAlpha));
  const smoothed =
    live.lastSmoothed === null ? rvol : live.lastSmoothed + alpha * (rvol - live.lastSmoothed);

  return {
    timestamp: formingBar.timestamp,
    timeframe: formingBar.timeframe,
    minuteOfDay: minute,
    tradingDayKey: dayKey,
    volume,
    cumulativeVolume: running,
    rvol,
    smoothedRvol: smoothed,
    change: live.lastSmoothed === null ? 0 : smoothed - live.lastSmoothed,
    slope: 0,
    barRvolRatio: barRatio,
    baseline: denominator,
    baselineSamples: samplesHere,
    barBaseline: barDenominator,
    method: series.method,
    status: pointStatus,
    referenceAvailable: baselineUsable,
    limitation:
      pointStatus === 'WARMUP' && series.method === 'TIME_OF_DAY'
        ? `Fewer than ${settings.minTodSessions} prior sessions had data for this minute of day (${samplesHere} did); this reading is not a true time-of-day comparison.`
        : series.limitation,
  };
}
