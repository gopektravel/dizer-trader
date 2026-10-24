/**
 * Paper Party — RADAR ROW MODEL (pure, non-React, non-trading)
 *
 * Beta 0.1.8: the radar row answers, in ONE compact horizontal line, the questions a trader
 * scanning several stocks actually asks:
 *
 *   SYMBOL | LAST + day range | KEY LEVEL | SETUP | DISTANCE | STATUS | TRACK
 *
 * THE STATUS IS A PROJECTION OF REAL STATE, NOT A SIGNAL. Every branch below reads something
 * that genuinely exists:
 *
 *   - an open paper position (the paper engine's snapshot),
 *   - the armed key levels (the level store),
 *   - the price's measured distance from the nearest armed level (the proximity module),
 *   - an OPEN Hammer rejection window (the paper engine's `getHammerWindow`).
 *
 * It never invents a setup, a confirmation or an entry. When a fact is unavailable — no price,
 * no engine window — the status falls back to a state that is TRUE ("ARMED") rather than a
 * more specific one that would be a guess.
 *
 * This module is arithmetic and label selection only. It holds no state, subscribes to nothing,
 * and mutates nothing.
 */

import type { KeyLevel, KeyLevelDirection } from '../../universe/keyLevels';
import { permittedSetups, type KeyLevelSetupId } from '../../universe/keyLevelSetupPermission';
import type { ProximityBand } from '../../universe/keyLevelProximity';
import type { RadarProximity } from '../../universe/keyLevelProximity';

/** The states a radar row can honestly report, in the order the projection checks them. */
export type RadarStrategyStatus =
  /** An open paper position exists for this symbol. */
  | 'PAPER_POSITION_OPEN'
  /** No armed key level on this symbol. */
  | 'DISARMED'
  /** A Hammer breakout is live and no qualifying rejection has been found yet. */
  | 'WAITING_FOR_CONFIRMATION'
  /** A qualifying rejection exists and the entry is imminent/possible. */
  | 'READY'
  /** Armed, price measured, and within the NEAR/VERY_NEAR/AT_LEVEL bands. */
  | 'NEAR_LEVEL'
  /** Armed, price measured, but far from the nearest level. */
  | 'WAITING_FOR_LEVEL'
  /** Armed, but no usable price to measure distance — the honest fallback. */
  | 'ARMED';

/** Compact, uppercase status word for the row. */
export const RADAR_STATUS_LABEL: Readonly<Record<RadarStrategyStatus, string>> = Object.freeze({
  PAPER_POSITION_OPEN: 'POSITION',
  DISARMED: 'DISARMED',
  WAITING_FOR_CONFIRMATION: 'AWAIT CONFIRM',
  READY: 'READY',
  NEAR_LEVEL: 'NEAR LEVEL',
  WAITING_FOR_LEVEL: 'WAITING',
  ARMED: 'ARMED',
});

/** Full sentence for the tooltip, so the compact word is never the only explanation. */
export const RADAR_STATUS_HINT: Readonly<Record<RadarStrategyStatus, string>> = Object.freeze({
  PAPER_POSITION_OPEN: 'A paper position is open on this symbol.',
  DISARMED: 'No key level on this symbol is armed, so no setup can fire.',
  WAITING_FOR_CONFIRMATION:
    'An armed level has been broken and the rejection window is open, but no qualifying rejection has been found yet.',
  READY: 'A qualifying rejection exists on an armed level; an entry is possible.',
  NEAR_LEVEL: 'Price is close to the nearest armed level (within the NEAR band).',
  WAITING_FOR_LEVEL: 'Armed, but price is still far from the nearest level.',
  ARMED: 'Armed, but no usable price is held to measure distance.',
});

/** The bands that count as "near" for the status projection. */
const NEAR_BANDS: ReadonlySet<ProximityBand> = new Set<ProximityBand>(['AT_LEVEL', 'VERY_NEAR', 'NEAR']);

/** What the engine genuinely exposes about one level's Hammer window, or null when unknown. */
export interface RadarHammerWindowView {
  /** The rejection window is still open (breakout seen, still time for a rejection). */
  open: boolean;
  /** A fully qualified rejection exists inside the window. */
  hasRejection: boolean;
}

export interface RadarRowInput {
  symbol: string;
  /** Latest real price, or null when none is held. */
  last: number | null;
  /** This symbol's key levels (all of them; the model picks the relevant armed one). */
  levels: readonly KeyLevel[];
  /** Pre-computed proximity for this symbol, or undefined. */
  proximity: RadarProximity | undefined;
  /** The open paper position, or null. */
  position: { direction: 'LONG' | 'SHORT'; quantity: number; openPnL: number; openR: number } | null;
  /**
   * The engine's Hammer window for a level id, or null when the engine has none. Supplied as a
   * lookup so this module stays pure and never touches the engine itself.
   */
  hammerWindowFor?: (levelId: string) => RadarHammerWindowView | null;
}

export interface RadarRowModel {
  symbol: string;
  last: number | null;
  /** The relevant (nearest armed) level's price, or null. */
  keyLevelPrice: number | null;
  keyLevelDirection: KeyLevelDirection | null;
  keyLevelId: string | null;
  /** The setups the shown level permits, in registry order. */
  setups: KeyLevelSetupId[];
  /** Compact setup label, e.g. 'VOLCANO' / 'HAMMER' / 'FLOOR' / 'V+H' / 'NONE' / '—'. */
  setupLabel: string;
  /** |price - level| in dollars, or null. */
  distanceAbs: number | null;
  /** Signed distance as a percentage of the level (price above level = positive), or null. */
  distancePct: number | null;
  /** True when the price is ABOVE the level (else below/unknown). */
  aboveLevel: boolean | null;
  status: RadarStrategyStatus;
  statusLabel: string;
  statusHint: string;
  /** How many armed levels this symbol has. */
  armedCount: number;
  /** Proximity band of the shown level, or 'NONE'. */
  band: ProximityBand;
  /** Total levels (armed + not) for the tooltip. */
  totalLevels: number;
}

/** Compact signed distance, e.g. `-0.90%` / `+1.20%`. Null-safe. */
export function formatDistancePct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

/** Compact signed dollar distance, e.g. `-0.42` / `+1.05`. Null-safe. */
export function formatDistanceAbs(abs: number | null, above: boolean | null): string {
  if (abs === null || !Number.isFinite(abs)) return '—';
  const sign = above === null ? '' : above ? '+' : '-';
  return `${sign}${abs.toFixed(2)}`;
}

/**
 * Choose the SETUP to show for a level.
 *
 * A level may permit several setups. The row shows the FIRST permitted setup in registry order
 * (VOLCANO, HAMMER, FLOOR_BREAK) — a deterministic choice, not a preference — and the tooltip
 * lists them all. The label is never widened into something the level does not permit.
 */
export function radarSetupLabel(level: KeyLevel | null): string {
  if (!level) return '—';
  const setups = permittedSetups(level);
  if (setups.length === 0) return 'NONE';
  // Combined mapping: match the five-state system
  const hasVolcano = setups.includes('VOLCANO');
  const hasHammer = setups.includes('HAMMER');
  const hasFloorBreak = setups.includes('FLOOR_BREAK');
  if (hasVolcano && hasHammer && !hasFloorBreak) return 'V+H';
  if (hasVolcano && !hasHammer && !hasFloorBreak) return 'VOLCANO';
  if (!hasVolcano && hasHammer && !hasFloorBreak) return 'HAMMER';
  if (!hasVolcano && !hasHammer && hasFloorBreak) return 'FLOOR';
  // Unsupported combinations fall back to neutral in color; show compact neutral
  return '—';
}

/**
 * Project the strategy status from real state. The ORDER is the priority: a position outranks
 * a pending setup, which outranks mere proximity, which outranks "armed and waiting".
 */
export function projectRadarStatus(input: {
  armedCount: number;
  band: ProximityBand;
  hasPosition: boolean;
  /** Any armed level whose Hammer window is open without a rejection. */
  hasOpenWindow: boolean;
  /** Any armed level whose Hammer window has a qualified rejection. */
  hasRejection: boolean;
  hasPrice: boolean;
}): RadarStrategyStatus {
  if (input.hasPosition) return 'PAPER_POSITION_OPEN';
  if (input.armedCount === 0) return 'DISARMED';
  if (input.hasRejection) return 'READY';
  if (input.hasOpenWindow) return 'WAITING_FOR_CONFIRMATION';
  if (!input.hasPrice) return 'ARMED';
  if (NEAR_BANDS.has(input.band)) return 'NEAR_LEVEL';
  return 'WAITING_FOR_LEVEL';
}

/**
 * Build the whole row model. Pure: same input, same output; nothing is mutated.
 */
export function buildRadarRow(input: RadarRowInput): RadarRowModel {
  const armed = input.levels.filter((level) => level.armed && level.enabled !== false);
  const armedCount = armed.length;
  const totalLevels = input.levels.length;

  // The SHOWN level is the nearest armed one (from proximity); when proximity has none but a
  // level is armed, fall back to the first armed level so the row still names a real level.
  const nearestOk = input.proximity?.nearest.ok ? input.proximity.nearest : null;
  const shownLevel: KeyLevel | null =
    (nearestOk ? armed.find((l) => l.id === nearestOk.level.id) : undefined) ?? armed[0] ?? null;

  const keyLevelPrice = nearestOk?.proximity.levelPrice ?? shownLevel?.price ?? null;
  const keyLevelDirection = nearestOk?.proximity.direction ?? shownLevel?.direction ?? null;
  const keyLevelId = shownLevel?.id ?? null;
  const band: ProximityBand = nearestOk?.proximity.band ?? 'NONE';

  const last = typeof input.last === 'number' && Number.isFinite(input.last) && input.last > 0 ? input.last : null;
  const distanceAbs = nearestOk?.proximity.absoluteDistance ?? null;
  // Signed percentage: positive when price is ABOVE the level. Derived from the real price and
  // the real level, never from the proximity band.
  const distancePct =
    last !== null && keyLevelPrice !== null && keyLevelPrice > 0
      ? ((last - keyLevelPrice) / keyLevelPrice) * 100
      : null;
  const aboveLevel = last !== null && keyLevelPrice !== null ? last > keyLevelPrice : null;

  // Engine windows across ALL armed levels, so a pending setup on a non-nearest level is not lost.
  let hasOpenWindow = false;
  let hasRejection = false;
  if (input.hammerWindowFor) {
    for (const level of armed) {
      const window = input.hammerWindowFor(level.id);
      if (!window) continue;
      if (window.hasRejection) hasRejection = true;
      else if (window.open) hasOpenWindow = true;
    }
  }

  const status = projectRadarStatus({
    armedCount,
    band,
    hasPosition: input.position !== null,
    hasOpenWindow,
    hasRejection,
    hasPrice: last !== null,
  });

  const setups = shownLevel ? permittedSetups(shownLevel) : [];

  return {
    symbol: input.symbol,
    last,
    keyLevelPrice,
    keyLevelDirection,
    keyLevelId,
    setups,
    setupLabel: radarSetupLabel(shownLevel),
    distanceAbs,
    distancePct,
    aboveLevel,
    status,
    statusLabel: RADAR_STATUS_LABEL[status],
    statusHint: RADAR_STATUS_HINT[status],
    armedCount,
    band,
    totalLevels,
  };
}
