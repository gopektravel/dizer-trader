/**
 * Paper Party — Volume Momentum (VMOM): a smoothed measure of whether trading
 * PARTICIPATION is building or fading. Pure, non-React, no DOM, no clock.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT RVOL
 *
 * Conventional RVOL answers "is today heavier than a normal day at this time?" by dividing a
 * CUMULATIVE-From-open volume by a cumulative baseline. That is a level, and on a 1-minute
 * chart it is dominated by how far into the session we are — it says nothing about whether
 * activity is ACCELERATING right now.
 *
 * VMOM answers a different question: "is the recent RATE of volume above or below the slower
 * baseline?" It is a ratio of two exponential moving averages of PER-BAR volume, so it is
 * dimensionless, session-local and smooth. The two are kept as SEPARATE indicators and are
 * never merged (see the Stage-3 report).
 *
 * ---------------------------------------------------------------------------
 * THE FORMULA
 *
 *   fast = EMA(volume, fastLength)      (default 3)
 *   slow = EMA(volume, slowLength)      (default 12)
 *   VMOM = ln(fast / slow)
 *
 * Reference is 0: positive means the recent rate exceeds the slower baseline (participation
 * building); negative means it trails (fading); ~0 means stable. The LOG makes multiplicative
 * increases and decreases symmetric — a doubling and a halving are +0.69 and −0.69, not 2 and
 * 0.5 — which is what makes a single zero line meaningful.
 *
 * A RISING VMOM DOES NOT MEAN THE LATEST BAR'S ABSOLUTE VOLUME ROSE. It means the fast average
 * is gaining on the slow average; a quieting tape whose baseline is falling faster can still
 * show VMOM rising. The tooltip states this.
 *
 * ---------------------------------------------------------------------------
 * SESSION, PARTIAL BARS AND DATA SUFFICIENCY
 *
 *  - EMAs RESET at each ET trading-day boundary (and the premarket→RTH transition is inside
 *    one ET day here). A prior day's tape never seeds today's reading.
 *  - A reading is emitted only once the slow EMA has at least `minSamples` bars behind it;
 *    before that `status` is `WARMUP` and `value` is null (NOT a forced 0).
 *  - If the slow EMA is at or below `denominatorFloor`, `status` is `INSUFFICIENT_DATA` and
 *    `value` is null — a thin tape produces no reading rather than a huge one.
 *  - The FORMING bar is never fed in raw. The caller may supply a PROJECTED full-minute volume
 *    for the last bar (via `volumeFor`), which is computed separately and returned as
 *    `projectedValue`; the confirmed historical points never change.
 *
 * No lookahead: each point uses only bars at or before it.
 */

import type { CandleBar } from '../../types/marketData';
import { etDayKey, ET_TIME_ZONE } from '../../indicators/session';

export type VmomStatus = 'OK' | 'WARMUP' | 'INSUFFICIENT_DATA';

export type VmomSensitivity = 'LOW' | 'NORMAL' | 'HIGH';

export interface VmomSettings {
  /** Fast EMA length (bars). */
  fastLength: number;
  /** Slow EMA length (bars). */
  slowLength: number;
  /** Minimum bars behind the slow EMA before a reading is trusted. */
  minSamples: number;
  /** The slow EMA must exceed this (shares) for ln(fast/slow) to mean anything. */
  denominatorFloor: number;
}

/**
 * Sensitivity presets. Higher sensitivity = shorter windows = more responsive, less smooth.
 * NORMAL (3/12) is the default recommended by the audit's log-ratio hypothesis.
 */
export const VMOM_PRESETS: Readonly<Record<VmomSensitivity, Pick<VmomSettings, 'fastLength' | 'slowLength'>>> = Object.freeze({
  LOW: { fastLength: 3, slowLength: 20 },
  NORMAL: { fastLength: 3, slowLength: 12 },
  HIGH: { fastLength: 2, slowLength: 8 },
});

export const DEFAULT_VMOM_SETTINGS: VmomSettings = Object.freeze({
  minSamples: 12,
  denominatorFloor: 1,
  ...VMOM_PRESETS.NORMAL,
});

export interface VmomPoint {
  timestamp: number;
  tradingDayKey: string;
  /** ln(fast/slow), or null when unavailable. */
  value: number | null;
  /** fast/slow, or null. The ratio form of the same reading. */
  ratio: number | null;
  fast: number;
  slow: number;
  status: VmomStatus;
  /** value − previous value within the same session (0 on a session's first point). */
  change: number;
}

export interface VmomSeries {
  points: VmomPoint[];
  /** Latest confirmed reading (null when unavailable). */
  currentValue: number | null;
  currentRatio: number | null;
  currentStatus: VmomStatus;
  /**
   * The forming bar's provisional reading computed from a PROJECTED full-minute volume, or
   * null. Never merged into `points`; the historical line is untouched.
   */
  projectedValue: number | null;
  projectedRatio: number | null;
  /** Why the reading is unavailable, when it is. */
  limitation: string | null;
  settings: VmomSettings;
}

export interface VmomInput {
  /** COMPLETED bars only, oldest first. This is the stable historical line. */
  completed: readonly CandleBar[];
  /** The forming bar (carrying its own partial volume), or null. Never enters `points`. */
  forming?: CandleBar | null;
  /** The forming bar's PROJECTED full-minute volume, or null. Drives `projectedValue`. */
  projectedVolume?: number | null;
}

/** Exponential moving average step: `ema + alpha * (value - ema)`, with alpha = 2/(len+1). */
function emaStep(previous: number, value: number, length: number): number {
  const alpha = 2 / (length + 1);
  return previous + alpha * (value - previous);
}

function volumeOf(bar: CandleBar): number {
  const v = bar.volume;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Compute the VMOM series.
 *
 * `completed` are the COMPLETED bars only (oldest first) — the stable historical line. The
 * optional `forming` bar and its `projectedVolume` produce a SEPARATE provisional endpoint
 * (`projectedValue`) that never enters `points`.
 */
export function calculateVmom(input: VmomInput, settings: Partial<VmomSettings> = {}): VmomSeries {
  const s: VmomSettings = { ...DEFAULT_VMOM_SETTINGS, ...settings };
  s.fastLength = Math.max(1, Math.floor(s.fastLength));
  s.slowLength = Math.max(1, Math.floor(s.slowLength));

  // Confirmed series over the COMPLETED bars only — never the forming bar.
  const points = computeVmomPoints(input.completed, s);
  const last = points[points.length - 1] ?? null;

  // Provisional endpoint: the completed series PLUS the forming bar carrying its PROJECTED
  // full-minute volume. A second pass; `points` above is never rewritten.
  let projectedValue: number | null = null;
  let projectedRatio: number | null = null;
  const forming = input.forming ?? null;
  const projectedVolume = input.projectedVolume ?? null;
  if (forming && projectedVolume !== null && Number.isFinite(projectedVolume) && projectedVolume > 0) {
    const projectedPoints = computeVmomPoints(
      [...input.completed, { ...forming, volume: projectedVolume }],
      s
    );
    const lastProjected = projectedPoints[projectedPoints.length - 1];
    if (lastProjected) {
      projectedValue = lastProjected.value;
      projectedRatio = lastProjected.ratio;
    }
  }

  const limitation =
    last?.status === 'WARMUP'
      ? `Waiting for ${Math.max(s.slowLength, s.minSamples)} completed bars to establish the slow baseline.`
      : last?.status === 'INSUFFICIENT_DATA'
        ? 'The recent volume baseline is too small for a meaningful ratio (thin tape).'
        : null;

  return {
    points,
    currentValue: last ? last.value : null,
    currentRatio: last ? last.ratio : null,
    currentStatus: last ? last.status : 'WARMUP',
    projectedValue,
    projectedRatio,
    limitation,
    settings: { ...s },
  };
}

/** The core loop. Pure; no projection of its own, so it can never recurse. */
function computeVmomPoints(bars: readonly CandleBar[], s: VmomSettings): VmomPoint[] {
  const points: VmomPoint[] = [];
  let sessionKey: string | null = null;
  let fast = 0;
  let slow = 0;
  let samples = 0;
  let previousValue: number | null = null;

  for (const bar of bars) {
    const dayKey = etDayKey(bar.timestamp, ET_TIME_ZONE);
    if (dayKey !== sessionKey) {
      // New ET trading day: reset the EMAs so a prior day never seeds today's reading.
      sessionKey = dayKey;
      fast = 0;
      slow = 0;
      samples = 0;
      previousValue = null;
    }

    const volume = volumeOf(bar);

    if (samples === 0) {
      fast = volume;
      slow = volume;
    } else {
      fast = emaStep(fast, volume, s.fastLength);
      slow = emaStep(slow, volume, s.slowLength);
    }
    samples += 1;

    let status: VmomStatus;
    let value: number | null = null;
    let ratio: number | null = null;
    if (samples < Math.max(s.slowLength, s.minSamples)) {
      status = 'WARMUP';
    } else if (!(slow > s.denominatorFloor)) {
      status = 'INSUFFICIENT_DATA';
    } else {
      status = 'OK';
      ratio = fast / slow;
      value = Math.log(ratio);
    }

    const change = value !== null && previousValue !== null ? value - previousValue : 0;
    if (value !== null) previousValue = value;

    points.push({ timestamp: bar.timestamp, tradingDayKey: dayKey, value, ratio, fast, slow, status, change });
  }

  return points;
}
