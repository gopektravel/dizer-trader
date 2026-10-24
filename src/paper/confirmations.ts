/**
 * Paper Party — the confirmation framework.
 *
 * A CONFIRMATION IS EVIDENCE, NOT A DECISION. This module answers one question: "on this
 * bar, is there measurable evidence that a breakout has buyers (or sellers) behind it?" It
 * never decides whether to trade, never sizes anything, and never touches a position. The
 * setup detectors decide; this only measures.
 *
 * ── WHY PART OF THIS FILE IS DELIBERATELY INERT ────────────────────────────────
 *
 * The brief names eight confirmations. FOUR have a real, already-shipped, leak-free
 * detector in this codebase and are wired below:
 *
 *   interesting_volume  → `calculateVolumeConfirmation` (volumeConfirmation.ts), whose
 *                         ratios come from a TRAILING median computed from strictly earlier
 *                         bars, so classifying bar N cannot be influenced by bar N+1.
 *   rising_rvol         → `calculateRvol` (rvol.ts), whose `slope` is a least-squares
 *                         slope of the smoothed RVOL over `RVOL_SLOPE_WINDOW` bars.
 *   vwap_break          → a CROSS is a definitional event (price is on the other side of
 *                         VWAP from one bar ago), not a threshold, so it is computed here.
 *   price_rejection     → measurably "swept the level intrabar and closed back on the
 *                         original side". MEASURED, but see the placeholder paragraph below.
 *
 * The other FOUR have NO detector anywhere in this repository, and the brief forbids both
 * inventing thresholds for them and fabricating a signal. Concretely: there is no L2
 * imbalance, wall, sweep or absorption code; there is no T&S buy/sell pressure
 * aggregation, and `printMetrics.ts` deliberately forbids the words BUYER / SELLER /
 * AGGRESSIVE because a computed "buy pressure" figure is precisely the derived signal that
 * panel is not allowed to invent.
 *
 * So those four are declared as INTERFACE plus CONFIGURABLE PARAMETERS, disabled by
 * default, and their detectors return `null`. They are wired end to end — the event schema
 * can name them, the settings can switch them on, the journal can record them — so that the
 * day someone supplies evidence, nothing in the execution path has to change. Until then
 * they produce nothing, which is the honest outcome and satisfies "no confirmation = no
 * fabricated trade".
 *
 * ── `price_rejection` IS MEASURED BUT NOT YET APPROVED ────────────────────────
 *
 * The previous pass shipped `price_rejection` as a live detector feeding the qualifying sets,
 * which let a structural reading of "bounced off the level" act as a trade trigger. That is
 * not acceptable while the price-action definition is undecided: how far a sweep must reach,
 * whether a minimum range is required, and whether prior structure matters are all still open.
 *
 * So the detector still RUNS — it is real evidence and belongs in the journal — but it is
 * tagged `placeholder: true` and every qualifying set filters it out through
 * `isQualifyingConfirmation`. One `isQualifyingConfirmation` call is the whole gate, so
 * deleting the entry from `PLACEHOLDER_CONFIRMATIONS` is all it takes to make it count once
 * the definition exists.
 *
 * Pure module: no React, no Tauri, no clock, no state.
 */

import {
  calculateRvol,
  type RvolSeries,
  RVOL_SLOPE_WINDOW,
} from '../components/charts/rvol';
import {
  calculateVolumeConfirmation,
  type VolumeConfirmationSeries,
} from '../components/charts/volumeConfirmation';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';
import type { Confirmation, ConfirmationId } from './types';

/**
 * Tunable parameters for the confirmations that have no shipped detector.
 *
 * EVERY field here is `null` by default, and a detector with a `null` threshold returns
 * `null`. That is the mechanism which makes "do not invent arbitrary permanent thresholds"
 * mechanical rather than aspirational: there is no default number to accidentally ship.
 *
 * `enabled` defaults to `false` as a second, coarser lock — even once a threshold is set,
 * the operator must still opt in.
 */
export interface Level2DetectorSettings {
  readonly enabled: boolean;
  /** Minimum resting size, in shares, to count as a "large" level. */
  readonly largeSizeShares: number | null;
  /** Minimum share-size imbalance (favoured side / total) to count as support or pressure. */
  readonly minImbalance: number | null;
}

export interface DerivedConfirmationSettings {
  readonly level2Buyer: Level2DetectorSettings;
  readonly level2Seller: Level2DetectorSettings;
  readonly tsPressure: {
    readonly enabled: boolean;
    /** Window of prints to aggregate, in prints (not milliseconds). */
    readonly windowTrades: number | null;
    /** Minimum share-size ratio of one side to the other to count as pressure. */
    readonly minSideRatio: number | null;
    /** Minimum net shares on the dominant side. */
    readonly minNetShares: number | null;
  };
  /** Minimum least-squares slope of smoothed RVOL that counts as "rising". */
  readonly risingRvolMinSlope: number;
  /**
   * Extra margin a price must clear VWAP by, in ticks, before the cross counts.
   * Default 0: a cross IS the event. Raised deliberately it becomes a threshold, and that
   * is the operator's call to make, not this file's.
   */
  readonly vwapBreakTicks: number;
}

/**
 * Defaults that refuse to guess.
 *
 * Note what is NOT here: no L2 size, no imbalance ratio, no T&S window, no net-share
 * floor. Those are exactly the numbers the brief tells us not to invent, so they are null.
 */
export const DEFAULT_DERIVED_CONFIRMATION_SETTINGS: DerivedConfirmationSettings = Object.freeze({
  level2Buyer: Object.freeze({ enabled: false, largeSizeShares: null, minImbalance: null }),
  level2Seller: Object.freeze({ enabled: false, largeSizeShares: null, minImbalance: null }),
  tsPressure: Object.freeze({
    enabled: false,
    windowTrades: null,
    minSideRatio: null,
    minNetShares: null,
  }),
  risingRvolMinSlope: 0,
  vwapBreakTicks: 0,
}) as DerivedConfirmationSettings;

/** Snapshot of the book a detector would need. Supplied by the caller, never fetched here. */
export interface Level2Snapshot {
  readonly bids: readonly { readonly price: number; readonly size: number }[];
  readonly asks: readonly { readonly price: number; readonly size: number }[];
  readonly atMs: number;
}

/** One print, reduced to what a pressure aggregate needs. */
export interface TapePrint {
  readonly price: number;
  readonly size: number;
  readonly atMs: number;
}

/** Everything the confirmation framework can see for one evaluation. */
export interface ConfirmationInputs {
  /** Closed bars, oldest first. */
  readonly bars: readonly CandleBar[];
  /** Latest traded price. */
  readonly price: number;
  /** Session VWAP, or null when unavailable. */
  readonly vwap: number | null;
  /** Latest book snapshot, or null when no L2 capability is present. */
  readonly level2?: Level2Snapshot | null;
  /** Recent prints, oldest first. */
  readonly prints?: readonly TapePrint[];
}

/**
 * THE ONE GATE EVERY QUALIFYING SET GOES THROUGH.
 *
 * A confirmation qualifies only when it was actually MEASURED by a detector and is not tagged
 * as a placeholder. Two things fall out of that:
 *
 *   - an assertion a caller supplied without a detector behind it (`measured: false`) never
 *     qualifies, so a test or a UI cannot inject a trade trigger;
 *   - a real-but-undecided rule (`placeholder: true`) is recorded and visible but does not
 *     qualify, so no structural reading masquerades as an approved strategy rule.
 *
 * Centralised rather than repeated per detector because the previous pass had each qualifying
 * set re-derive the rule, and one of them forgot — which is precisely how `price_rejection`
 * started approving trades.
 */
export function isQualifyingConfirmation(c: Confirmation): boolean {
  return c.measured === true && c.placeholder !== true;
}

/** A detector's output: measured, and flagged when the rule behind it is still undecided. */
function evidence(
  id: ConfirmationId,
  source: string,
  values: Record<string, number | string | boolean | null>,
  placeholder = false
): Confirmation {
  return placeholder
    ? { id, measured: true, source, values, placeholder: true }
    : { id, measured: true, source, values };
}

/**
 * INTERESTING VOLUME — delegated wholesale to the shipped, tested, leak-free detector.
 *
 * The whole point of delegating rather than reimplementing: the trailing-median
 * construction is the correctness property, and it is already proven by
 * `volumeConfirmation.test.ts`. A second implementation would be a second chance to be
 * wrong. Every ratio is copied into `values` so the journal can prove WHY this bar counted.
 */
function detectInterestingVolume(bars: readonly CandleBar[]): Confirmation | null {
  if (bars.length === 0) return null;
  const series: VolumeConfirmationSeries = calculateVolumeConfirmation(bars);
  const points = series.points;
  if (points.length === 0) return null;
  const last = points[points.length - 1];
  if (!last.interestingVolume) return null;

  return evidence('interesting_volume', 'volumeConfirmation.calculateVolumeConfirmation', {
    interestingVolume: true,
    volumeRatio: last.volumeRatio,
    churnRatio: last.churnRatio,
    climaxRatio: last.climaxRatio,
    lowVolumeRatio: last.lowVolumeRatio,
    medianVolume: last.medianVolume,
    volume: last.volume,
    range: last.range,
    status: last.status,
    reason: last.reason,
    thresholdClimaxRatio: series.settings.climaxRatio,
    thresholdChurnRatio: series.settings.churnRatio,
    thresholdWindow: series.settings.window,
  });
}

/**
 * RISING RVOL — "rising" means the least-squares slope of the SMOOTHED RVOL over
 * `RVOL_SLOPE_WINDOW` bars is above the configured floor.
 *
 * Default floor 0, so "rising" means literally trending upward and no magnitude is
 * invented. The bar's own `status` and `limitation` are copied verbatim: when RVOL is in
 * fallback (fewer than `MIN_TOD_SESSIONS` prior sessions) the reading is still recorded,
 * but the journal says so, because a slope computed against a local reference is not
 * comparable with one computed against five sessions of the same minute-of-day.
 */
function detectRisingRvol(
  bars: readonly CandleBar[],
  minSlope: number
): Confirmation | null {
  if (bars.length === 0) return null;
  const series: RvolSeries = calculateRvol(bars);
  const points = series.points;
  if (points.length === 0) return null;
  const last = points[points.length - 1];
  if (!Number.isFinite(last.slope) || last.slope <= minSlope) return null;

  return evidence('rising_rvol', 'rvol.calculateRvol', {
    slope: last.slope,
    minSlope,
    slopeWindow: RVOL_SLOPE_WINDOW,
    rvol: last.rvol,
    smoothedRvol: last.smoothedRvol,
    change: last.change,
    baseline: last.baseline,
    baselineSamples: last.baselineSamples,
    method: series.method,
    status: last.status,
    referenceAvailable: last.referenceAvailable,
    limitation: last.limitation,
  });
}

/**
 * VWAP BREAK — a definitional cross, so it needs no invented threshold.
 *
 * A break is "price is now on the other side of VWAP from where it was on the previous
 * closed bar". `side` records which way, because the same event is bullish confirmation for
 * a Volcano and bearish confirmation for a Floor Break, and the journal must not require a
 * reader to re-derive which.
 */
function detectVwapBreak(
  bars: readonly CandleBar[],
  price: number,
  vwap: number | null,
  requiredTicks: number
): Confirmation | null {
  if (vwap === null || !Number.isFinite(vwap) || vwap <= 0) return null;
  if (bars.length < 2) return null;
  const prevClose = bars[bars.length - 1].close;
  const prevAbove = prevClose > vwap;
  const nowAbove = price > vwap;

  // An optional margin widens the band the price must clear. Zero means a plain cross.
  if (requiredTicks > 0) {
    const buffer = requiredTicks * 0.01;
    const cleared = nowAbove ? price > vwap + buffer : price < vwap - buffer;
    if (!cleared) return null;
  }

  if (prevAbove === nowAbove) return null;

  return evidence('vwap_break', 'paper.confirmations.vwapCross', {
    vwap,
    previousClose: prevClose,
    price,
    side: nowAbove ? 'ABOVE' : 'BELOW',
    requiredTicks,
  });
}

/**
 * PRICE REJECTION — MEASURED, BUT TAGGED PLACEHOLDER SO IT CANNOT QUALIFY ANYTHING.
 *
 * "Broke the level intrabar and closed back on the original side" is a definition, not a tuned
 * parameter, which is why a detector for it can honestly exist today when L2 and T&S cannot.
 *
 * WHAT IS STILL UNDECIDED, and why that stops it from being a trigger:
 *
 *   - whether a sweep of one tick is a rejection or whether a minimum excursion is required;
 *   - whether the candle must also make a NEW HIGH, which is now part of the Hammer rule and
 *     is NOT checked here;
 *   - whether the wick-to-range ratio has to be material;
 *   - whether the volume behind the sweep must exceed the level's own baseline.
 *
 * Each of those is a threshold or a structure nobody has specified. Rather than pick one, the
 * detector reports what it can see and marks itself a placeholder, and
 * `isQualifyingConfirmation` excludes it. Nothing is lost — it is still journalled, so the day
 * the definition exists the evidence is already being collected.
 *
 * The Hammer rule therefore does NOT depend on this detector: it has its own canonical
 * rejection test (new daily high + close back below + interesting volume) in `hammerWindow.ts`.
 *
 * `direction` is the side the price FELL BACK TO. For a Hammer that is 'BELOW'.
 */
function detectPriceRejection(
  bars: readonly CandleBar[],
  levelPrice: number | null
): Confirmation | null {
  if (levelPrice === null || !Number.isFinite(levelPrice)) return null;
  if (bars.length === 0) return null;
  const bar = bars[bars.length - 1];

  const sweptAbove = bar.high > levelPrice;
  const closedBackBelow = bar.close < levelPrice;
  if (sweptAbove && closedBackBelow) {
    return evidence(
      'price_rejection',
      'paper.confirmations.rejectionSweep',
      {
        direction: 'BELOW',
        levelPrice,
        barHigh: bar.high,
        barLow: bar.low,
        barClose: bar.close,
        volume: bar.volume,
        ticksSwept: Number(((bar.high - levelPrice) / 0.01).toFixed(2)),
        definitionStatus: 'PLACEHOLDER_PRICE_ACTION_DEFINITION_UNSPECIFIED',
      },
      true
    );
  }

  const sweptBelow = bar.low < levelPrice;
  const closedBackAbove = bar.close > levelPrice;
  if (sweptBelow && closedBackAbove) {
    return evidence(
      'price_rejection',
      'paper.confirmations.rejectionSweep',
      {
        direction: 'ABOVE',
        levelPrice,
        barHigh: bar.high,
        barLow: bar.low,
        barClose: bar.close,
        volume: bar.volume,
        ticksSwept: Number(((levelPrice - bar.low) / 0.01).toFixed(2)),
        definitionStatus: 'PLACEHOLDER_PRICE_ACTION_DEFINITION_UNSPECIFIED',
      },
      true
    );
  }

  return null;
}

/**
 * LEVEL 2 LARGE BUYER / SELLER — INERT BY DESIGN. Returns null unless an operator has
 * supplied both a size and an imbalance threshold AND switched it on.
 *
 * When it does run, the raw sizes are recorded so a paper result can later be re-checked
 * against the numbers that produced it. Note what is deliberately absent: no
 * "large print" constant, no absorption inference, no attempt to guess intent from a
 * resting book. A resting bid is not a buyer until it trades.
 */
function detectLevel2Large(
  snapshot: Level2Snapshot | undefined | null,
  settings: Level2DetectorSettings,
  side: 'BUYER' | 'SELLER'
): Confirmation | null {
  if (!settings.enabled) return null;
  if (settings.largeSizeShares === null || settings.minImbalance === null) return null;
  if (!snapshot) return null;

  const levels = side === 'BUYER' ? snapshot.bids : snapshot.asks;
  if (levels.length === 0) return null;

  let sideSize = 0;
  let largest = 0;
  let largestPrice = 0;
  for (const level of levels) {
    if (!Number.isFinite(level.price) || !Number.isFinite(level.size) || level.size < 0) continue;
    sideSize += level.size;
    if (level.size > largest) {
      largest = level.size;
      largestPrice = level.price;
    }
  }
  if (sideSize <= 0) return null;

  const otherSize = levels === snapshot.bids ? totalSize(snapshot.asks) : totalSize(snapshot.bids);
  const total = sideSize + otherSize;
  if (total <= 0) return null;
  const imbalance = sideSize / total;

  if (largest < settings.largeSizeShares) return null;
  if (imbalance < settings.minImbalance) return null;

  return evidence(
    side === 'BUYER' ? 'level2_large_buyer' : 'level2_large_seller',
    'paper.confirmations.level2',
    {
      sideSize,
      otherSize,
      imbalance,
      largestSize: largest,
      largestPrice,
      levels: levels.length,
      thresholdSize: settings.largeSizeShares,
      thresholdImbalance: settings.minImbalance,
    }
  );
}

function totalSize(levels: readonly { readonly price: number; readonly size: number }[]): number {
  let sum = 0;
  for (const level of levels) {
    if (Number.isFinite(level.size) && level.size > 0) sum += level.size;
  }
  return sum;
}

/**
 * BULLISH / BEARISH T&S PRESSURE — INERT BY DESIGN, same shape as the L2 detectors.
 *
 * The repository contains no buy/sell pressure aggregation and `printMetrics.ts` bans the
 * vocabulary outright, so this stays a stub with all-null thresholds. The plumbing exists
 * so that the execution path, the event schema and the journal already understand the
 * confirmation when the underlying detector is eventually written.
 */
function detectTsPressure(
  prints: readonly TapePrint[] | undefined,
  settings: DerivedConfirmationSettings['tsPressure']
): Confirmation | null {
  if (!settings.enabled) return null;
  if (settings.windowTrades === null || settings.minSideRatio === null || settings.minNetShares === null) {
    return null;
  }
  if (!prints || prints.length === 0) return null;
  return null; // No print-side classifier may be invented here (see module header).
}

/** Every confirmation detected for one evaluation, in a stable order. */
export interface DetectedConfirmations {
  readonly list: readonly Confirmation[];
  /** Convenience ids, for `includes` checks in setup code. */
  has(id: ConfirmationId): boolean;
}

const CONFIRMATION_ORDER: readonly ConfirmationId[] = [
  'interesting_volume',
  'rising_rvol',
  'vwap_break',
  'level2_large_buyer',
  'level2_large_seller',
  'bullish_ts_pressure',
  'bearish_ts_pressure',
  'price_rejection',
];

/**
 * Runs every detector and returns the union.
 *
 * A detector that throws, or returns a malformed confirmation, is DROPPED rather than
 * propagated. A broken detector must not be able to take the execution engine down with it;
 * at worst the bar trades with one fewer piece of evidence.
 */
export function detectConfirmations(
  inputs: ConfirmationInputs,
  settings: DerivedConfirmationSettings = DEFAULT_DERIVED_CONFIRMATION_SETTINGS,
  levelPrice: number | null = null
): DetectedConfirmations {
  const found: Confirmation[] = [];
  const push = (fn: () => Confirmation | null) => {
    try {
      const value = fn();
      if (value) found.push(value);
    } catch {
      // A failing detector degrades evidence; it never fabricates and never throws upward.
    }
  };

  push(() => detectInterestingVolume(inputs.bars));
  push(() => detectRisingRvol(inputs.bars, settings.risingRvolMinSlope));
  push(() => detectVwapBreak(inputs.bars, inputs.price, inputs.vwap, settings.vwapBreakTicks));
  push(() => detectLevel2Large(inputs.level2, settings.level2Buyer, 'BUYER'));
  push(() => detectLevel2Large(inputs.level2, settings.level2Seller, 'SELLER'));
  push(() => detectTsPressure(inputs.prints, settings.tsPressure));
  push(() => detectPriceRejection(inputs.bars, levelPrice));

  found.sort((a, b) => CONFIRMATION_ORDER.indexOf(a.id) - CONFIRMATION_ORDER.indexOf(b.id));

  const ids = new Set(found.map((c) => c.id));
  return {
    list: found,
    has: (id: ConfirmationId) => ids.has(id),
  };
}

/**
 * The inputs a per-level pass takes. Identical to `ConfirmationInputs` — the bar / price / VWAP
 * / L2 / print data is the same for every level on a ticker.
 *
 * Named as an alias rather than a narrowed `Omit` because nothing in the input differs per
 * level; what differs per level is the LEVEL PRICE, which is taken from the `KeyLevel` objects
 * rather than passed in. That is the point: there is no way to hand this function one shared
 * level price.
 */
export type PerLevelConfirmationInputs = ConfirmationInputs;

/**
 * CONFIRMATIONS PER ARMED KEY LEVEL. §16's required shape.
 *
 * WHY THIS EXISTS: the previous architecture passed ONE `levelPrice` for the whole ticker, so a
 * ticker with three armed levels was evaluated against whichever level happened to be handed in.
 * A level-2 confirmation could then be attributed to the wrong level, and `price_rejection`
 * could be "confirmed" against a price the setup never touched. One ticker, several armed
 * levels, each with its own confirmations relative to ITS OWN price, is the only arrangement in
 * which a per-level decision is meaningful.
 *
 * The volume / RVOL / VWAP detectors are genuinely ticker-level — they describe the tape, not a
 * level — so they are computed ONCE and reused for every level. `price_rejection` is genuinely
 * per-level and is recomputed per level against that level's price.
 *
 * `supplied` lets a caller (a replay, or a test) attach its own per-level confirmations. They
 * are APPENDED rather than substituted, and they still have to clear `isQualifyingConfirmation`
 * to count, so a supplied placeholder cannot buy a trade.
 */
export function detectPerLevelConfirmations(
  inputs: PerLevelConfirmationInputs,
  levels: readonly KeyLevel[],
  settings: DerivedConfirmationSettings = DEFAULT_DERIVED_CONFIRMATION_SETTINGS,
  supplied: ReadonlyMap<string, readonly Confirmation[]> = new Map()
): Map<string, readonly Confirmation[]> {
  // Ticker-level evidence, computed once. Each level reuses the same measurements.
  const shared: Confirmation[] = [];
  const push = (fn: () => Confirmation | null) => {
    try {
      const value = fn();
      if (value) shared.push(value);
    } catch {
      // A failing detector degrades evidence; it never fabricates and never throws upward.
    }
  };
  push(() => detectInterestingVolume(inputs.bars));
  push(() => detectRisingRvol(inputs.bars, settings.risingRvolMinSlope));
  push(() => detectVwapBreak(inputs.bars, inputs.price, inputs.vwap, settings.vwapBreakTicks));
  push(() => detectLevel2Large(inputs.level2, settings.level2Buyer, 'BUYER'));
  push(() => detectLevel2Large(inputs.level2, settings.level2Seller, 'SELLER'));
  push(() => detectTsPressure(inputs.prints, settings.tsPressure));

  const out = new Map<string, readonly Confirmation[]>();
  for (const level of levels) {
    const own: Confirmation[] = [...shared];
    try {
      const rejection = detectPriceRejection(inputs.bars, level.price);
      if (rejection) own.push(rejection);
    } catch {
      // Same rule as above: a broken level-local detector costs that level one piece of
      // evidence and nothing else.
    }
    for (const extra of supplied.get(level.id) ?? []) {
      if (!own.some((c) => c.id === extra.id)) own.push(extra);
    }
    own.sort((a, b) => CONFIRMATION_ORDER.indexOf(a.id) - CONFIRMATION_ORDER.indexOf(b.id));
    out.set(level.id, own);
  }
  return out;
}

/**
 * Splits detected confirmations into the ones that support a LONG and the ones that
 * support a SHORT.
 *
 * The mapping is EXPLICIT rather than inferred from a name, because `vwap_break` and
 * `price_rejection` are direction-neutral events whose meaning depends on which side of
 * the level price ended up. Getting this table wrong is how a short setup ends up
 * confirmed by a bullish signal, so it is written out in full.
 */
export function classifyDirection(confirmations: readonly Confirmation[]): {
  readonly bullish: Confirmation[];
  readonly bearish: Confirmation[];
  readonly neutral: Confirmation[];
} {
  const bullish: Confirmation[] = [];
  const bearish: Confirmation[] = [];
  const neutral: Confirmation[] = [];

  for (const c of confirmations) {
    switch (c.id) {
      case 'interesting_volume':
      case 'rising_rvol':
      case 'level2_large_buyer':
      case 'bullish_ts_pressure':
        bullish.push(c);
        break;
      case 'level2_large_seller':
      case 'bearish_ts_pressure':
        bearish.push(c);
        break;
      case 'vwap_break':
      case 'price_rejection': {
        const side = c.values.side ?? c.values.direction;
        if (side === 'ABOVE') bullish.push(c);
        else if (side === 'BELOW') bearish.push(c);
        else neutral.push(c);
        break;
      }
    }
  }
  return { bullish, bearish, neutral };
}

/**
 * Renders evidence for a single journal line: `id` plus the two or three numbers a human
 * actually needs to judge it. Keeps the debug column readable without hiding the full
 * `values` map, which stays on the event.
 */
export function describeConfirmation(c: Confirmation): string {
  const id = c.id;
  const v = c.values;
  switch (id) {
    case 'interesting_volume':
      return `${id}(vol x${fmt(v.volumeRatio)}, climax x${fmt(v.climaxRatio)}, churn x${fmt(v.churnRatio)})`;
    case 'rising_rvol':
      return `${id}(slope ${fmt(v.slope)}, rvol ${fmt(v.rvol)}${v.limitation ? ', ' + String(v.limitation) : ''})`;
    case 'vwap_break':
      return `${id}(${String(v.side)} ${fmt(v.price)} vs ${fmt(v.vwap)})`;
    case 'price_rejection':
      return `${id}(${String(v.direction)} ${fmt(v.levelPrice)}, swept ${fmt(v.barHigh)}/${fmt(v.barLow)}, closed ${fmt(v.barClose)})`;
    default:
      return `${id}(${v.imbalance !== undefined ? `imbalance ${fmt(v.imbalance)}` : 'measured'})`;
  }
}

function fmt(value: number | string | boolean | null | undefined): string {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'n/a';
    return Math.abs(value) >= 100 ? value.toFixed(2) : value.toFixed(4);
  }
  return String(value);
}