/**
 * `volumeConfirmation` — "did something unusually interesting happen with volume on THIS
 * candle?", as a PURE deterministic classifier over raw OHLCV.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS IS ADAPTED FROM, AND WHAT COULD NOT BE ADAPTED
 * ---------------------------------------------------------------------------
 *
 * The visual idea comes from Barry Taylor's "Better Volume" indicator (Emini-Watch), which
 * colours a volume histogram by FIVE criteria:
 *
 *   1. Volume Climax Up      — (volume transacted AT THE ASK) x bar range, is the highest
 *                              of the last 20 bars
 *   2. Volume Climax Down    — (volume transacted AT THE BID) x bar range, is the highest
 *                              of the last 20 bars
 *   3. High Volume Churn     — volume / bar range, is the highest of the last 20 bars
 *   4. Low Volume            — volume is the lowest of the last 20 bars
 *   5. Climax + Churn        — both of the above at once
 *
 * Criteria 1 and 2 are the load-bearing ones, and they need something Dizer does not have:
 * a per-bar SPLIT of volume into what traded at the bid and what traded at the ask
 * (TradeStation calls these `DownTicks` and `UpTicks`). A daily/weekly/monthly chart can
 * only ever approximate that split from OHLC. Dizer's `CandleBar` is
 * `{ symbol, timeframe, timestamp, open, high, low, close, volume, vwap?, tradeCount?,
 * source? }` — there is no tick-direction bucket anywhere in it, and no provider here emits
 * one for a historical bar. So exact Climax Up / Climax Down are NOT computable here.
 *
 * What IS computable from OHLCV alone:
 *
 *   - SYMMETRIC CLIMAX  ->  volume x range, highest of the trailing window. This is the
 *                          direction-free union of Climax Up and Climax Down. It says
 *                          "a lot traded AND price went a long way", and deliberately says
 *                          nothing about which way.
 *   - HIGH VOLUME CHURN ->  volume / range, highest of the trailing window. Exactly
 *                          Better Volume's own criterion 3. Says "a lot traded but price
 *                          barely moved".
 *   - LOW VOLUME         ->  volume, lowest of the trailing window. Criterion 4.
 *
 * Criteria 3 and the symmetric climax together exhaust "unusually heavy volume": a heavy
 * bar either moved a long way (climax) or did not (churn). That is the whole of V1.
 *
 * ---------------------------------------------------------------------------
 * WHY NOT `volume > 2 x average`
 * ---------------------------------------------------------------------------
 *
 * The naive rule is worse in four specific ways, and each one is a bug a trader would hit:
 *
 *   1. IT THROWS AWAY THE RANGE. A 10,000-share bar that travelled 8 points and a
 *      10,000-share bar that went nowhere are not the same event; the first is a transfer of
 *      position, the second is two sides meeting. `volume > 2x average` calls both
 *      "interesting" identically. Churn exists precisely because that distinction is the
 *      useful one, and Better Volume has always made it.
 *
 *   2. THE MEAN IS CONTAMINATED BY THE BAR IT IS TESTING. One prior 50,000-share climax
 *      drags a 20-bar mean far above the 20,000-share bar that is genuinely extreme today,
 *      so the real event is the one that gets missed. A MEDIAN is unmoved by one outlier.
 *
 *   3. IT IS A MULTIPLE OF A LEVEL, NOT A RANK. `2 x mean` is satisfied continuously and
 *      differently for every symbol, every session and every time of day. The rule below is
 *      a rolling-extreme test against the bars immediately around it, so "unusual" always
 *      means "unusual for right here, right now".
 *
 *   4. IT IGNORES THE INTRADAY VOLUME CURVE. 09:35 and 15:55 have structurally different
 *      volume. That is not this module's job — see `rvol.ts`, which owns time-of-day
 *      normalisation — but it is why this module deliberately makes NO claim to be
 *      time-of-day aware, and says so.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT
 * ---------------------------------------------------------------------------
 *
 * Pure. Deterministic. No clock, no DOM, no React, no CSS, no store, no randomness. Same
 * input array in, same output array out, which is what makes it safe for future strategy
 * code to read `interestingVolume` without ever touching a colour or a DOM node.
 *
 * NO LOOKAHEAD: the baseline for bar `i` is built ONLY from bars strictly before `i`. Bar
 * `i` can never contribute to its own threshold.
 *
 * RAW OHLCV PRESERVED: nothing here mutates, sorts in place, rescales, rounds or reorders
 * the caller's bars. Every output point carries the untouched `open/high/low/close/volume`
 * back out so a consumer can prove the inputs were not rewritten.
 *
 * NO DIRECTION: `interestingVolume` is a function of volume, range and the trailing window
 * ONLY. The classifier never reads `close >= open`, so an up bar and a down bar of identical
 * volume and range always classify identically. There is no code path by which a candle's
 * direction can reach the answer.
 *
 * NO STRATEGY MEANING ATTACHED: the boolean is a measurement of this candle's volume
 * character. It is not a signal, not an entry, not a stop, and nothing in this module knows
 * what a setup is.
 */

import type { CandleBar, Timeframe } from '../../types/marketData';
import { etDayKey } from '../../indicators/session';

// ---------------------------------------------------------------------------
// Settings — every threshold lives here, is named, and is testable.
// ---------------------------------------------------------------------------

/**
 * Trailing window, in bars, used to build each bar's baseline.
 *
 * 20 is Better Volume's own documented default and is kept rather than tuned: the point of
 * this pass is a faithful, non-arbitrary reduction of a known indicator, not a fit to one
 * symbol's history.
 */
export const DEFAULT_CONFIRMATION_WINDOW = 20;

/**
 * Per-timeframe window. A 20-bar window is 20 minutes on the 1m chart and 3h20m on the 10m
 * chart, so the SAME bar count means different amounts of history. Centralised here rather
 * than inlined at the call site so the chart and the tests cannot drift apart.
 */
export const CONFIRMATION_WINDOW_BY_TIMEFRAME: Readonly<Record<Timeframe, number>> = {
  '1m': 20,
  '5m': 20,
  '10m': 20,
  '15m': 20,
  '1h': 20,
  D: 20,
};

/** Symmetric climax: (volume x range) vs its trailing median. */
export const DEFAULT_CLIMAX_RATIO = 2.5;

/** High volume churn: (volume / range) vs its trailing median. */
export const DEFAULT_CHURN_RATIO = 2.5;

/**
 * Floor applied to a bar's high-low range before dividing.
 *
 * A zero-range bar (high === low) with real volume is genuine maximal churn — two sides
 * meeting on one price — and must not be silently dropped by a divide-by-zero. The floor is
 * a RELATIVE epsilon on price, so it behaves identically for a $3 stock and a $900 one.
 */
export const RANGE_EPSILON = 1e-6;

/**
 * How many times its own trailing median a bar's volume must be before "heavy" means anything.
 *
 * This gate did not exist, and its absence was measurable nonsense rather than a matter of taste.
 * `CHURN` is `volume / range` against a trailing median, so it fired on any bar that traded at all
 * in a thin tape: on the production 1-minute SPY series the median volume of a CHURN-flagged bar
 * was **167 shares**, and a 59-share bar that did not move a single cent was reported as
 * "unusually heavy volume that did not move price". Neither Climax nor Churn is a claim about
 * direction or about price, but both ARE claims about volume being heavy, and nothing was checking
 * that. Adding the gate cut the flagged rate on real data from 36.1% to 19.4% with no threshold
 * touched.
 */
export const DEFAULT_HEAVY_VOLUME_RATIO = 2.5;

/**
 * Minimum trailing-median volume for a ratio against that median to mean anything, in shares.
 *
 * The second measured defect. With a trailing median of 1 share, "2.5x the median" is satisfied by
 * a single trade, so the extended hours produced ratios like 1,852x on a 5,595-share minute. Across
 * 10,000 real 1-minute bars, 56.9% of every flagged bar sat in a neighbourhood whose median was
 * below 1,000 shares, and the flag rate was 46% pre-market and 48.5% after-hours against 17.9% in
 * the regular session — the indicator was measuring the emptiness of the tape, not an event.
 *
 * 1,000 shares is a floor on the DENOMINATOR only. It is deliberately a floor rather than a filter:
 * a genuinely active extended-hours minute (SPY printed 32,208 shares at 05:17) still qualifies,
 * because its neighbourhood is liquid and its own volume is many times that neighbourhood's.
 *
 * It is expressed in shares because that is the unit the provider reports and the unit the
 * strategy will consume; a low-liquidity instrument can legitimately want this lowered, which is
 * why it is a setting rather than a constant.
 */
export const DEFAULT_MIN_BASELINE_VOLUME = 1000;

export interface VolumeConfirmationSettings {
  /** Bars strictly before this bar that form the baseline. */
  window: number;
  /** Symmetric-climax threshold, as a multiple of the trailing median of volume x range. */
  climaxRatio: number;
  /** Churn threshold, as a multiple of the trailing median of volume / range. */
  churnRatio: number;
  /** Relative floor for high-low, guarding the churn divide. */
  rangeEpsilon: number;
  /**
   * A bar must be at least this multiple of its own trailing median volume before either ratio is
   * allowed to flag it. This is what makes "heavy volume" a checked claim rather than an assumed
   * one.
   */
  heavyVolumeRatio: number;
  /**
   * A bar is only eligible at all when its trailing median volume is at least this many shares.
   * Below it the baseline is a rounding error and any ratio built on it is noise.
   */
  minBaselineVolume: number;
}

/**
 * Session-aware baseline configuration.
 * When provided, the classifier maintains separate trailing windows per session phase
 * (PRE_MARKET, REGULAR, AFTER_HOURS) so that bars are only compared against bars
 * from the same session type. This prevents pre-market bars from contaminating
 * the regular session baseline and vice versa.
 */
export interface SessionBaselineConfig {
  /** Current trading day's session boundaries (from getSessionSnapshot). */
  sessionSnapshot: {
    premarketOpenMs: number;
    regularOpenMs: number;
    regularCloseMs: number;
    afterHoursCloseMs: number;
    tradingDayKey: string;
    timeZone: string;
  } | null;
  /** Minimum bars required in a session window before it can be used as a baseline. */
  minSessionBars: number;
}

/** Default session-aware config: disabled by default (backward compatible). */
export const DEFAULT_SESSION_BASELINE_CONFIG: SessionBaselineConfig = {
  sessionSnapshot: null,
  minSessionBars: 10,
};

/** Centralised defaults for `timeframe`. Never mutated — callers spread it if they need to. */
export function confirmationSettings(timeframe: Timeframe): VolumeConfirmationSettings {
  return {
    window: CONFIRMATION_WINDOW_BY_TIMEFRAME[timeframe] ?? DEFAULT_CONFIRMATION_WINDOW,
    climaxRatio: DEFAULT_CLIMAX_RATIO,
    churnRatio: DEFAULT_CHURN_RATIO,
    rangeEpsilon: RANGE_EPSILON,
    heavyVolumeRatio: DEFAULT_HEAVY_VOLUME_RATIO,
    minBaselineVolume: DEFAULT_MIN_BASELINE_VOLUME,
  };
};

// ---------------------------------------------------------------------------
// Output — numeric diagnostics plus the one boolean.
// ---------------------------------------------------------------------------

/** Which of the two computable Better Volume criteria produced the highlight, if either. */
export type VolumeConfirmationReason = 'NONE' | 'CLIMAX' | 'CHURN' | 'CLIMAX_AND_CHURN';

/**
 * Why a bar has no verdict yet. Distinct from a verdict of `NONE`, which means "measured,
 * and it is ordinary".
 *
 *   WARMUP      — not enough preceding bars to build a baseline
 *   THIN_BASELINE — a baseline exists but is too thin (too few shares) for a ratio to mean
 *                  anything, so this bar is deliberately not eligible for a verdict
 *   INVALID_BAR — the bar's OHLCV is not finite/usable
 */
export type VolumeConfirmationStatus = 'OK' | 'WARMUP' | 'THIN_BASELINE' | 'INVALID_BAR';

export interface VolumeConfirmationPoint {
  /** Bar timestamp, echoed unchanged. The join key back to the input bar. */
  timestamp: number;
  /** The bar's own timeframe, echoed unchanged. */
  timeframe: Timeframe;

  // --- raw OHLCV, echoed untouched, so consumers can prove nothing was rewritten ---
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;

  // --- the ingredients, exposed for the tooltip and for future strategy code ---
  /** high - low. */
  range: number;
  /** Volume divided by the range-floored range. The churn numerator. */
  turnover: number;
  /** Volume x range. The symmetric-climax numerator. */
  impact: number;

  // --- the ratios against this bar's own trailing baseline ---
  /** volume / trailing median volume. >1 means heavier than its neighbours. */
  volumeRatio: number;
  /** turnover / trailing median turnover. The churn test. */
  churnRatio: number;
  /** impact / trailing median impact. The symmetric-climax test. */
  climaxRatio: number;
  /** volume / trailing median volume, from the LOW side. <1 is Better Volume's "low volume". */
  lowVolumeRatio: number;

  /** Trailing bars actually available behind this bar. Below `window` the verdict is WARMUP. */
  samples: number;
  /** The trailing median VOLUME this bar's ratios were measured against. Exposed for the tooltip. */
  medianVolume: number;
  status: VolumeConfirmationStatus;
  reason: VolumeConfirmationReason;

  /**
   * THE NUMBER. `true` when this candle's volume character is unusual for the bars
   * immediately around it. A measurement, not a signal.
   */
  interestingVolume: boolean;
}

export interface VolumeConfirmationSeries {
  timeframe: Timeframe;
  settings: VolumeConfirmationSettings;
  /** One point per INPUT bar, in input order, same length as the input. */
  points: VolumeConfirmationPoint[];
  /** Count of `interestingVolume === true`. */
  interestingCount: number;
  /** First index whose status is `OK`; -1 when the series never warmed up. */
  firstVerdictIndex: number;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** A bar is usable only if every OHLCV field is finite and volume is non-negative. */
export function usableVolumeBar(bar: CandleBar | null | undefined): bar is CandleBar {
  if (!bar) return false;
  return (
    Number.isFinite(bar.timestamp) &&
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    Number.isFinite(bar.volume) &&
    bar.volume >= 0
  );
}

/** Range with the relative floor applied, so a flat bar cannot produce Infinity. */
export function flooredRange(bar: CandleBar, rangeEpsilon: number): number {
  const raw = Math.max(0, bar.high - bar.low);
  const floor = Math.abs(bar.close) * rangeEpsilon;
  return raw > floor ? raw : floor;
}

/** Linear-interpolated median. Sorts a COPY, so the caller's window array is untouched. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The two per-bar quantities the tests care about. Split out so the projection module and the
 * chart can ask "what is this bar's turnover / impact" without re-deriving the floors.
 */
export function barVolumeProfile(
  bar: CandleBar,
  rangeEpsilon: number = RANGE_EPSILON
): { range: number; turnover: number; impact: number } {
  const range = flooredRange(bar, rangeEpsilon);
  return { range, turnover: bar.volume / range, impact: bar.volume * range };
}

// ---------------------------------------------------------------------------
// The classifier
// ---------------------------------------------------------------------------

/**
 * Classify a whole series. One output point per input bar, same order, same length.
 *
 * Deterministic: the baseline for bar `i` is the `window` bars STRICTLY BEFORE `i`, built by
 * a single forward pass with a monotonic-index window. No lookahead, no future bar, no
 * second pass over data the caller has not supplied yet — which is what lets the live chart
 * extend the series candle by candle and get identical results to the historical path.
 */
export function calculateVolumeConfirmation(
  bars: readonly CandleBar[],
  settings: VolumeConfirmationSettings = confirmationSettings('1m'),
  sessionBaseline?: SessionBaselineConfig | null
): VolumeConfirmationSeries {
  const window = Math.max(1, Math.floor(settings.window));
  const timeframe: Timeframe = bars[0]?.timeframe ?? '1m';
  const points: VolumeConfirmationPoint[] = [];

  // Determine if session-aware baselines are enabled
  const useSessionBaselines = sessionBaseline != null && sessionBaseline.sessionSnapshot != null;
  // Minimum session-phase bars before a session-aware verdict is trusted. Below this the
  // session window is too thin to be a baseline, so the bar is reported as WARMUP rather than
  // flagged on the strength of a handful of opening minutes.
  const minSessionBars = Math.max(1, sessionBaseline?.minSessionBars ?? 10);

  // Session-aware trailing windows (only created when session baselines are enabled)
  const sessionTrails = useSessionBaselines ? {
    PRE_MARKET: { volume: [] as number[], turnover: [] as number[], impact: [] as number[], timestamps: [] as number[] },
    REGULAR: { volume: [] as number[], turnover: [] as number[], impact: [] as number[], timestamps: [] as number[] },
    AFTER_HOURS: { volume: [] as number[], turnover: [] as number[], impact: [] as number[], timestamps: [] as number[] },
  } : null;

  // Global trailing accumulators (fallback when session baselines disabled)
  const volumeTrail: number[] = [];
  const turnoverTrail: number[] = [];
  const impactTrail: number[] = [];
  const profileTs: number[] = [];

  // Helper to get the appropriate trailing window for a bar
  const getTrail = (bar: CandleBar) => {
    if (!useSessionBaselines || !sessionBaseline?.sessionSnapshot) {
      return { volume: volumeTrail, turnover: turnoverTrail, impact: impactTrail, timestamps: profileTs };
    }
    const snap = sessionBaseline.sessionSnapshot!; // non-null because useSessionBaselines is true
    if (etDayKey(bar.timestamp, snap.timeZone) !== snap.tradingDayKey) {
      // Bars from other days fall back to global window (should be rare for historical data)
      return { volume: volumeTrail, turnover: turnoverTrail, impact: impactTrail, timestamps: profileTs };
    }
    if (bar.timestamp < snap.premarketOpenMs) return { volume: volumeTrail, turnover: turnoverTrail, impact: impactTrail, timestamps: profileTs };
    if (bar.timestamp < snap.regularOpenMs) return sessionTrails!.PRE_MARKET;
    if (bar.timestamp < snap.regularCloseMs) return sessionTrails!.REGULAR;
    if (bar.timestamp < snap.afterHoursCloseMs) return sessionTrails!.AFTER_HOURS;
    return { volume: volumeTrail, turnover: turnoverTrail, impact: impactTrail, timestamps: profileTs };
  };

  for (const bar of bars) {
    if (!usableVolumeBar(bar)) {
      points.push(invalidPoint(bar, timeframe));
      continue;
    }

    const profile = barVolumeProfile(bar, settings.rangeEpsilon);

    // Get the appropriate trailing window for this bar (session-aware or global)
    const trail = getTrail(bar);

    // Baselines come from STRICTLY EARLIER bars only. `bar` is appended AFTER the verdict
    // below, so it can never raise its own threshold.
    const samples = trail.volume.length;
    let volumeRatio = 0;
    let churnRatio = 0;
    let climaxRatio = 0;
    let lowVolumeRatio = 0;
    let medianVolume = 0;
    let status: VolumeConfirmationStatus = 'OK';
    let reason: VolumeConfirmationReason = 'NONE';
    let interestingVolume = false;

    // Use the session-specific window size if available, otherwise global window.
    // When session baselines are on, a verdict needs at least `minSessionBars` same-session
    // bars behind it (and at most the full `window`), so the opening minutes of a session are
    // never flagged against a handful of thin pre-market bars.
    const effectiveWindow = useSessionBaselines
      ? Math.min(window, Math.max(minSessionBars, trail.timestamps.length))
      : window;

    if (samples < effectiveWindow) {
      status = 'WARMUP';
    } else {
      medianVolume = median(trail.volume);
      const medianTurnover = median(trail.turnover);
      const medianImpact = median(trail.impact);
      // A trailing median of exactly zero means the window had no usable denominator (a run
      // of zero-volume bars). Report the ratios as 1 — "exactly normal" — rather than
      // Infinity, which would flag a genuinely ordinary bar as an event.
      volumeRatio = medianVolume > 0 ? bar.volume / medianVolume : 1;
      churnRatio = medianTurnover > 0 ? profile.turnover / medianTurnover : 1;
      climaxRatio = medianImpact > 0 ? profile.impact / medianImpact : 1;
      lowVolumeRatio = medianVolume > 0 ? volumeRatio : 1;

      // The ratios above are ALWAYS computed and always reported — they are diagnostics, and a
      // strategy will want them regardless of whether the bar was eligible for a highlight. Only
      // the VERDICT is gated.
      //
      // Gate 1 (liquidity): a median below the floor is a rounding error, not a baseline. Measured
      // on 10,000 real SPY 1-minute bars this is what stopped the extended hours from flagging
      // 46% of pre-market and 48.5% of after-hours bars.
      //
      // Gate 2 (heaviness): both remaining criteria are claims about volume being heavy, so
      // heaviness is checked rather than assumed. Measured, this is what stopped a 59-share
      // zero-range minute from being called "heavy volume that did not move price".
      const eligibleBaseline = medianVolume >= Math.max(0, settings.minBaselineVolume);
      const heavyEnough = volumeRatio >= settings.heavyVolumeRatio;
      if (!eligibleBaseline) {
        status = 'THIN_BASELINE';
      } else if (!heavyEnough) {
        status = 'OK';
      } else {
        const isClimax = climaxRatio >= settings.climaxRatio;
        const isChurn = churnRatio >= settings.churnRatio;
        interestingVolume = isClimax || isChurn;
        reason = isClimax && isChurn ? 'CLIMAX_AND_CHURN' : isClimax ? 'CLIMAX' : isChurn ? 'CHURN' : 'NONE';
      }
    }

    points.push({
      timestamp: bar.timestamp,
      timeframe: bar.timeframe,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      range: profile.range,
      turnover: profile.turnover,
      impact: profile.impact,
      volumeRatio,
      churnRatio,
      climaxRatio,
      lowVolumeRatio,
      samples,
      medianVolume,
      status,
      reason,
      interestingVolume,
    });

    // Admit this bar to the appropriate trail for FUTURE bars only.
    const outTrail = getTrail(bar);
    outTrail.volume.push(bar.volume);
    outTrail.turnover.push(profile.turnover);
    outTrail.impact.push(profile.impact);
    outTrail.timestamps.push(bar.timestamp);
    // Maintain window size for each trail independently
    if (useSessionBaselines) {
      const maxLen = window;
      if (outTrail.timestamps.length > maxLen) {
        outTrail.timestamps.shift();
        outTrail.volume.shift();
        outTrail.turnover.shift();
        outTrail.impact.shift();
      }
    } else {
      while (profileTs.length > window) {
        profileTs.shift();
        volumeTrail.shift();
        turnoverTrail.shift();
        impactTrail.shift();
      }
    }
  }

  const interestingCount = points.reduce((total, point) => total + (point.interestingVolume ? 1 : 0), 0);
  const firstVerdictIndex = points.findIndex((point) => point.status === 'OK');
  return { timeframe, settings: { ...settings, window }, points, interestingCount, firstVerdictIndex };
}

function invalidPoint(bar: CandleBar | null | undefined, timeframe: Timeframe): VolumeConfirmationPoint {
  const safe = (value: number | undefined): number => (Number.isFinite(value) ? (value as number) : 0);
  const range = 0;
  return {
    timestamp: safe(bar?.timestamp),
    timeframe: bar?.timeframe ?? timeframe,
    open: safe(bar?.open),
    high: safe(bar?.high),
    low: safe(bar?.low),
    close: safe(bar?.close),
    volume: safe(bar?.volume),
    range,
    turnover: 0,
    impact: 0,
    volumeRatio: 0,
    churnRatio: 0,
    climaxRatio: 0,
    lowVolumeRatio: 0,
    samples: 0,
    medianVolume: 0,
    status: 'INVALID_BAR',
    reason: 'NONE',
    interestingVolume: false,
  };
}

// ---------------------------------------------------------------------------
// Live state — the three states the forming candle can be in.
// ---------------------------------------------------------------------------

/**
 * What the forming candle currently is.
 *
 *   NONE                — measured (or not yet measurable) and not interesting
 *   PROJECTED_INTERESTING — the forming candle, on volume so far, is projected to finish
 *                        interesting. PROVISIONAL: it may vanish as the minute develops.
 *   CONFIRMED_INTERESTING — a COMPLETED candle whose final real OHLCV satisfies the
 *                        condition. This is locked; it is never rewritten by a projection.
 */
export type VolumeConfirmationState = 'NONE' | 'PROJECTED_INTERESTING' | 'CONFIRMED_INTERESTING';

/**
 * Resolve the live state for one candle.
 *
 * The whole point of the separation is that a projection must NEVER be able to promote a
 * completed bar. `finalInteresting` is only consulted when `isClosed` is true, so a caller
 * cannot accidentally pass a projected boolean in as a confirmed one.
 */
export function volumeConfirmationState(
  finalInteresting: boolean,
  projectedInteresting: boolean | null,
  isClosed: boolean
): VolumeConfirmationState {
  if (isClosed) return finalInteresting ? 'CONFIRMED_INTERESTING' : 'NONE';
  return projectedInteresting === true ? 'PROJECTED_INTERESTING' : 'NONE';
}
