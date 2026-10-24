/**
 * Time & Sales print metrics — regression cover.
 *
 * Two facts are pinned here, both of which must remain factual:
 *
 *  1. QUOTE SIDE is derived from price relative to a contemporaneous bid/ask, and is
 *     abandoned entirely when the quote cannot support it. The vocabulary test asserts
 *     the forbidden words appear NOWHERE in the module's exported labels — buyer /
 *     seller / aggressive would be claims about intent that the data does not prove.
 *  2. LARGE-PRINT TIERS come from ONE configurable threshold object, so a future
 *     user-configurable threshold changes a single place and nothing else.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_CONTEMPORANEOUS_MS,
  FORBIDDEN_PRINT_LABELS,
  LARGE_PRINT_THRESHOLDS,
  PRINT_TIER_LABEL,
  QUOTE_SIDE_LABEL,
  classifyPrintSide,
  classifyTape,
  printTier,
  printTierHint,
} from '../printMetrics';

const T0 = 1_700_000_000_000;
const quote = (bid: number, ask: number, timestamp: number = T0) => ({ bid, ask, timestamp });

describe('classifyPrintSide — factual quote-relative classification', () => {
  it('calls a print at the ask AT_ASK', () => {
    const result = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05));
    expect(result.side).toBe('AT_ASK');
  });

  it('calls a print at the bid AT_BID', () => {
    const result = classifyPrintSide({ price: 100, timestamp: T0 }, quote(100, 100.05));
    expect(result.side).toBe('AT_BID');
  });

  it('calls a print inside the spread BETWEEN', () => {
    const result = classifyPrintSide({ price: 100.025, timestamp: T0 }, quote(100, 100.05));
    expect(result.side).toBe('BETWEEN');
  });

  it('tolerates a print a hair inside the quote level', () => {
    // Tolerance is 10% of the spread, so 100.046 is still "at the ask".
    expect(classifyPrintSide({ price: 100.046, timestamp: T0 }, quote(100, 100.05)).side).toBe('AT_ASK');
    expect(classifyPrintSide({ price: 100.004, timestamp: T0 }, quote(100, 100.05)).side).toBe('AT_BID');
  });

  it('never claims who traded — the vocabulary is empty of intent words', () => {
    expect([...FORBIDDEN_PRINT_LABELS]).toEqual(['BUYER', 'SELLER', 'AGGRESSIVE']);
    const labels = [...Object.values(QUOTE_SIDE_LABEL), ...Object.values(PRINT_TIER_LABEL)];
    for (const label of labels) {
      for (const forbidden of FORBIDDEN_PRINT_LABELS) {
        expect(label.toUpperCase()).not.toContain(forbidden);
      }
    }
    const detail = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05)).detail ?? '';
    for (const forbidden of FORBIDDEN_PRINT_LABELS) {
      expect(detail.toUpperCase()).not.toContain(forbidden);
    }
  });

  it('explains every classification factually, in terms of the quote', () => {
    const ask = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05));
    expect(ask.detail).toContain('ask');
    expect(ask.detail).toContain('bid');
    expect(ask.detail).toContain('Price relative to the quote only');
  });
});

describe('classifyPrintSide — honest indeterminate cases', () => {
  it('is indeterminate with no quote at all', () => {
    for (const q of [null, undefined]) {
      const result = classifyPrintSide({ price: 100, timestamp: T0 }, q);
      expect(result.side).toBe('INDETERMINATE');
      expect(result.quoteAgeMs).toBeNull();
      expect(result.detail).toBeTruthy();
    }
  });

  it('is indeterminate when the quote is one-sided, zeroed or crossed', () => {
    for (const q of [quote(0, 100.05), quote(100, 0), quote(-1, 100), quote(100.05, 100)]) {
      expect(classifyPrintSide({ price: 100.02, timestamp: T0 }, q).side).toBe('INDETERMINATE');
    }
  });

  it('is indeterminate when the quote is not contemporaneous with the print', () => {
    const stale = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05, T0 - 30_000));
    expect(stale.side).toBe('INDETERMINATE');
    expect(stale.quoteAgeMs).toBe(30_000);
    expect(stale.detail).toContain('too far');

    const future = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05, T0 + 30_000));
    expect(future.side).toBe('INDETERMINATE');
  });

  it('accepts a quote within the contemporaneous window and rejects one just outside', () => {
    const inside = classifyPrintSide(
      { price: 100.05, timestamp: T0 },
      quote(100, 100.05, T0 - DEFAULT_MAX_CONTEMPORANEOUS_MS + 1)
    );
    expect(inside.side).toBe('AT_ASK');

    const outside = classifyPrintSide(
      { price: 100.05, timestamp: T0 },
      quote(100, 100.05, T0 - DEFAULT_MAX_CONTEMPORANEOUS_MS - 1)
    );
    expect(outside.side).toBe('INDETERMINATE');
  });

  it('is indeterminate for a print with no usable price', () => {
    expect(classifyPrintSide({ price: Number.NaN, timestamp: T0 }, quote(100, 100.05)).side).toBe('INDETERMINATE');
  });

  it('labels an indeterminate print as "--" rather than guessing a side', () => {
    expect(QUOTE_SIDE_LABEL.INDETERMINATE).toBe('--');
    expect(QUOTE_SIDE_LABEL.AT_ASK).toBe('ASK');
    expect(QUOTE_SIDE_LABEL.AT_BID).toBe('BID');
    expect(QUOTE_SIDE_LABEL.BETWEEN).toBe('MID');
  });

  it('honours an explicit contemporaneity window', () => {
    const result = classifyPrintSide({ price: 100.05, timestamp: T0 }, quote(100, 100.05, T0 - 5_000), {
      maxContemporaneousMs: 10_000,
    });
    expect(result.side).toBe('AT_ASK');
  });
});

describe('classifyTape', () => {
  it('maps every print in the visible window by index', () => {
    const trades = [
      { price: 100.05, timestamp: T0 },
      { price: 100.0, timestamp: T0 },
      { price: 100.02, timestamp: T0 },
    ];
    const sides = classifyTape(trades, quote(100, 100.05));
    expect(sides.size).toBe(3);
    expect([...sides.values()].map((s) => s.side)).toEqual(['AT_ASK', 'AT_BID', 'BETWEEN']);
  });
});

describe('printTier — display-only, centrally configured', () => {
  it('buckets by the single threshold object', () => {
    expect(printTier(0)).toBe(0);
    expect(printTier(999)).toBe(0);
    expect(printTier(LARGE_PRINT_THRESHOLDS.large)).toBe(1);
    expect(printTier(LARGE_PRINT_THRESHOLDS.veryLarge)).toBe(2);
    expect(printTier(LARGE_PRINT_THRESHOLDS.block)).toBe(3);
    expect(printTier(10_000_000)).toBe(3);
  });

  it('treats a non-finite or non-positive size as ordinary rather than emphatic', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      expect(printTier(bad)).toBe(0);
    }
  });

  it('accepts overridden thresholds, so the rule can become configurable', () => {
    const custom = { large: 10, veryLarge: 50, block: 100 };
    expect(printTier(10, custom)).toBe(1);
    expect(printTier(50, custom)).toBe(2);
    expect(printTier(150, custom)).toBe(3);
    // The module default is untouched.
    expect(printTier(150)).toBe(0);
  });

  it('scales emphasis across three tiers rather than one on/off switch', () => {
    const tiers = new Set([100, 1_000, 5_000, 20_000].map((s) => printTier(s)));
    expect(tiers.size).toBe(4);
    expect(PRINT_TIER_LABEL[0]).toBe('');
    expect(PRINT_TIER_LABEL[1]).toBe('LARGE');
    expect(PRINT_TIER_LABEL[2]).toBe('XL');
    expect(PRINT_TIER_LABEL[3]).toBe('BLOCK');
  });

  it('explains an emphasised print as a display threshold, with no trading meaning', () => {
    const hint = printTierHint(3, 25_000) ?? '';
    expect(hint).toContain('25,000');
    expect(hint).toContain('Display emphasis only');
    for (const forbidden of FORBIDDEN_PRINT_LABELS) {
      expect(hint.toUpperCase()).not.toContain(forbidden);
    }
    expect(printTierHint(0, 10)).toBe('');
  });
});