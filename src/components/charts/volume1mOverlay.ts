/**
 * `volume1mOverlay` — the composition layer: raw bars + real live prints in, one numeric
 * render payload out.
 *
 * ---------------------------------------------------------------------------
 * WHERE THIS SITS IN THE PIPELINE
 *
 *   bars (raw OHLCV)  +  real prints  +  nowMs
 *              |
 *              v
 *   volumeConfirmation.ts   (pure classifier)
 *   rvol.ts                 (pure time-of-day series)
 *   volumeProjection.ts     (pure projection)
 *              |
 *              v
 *   THIS FILE - resolves actual vs projected, locks closed bars, decides render heights
 *              |
 *              v
 *   Volume1mOverlay  (plain numbers; no colour, no JSX, no strategy meaning)
 *              |
 *              v
 *   CandleChart      (decides colour and geometry)
 *
 * Future strategy code is expected to read `volumeConfirmation.ts` and `rvol.ts` DIRECTLY and
 * never come near this file — this one exists to serve the renderer, which is why it is the
 * only layer that knows a projection exists at all.
 *
 * ---------------------------------------------------------------------------
 * THE ACTUAL-VOLUME SOURCE, AND WHY IT IS THE BAR
 *
 * `cumulativeMinuteVolume()` sums the retained print buffer, which is capped at
 * `TRADE_PRINT_CAP = 400` per symbol and therefore UNDERCOUNTS a busy minute. The manager's
 * forming candle does not: `applyTradeToFormingMinute` runs on every admitted print BEFORE
 * any capping and accumulates `last.volume + size`. So the bar's own `volume` is the more
 * complete real figure, and it is what `actualVolume` uses whenever it is positive.
 *
 * The print sum is still computed every time, and is used when the bar has no volume yet (a
 * minute the manager has not composed). It is also what makes the print stream's evidence
 * visible rather than assumed. `actualSource` says which one was used.
 *
 * ---------------------------------------------------------------------------
 * HOW THE FORMING CANDLE IS HANDLED
 *
 * Three passes, all pure, none of them writing to the caller's bars:
 *
 *   1. ACTUAL    — classify the real series. Closed bars get their final verdict and are
 *                  LOCKED: `projectedVolume` is null and `state` is `CONFIRMED_INTERESTING` or
 *                  `NONE`, permanently. No later projection can touch them.
 *   2. PROJECTED — copy the bars, replace ONLY the last (forming) bar's volume with the
 *                  projection, re-run the classifier, and take only the last point. A
 *                  projection that fails cannot corrupt history because history was never in
 *                  the copy.
 *   3. RVOL      — the same trick: a second `calculateRvol` pass with `volumeFor` overridden
 *                  for the forming bar only, giving a PROJECTED rvol alongside the ACTUAL one.
 *
 * The separation is deliberate and is the whole reason this file exists: a projected
 * interesting signal may appear and vanish as the minute develops, and that instability must
 * never leak backwards into a bar that has already closed.
 */

import type { CandleBar, MarketDataTrade, Timeframe } from '../../types/marketData';
import {
  calculateVolumeConfirmation,
  confirmationSettings,
  volumeConfirmationState,
  type SessionBaselineConfig,
  type VolumeConfirmationPoint,
  type VolumeConfirmationReason,
  type VolumeConfirmationSettings,
  type VolumeConfirmationState,
  type VolumeConfirmationStatus,
} from './volumeConfirmation';
import {
  calculateRvol,
  rvolFormingPoint,
  rvolSettings,
  type RvolMethod,
  type RvolSeries,
  type RvolSettings,
  type RvolStatus,
} from './rvol';
import {
  calculateParticipationTrend,
  projectParticipationState,
  type ParticipationTrendResult,
  type ParticipationTrendSettings,
} from './participationTrend';
import {
  MANAGER_PRINT_BUFFER_CAPACITY,
  MINUTE_MS,
  cumulativeMinuteVolume,
  projectMinuteVolume,
  type MinuteVolumeSample,
  type ProjectedMinuteVolume,
} from './volumeProjection';

// ---------------------------------------------------------------------------
// The render gate — 1-MINUTE ONLY
// ---------------------------------------------------------------------------

/**
 * The only timeframe these indicators are drawn on.
 *
 * A product decision, not a technical limit: the daily and 10-minute charts keep exactly the
 * presentation they had, including their existing volume bars, and neither gains a Volume
 * Confirmation histogram or an RVOL line. The calculations above are timeframe-aware so the
 * numbers can be reused and unit-tested per timeframe, but the RENDER GATE is separate from
 * them on purpose — it is the single place a wrong timeframe can be caught, and it is a pure
 * function so a test can prove it refuses.
 */
export function shouldRenderVolumeIndicators(timeframe: Timeframe | string | undefined | null): boolean {
  return timeframe === '1m';
}

// ---------------------------------------------------------------------------
// Live input
// ---------------------------------------------------------------------------

export interface Volume1mLiveState {
  /** Provider print-buffer capacity, so buffer truncation can be reported honestly. */
  printBufferCapacity?: number;
  /** The manager's retained print buffer for this symbol. */
  prints: readonly MarketDataTrade[];
  /**
   * Wall clock, supplied by the caller.
   *
   * Never read from `Date.now()` inside this module or anything it calls: that is what makes
   * second-0, second-1, closed-candle and stale-clock behaviour testable without waiting.
   */
  nowMs: number;
}

export const NO_LIVE_STATE: Volume1mLiveState = { prints: [], nowMs: 0 };

export interface Volume1mOverlayOptions {
  live?: Volume1mLiveState | null;
  confirmation?: VolumeConfirmationSettings;
  rvol?: RvolSettings;
  /** Participation trend settings (windows, thresholds, persistence). */
  participation?: Partial<ParticipationTrendSettings>;
  /** Session-aware baseline config: separate trailing windows per session phase. */
  sessionBaseline?: SessionBaselineConfig | null;
  /** ET holiday keys, so a holiday never counts as a prior session. */
  holidays?: ReadonlySet<string>;
  /**
   * Provider print-buffer capacity. Defaults to the manager's real value so callers that
   * forget to pass it still get honest truncation detection rather than a silently over-count.
   */
  printBufferCapacity?: number;
}

// ---------------------------------------------------------------------------
// Render payload
// ---------------------------------------------------------------------------

/** Plain-language, direction-free description of why a bar is highlighted. */
export const VOLUME_REASON_LABEL: Readonly<Record<VolumeConfirmationReason, string>> = {
  NONE: 'ordinary volume for these bars',
  CLIMAX: 'unusually heavy volume that also moved price a long way',
  CHURN: 'unusually heavy volume that did not move price',
  CLIMAX_AND_CHURN: 'heavy volume on a wide bar',
};

export interface VolumeOverlayBar {
  timestamp: number;
  /** Real volume for the SOLID part of the bar. Never an estimate. */
  actualVolume: number;
  /**
   * Estimated final volume at close, or null for a closed bar. The FAINT extension.
   * Never merged into `actualVolume`.
   */
  projectedVolume: number | null;
  /** Estimated volume still to come. `projectedVolume - actualVolume`, floored at 0. */
  projectedAdditionalVolume: number;
  /** True only for the forming candle. */
  isForming: boolean;

  /** The final verdict for a closed bar; the projected verdict for the forming one. */
  interesting: boolean;
  /** Non-null only while forming. The verdict that may still vanish. */
  projectedInteresting: boolean | null;
  state: VolumeConfirmationState;
  reason: VolumeConfirmationReason;
  reasonLabel: string;
  /**
   * Why this bar carries no verdict. `THIN_BASELINE` means a baseline existed but was too small
   * for a ratio against it to mean anything, so the bar was deliberately left unflagged — which
   * is different from `NONE` ("measured, and ordinary") and must be reported as such.
   */
  status: VolumeConfirmationStatus;
  /** The trailing median volume the ratios were measured against. Exposed for the tooltip. */
  medianVolume: number;

  // Diagnostics, for the tooltip and for any future consumer that wants the numbers.
  volumeRatio: number;
  churnRatio: number;
  climaxRatio: number;
  range: number;

  /** True when `actualVolume` is known to be at most this (print buffer overflowed). */
  actualIsLowerBound: boolean;
  /** Which real source `actualVolume` came from. */
  actualSource: 'BAR' | 'PRINTS';
  /** Real prints inside this minute and retained. Evidence, not a volume. */
  printCount: number;
  /** The projection's honest status. `TOO_EARLY` means no extension is drawn. */
  projectionQuality: ProjectedMinuteVolume['quality'] | null;
}

export interface VolumeOverlayRvolPoint {
  timestamp: number;
  /** Participation vs the comparable point in the session, from real volume only. */
  rvol: number;
  smoothedRvol: number;
  /** The same reading if the forming candle finishes on its PROJECTED volume. Null when closed. */
  projectedRvol: number | null;
  change: number;
  slope: number;
  tradingDayKey: string;
  minuteOfDay: number;
  /** `OK` only where this point is a genuine time-of-day comparison. */
  status: RvolStatus;
  /** Prior sessions that contributed to the baseline AT THIS MINUTE. */
  baselineSamples: number;
  /** The median cumulative volume this point was divided by. */
  baseline: number;
  /** False where the 1.0 line would be asserting more than the data supports. */
  referenceAvailable: boolean;
}

export interface VolumeOverlayRvol {
  points: VolumeOverlayRvolPoint[];
  method: RvolMethod;
  /** True only for a genuine time-of-day RVOL. Drives the compact label. */
  isTimeOfDay: boolean;
  /** The line the user is actually reading. */
  currentValue: number | null;
  /**
   * True only when the LATEST point is a genuine reading. When false the value (often a
   * forced 1.0 from the calculation) must NOT be presented as "normal participation" — the
   * panel shows an explicit unavailable state instead.
   */
  currentAvailable: boolean;
  /** The latest point's status, so the panel can say WHY it is unavailable. */
  currentStatus: RvolStatus;
  /** Projected current value while forming, kept separate from `currentValue`. */
  projectedCurrentValue: number | null;
  currentChange: number;
  /** Why this is not a true time-of-day RVOL, if it isn't. Null when it is. */
  limitation: string | null;
  priorSessions: number;
  /** Draw the 1.0 hairline. */
  referenceAvailable: boolean;
  referenceValue: number;
}

export interface Volume1mOverlay {
  enabled: true;
  timeframe: '1m';
  bars: VolumeOverlayBar[];
  rvol: VolumeOverlayRvol;
  /**
   * Beta 0.1.8: the PARTICIPATION TREND (INCREASING / FLAT / DECREASING). This REPLACES the old
   * VMOM fast/slow squiggle as the user-facing volume-trend indicator.
   */
  participation: ParticipationTrendResult;
  /**
   * Largest volume the histogram must fit, INCLUDING projections, so the faint extension is
   * never clipped by the scale.
   */
  maxVolume: number;
  /** The forming candle, if there is one with real prints in it. */
  projection: ProjectedMinuteVolume | null;
  minuteSample: MinuteVolumeSample | null;
  interestingCount: number;
  /** Count of bars whose state is `PROJECTED_INTERESTING`. Shown as provisional. */
  projectedCount: number;
  confirmationSettings: VolumeConfirmationSettings;
  rvolSettings: RvolSettings;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/**
 * Beta 0.1.8 — the overlay's HISTORICAL base, cached between ticks.
 *
 * The classifier and RVOL over the COMPLETED bars do not change while the current minute is
 * forming; only the last bar does. Rebuilding them on every market-data tick was the single
 * largest cost in the app. The cache holds the completed-bar results so a tick only recomputes
 * the forming bar's suffix (a `window`-bounded classification and a constant-time RVOL point).
 */
export interface VolumeOverlayCache {
  key: string;
  base: {
    actualPoints: VolumeConfirmationPoint[];
    actualInterestingCount: number;
    rvol: RvolSeries;
    participation: ParticipationTrendResult;
  } | null;
}

/** A cheap structural signature of the completed bars plus the settings that shape a verdict. */
function overlayBaseKey(bars: readonly CandleBar[], options: Volume1mOverlayOptions): string {
  const n = bars.length;
  const first = bars[0];
  const last = bars[n - 1];
  const c = options.confirmation ?? confirmationSettings('1m');
  const sb = options.sessionBaseline?.sessionSnapshot;
  return [
    n,
    first?.timestamp ?? 'n',
    last?.timestamp ?? 'n',
    last?.volume ?? 'n',
    last?.close ?? 'n',
    last?.high ?? 'n',
    last?.low ?? 'n',
    `${c.window}/${c.climaxRatio}/${c.churnRatio}/${c.heavyVolumeRatio}/${c.minBaselineVolume}`,
    sb ? `${sb.tradingDayKey}/${sb.regularOpenMs}/${sb.regularCloseMs}` : 'nosb',
    options.holidays ? options.holidays.size : 0,
  ].join('|');
}

/**
 * Build the overlay. Returns `null` when there is nothing to draw (no bars), which is the
 * signal for the chart to fall back to its existing volume presentation untouched.
 *
 * `cache` (optional) is owned by the caller and lets a tick reuse the completed-bar work.
 */
export function buildVolume1mOverlay(
  bars: readonly CandleBar[],
  options: Volume1mOverlayOptions = {},
  cache?: VolumeOverlayCache
): Volume1mOverlay | null {
  if (bars.length === 0) return null;

  const confirmation = options.confirmation ?? confirmationSettings('1m');
  const rvolOpts = options.rvol ?? rvolSettings();
  const live = options.live ?? null;

  // ---- identify the forming candle -------------------------------------------
  // Only a bar whose own timestamp IS the current minute can carry a projection. If the feed
  // has not yet composed the new minute, there is no bar to project and nothing is drawn —
  // an absent bar is never back-filled with an estimate.
  const lastBar = bars[bars.length - 1];
  const nowMs = live?.nowMs ?? 0;
  const currentMinuteStart = nowMs > 0 ? Math.floor(nowMs / MINUTE_MS) * MINUTE_MS : null;
  const formingStartMs = currentMinuteStart !== null && lastBar.timestamp === currentMinuteStart ? currentMinuteStart : null;
  const forming = formingStartMs !== null;
  const completedBars = forming ? bars.slice(0, -1) : bars;

  const minuteSample =
    formingStartMs !== null && live
      ? cumulativeMinuteVolume(
          live.prints,
          formingStartMs,
          live.printBufferCapacity ?? options.printBufferCapacity ?? MANAGER_PRINT_BUFFER_CAPACITY
        )
      : null;

  // ---- HISTORICAL BASE: classify + RVOL over the COMPLETED bars ----------------
  // Reused across every tick of the forming minute. A new bar (or a settings change) produces a
  // new key and one full rebuild, which happens at most once per minute.
  const baseKey = overlayBaseKey(completedBars, options);
  let base = cache && cache.key === baseKey ? cache.base : null;
  if (!base) {
    const classified = calculateVolumeConfirmation(completedBars, confirmation, options.sessionBaseline ?? null);
    const rvol = calculateRvol(completedBars, rvolOpts, { holidays: options.holidays });
    const minuteBaseline = rvol.live?.lastSessionBaseline.barByMinute ?? null;
    base = {
      actualPoints: classified.points,
      actualInterestingCount: classified.interestingCount,
      rvol,
      // The participation trend over the COMPLETED bars is stable while the minute forms; only
      // the forming bar's provisional endpoint changes, so it is cached here and re-projected.
      participation: calculateParticipationTrend(
        { completed: completedBars, minuteBaseline },
        options.participation
      ),
    };
    if (cache) {
      cache.key = baseKey;
      cache.base = base;
    }
  }

  // ---- ACTUAL volume for the forming bar --------------------------------------
  const barVolume = Number.isFinite(lastBar.volume) && lastBar.volume > 0 ? lastBar.volume : 0;
  const printVolume = minuteSample?.actualVolume ?? 0;
  const formingActualVolume = barVolume > 0 ? barVolume : printVolume;
  const formingActualSource: 'BAR' | 'PRINTS' = barVolume > 0 ? 'BAR' : 'PRINTS';

  // ---- PROJECTION: only ever for the forming candle --------------------------
  const projection =
    formingStartMs !== null && live
      ? projectMinuteVolume({
          minuteStartMs: formingStartMs,
          nowMs,
          actualVolume: formingActualVolume,
          actualIsLowerBound: barVolume > 0 ? false : (minuteSample?.isLowerBound ?? false),
        })
      : null;

  // ---- FORMING classifier point: classify only the trailing window -------------
  //
  // The classifier's verdict for the last bar depends only on the `window` bars STRICTLY BEFORE
  // it, which are identical to the full pass's, so a `window + 1` slice reproduces the point
  // exactly. O(window) instead of O(n).
  let formingPoint: VolumeConfirmationPoint | null = null;
  if (forming) {
    const tailLength = Math.min(bars.length, Math.max(2, confirmation.window + 1));
    const tail = bars.slice(bars.length - tailLength);
    const classified = calculateVolumeConfirmation(tail, confirmation, options.sessionBaseline ?? null);
    formingPoint = classified.points[classified.points.length - 1] ?? null;
  }
  const actualPoints: VolumeConfirmationPoint[] = formingPoint
    ? [...base.actualPoints, formingPoint]
    : base.actualPoints;
  const actualInterestingCount =
    base.actualInterestingCount + (formingPoint && formingPoint.interestingVolume ? 1 : 0);

  // ---- PROJECTED verdict: same trailing-window trick, projected volume ----------
  let projectedInteresting: boolean | null = null;
  let projectedReason: VolumeConfirmationReason = 'NONE';
  if (projection?.projectedVolume !== null && projection?.projectedVolume !== undefined) {
    const tailLength = Math.min(bars.length, Math.max(2, confirmation.window + 1));
    const tail = bars.slice(bars.length - tailLength);
    const replaced = { ...tail[tail.length - 1], volume: projection.projectedVolume };
    const projected = calculateVolumeConfirmation(
      [...tail.slice(0, -1), replaced],
      confirmation,
      options.sessionBaseline ?? null
    );
    const last = projected.points[projected.points.length - 1];
    if (last) {
      projectedInteresting = last.interestingVolume;
      projectedReason = last.reason;
    }
  }

  // ---- RVOL: base points + a derived forming point -----------------------------
  //
  // RVOL is cumulative from the session open and the forming bar is the LAST bar, so replacing
  // its volume changes only that one point's numerator. The forming point is derived from the
  // base's live context in constant time instead of re-running the whole series.
  const formingRvolPoint = forming ? rvolFormingPoint(base.rvol, lastBar, rvolOpts, formingActualVolume) : null;
  const rvolPointsSource = formingRvolPoint ? [...base.rvol.points, formingRvolPoint] : base.rvol.points;
  const rvolActual = base.rvol;

  const projectedByTs = new Map<number, number>();
  if (projection?.projectedVolume !== null && projection?.projectedVolume !== undefined) {
    for (const point of rvolPointsSource) projectedByTs.set(point.timestamp, point.rvol);
    const formingTs = lastBar.timestamp;
    const formingPointRvol = rvolPointsSource.find((p) => p.timestamp === formingTs);
    if (formingPointRvol && formingPointRvol.baseline > 0) {
      const projectedRunning =
        formingPointRvol.cumulativeVolume - formingPointRvol.volume + projection.projectedVolume;
      projectedByTs.set(formingTs, projectedRunning / formingPointRvol.baseline);
    }
  }

  // ---- PARTICIPATION TREND: is overall participation increasing/flat/decreasing? -----
  //
  // Beta 0.1.8: this REPLACES the old VMOM (a fast/slow EMA ratio that tracked the raw
  // histogram bar for bar). It compares a recent window of completed candles against a
  // preceding window, normalises by the time-of-day baseline when one exists, smooths, and
  // requires persistence + hysteresis before committing a state. The forming bar enters only
  // as a provisional endpoint.
  const minuteBaseline = base.rvol.live?.lastSessionBaseline.barByMinute ?? null;
  const formingIsLast = forming;
  // The confirmed trend is cached over the completed bars; only the forming bar's provisional
  // endpoint is recomputed per tick.
  const participationProjected = formingIsLast
    ? projectParticipationState({
        result: base.participation,
        completed: completedBars,
        forming: lastBar,
        projectedVolume: projection?.projectedVolume ?? null,
        minuteBaseline,
      })
    : null;
  const participation: ParticipationTrendResult =
    participationProjected !== null
      ? { ...base.participation, projectedState: participationProjected }
      : base.participation;

  // ---- assemble per-bar payload ----------------------------------------------
  const overlayBars: VolumeOverlayBar[] = actualPoints.map((point, index) => {
    const bar = bars[index];
    const isForming = index === bars.length - 1 && formingStartMs !== null && point.timestamp === formingStartMs;
    const projected = isForming ? (projection?.projectedVolume ?? null) : null;

    // A closed bar is LOCKED. Its `interesting` is the final real verdict and stays that way
    // forever; `projectedInteresting` is only ever non-null on the forming bar.
    const interesting = isForming ? (projectedInteresting ?? false) : point.interestingVolume;
    const reason = isForming ? projectedReason : point.reason;
    const state = volumeConfirmationState(point.interestingVolume, isForming ? projectedInteresting : null, !isForming);

    const actualVolume = isForming ? formingActualVolume : bar.volume;
    const additional = isForming && projected !== null ? Math.max(0, projected - actualVolume) : 0;

    return {
      timestamp: point.timestamp,
      actualVolume,
      projectedVolume: projected,
      projectedAdditionalVolume: additional,
      isForming,
      interesting,
      projectedInteresting: isForming ? projectedInteresting : null,
      state,
      reason,
      reasonLabel: VOLUME_REASON_LABEL[reason],
      status: point.status,
      medianVolume: point.medianVolume,
      volumeRatio: point.volumeRatio,
      churnRatio: point.churnRatio,
      climaxRatio: point.climaxRatio,
      range: point.range,
      actualIsLowerBound: isForming && formingActualSource === 'PRINTS' ? (minuteSample?.isLowerBound ?? false) : false,
      actualSource: isForming ? formingActualSource : 'BAR',
      printCount: isForming ? (minuteSample?.printCount ?? 0) : 0,
      projectionQuality: isForming ? (projection?.quality ?? null) : null,
    };
  });

  let maxVolume = 0;
  let projectedCount = 0;
  for (const bar of overlayBars) {
    if (bar.actualVolume > maxVolume) maxVolume = bar.actualVolume;
    // The scale must accommodate the projection, or the faint extension would be clipped and
    // the bar would look like it shrank when it actually finished larger.
    const projectedPeak = bar.projectedVolume ?? 0;
    if (projectedPeak > maxVolume) maxVolume = projectedPeak;
    if (bar.state === 'PROJECTED_INTERESTING') projectedCount += 1;
  }

  const lastRvol = rvolPointsSource[rvolPointsSource.length - 1] ?? null;
  const rvolPoints: VolumeOverlayRvolPoint[] = rvolPointsSource.map((point) => ({
    timestamp: point.timestamp,
    rvol: point.rvol,
    smoothedRvol: point.smoothedRvol,
    projectedRvol: projectedByTs.get(point.timestamp) ?? null,
    change: point.change,
    slope: point.slope,
    tradingDayKey: point.tradingDayKey,
    minuteOfDay: point.minuteOfDay,
    status: point.status,
    baselineSamples: point.baselineSamples,
    baseline: point.baseline,
    referenceAvailable: point.referenceAvailable,
  }));

  // A 1.0 hairline is only worth drawing when the reading behind it is a real time-of-day
  // comparison. It used to be hardcoded `true`, which put a "normal participation" ruler under
  // points that had no baseline at all, and under a fallback whose denominator is a trailing
  // median of PER-BAR volume — a different quantity wearing the same number.
  const referenceAvailable =
    rvolActual.method === 'TIME_OF_DAY' &&
    rvolPoints.some((point) => point.referenceAvailable);

  return {
    enabled: true,
    timeframe: '1m',
    bars: overlayBars,
    rvol: {
      points: rvolPoints,
      method: rvolActual.method,
      isTimeOfDay: rvolActual.method === 'TIME_OF_DAY',
      currentValue: lastRvol ? lastRvol.smoothedRvol : null,
      currentAvailable: lastRvol ? lastRvol.referenceAvailable : false,
      currentStatus: lastRvol ? lastRvol.status : 'WARMUP',
      projectedCurrentValue: lastRvol ? (projectedByTs.get(lastRvol.timestamp) ?? null) : null,
      currentChange: lastRvol ? lastRvol.change : 0,
      limitation: rvolActual.limitation,
      priorSessions: rvolActual.priorSessions,
      referenceAvailable,
      referenceValue: 1,
    },
    participation,
    maxVolume,
    projection,
    minuteSample,
    interestingCount: actualInterestingCount,
    projectedCount,
    confirmationSettings: confirmation,
    rvolSettings: rvolOpts,
  };
}
