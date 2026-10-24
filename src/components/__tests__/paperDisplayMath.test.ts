/**
 * Paper Party — per-lot display arithmetic.
 *
 * The panel previously rendered `(lot.fillPrice - lot.fillPrice + 0) / lot.riskUSD`, i.e.
 * always 0.00R. These tests pin the corrected formula: real unrealised P&L, divided by the
 * TRADE's R denominator (`settings.riskUSD`), not the lot's per-entry budget.
 */

import { describe, expect, it } from 'vitest';
import { lotOpenPnL, lotOpenR } from '../panels/paperDisplayMath';

const shortLot = { direction: 'SHORT' as const, fillPrice: 99.8, openQuantity: 50 };
const longLot = { direction: 'LONG' as const, fillPrice: 100, openQuantity: 25 };

describe('paper panel per-lot math', () => {
  it('a SHORT lot gains when price falls', () => {
    expect(lotOpenPnL(shortLot, 99.0)).toBeCloseTo(40, 6);
    expect(lotOpenPnL(shortLot, 100.6)).toBeCloseTo(-40, 6);
  });

  it('a LONG lot gains when price rises', () => {
    expect(lotOpenPnL(longLot, 101)).toBeCloseTo(25, 6);
    expect(lotOpenPnL(longLot, 99)).toBeCloseTo(-25, 6);
  });

  it('R uses the trade risk denominator, so the same lot shows different R at different R', () => {
    expect(lotOpenR(shortLot, 99.0, 40)).toBeCloseTo(1, 6);
    expect(lotOpenR(shortLot, 99.0, 20)).toBeCloseTo(2, 6);
    // A zero/negative denominator yields 0 rather than Infinity, so the panel shows '—'.
    expect(lotOpenR(shortLot, 99.0, 0)).toBe(0);
  });

  it('a non-finite price never produces NaN on screen', () => {
    expect(lotOpenPnL(shortLot, Number.NaN)).toBe(0);
  });
});
