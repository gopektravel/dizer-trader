/**
 * Paper Party — Time & Sales print metrics (pure, non-React)
 *
 * Two independent, purely-derived facts about ONE real normalized print:
 *
 *  1. QUOTE SIDE — where the execution sat relative to a contemporaneous bid/ask.
 *     `AT ASK` / `AT BID` / `BETWEEN` / `INDETERMINATE`. This is a statement about
 *     WHERE THE PRICE PRINTED relative to the quote we hold. It is NOT a statement
 *     about who traded, and this module deliberately exposes no vocabulary for it:
 *     no BUYER, no SELLER, no AGGRESSIVE. See `FORBIDDEN_PRINT_LABELS`.
 *  2. SIZE TIER — a display-only magnitude bucket used for progressive visual
 *     emphasis of unusually large prints.
 *
 * WHY SIZE IS A DISPLAY THRESHOLD, NOT A TRADING RULE: the thresholds below are a
 * single named config object (`LARGE_PRINT_THRESHOLDS`) so they can become user-
 * configurable in one place. Nothing here branches on price, session, or direction,
 * and nothing here feeds a strategy: it is presentation only. `printTier` has no
 * side effects and no dependency beyond the size number it is handed.
 *
 * DATA BOUNDARY: both functions read only fields already delivered to the UI on
 * `MarketDataTrade` / `Level1Quote`. Neither estimates a size, a quote, or a timestamp.
 */

import type { Level1Quote, MarketDataTrade } from '../../types/marketData';
import { groupCount } from './format';

// ---------------------------------------------------------------------------
// 1. Size tier (display-only, centrally configured)
// ---------------------------------------------------------------------------

/**
 * The ONE place large-print thresholds live. Shares, inclusive lower bound.
 *
 * These are presentation defaults chosen so the tape can be read at a glance; they
 * are NOT a trading rule, NOT a block-trade definition, and NOT strategy input. A
 * future user-configurable threshold plugs in here and nowhere else.
 */
export const LARGE_PRINT_THRESHOLDS = Object.freeze({
  /** At or above this many shares: emphasised tier 1. */
  large: 1_000,
  /** At or above this many shares: emphasised tier 2. */
  veryLarge: 5_000,
  /** At or above this many shares: top emphasis (tier 3). */
  block: 20_000,
});

export type PrintTier = 0 | 1 | 2 | 3;

/** `0` normal, `1` large, `2` very large, `3` top emphasis. */
export function printTier(
  size: number,
  thresholds: { large: number; veryLarge: number; block: number } = LARGE_PRINT_THRESHOLDS
): PrintTier {
  if (!Number.isFinite(size) || size <= 0) return 0;
  if (size >= thresholds.block) return 3;
  if (size >= thresholds.veryLarge) return 2;
  if (size >= thresholds.large) return 1;
  return 0;
}

/** Compact tier label; the number itself is always rendered alongside it. */
export const PRINT_TIER_LABEL: Record<PrintTier, string> = {
  0: '',
  1: 'LARGE',
  2: 'XL',
  3: 'BLOCK',
};

/** Tooltip tail explaining the emphasis, so a coloured row is never unexplained. */
export function printTierHint(tier: PrintTier, size: number, thresholds = LARGE_PRINT_THRESHOLDS): string {
  switch (tier) {
    case 1:
      return `${groupCount(size)} shares — at or above the large-print display threshold (${groupCount(thresholds.large)}).`;
    case 2:
      return `${groupCount(size)} shares — at or above the very-large display threshold (${groupCount(thresholds.veryLarge)}).`;
    case 3:
      return `${groupCount(size)} shares — at or above the top display threshold (${groupCount(thresholds.block)}). Display emphasis only; no trading meaning is implied.`;
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// 2. Quote-relative side
// ---------------------------------------------------------------------------

/** Vocabulary this module refuses to produce. Asserted by the tests, on purpose. */
export const FORBIDDEN_PRINT_LABELS = Object.freeze([
  'BUYER',
  'SELLER',
  'AGGRESSIVE',
]);

export type QuoteSide =
  /** Printed at (or within tolerance of) the ask. */
  | 'AT_ASK'
  /** Printed at (or within tolerance of) the bid. */
  | 'AT_BID'
  /** Printed inside the spread, off both quotes. */
  | 'BETWEEN'
  /** Not determinable from what we actually hold. The honest default. */
  | 'INDETERMINATE';

export interface QuoteContext {
  bid: number;
  ask: number;
  timestamp: number;
}

export interface QuoteSideResult {
  side: QuoteSide;
  /** Factual explanation for the row tooltip, or null when nothing can be said. */
  detail: string | null;
  /** Age of the quote relative to the print, in ms. Null when there is no quote. */
  quoteAgeMs: number | null;
}

export interface QuoteSideOptions {
  /**
   * How old a quote may be, relative to a print, before the classification is
   * abandoned. A three-minute-old quote says nothing about a print from three
   * minutes ago, so the default is deliberately tight.
   */
  maxContemporaneousMs?: number;
  /**
   * "At / near the ask" tolerance, as a fraction of the live spread. 0.1 means a print
   * within the top tenth of the spread is "at the ask".
   */
  toleranceFraction?: number;
}

export const DEFAULT_MAX_CONTEMPORANEOUS_MS = 2_000;
export const DEFAULT_TOLERANCE_FRACTION = 0.1;

/**
 * Classify one print against a quote.
 *
 * HONESTY RULES, in order:
 *  - no quote                  -> INDETERMINATE
 *  - degenerate quote          -> INDETERMINATE (bid <= 0, ask <= 0, or bid >= ask)
 *  - quote not contemporaneous  -> INDETERMINATE (we cannot say where it printed
 *                                 relative to a quote that moved since)
 *  - otherwise                 -> AT_ASK / AT_BID / BETWEEN
 *
 * The result describes PRICE RELATIVE TO THE QUOTE. It never asserts who was the
 * counterparty; a print at the ask is not proof that a buyer was aggressive, only
 * that the price equalled the offer at that instant.
 */
export function classifyPrintSide(
  print: Pick<MarketDataTrade, 'price' | 'timestamp'>,
  quote: Pick<Level1Quote, 'bid' | 'ask' | 'timestamp'> | null | undefined,
  options: QuoteSideOptions = {}
): QuoteSideResult {
  const maxAge = options.maxContemporaneousMs ?? DEFAULT_MAX_CONTEMPORANEOUS_MS;
  const toleranceFraction = options.toleranceFraction ?? DEFAULT_TOLERANCE_FRACTION;

  if (!quote) {
    return { side: 'INDETERMINATE', detail: 'No two-sided quote is held for this symbol.', quoteAgeMs: null };
  }

  const { bid, ask } = quote;
  const age = quote.timestamp - print.timestamp;
  const quoteAgeMs = Number.isFinite(age) ? Math.abs(age) : null;

  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || bid >= ask) {
    return {
      side: 'INDETERMINATE',
      detail: 'The held quote is not two-sided (bid/ask missing or crossed), so side is unknown.',
      quoteAgeMs,
    };
  }
  if (quoteAgeMs === null || quoteAgeMs > maxAge) {
    return {
      side: 'INDETERMINATE',
      detail: `The held quote is ${quoteAgeMs === null ? 'untimed' : `${(quoteAgeMs / 1000).toFixed(1)}s`} from this print — too far to say where it printed.`,
      quoteAgeMs,
    };
  }
  if (!Number.isFinite(print.price)) {
    return { side: 'INDETERMINATE', detail: 'This print carries no usable price.', quoteAgeMs };
  }

  const spread = ask - bid;
  const tolerance = Math.max(spread * toleranceFraction, 1e-9);

  if (print.price >= ask - tolerance) {
    return {
      side: 'AT_ASK',
      detail: `Printed ${print.price.toFixed(3)} at the ${ask.toFixed(3)} ask (bid ${bid.toFixed(3)}). Price relative to the quote only.`,
      quoteAgeMs,
    };
  }
  if (print.price <= bid + tolerance) {
    return {
      side: 'AT_BID',
      detail: `Printed ${print.price.toFixed(3)} at the ${bid.toFixed(3)} bid (ask ${ask.toFixed(3)}). Price relative to the quote only.`,
      quoteAgeMs,
    };
  }
  return {
    side: 'BETWEEN',
    detail: `Printed ${print.price.toFixed(3)} inside the ${bid.toFixed(3)} / ${ask.toFixed(3)} spread.`,
    quoteAgeMs,
  };
}

/** Classify every print in a tape against the same quote (one pass, shared context). */
export function classifyTape(
  trades: readonly Pick<MarketDataTrade, 'price' | 'timestamp'>[],
  quote: Pick<Level1Quote, 'bid' | 'ask' | 'timestamp'> | null | undefined,
  options: QuoteSideOptions = {}
): Map<number, QuoteSideResult> {
  const out = new Map<number, QuoteSideResult>();
  trades.forEach((trade, index) => {
    out.set(index, classifyPrintSide(trade, quote, options));
  });
  return out;
}

/** Compact side label for the tape's SID column. Never trader intent. */
export const QUOTE_SIDE_LABEL: Record<QuoteSide, string> = {
  AT_ASK: 'ASK',
  AT_BID: 'BID',
  BETWEEN: 'MID',
  INDETERMINATE: '--',
};