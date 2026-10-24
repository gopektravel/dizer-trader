/**
 * Paper Party — PARTICIPATION TREND (pure, non-React, no clock)
 *
 * ONE QUESTION: *is overall trading participation INCREASING, FLAT or DECREASING?*
 *
 * This REPLACES the old VMOM for the user-facing indicator. VMOM was a fast/slow ratio that
 * tracked the raw histogram bar for bar and read as a squiggle. The participation trend is a
 * slower, more stable signal built to answer the question above and nothing else.
 *
 * ---------------------------------------------------------------------------
 * THE METHOD
 *
 *   1. TWO ADJACENT WINDOWS of COMPLETED 1-minute candles of similar length
 *      (default 12 and 12):
 *          recent = median volume of the last 12 completed candles
 *          prior  = median volume of the 12 candles before those
 *      MEDIANS, not means: one isolated 50x spike cannot move a median, which is what stops a
 *      single print from dominating the signal.
 *
 *   2. TIME-OF-DAY NORMALISATION (when a baseline exists). US intraday volume has a strong
 *      U-shape: comparing 09:35 to 09:23 says "increasing" every single morning for no reason.
 *      When a per-minute-of-day baseline is supplied, the RAW ratio is divided by the ratio the
 *      baseline itself expects between those two windows:
 *          expectedRatio = median(baseline at recent minutes) / median(baseline at prior minutes)
 *          adjustedRatio = rawRatio / expectedRatio
 *      A morning ramp that merely follows the seasonal shape therefore reads ~1.0 (FLAT), while
 *      a genuine surge above the seasonal shape reads > 1. `normalized` records which was used.
 *
 *   3. SMOOTHING. The adjusted ratio is EMA-smoothed so the line communicates the BROADER
 *      direction of participation rather than reproducing window-boundary steps.
 *
 *   4. PERSISTENCE + HYSTERESIS. The committed state only flips after `persistBars` consecutive
 *      candidates AND only once the smoothed ratio clears `threshold + hysteresis`. That is what
 *      removes the constant flipping of the old indicator.
 *
 *   5. THE FORMING BAR IS EXCLUDED from confirmed history. It enters only as a PROVISIONAL
 *      projected state, so an incomplete candle can never commit a confirmed transition.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT
 *
 * Pure. Deterministic. No clock, no DOM, no React, no randomness. The caller's bars are never
 * mutated. When there is not enough history for an honest reading the state is `INSUFFICIENT`
 * with a stated reason — never a fabricated trend.
 */

import type { CandleBar } from '../../types/marketData';
import { etDayKey, etWall, ET_TIME_ZONE } from '../../indicators/session';

export type ParticipationTrendState = 'INSUFFICIENT' | 'INCREASING' | 'FLAT' | 'DECREASING';

export interface ParticipationTrendSettings {
  /** Completed candles in the recent window. */
  recentWindow: number;
  /** Completed candles in the preceding window (same length by default). */
  priorWindow: number;
  /** EMA weight for the smoothed ratio, 0 < a <= 1. */
  smoothingAlpha: number;
  /** |smoothedRatio - 1| must exceed this for a candidate trend. */
  thresholdPct: number;
  /** Consecutive candidate bars before the committed state flips. */
  persistBars: number;
  /** Extra band above/below the threshold before a flip commits (anti-flap). */
  hysteresisPct: number;
  /** Completed candles required before any verdict is trusted. */
  minBars: number;
  timeZone: string;
}

export const PARTICIPATION_TREND_DEFAULTS: ParticipationTrendSettings = Object.freeze({
  recentWindow: 12,
  priorWindow: 12,
  smoothingAlpha: 0.25,
  thresholdPct: 0.15,
  persistBars: 3,
  hysteresisPct: 0.05,
  minBars: 30,
  timeZone: ET_TIME_ZONE,
});

export interface ParticipationTrendPoint {
  timestamp: number;
  tradingDayKey: string;
  /** Median volume of the recent window (RAW, never normalised). */
  recentVolume: number;
  /** Median volume of the preceding window (RAW). */
  priorVolume: number;
  /** recentVolume / priorVolume. */
  rawRatio: number;
  /** The ratio the time-of-day baseline expects between the two windows. 1 when no baseline. */
  expectedRatio: number;
  /** rawRatio / expectedRatio — the time-of-day-adjusted change. */
  adjustedRatio: number;
  /** EMA of adjustedRatio. What the line draws. */
  smoothedRatio: number;
  state: ParticipationTrendState;
  /** True when a real time-of-day baseline was used for this point. */
  normalized: boolean;
}

export interface ParticipationTrendResult {
  points: ParticipationTrendPoint[];
  current: ParticipationTrendPoint | null;
  state: ParticipationTrendState;
  /** The forming bar's provisional state, or null. Never a confirmed transition. */
  projectedState: ParticipationTrendState | null;
  /** True when the series was normalised by a time-of-day baseline. */
  normalized: boolean;
  /** Why the reading is unavailable, in words fit for a tooltip. Null when it is available. */
  limitation: string | null;
  settings: ParticipationTrendSettings;
}

export interface ParticipationTrendInput {
  /** COMPLETED bars only, oldest first. The stable historical line. */
  completed: readonly CandleBar[];
  /** The forming bar (never enters confirmed history), or null. */
  forming?: CandleBar | null;
  /** The forming bar's projected full-minute volume, or null. */
  projectedVolume?: number | null;
  /**
   * Per-minute-of-day baseline: the median per-bar volume prior sessions printed at that minute.
   * Supplied by the RVOL layer. Null/absent => no normalisation (reported as such).
   */
  minuteBaseline?: ReadonlyMap<number, number> | null;
}

function volumeOf(bar: CandleBar): number {
  const v = bar.volume;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Linear-interpolated median of a small array. Copies before sorting. */
function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function minuteOfDay(ts: number, timeZone: string): number {
  const wall = etWall(ts, timeZone);
  return wall.hour * 60 + wall.minute;
}

/** The raw (uncommitted) state for one smoothed ratio. */
function rawState(ratio: number, thresholdPct: number): ParticipationTrendState {
  if (ratio > 1 + thresholdPct) return 'INCREASING';
  if (ratio < 1 - thresholdPct) return 'DECREASING';
  return 'FLAT';
}

/** One window's medians plus the baseline median for its minutes (0 when no baseline). */
function windowStats(
  bars: readonly CandleBar[],
  baseline: ReadonlyMap<number, number> | null,
  timeZone: string
): { median: number; baselineMedian: number; baselineCount: number } {
  const vols: number[] = [];
  const baselines: number[] = [];
  let baselineCount = 0;
  for (const bar of bars) {
    vols.push(volumeOf(bar));
    if (baseline) {
      const b = baseline.get(minuteOfDay(bar.timestamp, timeZone));
      if (typeof b === 'number' && Number.isFinite(b) && b > 0) {
        baselines.push(b);
        baselineCount += 1;
      }
    }
  }
  return { median: medianOf(vols), baselineMedian: medianOf(baselines), baselineCount };
}

/**
 * Compute the participation trend over COMPLETED bars.
 *
 * Windows never cross an ET session boundary: each point is computed within the bar's own
 * trading day, so a fresh morning never compares against yesterday's close.
 */
export function calculateParticipationTrend(
  input: ParticipationTrendInput,
  settings: Partial<ParticipationTrendSettings> = {}
): ParticipationTrendResult {
  const s: ParticipationTrendSettings = { ...PARTICIPATION_TREND_DEFAULTS, ...settings };
  const recent = Math.max(2, Math.floor(s.recentWindow));
  const prior = Math.max(2, Math.floor(s.priorWindow));
  const persist = Math.max(2, Math.floor(s.persistBars));
  const hysteresis = Math.max(0, s.hysteresisPct);
  const alpha = Math.min(1, Math.max(0.01, s.smoothingAlpha));
  const baseline = input.minuteBaseline ?? null;

  const bars = input.completed;
  const points: ParticipationTrendPoint[] = [];
  if (bars.length === 0) {
    return {
      points,
      current: null,
      state: 'INSUFFICIENT',
      projectedState: null,
      normalized: false,
      limitation: 'No completed bars',
      settings: s,
    };
  }

  // Session-start index per bar, so windows never cross a day.
  const sessionStart: number[] = new Array(bars.length);
  let dayStart = 0;
  for (let i = 0; i < bars.length; i += 1) {
    if (i > 0 && etDayKey(bars[i].timestamp, s.timeZone) !== etDayKey(bars[i - 1].timestamp, s.timeZone)) {
      dayStart = i;
    }
    sessionStart[i] = dayStart;
  }

  const need = recent + prior;
  const rawStates: ParticipationTrendState[] = [];
  const adjustedRatios: number[] = [];
  // Per-bar window statistics, computed ONCE and reused by the assembly loop below. Computing
  // them twice (the first draft did) doubled the cost of the whole indicator for no reason.
  const recentVolumes: number[] = new Array(bars.length).fill(0);
  const priorVolumes: number[] = new Array(bars.length).fill(0);
  const rawRatios: number[] = new Array(bars.length).fill(1);
  const expectedRatios: number[] = new Array(bars.length).fill(1);
  const normalizedFlags: boolean[] = new Array(bars.length).fill(false);
  let anyNormalized = false;

  for (let i = 0; i < bars.length; i += 1) {
    const from = sessionStart[i];
    const barsInSession = i - from + 1;
    if (barsInSession < Math.max(need, s.minBars)) {
      rawStates.push('INSUFFICIENT');
      adjustedRatios.push(1);
      continue;
    }
    const recentSlice = bars.slice(i - recent + 1, i + 1);
    const priorSlice = bars.slice(i - recent - prior + 1, i - recent + 1);
    const recentStats = windowStats(recentSlice, baseline, s.timeZone);
    const priorStats = windowStats(priorSlice, baseline, s.timeZone);

    const rawRatio = priorStats.median > 0 ? recentStats.median / priorStats.median : 1;
    // Normalisation needs BOTH windows to have a usable baseline median.
    const useBaseline =
      baseline !== null &&
      recentStats.baselineCount >= Math.ceil(recent / 2) &&
      priorStats.baselineCount >= Math.ceil(prior / 2) &&
      priorStats.baselineMedian > 0;
    const expectedRatio = useBaseline ? recentStats.baselineMedian / priorStats.baselineMedian : 1;
    const adjustedRatio = expectedRatio > 0 ? rawRatio / expectedRatio : rawRatio;
    if (useBaseline) anyNormalized = true;
    recentVolumes[i] = recentStats.median;
    priorVolumes[i] = priorStats.median;
    rawRatios[i] = rawRatio;
    expectedRatios[i] = expectedRatio;
    normalizedFlags[i] = useBaseline;
    adjustedRatios.push(adjustedRatio);
    rawStates.push(rawState(adjustedRatio, s.thresholdPct));
  }

  // Smooth the adjusted ratio, seeded per session so a new day does not carry yesterday's level.
  const smoothed: number[] = new Array(bars.length);
  let acc: number | null = null;
  for (let i = 0; i < bars.length; i += 1) {
    if (i > 0 && sessionStart[i] !== sessionStart[i - 1]) acc = null;
    if (rawStates[i] === 'INSUFFICIENT') {
      smoothed[i] = 1;
      continue;
    }
    acc = acc === null ? adjustedRatios[i] : acc + alpha * (adjustedRatios[i] - acc);
    smoothed[i] = acc;
  }

  // Commit with persistence + hysteresis, per session.
  let committed: ParticipationTrendState = 'FLAT';
  let streak = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const sessionChanged = i > 0 && sessionStart[i] !== sessionStart[i - 1];
    if (sessionChanged) {
      committed = 'FLAT';
      streak = 0;
    }
    const r = smoothed[i];
    if (rawStates[i] === 'INSUFFICIENT') {
      points.push({
        timestamp: bars[i].timestamp,
        tradingDayKey: etDayKey(bars[i].timestamp, s.timeZone),
        recentVolume: 0,
        priorVolume: 0,
        rawRatio: 1,
        expectedRatio: 1,
        adjustedRatio: 1,
        smoothedRatio: 1,
        state: 'INSUFFICIENT',
        normalized: false,
      });
      continue;
    }
    const rawRatio = rawRatios[i];
    const expectedRatio = expectedRatios[i];
    const adjustedRatio = adjustedRatios[i];

    // Hysteresis: a flip only commits when the smoothed ratio clears threshold + hysteresis.
    if (r > 1 + s.thresholdPct + hysteresis) {
      streak = rawStates[i] === 'INCREASING' ? streak + 1 : 0;
      if (streak >= persist) committed = 'INCREASING';
    } else if (r < 1 - s.thresholdPct - hysteresis) {
      streak = rawStates[i] === 'DECREASING' ? streak + 1 : 0;
      if (streak >= persist) committed = 'DECREASING';
    } else {
      // Back inside the band -> return to FLAT.
      committed = 'FLAT';
      streak = 0;
    }

    points.push({
      timestamp: bars[i].timestamp,
      tradingDayKey: etDayKey(bars[i].timestamp, s.timeZone),
      recentVolume: recentVolumes[i],
      priorVolume: priorVolumes[i],
      rawRatio,
      expectedRatio,
      adjustedRatio,
      smoothedRatio: r,
      state: committed,
      normalized: normalizedFlags[i],
    });
  }

  const current = points[points.length - 1] ?? null;
  const state: ParticipationTrendState = current ? current.state : 'INSUFFICIENT';

  // Provisional endpoint for the forming bar: a projected full-minute volume replaces it, and it
  // NEVER commits a confirmed transition (it is a separate `projectedState`).
  const projectedState = projectParticipationState({
    result: { points, current, state, normalized: anyNormalized, settings: s },
    completed: bars,
    forming: input.forming ?? null,
    projectedVolume: input.projectedVolume ?? null,
    minuteBaseline: baseline,
  });

  const limitation =
    state === 'INSUFFICIENT'
      ? `Not enough completed candles for a participation trend (need ${Math.max(need, s.minBars)}).`
      : !anyNormalized
        ? 'No time-of-day baseline available: the trend compares raw volume, so a normal seasonal move can read as a change.'
        : null;

  return {
    points,
    current,
    state,
    projectedState,
    normalized: anyNormalized,
    limitation,
    settings: s,
  };
}

/**
 * The forming bar's PROVISIONAL participation state, derived from an already-computed confirmed
 * series. Split out so the overlay can cache the confirmed series and recompute only this
 * endpoint per tick — the same shape the overlay uses for the classifier and RVOL.
 *
 * It only ever echoes the committed direction or FLAT: a partial bar can never COMMIT a flip.
 */
export function projectParticipationState(args: {
  result: Pick<ParticipationTrendResult, 'points' | 'current' | 'state' | 'normalized' | 'settings'>;
  completed: readonly CandleBar[];
  forming: CandleBar | null;
  projectedVolume: number | null;
  minuteBaseline?: ReadonlyMap<number, number> | null;
}): ParticipationTrendState | null {
  const { result, completed, forming, projectedVolume } = args;
  const s = result.settings;
  const baseline = args.minuteBaseline ?? null;
  const recent = Math.max(2, Math.floor(s.recentWindow));
  const prior = Math.max(2, Math.floor(s.priorWindow));
  const alpha = Math.min(1, Math.max(0.01, s.smoothingAlpha));
  if (
    !forming ||
    projectedVolume === null ||
    !Number.isFinite(projectedVolume) ||
    projectedVolume <= 0 ||
    !result.current ||
    result.state === 'INSUFFICIENT'
  ) {
    return null;
  }
  const virtual = [...completed, { ...forming, volume: projectedVolume }];
  const i = virtual.length - 1;
  const recentSlice = virtual.slice(i - recent + 1, i + 1);
  const priorSlice = virtual.slice(i - recent - prior + 1, i - recent + 1);
  const recentStats = windowStats(recentSlice, baseline, s.timeZone);
  const priorStats = windowStats(priorSlice, baseline, s.timeZone);
  const rawRatio = priorStats.median > 0 ? recentStats.median / priorStats.median : 1;
  const useBaseline =
    baseline !== null &&
    recentStats.baselineCount >= Math.ceil(recent / 2) &&
    priorStats.baselineCount >= Math.ceil(prior / 2) &&
    priorStats.baselineMedian > 0;
  const expectedRatio = useBaseline ? recentStats.baselineMedian / priorStats.baselineMedian : 1;
  const adjustedRatio = expectedRatio > 0 ? rawRatio / expectedRatio : rawRatio;
  const lastSmoothed = result.current.smoothedRatio;
  const provisionalSmoothed = lastSmoothed + alpha * (adjustedRatio - lastSmoothed);
  const candidate = rawState(provisionalSmoothed, s.thresholdPct);
  return candidate === result.state ? result.state : 'FLAT';
}

/** Display labels for the three trend states. */
export const PARTICIPATION_STATE_LABEL: Readonly<Record<ParticipationTrendState, string>> = Object.freeze({
  INSUFFICIENT: '—',
  INCREASING: 'INCREASING',
  FLAT: 'FLAT',
  DECREASING: 'DECREASING',
});

/** The single arrow glyph for the trend state. */
export const PARTICIPATION_STATE_ARROW: Readonly<Record<ParticipationTrendState, string>> = Object.freeze({
  INSUFFICIENT: '',
  INCREASING: '↗',
  FLAT: '→',
  DECREASING: '↘',
});
