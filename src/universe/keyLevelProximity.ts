/**
 * Paper Party — KEY LEVEL PROXIMITY (pure, non-React, non-trading)
 *
 * ONE QUESTION: *how far is the current price of this symbol from its armed key level?*
 *
 * This module is arithmetic and presentation metadata ONLY. It is explicitly NOT a
 * signal:
 *
 *  - It does not know what a setup is, cannot name one, and never emits `SETUP`,
 *    `IN_POSITION` or any other strategy/execution state. The only phase it can derive is
 *    the whitelist in `PROXIMITY_DERIVABLE_PHASES`, and that is enforced by the TYPE of
 *    `deriveProximityPhase`, not by convention.
 *  - It never invents a price, a level or an ATR. Every unavailable input produces an
 *    explicit `NO_PRICE` / `NO_LEVEL` result with a stated reason, never a number.
 *  - It holds no state, subscribes to nothing, and knows nothing about charts, so a level
 *    keeps the same value whether or not its symbol is on screen.
 *
 * WHY THE THRESHOLDS LIVE HERE AND WHY THEY ARE NOT TRADING RULES:
 *   `DEFAULT_ATR_PROXIMITY_THRESHOLDS` / `DEFAULT_PERCENT_PROXIMITY_THRESHOLDS` are
 *   PRESENTATION thresholds — they decide which of five visual bands a row is painted
 *   with. They are collected in one exported object so they are obvious and so the UI can
 *   be tuned without hunting. A future strategy engine MUST NOT import them: a strategy
 *   criterion would have to be defined by the user's own rules, not by a colour band.
 *   `ProximityBasis` records which measure actually drove the band, so a consumer can
 *   always tell a volatility-normalised read from a plain percentage one.
 *
 * MEASUREMENT: the raw numbers are always preserved, whatever the basis:
 *
 *   absoluteDistance   = |currentPrice - levelPrice|                  (price units)
 *   percentageDistance = absoluteDistance / levelPrice * 100          (percent)
 *   distanceInATR      = absoluteDistance / ATR                       (ATR multiples)
 *
 * All three are null when their input is missing. `distanceInATR` in particular is null
 * — never 0, never a fallback — whenever ATR is unusable, so "no ATR" can never be
 * misread as "sitting on the level".
 */

import type { KeyLevel, KeyLevelDirection, KeyLevelId, ProximityDerivablePhase } from './keyLevels';

/** Could the two inputs be compared at all? */
export type ProximityStatus =
  /** A level and a current price were both supplied. */
  | 'OK'
  /** No usable current price for this symbol. */
  | 'NO_PRICE'
  /** No armed level to measure against. */
  | 'NO_LEVEL';

/** Which measure decided `band`. Null measure when the status is not `OK`. */
export type ProximityBasis =
  /** Volatility-normalised: `distanceInATR` drove the band (an ATR was available). */
  | 'ATR'
  /** Plain percentage: `percentageDistance` drove the band (no usable ATR). */
  | 'PERCENT'
  /** No band could be derived. */
  | 'NONE';

/**
 * Visual closeness bands, quiet -> loud. These are the five states the RADAR dot can be
 * in; the boundaries are presentation only (see the note above the threshold objects).
 */
export type ProximityBand = 'AT_LEVEL' | 'VERY_NEAR' | 'NEAR' | 'APPROACHING' | 'FAR' | 'NONE';

/** Band -> the single word the compact cell may print. */
export const PROXIMITY_BAND_LABEL: Readonly<Record<ProximityBand, string>> = Object.freeze({
  AT_LEVEL: 'AT LEVEL',
  VERY_NEAR: 'VERY NEAR',
  NEAR: 'NEAR',
  APPROACHING: 'APPROACHING',
  FAR: 'FAR',
  NONE: '',
});

/** Shape of one threshold ladder, in the unit named by `basis`. */
export interface ProximityThresholdLadder {
  atLevel: number;
  veryNear: number;
  near: number;
  approaching: number;
}

/**
 * PRESENTATION ONLY — ATR multiples.
 *
 * Deliberately chosen to be recognisable in ATR terms (a tenth of an ATR is a graze, one
 * and a half ATRs is "somewhere else"), NOT because they mean anything to a strategy.
 */
export const DEFAULT_ATR_PROXIMITY_THRESHOLDS: ProximityThresholdLadder = Object.freeze({
  atLevel: 0.05,
  veryNear: 0.25,
  near: 0.75,
  approaching: 1.5,
});

/**
 * PRESENTATION ONLY — fraction of the level's price (0.0075 = 0.75%).
 *
 * Used when no reliable ATR exists for the symbol. It is a real measurement of distance,
 * just a less scale-aware one, and `basis` is reported as `'PERCENT'` so no consumer can
 * mistake it for a volatility-normalised read.
 */
export const DEFAULT_PERCENT_PROXIMITY_THRESHOLDS: ProximityThresholdLadder = Object.freeze({
  atLevel: 0.0005,
  veryNear: 0.0025,
  near: 0.0075,
  approaching: 0.015,
});

/** Caller overrides for the two ladders; omit a key to keep its default. */
export interface ProximityThresholdConfig {
  atr?: Partial<ProximityThresholdLadder>;
  percent?: Partial<ProximityThresholdLadder>;
}

/** Everything a consumer can know about one level's distance from the current price. */
export interface KeyLevelProximity {
  status: ProximityStatus;
  /** Owner symbol, or null when there was no level to measure. */
  symbol: string | null;
  /** The level measured against, or null. */
  levelId: KeyLevelId | null;
  direction: KeyLevelDirection | null;
  levelPrice: number | null;
  currentPrice: number | null;
  /** `|currentPrice - levelPrice|` in price units. Null unless status is `OK`. */
  absoluteDistance: number | null;
  /** `absoluteDistance / levelPrice * 100`, in percent. Null unless status is `OK`. */
  percentageDistance: number | null;
  /** `absoluteDistance / ATR`. Null whenever ATR is missing or unusable — never faked. */
  distanceInATR: number | null;
  /** The ATR actually used, so a tooltip can state its provenance. Null when unusable. */
  atr: number | null;
  /** True when the price was measurable but no usable ATR existed. */
  atrMissing: boolean;
  basis: ProximityBasis;
  band: ProximityBand;
  /**
   * The one phase this module is allowed to report. Typed as the whitelist union, so it
   * CANNOT widen into a strategy or position state.
   */
  phase: ProximityDerivablePhase;
  /** Why there is no distance, verbatim and specific. Null when `status === 'OK'`. */
  unavailableReason: string | null;
}

/** The subset of a level proximity needs; keeps callers from passing a whole store row. */
export type ProximityLevelLike = Pick<
  KeyLevel,
  'id' | 'symbol' | 'price' | 'direction' | 'armed' | 'enabled' | 'label'
>;

function usablePrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function resolveLadder(
  defaults: ProximityThresholdLadder,
  override: Partial<ProximityThresholdLadder> | undefined
): ProximityThresholdLadder {
  if (!override) return defaults;
  return {
    atLevel: override.atLevel ?? defaults.atLevel,
    veryNear: override.veryNear ?? defaults.veryNear,
    near: override.near ?? defaults.near,
    approaching: override.approaching ?? defaults.approaching,
  };
}

/**
 * Maps one scalar measure onto a band. Bands are inclusive upper bounds, so a measure of
 * exactly 0 — price sitting ON the level — is `AT_LEVEL`.
 */
export function proximityBand(
  measure: number,
  thresholds: ProximityThresholdLadder
): ProximityBand {
  if (!Number.isFinite(measure)) return 'NONE';
  if (measure <= thresholds.atLevel) return 'AT_LEVEL';
  if (measure <= thresholds.veryNear) return 'VERY_NEAR';
  if (measure <= thresholds.near) return 'NEAR';
  if (measure <= thresholds.approaching) return 'APPROACHING';
  return 'FAR';
}

/**
 * The ONLY state this module can derive, from arming plus measured distance.
 *
 * `AT_LEVEL` requires the band, never a guess; `WATCHING` means "armed and far away",
 * which is the honest default for most of a session. There is deliberately no branch here
 * that could return a setup or a position — those need an engine that does not exist.
 */
export function deriveProximityPhase(armed: boolean, band: ProximityBand): ProximityDerivablePhase {
  if (!armed) return 'DISARMED';
  if (band === 'AT_LEVEL') return 'AT_LEVEL';
  if (band === 'FAR' || band === 'NONE') return 'WATCHING';
  return 'APPROACHING';
}

const NO_LEVEL_PROXIMITY: KeyLevelProximity = Object.freeze({
  status: 'NO_LEVEL',
  symbol: null,
  levelId: null,
  direction: null,
  levelPrice: null,
  currentPrice: null,
  absoluteDistance: null,
  percentageDistance: null,
  distanceInATR: null,
  atr: null,
  atrMissing: false,
  basis: 'NONE',
  band: 'NONE',
  phase: 'DISARMED',
  unavailableReason: 'No armed key level for this symbol.',
});

/** The unavailable shape when a symbol has no armed level at all. */
export function noProximity(symbol?: string | null): KeyLevelProximity {
  return { ...NO_LEVEL_PROXIMITY, symbol: typeof symbol === 'string' && symbol !== '' ? symbol : null };
}

/**
 * Measures ONE level against ONE current price.
 *
 * Never fabricates: a missing price, a non-positive price or a missing level all return an
 * explicit status with `absoluteDistance === null`.
 */
export function calculateProximity(
  level: ProximityLevelLike | null | undefined,
  currentPrice: number | null | undefined,
  atr?: number | null,
  thresholds: ProximityThresholdConfig = {}
): KeyLevelProximity {
  if (!level || !usablePrice(level.price)) return noProximity(level?.symbol ?? null);

  if (!usablePrice(currentPrice)) {
    return {
      status: 'NO_PRICE',
      symbol: level.symbol,
      levelId: level.id,
      direction: level.direction,
      levelPrice: level.price,
      currentPrice: typeof currentPrice === 'number' && Number.isFinite(currentPrice) ? currentPrice : null,
      absoluteDistance: null,
      percentageDistance: null,
      distanceInATR: null,
      atr: null,
      atrMissing: true,
      basis: 'NONE',
      band: 'NONE',
      phase: deriveProximityPhase(level.armed, 'NONE'),
      unavailableReason: 'No current price is held for this symbol.',
    };
  }

  const price: number = currentPrice;
  const absoluteDistance = Math.abs(price - level.price);
  // levelPrice is validated positive by the store, so this division is always finite.
  const percentageDistance = (absoluteDistance / level.price) * 100;
  const atrUsable = usablePrice(atr);
  const distanceInATR = atrUsable ? absoluteDistance / atr : null;
  const basis: ProximityBasis = atrUsable ? 'ATR' : 'PERCENT';
  const measure = distanceInATR ?? percentageDistance / 100;
  const ladder = atrUsable
    ? resolveLadder(DEFAULT_ATR_PROXIMITY_THRESHOLDS, thresholds.atr)
    : resolveLadder(DEFAULT_PERCENT_PROXIMITY_THRESHOLDS, thresholds.percent);
  const band = proximityBand(measure, ladder);

  return {
    status: 'OK',
    symbol: level.symbol,
    levelId: level.id,
    direction: level.direction,
    levelPrice: level.price,
    currentPrice: price,
    absoluteDistance,
    percentageDistance,
    distanceInATR,
    atr: atrUsable ? atr : null,
    atrMissing: !atrUsable,
    basis,
    band,
    phase: deriveProximityPhase(level.armed, band),
    unavailableReason: null,
  };
}

// ---------------------------------------------------------------------------
// Nearest armed level
// ---------------------------------------------------------------------------

/** Every armed level of a symbol, measured — so the nearest pick never discards the rest. */
export type ArmedLevelProximity<T extends ProximityLevelLike = ProximityLevelLike> = {
  level: T;
  proximity: KeyLevelProximity;
};

export type NearestArmedLevelResult<T extends ProximityLevelLike = ProximityLevelLike> =
  | {
      ok: true;
      /** The closest armed level by absolute price distance. */
      level: T;
      /** That level's measurement. */
      proximity: KeyLevelProximity;
      /** How many armed levels were considered. */
      armedCount: number;
      /** ALL armed levels, ascending by distance — the others are never thrown away. */
      all: ArmedLevelProximity<T>[];
    }
  | {
      ok: false;
      reason: 'NO_ARMED_LEVEL' | 'NO_PRICE';
      proximity: KeyLevelProximity;
    };

/**
 * Picks the NEAREST armed level for a symbol and returns its raw measurements.
 *
 * NEAREST BY ABSOLUTE PRICE DISTANCE, and nothing else: this is arithmetic, so a level
 * 2% away on a $20 stock and a level 2% away on a $2,000 stock are treated identically
 * when ATR is unavailable, and ATR-normalised identically when it is.
 *
 * TIE-BREAK IS DETERMINISTIC AND MEANINGLESS: on an exact tie the lower level id wins.
 * That is a stable sort key, NOT a trading preference — choosing support over resistance
 * would be inventing a rule, so no such preference is expressed.
 *
 * Disabled-but-armed levels are excluded (`getArmedLevels` applies the same rule), and a
 * symbol whose price is missing reports `NO_PRICE` rather than guessing from the last
 * quote it once held.
 */
export function nearestArmedLevel<T extends ProximityLevelLike>(
  levels: readonly T[] | null | undefined,
  currentPrice: number | null | undefined,
  atr?: number | null,
  thresholds: ProximityThresholdConfig = {}
): NearestArmedLevelResult<T> {
  const armed = (levels ?? []).filter((level) => level.armed && level.enabled && usablePrice(level.price));
  if (armed.length === 0) {
    return { ok: false, reason: 'NO_ARMED_LEVEL', proximity: noProximity(armed[0]?.symbol ?? null) };
  }
  if (!usablePrice(currentPrice)) {
    return {
      ok: false,
      reason: 'NO_PRICE',
      proximity: {
        ...noProximity(armed[0].symbol),
        status: 'NO_PRICE',
        currentPrice: null,
        unavailableReason: 'No current price is held for this symbol.',
        phase: deriveProximityPhase(true, 'NONE'),
      },
    };
  }

  const all: ArmedLevelProximity<T>[] = armed
    .map((level) => ({ level, proximity: calculateProximity(level, currentPrice, atr, thresholds) }))
    .sort((a, b) => {
      const da = a.proximity.absoluteDistance ?? Number.POSITIVE_INFINITY;
      const db = b.proximity.absoluteDistance ?? Number.POSITIVE_INFINITY;
      if (da !== db) return da - db;
      // Deterministic tie-break; see the note above. Not a trading preference.
      return a.level.id < b.level.id ? -1 : a.level.id > b.level.id ? 1 : 0;
    });

  const nearest = all[0];
  return {
    ok: true,
    level: nearest.level,
    proximity: nearest.proximity,
    armedCount: armed.length,
    all,
  };
}

/**
 * The whole-symbol view the radar row needs: levels per symbol plus whatever ATRs are
 * genuinely known. Deliberately a PLAIN DATA BUNDLE, so any number of symbols can be
 * measured without a chart, a store or React being involved (§11/§16).
 */
export interface ArmedLevelWorld {
  levels: Readonly<Record<string, readonly ProximityLevelLike[]>>;
  /** Per-symbol ATR, when and only when a reliable one exists. */
  atrBySymbol?: Readonly<Record<string, number | null | undefined>>;
  thresholds?: ProximityThresholdConfig;
}

/**
 * `nearestArmedLevel` addressed BY SYMBOL, which is the shape the future engine wants:
 * monitoring many symbols at once, none of them necessarily on screen.
 */
export function nearestArmedLevelIn(
  symbol: string,
  currentPrice: number | null | undefined,
  world: ArmedLevelWorld
): NearestArmedLevelResult {
  const atr = world.atrBySymbol?.[symbol];
  return nearestArmedLevel(world.levels[symbol] ?? [], currentPrice, atr ?? null, world.thresholds);
}

/** One radar row's proximity, plus how many armed levels were behind it. */
export interface RadarProximity {
  symbol: string;
  nearest: NearestArmedLevelResult;
  armedCount: number;
}

/**
 * Measures EVERY symbol in one pass — the multi-symbol monitoring path.
 *
 * Deterministic and O(levels): one pass over the level map, no allocation per symbol
 * beyond the result itself, and no dependence on which symbol is displayed. A caller
 * rendering dozens of rows can run this once per tick rather than per row.
 */
export function radarProximityMap(
  symbols: readonly string[],
  currentPrices: Readonly<Record<string, number | null | undefined>>,
  world: ArmedLevelWorld
): Record<string, RadarProximity> {
  const out: Record<string, RadarProximity> = {};
  for (const symbol of symbols) {
    const nearest = nearestArmedLevelIn(symbol, currentPrices[symbol] ?? null, world);
    out[symbol] = {
      symbol,
      nearest,
      armedCount: nearest.ok ? nearest.armedCount : 0,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Presentation helpers (pure; the CSS class names live in the components)
// ---------------------------------------------------------------------------

/** Single word for the compact cell; empty string when there is nothing to say. */
export function proximityBandLabel(proximity: KeyLevelProximity): string {
  return PROXIMITY_BAND_LABEL[proximity.band] ?? '';
}

/** Compact tone id the component maps to a colour; `'none'` for anything unavailable. */
export function proximityTone(proximity: KeyLevelProximity): ProximityBand {
  return proximity.status === 'OK' ? proximity.band : 'NONE';
}

/**
 * Exact figures for the row tooltip — printed ONLY where they are genuinely available.
 *
 * Every line is conditional on a real number, so this can never imply a distance the data
 * does not support. All armed levels are listed when there is more than one.
 */
export function proximityTooltip(proximity: KeyLevelProximity, all: readonly ArmedLevelProximity[] = []): string {
  if (proximity.status !== 'OK') {
    return proximity.unavailableReason ?? 'Proximity unavailable.';
  }
  const lines = [
    `Current: ${proximity.currentPrice?.toFixed(2)}`,
    `Level: ${proximity.levelPrice?.toFixed(2)}`,
    proximity.direction ? `Permission: ${proximity.direction}` : '',
    `Distance: ${proximity.absoluteDistance?.toFixed(2)}`,
    `Distance: ${proximity.percentageDistance?.toFixed(2)}%`,
  ];
  // Only ever printed when a real ATR produced it.
  if (proximity.distanceInATR !== null) {
    lines.push(`ATR distance: ${proximity.distanceInATR.toFixed(2)} ATR`);
  } else if (proximity.atrMissing) {
    lines.push('ATR distance: unavailable (no reliable ATR for this symbol)');
  }
  if (all.length > 1) {
    lines.push(`Armed levels: ${all.length} — distance is to the nearest.`);
    for (const entry of all) {
      const p = entry.proximity;
      lines.push(
        `  ${p.levelPrice?.toFixed(2)} ${entry.level.direction}${
          entry.level.label ? ` (${entry.level.label})` : ''
        } · ${p.absoluteDistance?.toFixed(2)} · ${p.percentageDistance?.toFixed(2)}%${
          p.distanceInATR !== null ? ` · ${p.distanceInATR.toFixed(2)} ATR` : ''
        }`
      );
    }
  }
  return lines.filter((line) => line !== '').join('\n');
}