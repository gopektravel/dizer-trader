/**
 * Paper Party — displayed-size intensity (pure, non-React)
 *
 * ONE number answers "how much liquidity is this, relative to everything else I can
 * currently see?" — and the answer has to survive two very different books:
 *
 *   1. A book of ordinary orders (20 / 50 / 80 / 150 / 250). Nothing is remarkable.
 *   2. The same book plus one 10,000-share line. That line MUST be unmissable, and the
 *      twenty-share lines must still be distinguishable from each other — a linear
 *      "fraction of the maximum" collapses them all to a hairline.
 *
 * So this module produces TWO numbers, and they answer two DIFFERENT questions:
 *
 *   WIDTH  — "how much of this half of the book is this level?" A logarithmic ladder
 *            between the visible maximum and a floored low anchor. Logarithmic (not
 *            linear) is what keeps case 2 usable: log spacing is exactly the reason
 *            20 and 250 still read differently when a 10,000 sits between them and 250.
 *
 *   BAND   — "is this level unusual for this book right now?" A multiple of the visible
 *            MEDIAN, so a flat book where every level is 100 shares grades as ordinary
 *            (band 0) instead of making its own largest level look like an event.
 *
 * Keeping them separate is what stops the two failure modes at once: an outlier cannot
 * flatten the ordinary orders (log ladder), and an unremarkable book cannot manufacture
 * an alarming one (median-relative bands).
 *
 * PRESENTATION ONLY. Nothing here is a trading rule, an order, a signal or a threshold
 * with a price attached. It reads raw displayed `size` numbers and returns raw numbers
 * plus a display band; it has no side effects, no React, no store and no network. Future
 * strategy/AI code consumes the raw `size`/`price`/`orderCount` fields, never a band.
 *
 * WHAT A BAND IS NOT (the easy misreading): a large displayed order is NOT support, NOT
 * resistance, NOT genuine buying and NOT genuine selling. It is displayed liquidity that
 * can be cancelled at any instant. `depthSizeTooltip` says exactly that.
 */

/** Display band. Presentation ladder only — never a trading judgement. */
export type DepthBand = 0 | 1 | 2 | 3;

/** Human names for the bands, used in tooltips and in the QA fixtures' captions. */
export const DEPTH_BAND_NAME: Record<DepthBand, string> = {
  0: 'ordinary',
  1: 'elevated',
  2: 'large',
  3: 'exceptional',
};

/**
 * The ONE place displayed-size thresholds live. Every number the ladder uses is here,
 * so a future user-configurable setting changes exactly one object.
 *
 * `maxSpanRatio` is the anti-outlier clamp: the log ladder never resolves a range wider
 * than this many multiples of the visible maximum, so one stray odd-lot cannot push every
 * ordinary level up the scale.
 */
export const DEPTH_INTENSITY = Object.freeze({
  /** Smallest share of its half that any non-empty level ever occupies. */
  minWidth: 0.07,
  /** Widest max:anchor ratio the log ladder will resolve (2000x ≈ 3.3 decades). */
  maxSpanRatio: 2_000,
  /** Multiple of the visible median at which a level becomes ELEVATED. */
  elevatedMultiple: 2,
  /** Multiple of the visible median at which a level becomes LARGE. */
  largeMultiple: 5,
  /** Multiple of the visible median at which a level becomes EXCEPTIONAL. */
  exceptionalMultiple: 20,
});

/**
 * A precomputed description of the sizes currently on screen.
 *
 * Built ONCE per render pass from the visible window (O(n)) and then handed to
 * `visibleDepthIntensity` for every level, so a book update costs one pass, not one pass
 * per row, and no layout measurement of any kind.
 */
export interface VisibleDepthScale {
  /** How many usable (finite, positive) sizes were supplied. */
  readonly count: number;
  /** Smallest usable size, 0 when there is none. */
  readonly min: number;
  /** Largest usable size, 0 when there is none. */
  readonly max: number;
  /** Lower median of the usable sizes — the band's reference. */
  readonly median: number;
  /**
   * The ladder's low anchor as a fraction of `max`. Floored at `1 / maxSpanRatio`, which
   * is what keeps a single odd-lot from redefining the whole scale.
   */
  readonly anchorRatio: number;
}

export const EMPTY_DEPTH_SCALE: VisibleDepthScale = Object.freeze({
  count: 0,
  min: 0,
  max: 0,
  median: 0,
  anchorRatio: 1,
});

/** Band thresholds, defaulted from the single config object so tests can override them. */
export interface DepthIntensityOptions {
  minWidth?: number;
  maxSpanRatio?: number;
  elevatedMultiple?: number;
  largeMultiple?: number;
  exceptionalMultiple?: number;
}

/**
 * Describe the sizes currently visible. ONE pass to collect, one sort for the median.
 *
 * Accepts anything iterable of numbers (both sides of a book, or a tape's visible
 * window) and IGNORES anything that is not a usable size: non-finite, zero and negative
 * entries are dropped rather than clamped, so one bad feed value cannot flatten a book.
 */
export function visibleDepthScale(sizes: Iterable<number>): VisibleDepthScale {
  const maxSpanRatio = DEPTH_INTENSITY.maxSpanRatio;
  const usable: number[] = [];
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const raw of sizes) {
    if (!Number.isFinite(raw) || raw <= 0) continue;
    usable.push(raw);
    if (raw < min) min = raw;
    if (raw > max) max = raw;
  }
  if (usable.length === 0) return EMPTY_DEPTH_SCALE;

  usable.sort((a, b) => a - b);
  // LOWER median (index floor((n-1)/2)) rather than the mean of the middle pair: with an
  // even count the mean would be pulled toward whatever huge line happens to be present.
  const median = usable[Math.floor((usable.length - 1) / 2)];
  const floorRatio = 1 / (Number.isFinite(maxSpanRatio) && maxSpanRatio > 1 ? maxSpanRatio : DEPTH_INTENSITY.maxSpanRatio);

  return { count: usable.length, min, max, median, anchorRatio: Math.min(1, Math.max(floorRatio, min / max)) };
}

export interface DepthIntensity {
  /** Display band: 0 ordinary, 1 elevated, 2 large, 3 exceptional. */
  readonly band: DepthBand;
  /**
   * Horizontal share of this level's half of the book, in [0, 1]. The LIQUIDITY is the
   * visual object; the number sits on top of it and is never altered by it.
   */
  readonly width: number;
  /** Raw `size / visibleMax`, uncompressed. The honest number for a tooltip. */
  readonly ratio: number;
  /** Raw `size / visibleMedian` — "how many typical levels is this". */
  readonly multiple: number;
}

/** Nothing to draw: no level, a non-positive size, or an empty visible book. */
const ZERO_INTENSITY: DepthIntensity = Object.freeze({ band: 0, width: 0, ratio: 0, multiple: 0 });

/**
 * The presentation helper: one visible size against the visible book.
 *
 * WIDTH (logarithmic, floored, outlier-clamped):
 *     anchorRatio = clamp(min / max, 1 / maxSpanRatio, 1)
 *     t           = clamp( ln(anchorRatio / ratio) / ln(anchorRatio), 0, 1 )
 *     width       = minWidth + (1 - minWidth) * t
 * `t` is 0 at the anchor, 1 at the visible maximum, and strictly increasing everywhere in
 * between, so the ladder is monotone in size by construction.
 *
 * BAND (median-relative, three steps):
 *     band = largest tier whose `multiple` threshold this size meets.
 *
 * PURE AND DETERMINISTIC: same inputs, same outputs, no time, no randomness, no DOM.
 */
export function visibleDepthIntensity(
  size: number,
  scale: VisibleDepthScale = EMPTY_DEPTH_SCALE,
  options: DepthIntensityOptions = {}
): DepthIntensity {
  if (!Number.isFinite(size) || size <= 0 || scale.count === 0 || scale.max <= 0) return ZERO_INTENSITY;

  const minWidth = clamp01(options.minWidth ?? DEPTH_INTENSITY.minWidth);
  const elevatedMultiple = options.elevatedMultiple ?? DEPTH_INTENSITY.elevatedMultiple;
  const largeMultiple = options.largeMultiple ?? DEPTH_INTENSITY.largeMultiple;
  const exceptionalMultiple = options.exceptionalMultiple ?? DEPTH_INTENSITY.exceptionalMultiple;

  // Raw facts, exactly as normalized. Nothing below rounds or rewrites them.
  const ratio = clamp01(size / scale.max);
  const reference = scale.median > 0 ? scale.median : scale.max;
  const multiple = size / reference;

  // Log ladder. `anchorRatio === 1` only when every visible size is equal, in which case
  // there is no relative structure to resolve and the level simply fills its half.
  const anchorRatio = scale.anchorRatio;
  const logAnchor = Math.log(anchorRatio);
  const t = logAnchor >= -Number.EPSILON ? 1 : clamp01(Math.log(anchorRatio / Math.max(ratio, Number.MIN_VALUE)) / logAnchor);

  let band: DepthBand = 0;
  if (multiple >= exceptionalMultiple) band = 3;
  else if (multiple >= largeMultiple) band = 2;
  else if (multiple >= elevatedMultiple) band = 1;

  return { band, width: minWidth + (1 - minWidth) * t, ratio, multiple };
}

/** CSS class suffix per band; kept here so the mapping is unit-testable. */
export const DEPTH_BAND_CLASS: Record<DepthBand, string> = {
  0: 'band-0',
  1: 'band-1',
  2: 'band-2',
  3: 'band-3',
};

/**
 * Tooltip for a displayed size. States the fact (raw size, share of the visible maximum,
 * multiple of the typical visible level) and the limitation (displayed liquidity can be
 * cancelled), without ever naming intent.
 */
export function depthSizeTooltip(
  size: number,
  intensity: DepthIntensity,
  groupCount: (value: number) => string,
  options: { side?: 'bid' | 'ask' | 'print' } = {}
): string {
  const subject =
    options.side === 'bid' ? 'Bid' : options.side === 'ask' ? 'Ask' : options.side === 'print' ? 'Print' : 'Level';
  const share = Number.isFinite(intensity.ratio) ? `${(intensity.ratio * 100).toFixed(intensity.ratio < 0.1 ? 1 : 0)}% of the largest visible size` : '';
  const typical = Number.isFinite(intensity.multiple)
    ? `${intensity.multiple >= 10 ? intensity.multiple.toFixed(0) : intensity.multiple.toFixed(1)}x the typical visible size`
    : '';
  return `${subject} ${groupCount(size)} — ${DEPTH_BAND_NAME[intensity.band]} displayed size (${share}, ${typical}). Displayed liquidity only; it can be cancelled at any time and implies nothing about intent.`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
