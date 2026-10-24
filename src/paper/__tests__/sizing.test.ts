/**
 * Paper Party — R, sizing, tick size and share-allocation tests.
 *
 * Covers brief requirements A (sizing arithmetic), B (no retroactive resize), J (R stays
 * constant) and T (integer rounding never loses or duplicates a share), plus the tick-size
 * rule that §9's HOD stop depends on.
 */

import { describe, expect, it } from 'vitest';
import {
  addTicks,
  allocateShares,
  accountBalance,
  averageEntry,
  currentRUsd,
  dollarsForR,
  effectiveSizingAtr,
  HAMMER_STOP_WEIGHTS,
  openPnL,
  rMultiple,
  roundStopToTick,
  roundToTick,
  sizeEntry,
  tickSizeFor,
  VWAP_STOP_WEIGHTS,
} from '../sizing';

describe('A — basic sizing: shares = floor(configuredRiskUSD / ATR)', () => {
  it("A1: $10 risk / $0.25 ATR = 40 shares (the brief's own example)", () => {
    const result = sizeEntry(10, 0.25);
    expect(result.ok).toBe(true);
    expect(result.shares).toBe(40);
    expect(result.riskPerShare).toBe(0.25);
    expect(result.totalRiskUSD).toBe(10);
    expect(result.configuredRiskUSD).toBe(10);
  });

  it('A2: floors rather than rounds, so realised risk never exceeds configured risk', () => {
    // $10 / $0.30 = 33.33 -> 33 shares, risking $9.90, NOT 34 shares risking $10.20.
    const result = sizeEntry(10, 0.3);
    expect(result.shares).toBe(33);
    expect(result.totalRiskUSD).toBeCloseTo(9.9, 10);
    expect(result.totalRiskUSD).toBeLessThanOrEqual(result.configuredRiskUSD);
  });

  it('A3: reports the true realised risk rather than claiming the configured figure', () => {
    const result = sizeEntry(10, 0.26);
    expect(result.shares).toBe(38); // floor(38.46)
    expect(result.totalRiskUSD).toBeCloseTo(9.88, 10);
    // The distinction matters: a journal that printed $10 here would overstate the risk taken.
    expect(result.totalRiskUSD).not.toBeCloseTo(result.configuredRiskUSD, 6);
  });

  it('A4: every entry is sized independently at its own ATR', () => {
    const first = sizeEntry(10, 0.25);
    const later = sizeEntry(10, 0.5);
    expect(first.shares).toBe(40);
    expect(later.shares).toBe(20);
    // Both are full 1R entries at their own risk distance. R itself is unchanged.
    expect(first.configuredRiskUSD).toBe(later.configuredRiskUSD);
  });

  it('A5: refuses when the configured risk is not a positive finite number', () => {
    for (const risk of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = sizeEntry(risk, 0.25);
      expect(result.ok).toBe(false);
      expect(result.shares).toBe(0);
      expect(result.reasonCode).toBe('RISK_NOT_CONFIGURED');
    }
  });

  it('A6: refuses rather than guessing when ATR is unavailable', () => {
    for (const atr of [0, -0.25, Number.NaN]) {
      const result = sizeEntry(10, atr);
      expect(result.ok).toBe(false);
      expect(result.shares).toBe(0);
      expect(result.reasonCode).toBe('ATR_UNAVAILABLE');
    }
  });

  it('A7: refuses when the position would round down to zero shares', () => {
    // A $0.30 budget is below one share at the $0.50 sizing cap. Trading "0 shares" is not a trade.
    const result = sizeEntry(0.3, 0.8);
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('SIZE_ROUNDS_TO_ZERO');
    expect(result.shares).toBe(0);
  });

  it('A8: a fractional share still produces a whole-share position', () => {
    const result = sizeEntry(10, 0.07);
    expect(result.shares).toBe(142); // floor(142.857)
    expect(Number.isInteger(result.shares)).toBe(true);
  });
});

describe('B — ATR is captured, never re-read', () => {
  it('B1: the sizing result echoes the ATR it actually used', () => {
    const result = sizeEntry(10, 0.25);
    expect(result.atr).toBe(0.25);
    // Nothing downstream re-reads ATR; the caller stores this exact number on the lot.
  });

  it('B2: changing ATR afterwards cannot change a computed position size', () => {
    const atrAtEntry = 0.25;
    const sharesAtEntry = sizeEntry(10, atrAtEntry).shares;
    const atrLater = 4.0;
    // Re-running sizing with the NEW atr gives a different number, which is exactly why the
    // engine must not re-run it for an existing entry. ATR 4.0 is above the $0.50 sizing cap,
    // so it sizes at the cap: floor(10 / 0.50) = 20.
    expect(sizeEntry(10, atrLater).shares).toBe(20);
    expect(sharesAtEntry).toBe(40);
  });
});

describe('§2 — the $0.50 ATR SIZING CAP (sizing only, never an eligibility ceiling)', () => {
  it('0.20 → 0.20 sizing ATR → floor($10 / 0.20) = 50 shares', () => {
    const r = sizeEntry(10, 0.2);
    expect(r.shares).toBe(50);
    expect(r.sizingAtr).toBe(0.2);
    expect(r.atr).toBe(0.2);
  });

  it('0.50 → 0.50 sizing ATR → floor($10 / 0.50) = 20 shares', () => {
    const r = sizeEntry(10, 0.5);
    expect(r.shares).toBe(20);
    expect(r.sizingAtr).toBe(0.5);
  });

  it('0.549 → capped to 0.50 → floor($10 / 0.50) = 20 shares', () => {
    const r = sizeEntry(10, 0.549);
    expect(r.shares).toBe(20);
    expect(r.sizingAtr).toBe(0.5);
    // The OBSERVED ATR is preserved unchanged — it is what the lot and the modeled risk use.
    expect(r.atr).toBe(0.549);
    expect(r.riskPerShare).toBe(0.549);
  });

  it('0.80 → capped to 0.50 → floor($10 / 0.50) = 20 shares, observed ATR kept', () => {
    const r = sizeEntry(10, 0.8);
    expect(r.shares).toBe(20);
    expect(r.sizingAtr).toBe(0.5);
    expect(r.atr).toBe(0.8);
    // Modelled risk records the OBSERVED ATR: 20 × 0.80 = $16.
    expect(r.totalRiskUSD).toBeCloseTo(16, 10);
  });

  it('the cap is a SIZING cap only — it does not refuse an otherwise valid entry', () => {
    // A huge ATR is no longer an eligibility ceiling: the entry still sizes at the cap.
    expect(sizeEntry(10, 250).shares).toBe(20);
    expect(sizeEntry(10, 250).sizingAtr).toBe(0.5);
  });
});

describe('§1 — dynamic 1R: max(10, (startingBalance + realizedPnl) × 1%)', () => {
  it('the brief table: $500→$10, $1,000→$10, $5,000→$50, $10,000→$100', () => {
    expect(currentRUsd(500, 0)).toBe(10);
    expect(currentRUsd(1_000, 0)).toBe(10);
    expect(currentRUsd(5_000, 0)).toBe(50);
    expect(currentRUsd(10_000, 0)).toBe(100);
  });

  it('a realized gain raises R; a realized loss lowers it, floored at $10', () => {
    expect(currentRUsd(1_000, 400)).toBe(14); // (1400) × 1%
    expect(currentRUsd(1_000, -300)).toBe(10); // 700 × 1% = 7 → floored to 10
    expect(currentRUsd(500, -400)).toBe(10); //   100 × 1% = 1 → floored to 10
  });

  it('accountBalance EXCLUDES unrealized P&L by construction', () => {
    // The helper only takes the realized figure; there is no signature that could add an
    // unrealized number, which makes "unrealized cannot move R" structural rather than a rule.
    expect(accountBalance(1_000, 250)).toBe(1_250);
    expect(currentRUsd(1_000, 250)).toBe(12.5);
  });
});

describe('§2 — effectiveSizingAtr caps at $0.50 and never fabricates', () => {
  it('caps above $0.50 and leaves values at or below it untouched', () => {
    expect(effectiveSizingAtr(0.2)).toBe(0.2);
    expect(effectiveSizingAtr(0.5)).toBe(0.5);
    expect(effectiveSizingAtr(0.549)).toBe(0.5);
    expect(effectiveSizingAtr(0.8)).toBe(0.5);
  });

  it('returns invalid ATR unchanged so sizeEntry refuses it rather than guessing', () => {
    expect(effectiveSizingAtr(0)).toBe(0);
    expect(Number.isNaN(effectiveSizingAtr(Number.NaN))).toBe(true);
    expect(effectiveSizingAtr(-1)).toBe(-1);
  });
});

describe('J — R is the configured base risk and is never multiplied by entry count', () => {
  it('J1: 1R is the configured figure', () => {
    expect(dollarsForR(1, 10)).toBe(10);
    expect(dollarsForR(4, 10)).toBe(40);
    expect(dollarsForR(10, 10)).toBe(100);
  });

  it('J2: +$40 open P&L is 4.0R and +$100 is 10.0R on a $10 base risk', () => {
    expect(rMultiple(40, 10)).toBe(4);
    expect(rMultiple(100, 10)).toBe(10);
  });

  it('J3: three $10-risk entries do NOT make 1R = $30', () => {
    // Three full 1R entries of 40 shares each. Ticker open P&L of $40 is still 4R, and
    // $100 is still 10R — the number of lots is not an input to the R conversion.
    const lots = [
      { direction: 'LONG' as const, quantity: 40, fillPrice: 100 },
      { direction: 'LONG' as const, quantity: 40, fillPrice: 100 },
      { direction: 'LONG' as const, quantity: 40, fillPrice: 100 },
    ];
    expect(openPnL(lots, 100 + 1 / 3)).toBeCloseTo(40, 6);
    expect(rMultiple(openPnL(lots, 100 + 1 / 3), 10)).toBeCloseTo(4, 6);
  });

  it('J4: R scales with the configured risk, and only with that', () => {
    expect(dollarsForR(4, 25)).toBe(100);
    expect(dollarsForR(4, 25)).not.toBe(dollarsForR(4, 10));
    // 4R on $25 risk is $100 — the same DOLLARS as 10R on $10 risk, which is the clearest
    // possible demonstration that the multiplier is on R and the anchor is the setting.
    expect(dollarsForR(10, 10)).toBe(dollarsForR(4, 25));
  });

  it('J5: a zero or negative base risk yields 0 rather than Infinity or NaN', () => {
    expect(rMultiple(100, 0)).toBe(0);
    expect(rMultiple(100, -10)).toBe(0);
    expect(rMultiple(Number.NaN, 10)).toBe(0);
  });

  it('J6: an open P&L of exactly 4R is 4.0, with no floating-point overshoot', () => {
    // 40 sh at +$1.00 = $40.00 exactly.
    const lots = [{ direction: 'LONG' as const, quantity: 40, fillPrice: 100 }];
    expect(openPnL(lots, 101)).toBe(40);
    expect(rMultiple(openPnL(lots, 101), 10)).toBe(4);
  });
});

describe('T — integer allocation never loses or duplicates a share', () => {
  it('T1: splits sum to EXACTLY the total for every total from 1 to 200', () => {
    for (let total = 1; total <= 200; total += 1) {
      const parts = allocateShares(total, VWAP_STOP_WEIGHTS);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      for (const part of parts) {
        expect(Number.isInteger(part)).toBe(true);
        expect(part).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('T2: the §17 split is 37.5 / 37.5 / 25 on a multiple of 8', () => {
    expect(allocateShares(400, VWAP_STOP_WEIGHTS)).toEqual([150, 150, 100]);
  });

  it('T3: an odd total still sums exactly, with the remainder going to the largest share', () => {
    const parts = allocateShares(101, VWAP_STOP_WEIGHTS);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(101);
    // 37.875 / 37.875 / 25.25 -> floors 37,37,25 = 99, remainder 2 to the largest fractions.
    expect(parts).toEqual([38, 38, 25]);
  });

  it('T4: a total of 1 gives every share to exactly one leg, never two', () => {
    const parts = allocateShares(1, VWAP_STOP_WEIGHTS);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(parts.filter((p) => p > 0)).toHaveLength(1);
  });

  it('T5: the Hammer 50/50 split covers the whole position on an odd quantity', () => {
    const parts = allocateShares(101, HAMMER_STOP_WEIGHTS);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(101);
    expect(parts).toEqual([51, 50]);
  });

  it('T6: the split is deterministic — identical inputs give identical output', () => {
    const first = allocateShares(997, [0.375, 0.375, 0.25]);
    for (let i = 0; i < 20; i += 1) {
      expect(allocateShares(997, [0.375, 0.375, 0.25])).toEqual(first);
    }
  });

  it('T7: ties break by LOWER INDEX, so two runs cannot disagree', () => {
    // Two equal weights must split identically every time, not arbitrarily.
    expect(allocateShares(10, [0.5, 0.5])).toEqual([5, 5]);
    expect(allocateShares(3, [0.5, 0.5])).toEqual([2, 1]);
  });

  it('T8: non-positive totals return all zeros rather than negative shares', () => {
    expect(allocateShares(0, VWAP_STOP_WEIGHTS)).toEqual([0, 0, 0]);
    expect(allocateShares(-10, VWAP_STOP_WEIGHTS)).toEqual([0, 0, 0]);
  });

  it('T9: invalid weights are treated as zero, never as NaN', () => {
    const parts = allocateShares(100, [Number.NaN, 1, -5]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
    expect(parts[0]).toBe(0);
    expect(parts[1]).toBe(100);
  });

  it('T10: an empty weight list is handled without throwing', () => {
    expect(allocateShares(100, [])).toEqual([]);
  });

  it('T11: an all-zero weight list returns zeros instead of dividing by zero', () => {
    expect(allocateShares(100, [0, 0, 0])).toEqual([0, 0, 0]);
  });
});

describe('tick size — §9 requires the correct increment for the instrument', () => {
  it('uses $0.01 at and above $1', () => {
    expect(tickSizeFor(1)).toBe(0.01);
    expect(tickSizeFor(100)).toBe(0.01);
    expect(tickSizeFor(4321.5)).toBe(0.01);
  });

  it('uses $0.0001 below $1', () => {
    expect(tickSizeFor(0.5)).toBe(0.0001);
    expect(tickSizeFor(0.01)).toBe(0.0001);
  });

  it('rounds to a tick without binary-float drift', () => {
    expect(roundToTick(100.005)).toBeCloseTo(100.01, 10);
    expect(roundToTick(0.10005)).toBeCloseTo(0.1001, 10);
  });

  it('addTicks moves exactly N increments in the given direction', () => {
    expect(addTicks(100, 2, 'SHORT')).toBeCloseTo(100.02, 10);
    expect(addTicks(100, 2, 'LONG')).toBeCloseTo(99.98, 10);
    expect(addTicks(0.5, 2, 'SHORT')).toBeCloseTo(0.5002, 10);
  });

  it('a stop is rounded AWAY from the position, never inside it', () => {
    // A long stop must be at or BELOW the invalidation price; a short stop at or ABOVE.
    const longStop = roundStopToTick(100.001, 'LONG');
    expect(longStop).toBeLessThanOrEqual(100.001);
    const shortStop = roundStopToTick(99.999, 'SHORT');
    expect(shortStop).toBeGreaterThanOrEqual(99.999);
  });
});

describe('average entry — the combined position view (§12)', () => {
  it('weights each lot by its open quantity', () => {
    expect(averageEntry([{ quantity: 40, fillPrice: 100 }, { quantity: 40, fillPrice: 101 }])).toBeCloseTo(
      100.5,
      10
    );
  });

  it('ignores closed lots rather than dragging the average down', () => {
    // 40 sh still open at 101 plus a fully-closed 40 sh at 95.
    const lots = [
      { quantity: 0, fillPrice: 95 },
      { quantity: 40, fillPrice: 101 },
    ];
    expect(averageEntry(lots)).toBeCloseTo(101, 10);
  });

  it('returns 0 for an empty position rather than NaN', () => {
    expect(averageEntry([])).toBe(0);
    expect(averageEntry([{ quantity: 0, fillPrice: 100 }])).toBe(0);
  });
});