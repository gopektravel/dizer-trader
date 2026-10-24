/**
 * VMOM V2 — sustained volume trend (robust median windows).
 *
 * Pure, non-React. Uses COMPLETED bars only for the stable history; the forming bar is handled
 * by the caller and enters only as a provisional endpoint.
 *
 * ---------------------------------------------------------------------------
 * WHY MEDIANS AND NOT EMAs
 *
 * The first V2 used a fast/slow EMA ratio. It is smooth, but it is NOT robust: a single
 * 100x spike raises the slow EMA, and once the fast EMA decays back to normal the ratio reads
 * BELOW 1 and the indicator calls a quiet tape "FADING". That is exactly the isolated-spike
 * false signal this indicator exists to avoid.
 *
 * A MEDIAN is unmoved by an outlier — the same reason `volumeConfirmation.ts` uses a trailing
 * median rather than a mean. Comparing the median of a SHORT recent window against the median
 * of a LONGER window therefore answers "is the typical recent bar heavier than the typical
 * older bar?" and a single spike barely moves either median.
 *
 * ---------------------------------------------------------------------------
 * PERSISTENCE + HYSTERESIS
 *
 * A raw state is computed per bar from the ratio. The COMMITTED state only changes when:
 *   - the raw state has held for `persistBars` consecutive bars, AND
 *   - the ratio has crossed `threshold + hysteresis` (a band), not merely `threshold`.
 *
 * The hysteresis band is what stops the state flapping on a ratio that sits exactly on the
 * threshold; the persistence count is what stops a single bar committing a trend.
 */
import type { CandleBar } from '../../types/marketData';
import { etDayKey, ET_TIME_ZONE } from '../../indicators/session';

export type VmomV2State = 'INSUFFICIENT' | 'STABLE' | 'BUILDING' | 'FADING';

export interface VmomV2Settings {
  /** Bars in the SHORT (recent) median window. */
  fastWindow: number;
  /** Bars in the LONG (baseline) median window. */
  slowWindow: number;
  /** Ratio must exceed 1 ± this to be a candidate trend. */
  thresholdPct: number;
  /** Consecutive candidate bars required before the committed state flips. */
  persistBars: number;
  /** Extra band above/below the threshold before a flip commits (anti-flap). */
  hysteresisPct: number;
  /** Completed bars required before any verdict is trusted. */
  minBars: number;
}

export const VMOM_V2_DEFAULTS: VmomV2Settings = {
  fastWindow: 6,
  slowWindow: 20,
  thresholdPct: 0.12,
  persistBars: 3,
  hysteresisPct: 0.06,
  minBars: 20,
};

export interface VmomV2Point {
  timestamp: number;
  tradingDayKey: string;
  /** Median of the recent window. */
  fastMedian: number;
  /** Median of the longer baseline window. */
  slowMedian: number;
  /** fastMedian / slowMedian. */
  ratio: number;
  state: VmomV2State;
  confirmed: boolean;
}

export interface VmomV2Result {
  points: VmomV2Point[];
  current: VmomV2Point | null;
  state: VmomV2State;
  projectedState: VmomV2State | null;
  limitation: string | null;
}

function volumeOf(b: CandleBar): number {
  const v = b.volume;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Linear-interpolated median of a small array. Copies before sorting. */
function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The raw (uncommitted) state for one ratio. */
function rawState(ratio: number, thresholdPct: number): VmomV2State {
  if (ratio > 1 + thresholdPct) return 'BUILDING';
  if (ratio < 1 - thresholdPct) return 'FADING';
  return 'STABLE';
}

/**
 * Compute the VMOM V2 series over COMPLETED bars.
 *
 * `completed` is the stable historical line. The optional `forming` bar and its
 * `projectedVolume` produce a SEPARATE provisional endpoint (`projectedState`) that never
 * enters `points` and never rewrites a confirmed point.
 */
export function calculateVmomV2(
  completed: readonly CandleBar[],
  forming?: CandleBar | null,
  projectedVol?: number | null,
  settings: Partial<VmomV2Settings> = {}
): VmomV2Result {
  const s = { ...VMOM_V2_DEFAULTS, ...settings };
  const fast = Math.max(2, Math.floor(s.fastWindow));
  const slow = Math.max(fast + 2, Math.floor(s.slowWindow));
  const persist = Math.max(2, Math.floor(s.persistBars));
  const hysteresis = Math.max(0, s.hysteresisPct);

  const vols = completed.map((b) => ({
    ts: b.timestamp,
    day: etDayKey(b.timestamp, ET_TIME_ZONE),
    v: volumeOf(b),
  }));

  const points: VmomV2Point[] = [];
  if (vols.length === 0) {
    return { points, current: null, state: 'INSUFFICIENT', projectedState: null, limitation: 'No completed bars' };
  }

  const values = vols.map((x) => x.v);

  // Rolling medians, bounded to the CURRENT ET trading day so a window never mixes yesterday's
  // close with today's open. `sessionStart[i]` is the first index of the day bar `i` belongs to.
  const sessionStart: number[] = new Array(values.length);
  let dayStart = 0;
  for (let i = 0; i < vols.length; i += 1) {
    if (i > 0 && vols[i].day !== vols[i - 1].day) dayStart = i;
    sessionStart[i] = dayStart;
  }

  const fastMedians: number[] = [];
  const slowMedians: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const fStart = Math.max(sessionStart[i], i - fast + 1);
    const sStart = Math.max(sessionStart[i], i - slow + 1);
    fastMedians.push(medianOf(values.slice(fStart, i + 1)));
    slowMedians.push(medianOf(values.slice(sStart, i + 1)));
  }

  // Raw states. A verdict needs enough SAME-SESSION bars behind it, not just enough bars in the
  // series, so a new trading day starts fresh rather than inheriting yesterday's verdict.
  const raw: VmomV2State[] = values.map((_, i) => {
    if (i + 1 - sessionStart[i] < s.minBars) return 'INSUFFICIENT';
    const ratio = slowMedians[i] > 0 ? fastMedians[i] / slowMedians[i] : 1;
    return rawState(ratio, s.thresholdPct);
  });

  // Commit with persistence + hysteresis.
  const committed: VmomV2State[] = raw.slice();
  let committedState: VmomV2State = 'STABLE';
  let streak = 0;
  for (let i = 0; i < raw.length; i += 1) {
    // A new day resets the committed state and the persistence streak.
    if (i > 0 && vols[i].day !== vols[i - 1].day) {
      committedState = 'STABLE';
      streak = 0;
    }
    if (i + 1 - sessionStart[i] < s.minBars) {
      committed[i] = 'INSUFFICIENT';
      continue;
    }
    const ratio = slowMedians[i] > 0 ? fastMedians[i] / slowMedians[i] : 1;
    const r = raw[i];
    if (r === 'BUILDING') {
      // Only count toward a flip when the ratio clears threshold + hysteresis.
      streak = ratio >= 1 + s.thresholdPct + hysteresis ? streak + 1 : 0;
      if (streak >= persist) committedState = 'BUILDING';
    } else if (r === 'FADING') {
      streak = ratio <= 1 - s.thresholdPct - hysteresis ? streak + 1 : 0;
      if (streak >= persist) committedState = 'FADING';
    } else {
      // STABLE. Return to STABLE once the ratio is back inside the band.
      if (ratio < 1 + s.thresholdPct + hysteresis && ratio > 1 - s.thresholdPct - hysteresis) {
        committedState = 'STABLE';
      }
      streak = 0;
    }
    committed[i] = committedState;
  }

  for (let i = 0; i < vols.length; i += 1) {
    const ratio = slowMedians[i] > 0 ? fastMedians[i] / slowMedians[i] : 1;
    points.push({
      timestamp: vols[i].ts,
      tradingDayKey: vols[i].day,
      fastMedian: fastMedians[i],
      slowMedian: slowMedians[i],
      ratio,
      state: committed[i],
      confirmed: true,
    });
  }

  const current = points[points.length - 1] ?? null;
  const state: VmomV2State = current
    ? current.state
    : vols.length < s.minBars
      ? 'INSUFFICIENT'
      : 'STABLE';

  // Provisional endpoint for the forming bar. It never rewrites confirmed history and it only
  // reports a trend when the projected ratio clears the SAME threshold + hysteresis band.
  let projectedState: VmomV2State | null = null;
  if (
    forming &&
    projectedVol != null &&
    Number.isFinite(projectedVol) &&
    projectedVol > 0 &&
    vols.length >= s.minBars
  ) {
    const projectedValues = [...values, projectedVol];
    const n = projectedValues.length;
    const projFast = medianOf(projectedValues.slice(Math.max(0, n - fast), n));
    const projSlow = medianOf(projectedValues.slice(Math.max(0, n - slow), n));
    const ratio = projSlow > 0 ? projFast / projSlow : 1;
    if (ratio >= 1 + s.thresholdPct + hysteresis && committedState === 'BUILDING') projectedState = 'BUILDING';
    else if (ratio <= 1 - s.thresholdPct - hysteresis && committedState === 'FADING') projectedState = 'FADING';
    else projectedState = 'STABLE';
  }

  const limitation = state === 'INSUFFICIENT' ? `Insufficient completed bars for sustained trend (need >=${s.minBars})` : null;
  return { points, current, state, projectedState, limitation };
}
