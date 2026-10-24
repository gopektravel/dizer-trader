/**
 * Paper Party — Time & Sales print SIGNIFICANCE (pure, non-React)
 *
 * WHY THIS EXISTS, SEPARATE FROM CLASSIFICATION.
 *
 * `printMetrics.classifyPrintSide` answers ONE factual question: where did the price print
 * relative to the quote we hold (AT_ASK / AT_BID / BETWEEN / INDETERMINATE). That is a fact
 * about price, not about intent, and it is true of EVERY print — which is exactly why
 * colouring every print by it turned the tape into red/green noise.
 *
 * This module answers a different question: *is this print (or the burst it sits in) worth
 * looking at?* It is deliberately independent of classification and of candle colour.
 *
 * THREE SEPARATE CONCEPTS (never collapsed):
 *   A. CLASSIFICATION — quote-relative side. Owned by `printMetrics`. Not used for colour.
 *   B. SIGNIFICANCE   — this module: is the print/burst unusual? (level + tone + reason)
 *   C. PRESENTATION   — the panel maps (level, tone) to a CSS class. Ordinary stays neutral.
 *
 * HOW SIGNIFICANCE IS DECIDED (robust, adaptive — no fixed universal share threshold):
 *
 *  1. SIZE z-score vs a ROLLING ROBUST baseline (median + MAD of the preceding N prints).
 *     A single huge print cannot inflate the baseline, and a quiet symbol is judged against
 *     its own recent sizes rather than an absolute "1,000 shares".
 *  2. ROLLING SIGNED AGGRESSIVE VOLUME over a short window (default 3s). A print's sign is
 *     +1 at the ask, -1 at the bid, and 0 when classification is not reliable (BETWEEN /
 *     INDETERMINATE) — a neutral print contributes volume but NEVER a direction.
 *  3. BURST = a window whose |signed volume| is in the top percentile of the tape's own
 *     windows AND carries at least `minBurstPrints` prints AND has a clear dominant sign.
 *     The percentile makes the threshold adaptive; the print-count floor rejects a single
 *     stray block masquerading as a "surge".
 *  4. SIGNIFICANT = an unusually large individual print (size z-score above threshold).
 *
 * NO FABRICATED DIRECTION: a large NEUTRAL print is SIGNIFICANT with tone NEUTRAL — it is
 * emphasised in magnitude (block width / weight) but never dressed in a direction it lacks.
 *
 * SENSITIVITY: LOW / NORMAL / HIGH map to the burst percentile (higher percentile = fewer
 * bursts) and the size z-score threshold. Documented in `SIGNIFICANCE_PRESETS`.
 *
 * Latency: every reading is a trailing window ending at the print; nothing waits for a bar.
 * False positives are controlled by the percentile + print-count floor + dominant-sign rule.
 */

import type { QuoteSide } from './printMetrics';

export type PrintSignificanceLevel = 'NORMAL' | 'SIGNIFICANT' | 'BURST';
/** Directional tone for presentation ONLY. `NEUTRAL` never implies a side. */
export type PrintTone = 'NEUTRAL' | 'BUY' | 'SELL';

/**
 * PIPELINE CLASSIFICATION — the trade-classification layer, kept SEPARATE from significance.
 *
 * Derived ONLY from the quote-relative side (`printMetrics.classifyPrintSide`), which is
 * itself derived only from a contemporaneous two-sided quote. A `BUY_SIDE` print is one that
 * printed at/above the ask we held; it is a fact about PRICE, never a claim about intent, and
 * the user-facing vocabulary stays ASK/BID/MID/-- (see `FORBIDDEN_PRINT_LABELS`).
 *
 *   BUY_SIDE    printed at the ask we held (reliable, directional)
 *   SELL_SIDE   printed at the bid we held (reliable, directional)
 *   NEUTRAL     printed inside the spread (reliable price, no direction)
 *   UNRELIABLE  no contemporaneous two-sided quote, so NO direction can be claimed
 */
export type PrintClass = 'BUY_SIDE' | 'SELL_SIDE' | 'NEUTRAL' | 'UNRELIABLE';

export function classifyPrintForSignificance(side: QuoteSide): PrintClass {
  switch (side) {
    case 'AT_ASK':
      return 'BUY_SIDE';
    case 'AT_BID':
      return 'SELL_SIDE';
    case 'BETWEEN':
      return 'NEUTRAL';
    default:
      return 'UNRELIABLE';
  }
}

/**
 * WHAT KIND of unusual window this is. The tape must distinguish a large ISOLATED print from
 * a directional AGGRESSIVE BURST from a mixed flurry — calling every fast sequence a "flush"
 * would be a fabricated signal.
 */
export type BurstKind =
  | 'NONE'
  /** A fast SAME-SIDE sequence with material volume — the genuine aggressive burst. */
  | 'DIRECTIONAL'
  /** Many prints and material volume, but no dominant side (a flurry). */
  | 'HIGH_FREQUENCY'
  /** Both buy and sell volume substantial — genuinely mixed activity. */
  | 'MIXED'
  /** Many prints, but too much of the window is UNRELIABLE to claim anything. */
  | 'UNCLASSIFIED';

export type SignificanceSensitivity = 'LOW' | 'NORMAL' | 'HIGH';

export interface SignificanceSettings {
  /** Trailing window (ms) for rolling signed volume / frequency. */
  windowMs: number;
  /** How many preceding prints form the size baseline (median + MAD). */
  sizeWindow: number;
  /** Minimum prints inside a window before it can be a burst. */
  minBurstPrints: number;
  /** Burst threshold percentile of the tape's own |signed window volume| (0..100). */
  burstPercentile: number;
  /**
   * A burst must ALSO be at least this many times the TYPICAL window volume. Without
   * this, a flat tape whose windows are all tiny (e.g. 0 or 100 shares) still has a "top
   * percentile" and would flag noise as a burst. Scale-free, so it works for a $3 and a $900
   * symbol alike.
   */
  minBurstRatio: number;
  /**
   * A burst must be a SEQUENCE, not one big print. The largest same-side print may be at
   * most this fraction of the window's same-side volume (0.5 = no single print may be more
   * than half the aggressive volume). A lone block is SIGNIFICANT, never a BURST.
   */
  maxSinglePrintShare: number;
  /**
   * MIXED burst: when the smaller side's volume is at least this fraction of the larger
   * side's, the window is genuinely mixed rather than directional.
   */
  mixedRatio: number;
  /**
   * UNCLASSIFIED burst: when this fraction of the window's volume is UNRELIABLE (no
   * contemporaneous quote), no direction may be claimed even if it is busy.
   */
  unknownRatio: number;
  /** Size z-score at or above which a single print is SIGNIFICANT. */
  sizeZThreshold: number;
  /** Absolute floor added to the MAD so a flat/quiet baseline cannot divide by ~0. */
  sizeMadFloor: number;
  /** Minimum prior prints before the size baseline is trusted. */
  minSizeSamples: number;
}

/**
 * Sensitivity presets. `HIGH` is more willing to flag (lower percentile, lower z), `LOW`
 * is more conservative. NORMAL is the default.
 */
export const SIGNIFICANCE_PRESETS: Readonly<Record<SignificanceSensitivity, Pick<SignificanceSettings, 'burstPercentile' | 'sizeZThreshold'>>> = Object.freeze({
  LOW: { burstPercentile: 98, sizeZThreshold: 5 },
  NORMAL: { burstPercentile: 95, sizeZThreshold: 3.5 },
  HIGH: { burstPercentile: 90, sizeZThreshold: 2.5 },
});

export const DEFAULT_SIGNIFICANCE_SETTINGS: SignificanceSettings = Object.freeze({
  windowMs: 3_000,
  sizeWindow: 150,
  minBurstPrints: 4,
  minBurstRatio: 3,
  maxSinglePrintShare: 0.5,
  mixedRatio: 0.4,
  unknownRatio: 0.6,
  sizeMadFloor: 1,
  minSizeSamples: 8,
  ...SIGNIFICANCE_PRESETS.NORMAL,
});

export interface PrintSignificance {
  level: PrintSignificanceLevel;
  tone: PrintTone;
  /** What kind of unusual window this print sits in (`NONE` unless level is BURST). */
  burst: BurstKind;
  /** The trade-classification layer's result for THIS print (independent of significance). */
  printClass: PrintClass;
  /** Short factual explanation for the row tooltip. */
  reason: string;
  /** Diagnostic: robust size z-score (0 when the baseline is too small). */
  sizeZ: number;
  /** Diagnostic: total volume in this print's trailing window. */
  windowVolume: number;
  /** Diagnostic: signed aggressive volume in this print's trailing window. */
  windowSignedVolume: number;
  /** Diagnostic: prints in this print's trailing window. */
  windowPrints: number;
}

/** The subset of a print this module reads. */
export interface SignificancePrint {
  price: number;
  size: number;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Robust statistics helpers (kept local and pure; no shared mutable state)
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Median absolute deviation (about the median). */
function medianAbsoluteDeviation(values: readonly number[], med: number): number {
  if (values.length === 0) return 0;
  return median(values.map((v) => Math.abs(v - med)));
}

/**
 * Nearest-rank percentile of `values` (0..100). Deterministic, no interpolation surprises.
 * Empty input -> 0.
 */
export function percentileOf(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

/** +1 at the ask, -1 at the bid, 0 when no reliable direction can be claimed. */
function signOfSide(side: QuoteSide): number {
  if (side === 'AT_ASK') return 1;
  if (side === 'AT_BID') return -1;
  return 0;
}

// ---------------------------------------------------------------------------
// The analysis
// ---------------------------------------------------------------------------

/**
 * Analyse a chronological tape (oldest first) and return one significance reading per
 * print, aligned by index. `sides[i]` must be the classification of `prints[i]`.
 */
export function analyzeTapeSignificance(
  prints: readonly SignificancePrint[],
  sides: readonly QuoteSide[],
  settings: Partial<SignificanceSettings> = {}
): PrintSignificance[] {
  const s: SignificanceSettings = { ...DEFAULT_SIGNIFICANCE_SETTINGS, ...settings };
  const n = prints.length;
  if (n === 0) return [];

  const signs = prints.map((_, i) => signOfSide(sides[i] ?? 'INDETERMINATE'));
  const classes = prints.map((_, i) => classifyPrintForSignificance(sides[i] ?? 'INDETERMINATE'));

  // --- Pass 1: robust size z-score and trailing-window statistics ---
  const sizeZs = new Array<number>(n).fill(0);
  const windowSigned = new Array<number>(n).fill(0);
  const windowCount = new Array<number>(n).fill(0);
  const windowVolume = new Array<number>(n).fill(0);
  const windowBuyVolume = new Array<number>(n).fill(0);
  const windowSellVolume = new Array<number>(n).fill(0);
  const windowUnknownVolume = new Array<number>(n).fill(0);
  const windowDominantSign = new Array<number>(n).fill(0);
  const windowDominantCount = new Array<number>(n).fill(0);
  const windowDominantVolume = new Array<number>(n).fill(0);
  const windowLargestSameSide = new Array<number>(n).fill(0);
  const windowLargestVolume = new Array<number>(n).fill(0);

  const sizeOf = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);

  // Two-pointer window start: prints are chronological, so the start only moves forward.
  let start = 0;
  for (let i = 0; i < n; i += 1) {
    // Size baseline: the preceding `sizeWindow` prints (strictly before i).
    const from = Math.max(0, i - s.sizeWindow);
    const baseline = prints.slice(from, i).map((p) => p.size).filter((v) => Number.isFinite(v) && v > 0);
    if (baseline.length >= s.minSizeSamples) {
      const med = median(baseline);
      const mad = medianAbsoluteDeviation(baseline, med);
      const denom = 1.4826 * mad + s.sizeMadFloor;
      sizeZs[i] = denom > 0 ? (prints[i].size - med) / denom : 0;
    }

    // Trailing window [t_i - windowMs, t_i]. `start` only ever advances (chronological input);
    // a non-monotonic timestamp is clamped so the window never goes backwards.
    const cutoff = prints[i].timestamp - s.windowMs;
    while (start < i && prints[start].timestamp < cutoff) start += 1;
    let signed = 0;
    let netSign = 0;
    let count = 0;
    let totalVolume = 0;
    let buyVolume = 0;
    let sellVolume = 0;
    let unknownVolume = 0;
    let largestVolume = 0;
    for (let j = start; j <= i; j += 1) {
      const size = sizeOf(prints[j].size);
      signed += signs[j] * size;
      netSign += signs[j];
      count += 1;
      totalVolume += size;
      if (size > largestVolume) largestVolume = size;
      if (classes[j] === 'BUY_SIDE') buyVolume += size;
      else if (classes[j] === 'SELL_SIDE') sellVolume += size;
      else unknownVolume += size;
    }
    const dominant = Math.sign(netSign);
    let dominantCount = 0;
    let dominantVolume = 0;
    let largestSameSide = 0;
    for (let j = start; j <= i; j += 1) {
      if (signs[j] !== dominant || dominant === 0) continue;
      const size = sizeOf(prints[j].size);
      dominantCount += 1;
      dominantVolume += size;
      if (size > largestSameSide) largestSameSide = size;
    }
    windowSigned[i] = signed;
    windowCount[i] = count;
    windowVolume[i] = totalVolume;
    windowBuyVolume[i] = buyVolume;
    windowSellVolume[i] = sellVolume;
    windowUnknownVolume[i] = unknownVolume;
    windowDominantSign[i] = dominant;
    windowDominantCount[i] = dominantCount;
    windowDominantVolume[i] = dominantVolume;
    windowLargestSameSide[i] = largestSameSide;
    windowLargestVolume[i] = largestVolume;
  }

  // --- Pass 2: adaptive + material burst floor from the tape's own windows ---
  // The floor is computed from TOTAL window volume, so it applies to EVERY burst kind
  // (directional, mixed, high-frequency, unclassified), not only same-side windows.
  const eligible = windowVolume.filter((_, i) => windowCount[i] >= s.minBurstPrints);
  const burstPercentileFloor = eligible.length > 0 ? percentileOf(eligible, s.burstPercentile) : Infinity;
  const typicalPrintSize = (() => {
    const sizes = prints.map((p) => p.size).filter((v) => Number.isFinite(v) && v > 0);
    return sizes.length > 0 ? Math.max(1, median(sizes)) : 1;
  })();
  const burstFloor = Math.max(
    burstPercentileFloor,
    s.minBurstPrints * typicalPrintSize * s.minBurstRatio
  );

  // --- Pass 3: classify each print ---
  return prints.map((print, i) => {
    const sign = signs[i];
    const printClass = classes[i];
    const signed = windowSigned[i];
    const count = windowCount[i];
    const totalVolume = windowVolume[i];
    const dominant = windowDominantSign[i];
    const dominantVolume = windowDominantVolume[i];
    const dominantCount = windowDominantCount[i];
    const largest = windowLargestSameSide[i];
    const buyVolume = windowBuyVolume[i];
    const sellVolume = windowSellVolume[i];
    const unknownVolume = windowUnknownVolume[i];
    const largestVolume = windowLargestVolume[i];
    const material = Number.isFinite(burstFloor) && burstFloor > 0;

    const directional =
      material &&
      dominant !== 0 &&
      sign === dominant &&
      dominantCount >= s.minBurstPrints &&
      dominantVolume >= burstFloor &&
      // A burst is a SEQUENCE: no single print may dominate the aggressive volume.
      largest <= s.maxSinglePrintShare * dominantVolume;

    let burst: BurstKind = 'NONE';
    if (directional) {
      burst = 'DIRECTIONAL';
    } else if (
      count >= s.minBurstPrints &&
      totalVolume >= burstFloor &&
      // A sequence too: one huge print in the window is a SIGNIFICANT print, not a burst.
      largestVolume <= s.maxSinglePrintShare * totalVolume
    ) {
      const larger = Math.max(buyVolume, sellVolume);
      const smaller = Math.min(buyVolume, sellVolume);
      if (larger > 0 && smaller / larger >= s.mixedRatio) burst = 'MIXED';
      else if (totalVolume > 0 && unknownVolume / totalVolume >= s.unknownRatio) burst = 'UNCLASSIFIED';
      else burst = 'HIGH_FREQUENCY';
    }

    if (burst === 'DIRECTIONAL') {
      return {
        level: 'BURST',
        tone: sign > 0 ? 'BUY' : 'SELL',
        burst,
        printClass,
        reason:
          `${count} prints in ${(s.windowMs / 1000).toFixed(0)}s with ` +
          `${signed > 0 ? '+' : ''}${Math.round(signed).toLocaleString('en-US')} shares net ` +
          `at the ${sign > 0 ? 'ask' : 'bid'} — a fast ${sign > 0 ? 'buying' : 'selling'} sequence ` +
          `(>= p${s.burstPercentile} of this tape's windows).`,
        sizeZ: sizeZs[i],
        windowVolume: totalVolume,
        windowSignedVolume: signed,
        windowPrints: count,
      };
    }

    if (burst !== 'NONE') {
      const label =
        burst === 'MIXED'
          ? 'mixed buy/sell activity'
          : burst === 'UNCLASSIFIED'
            ? 'activity with no reliable quote to classify'
            : 'high-frequency activity with no dominant side';
      return {
        level: 'BURST',
        tone: 'NEUTRAL',
        burst,
        printClass,
        reason: `${count} prints in ${(s.windowMs / 1000).toFixed(0)}s, ${Math.round(totalVolume).toLocaleString('en-US')} shares — ${label}. No direction is claimed.`,
        sizeZ: sizeZs[i],
        windowVolume: totalVolume,
        windowSignedVolume: signed,
        windowPrints: count,
      };
    }

    const size = sizeOf(print.size);
    const isLarge = size > 0 && sizeZs[i] >= s.sizeZThreshold;
    if (isLarge) {
      return {
        level: 'SIGNIFICANT',
        tone: sign > 0 ? 'BUY' : sign < 0 ? 'SELL' : 'NEUTRAL',
        burst: 'NONE',
        printClass,
        reason:
          `${Math.round(size).toLocaleString('en-US')} shares — ${sizeZs[i].toFixed(1)} robust ` +
          `standard deviations above the recent print size` +
          `${sign === 0 ? ' (no reliable direction — emphasised in size only)' : ''}.`,
        sizeZ: sizeZs[i],
        windowVolume: totalVolume,
        windowSignedVolume: signed,
        windowPrints: count,
      };
    }

    return {
      level: 'NORMAL',
      tone: 'NEUTRAL',
      burst: 'NONE',
      printClass,
      reason: '',
      sizeZ: sizeZs[i],
      windowVolume: totalVolume,
      windowSignedVolume: signed,
      windowPrints: count,
    };
  });
}
