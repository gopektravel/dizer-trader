/**
 * Beta 0.1.15 — APPROVED RULE: +4R/ADD ordering.
 *
 * Every successful ADD resets profit milestones and establishes 75% NEW / 25% OLD stop
 * allocation, even if +4R was reached previously. The next successful +4R execution
 * transitions to 50/50. Both event orders are pinned here:
 *   Order A: ENTRY → ADD → 4R → 50/50 (flags set).
 *   Order B: ENTRY → 4R → ADD (flags reset + 75/25) → 4R again (50/50).
 */
import { describe, expect, it } from 'vitest';
import {
  atEtMinute,
  armedLevel,
  baselineBars,
  evaluationInput,
  confirmation,
  BEARISH_CONFIRMATION,
  INTERESTING_VOLUME_CONFIRMATION,
} from './fixtures';
import {
  ENTRY_ET_MINUTE,
  TRADE_SYMBOL,
  hammerEngine,
  openHammerShort,
} from './positionHelpers';

const SYMBOL = TRADE_SYMBOL;
const ATR = 0.2;

function bearishAt(price: number) {
  return confirmation('vwap_break', {
    side: 'BELOW',
    vwap: Number((price + 0.1).toFixed(4)),
    price,
    requiredTicks: 0,
  });
}

function floorLevel(id: string, price: number) {
  return armedLevel({ id, price, direction: 'SHORT', setupPermission: ['FLOOR_BREAK'] });
}

describe('approved rule — order A: ADD then 4R transitions to 50/50', () => {
  it('VWAP ADD → +4R take closes 50% and rebalances the remainder 50/50', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const add = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: ATR,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(add.some((e) => e.kind === 'VWAP_ADD')).toBe(true);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(100);

    // 100 sh × (99.75 avg − price) ≥ $40 → price ≤ 99.35. Neither stop triggers.
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const take = engine.getEvents(SYMBOL).find((e) => e.kind === 'TAKE_PROFIT_4R')!;
    expect(take).toBeDefined();
    expect(take.quantity).toBe(50);
    expect(take.reason).toContain('50/50');
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);
    const active = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const total = active.reduce((a, s) => a + s.quantity, 0);
    expect(total).toBe(50);
    expect(active.find((s) => s.kind === 'ADD_SHORT_ATR')!.quantity).toBe(25);
  });
});

describe('approved rule — order B: 4R, then ADD re-arms milestones and 75/25', () => {
  it('manual DOUBLE after +4R resets flags, reallocates 75/25, and the next +4R rebalances to 50/50', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);

    // First +4R on the bare 50 sh: 50 × (99.80 − 99.00) = $40.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    expect(engine.getEvents(SYMBOL).filter((e) => e.kind === 'TAKE_PROFIT_4R')).toHaveLength(1);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25);

    // Manual ADD after the take: milestones reset, whole position 75/25.
    const doubled = engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 2));
    expect(doubled.some((e) => e.kind === 'ADD')).toBe(true);
    expect(doubled.some((e) => e.reason.includes('re-armed'))).toBe(true);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(false);
    expect(engine.getPosition(SYMBOL)!.tenRTaken).toBe(false);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(75);
    const afterAdd = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const newLeg = afterAdd.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    expect(newLeg.quantity).toBe(Math.floor(75 * 0.75));

    // Next +4R: balance $1020 → 1R $10.20 → threshold $40.80.
    // Avg entry (25×99.80 + 50×99.00)/75 = 99.2667; price 98.70 → $42.50 ≥ $40.80.
    engine.onPrice({ symbol: SYMBOL, price: 98.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const takes = engine.getEvents(SYMBOL).filter((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(takes).toHaveLength(2);
    expect(takes[1].reason).toContain('50/50');
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(75 - 38);
    const afterTake = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const total = afterTake.reduce((a, s) => a + s.quantity, 0);
    expect(total).toBe(37);
    const newAfter = afterTake.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldAfter = afterTake.find((s) => s.id !== newAfter.id)!;
    expect(newAfter.quantity).toBe(18);
    expect(oldAfter.quantity).toBe(19);
  });

  it('signal-driven ADD after +4R resets flags and reallocates 75/25', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    const entry = engine.evaluate(
      evaluationInput({
        price: 99.8,
        bars: baselineBars(570, 15),
        levels: [floorLevel('f1', 100)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(585),
      })
    );
    expect(entry.events.some((e) => e.kind === 'ENTRY')).toBe(true);

    // 50 × (99.80 − 99.00) = $40 = 4R.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(586) });
    expect(engine.getEvents(SYMBOL).some((e) => e.kind === 'TAKE_PROFIT_4R')).toBe(true);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);

    // Confirmed break below $99.50: signal-driven ADD on the same open SHORT.
    const add = engine.evaluate(
      evaluationInput({
        price: 99.3,
        bars: baselineBars(570, 15),
        levels: [floorLevel('f2', 99.5)],
        atr: ATR,
        confirmations: [bearishAt(99.3)],
        atMs: atEtMinute(587),
      })
    );
    expect(add.events.some((e) => e.kind === 'ADD')).toBe(true);
    expect(add.events.some((e) => e.reason.includes('re-armed'))).toBe(true);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(false);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(75);
    const active = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    expect(active.find((s) => s.kind === 'ADD_SHORT_ATR')!.quantity).toBe(Math.floor(75 * 0.75));
  });
});
