/**
 * Paper Party — RADAR day-range position (pure, non-React)
 *
 * Answers one glanceable question per watchlist row: *where does LAST sit between
 * today's low and today's high?*
 *
 *     LOD ━━━━━━━━━━●━━━━━━ HOD
 *
 * DATA BOUNDARY (hard rule): this module derives from the ALREADY-NORMALIZED
 * `Level1Quote` fields the application already holds — `last`, `dayLow`, `dayHigh` —
 * and from nothing else. It never derives HOD/LOD from candles, never interpolates,
 * never carries a value forward, and never guesses. When the quote is absent or the
 * range is degenerate (missing, non-positive, non-finite, or high <= low) the result is
 * an explicit `NO_QUOTE` / `NO_RANGE` state that the UI renders as an honest
 * "unavailable" marker. There is no code path that produces a number without a real
 * `Level1Quote` behind it.
 *
 * WHY A PURE FUNCTION: the guarantee "never fabricate HOD/LOD" is only meaningful if
 * it is unit-testable without a browser, a provider, or a market open. Every branch
 * below is exercised directly in `__tests__/radarRange.test.ts`.
 */

import type { Level1Quote } from '../../types/marketData';

/** The only inputs this module accepts — a quote, or nothing. */
export type RadarRangeSource = Pick<Level1Quote, 'last' | 'dayLow' | 'dayHigh'> | null | undefined;

export type RadarRangeStatus =
  /** A real two-sided day range and a real LAST were both supplied. */
  | 'OK'
  /** No quote for this symbol — nothing is maintained or nothing has arrived. */
  | 'NO_QUOTE'
  /** A quote exists but it does not carry a usable day range (or a usable LAST). */
  | 'NO_RANGE';

/** Where LAST fell relative to the day's extremes. */
export type RangeBeyond = 'ABOVE_HOD' | 'BELOW_LOD' | null;

export interface RadarRange {
  status: RadarRangeStatus;
  /** 0 = at the day low, 1 = at the day high. Null unless `status === 'OK'`. */
  position: number | null;
  /** Real numbers, or null when they were not supplied. Never derived. */
  last: number | null;
  low: number | null;
  high: number | null;
  /** True when LAST sits outside the supplied range (kept honest, clamped for display). */
  beyond: RangeBeyond;
  /** Plain-language bucket for a tooltip / screen reader: 'AT HOD', 'MID RANGE', ... */
  zone: string;
  /** Why the range is unavailable, verbatim and specific. Null when `status === 'OK'`. */
  unavailableReason: string | null;
}

/** Zone bands, as a fraction of the day range. Pure data; kept together for legibility. */
const NEAR_HIGH = 0.75;
const NEAR_LOW = 0.25;
/** Within this fraction of an extreme we say "AT" rather than "NEAR". */
const AT_EXTREME = 0.005;

function usable(value: number | undefined | null): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Derive the day-range position from an already-normalized quote.
 *
 * NEVER FABRICATE: an unavailable input yields an unavailable OUTPUT. The only way to
 * get `position` is to hold a real quote whose `dayLow`/`dayHigh` bracket a real `last`.
 */
export function radarRange(source: RadarRangeSource): RadarRange {
  if (!source) {
    return {
      status: 'NO_QUOTE',
      position: null,
      last: null,
      low: null,
      high: null,
      beyond: null,
      zone: 'NO QUOTE',
      unavailableReason: 'No L1 quote is held for this symbol.',
    };
  }

  const { last, dayLow: low, dayHigh: high } = source;

  if (!usable(last)) {
    return {
      status: 'NO_RANGE',
      position: null,
      last: typeof last === 'number' && Number.isFinite(last) ? last : null,
      low: usable(low) ? low : null,
      high: usable(high) ? high : null,
      beyond: null,
      zone: 'NO LAST',
      unavailableReason: 'The quote carries no usable last price.',
    };
  }

  if (!usable(low) || !usable(high)) {
    return {
      status: 'NO_RANGE',
      position: null,
      last,
      low: usable(low) ? low : null,
      high: usable(high) ? high : null,
      beyond: null,
      zone: 'NO RANGE',
      unavailableReason: 'The quote carries no usable day high / day low.',
    };
  }

  // A degenerate range (high <= low) has no position to report. Saying "0%" or "100%"
  // here would be an invention, so this is reported as unavailable instead.
  if (high <= low) {
    return {
      status: 'NO_RANGE',
      position: null,
      last,
      low,
      high,
      beyond: null,
      zone: 'NO RANGE',
      unavailableReason: `Day high (${high}) is not above day low (${low}).`,
    };
  }

  const raw = (last - low) / (high - low);
  const beyond: RangeBeyond = raw > 1 ? 'ABOVE_HOD' : raw < 0 ? 'BELOW_LOD' : null;
  const position = Math.min(1, Math.max(0, raw));

  return {
    status: 'OK',
    position,
    last,
    low,
    high,
    beyond,
    zone: zoneLabel(position),
    unavailableReason: null,
  };
}

/** Plain-language bucket. Derived purely from the clamped position. */
export function zoneLabel(position: number): string {
  if (position >= 1 - AT_EXTREME) return 'AT HOD';
  if (position >= NEAR_HIGH) return 'NEAR HOD';
  if (position <= AT_EXTREME) return 'AT LOD';
  if (position <= NEAR_LOW) return 'NEAR LOD';
  return 'MID RANGE';
}

/** Whole-percent placement (0-100) for text; null when the range is unavailable. */
export function rangePercent(range: RadarRange): number | null {
  if (range.status !== 'OK' || range.position === null) return null;
  return Math.round(range.position * 100);
}

/**
 * Zone TONE for colour. Deliberately NOT green/red: the question being answered is
 * "where in today's range", not "up or down". Up/down colour would duplicate the %CHG
 * that is already in the ticker bar and would imply a direction the range does not prove.
 */
export type RangeTone = 'high' | 'mid' | 'low' | 'none';

export function rangeTone(range: RadarRange): RangeTone {
  if (range.status !== 'OK' || range.position === null) return 'none';
  if (range.position >= NEAR_HIGH) return 'high';
  if (range.position <= NEAR_LOW) return 'low';
  return 'mid';
}

/** Short HOD/LOD tooltip text, e.g. 'HOD 612.40 · LOD 598.10 · LAST 609.75'. */
export function rangeTooltip(range: RadarRange): string {
  if (range.status !== 'OK') {
    return range.unavailableReason ?? 'Day range unavailable.';
  }
  const parts = [
    `LOD ${range.low?.toFixed(2)}`,
    `HOD ${range.high?.toFixed(2)}`,
    `LAST ${range.last?.toFixed(2)}`,
  ];
  if (range.beyond === 'ABOVE_HOD') parts.push('LAST is above the supplied day high.');
  if (range.beyond === 'BELOW_LOD') parts.push('LAST is below the supplied day low.');
  return parts.join(' · ');
}