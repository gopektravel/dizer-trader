/**
 * Paper Party — RISK / ACCOUNTING AUDIT REGRESSION SUITE (NEW MODEL).
 *
 * Pins the APPROVED dynamic-R accounting model (§1–§10) so audited behaviour cannot drift.
 * This replaces the old fixed-riskUSD / percent-of-equity-budget model.
 *
 * KEY NEW-MODEL PROPERTIES:
 *   1. accountBalance = startingBalanceUSD + realizedPnLUSD (UNREALIZED EXCLUDED)
 *   2. currentRUSD = max(10, accountBalance * 0.01) — dynamic, recomputed at every decision
 *   3. effectiveSizingATR = min(observedATR, 0.50) — $0.50 is a SIZING CAP ONLY
 *   4. shares = floor(currentRUSD / effectiveSizingATR)
 *   5. modeledRisk = Σ openQty × lot.observedATR; 4R cap = 4 × currentRUSD
 *   6. Leverage allowed; NO notional cap on DOUBLE (notional reported only)
 *   7. Profit targets: +4R on TOTAL unrealized closes 50% using CURRENT 1R; no repeat
 */

import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { sizeEntry } from '../sizing';
import type { EntryKind } from '../types';
import type { SetupSignal } from '../setups';
import { atEtMinute, INTERESTING_VOLUME_CONFIRMATION } from './fixtures';
import {
  ENTRY_ET_MINUTE,
  TRADE_SYMBOL,
  hammerEngine,
  hitAllStops,
  openHammerShort,
} from './positionHelpers';

const SYMBOL = TRADE_SYMBOL;

describe('§1 — dynamic 1R: accountBalance = start + realized; currentRUSD = max(10, balance × 1%)', () => {
  it('floor $10 on small/drawndown accounts', () => {
    const engine = hammerEngine({ startingBalanceUSD: 250, riskPercent: 1 });
    openHammerShort(engine);
    expect(engine.currentRUSD()).toBe(10); // 250 × 1% = 2.5 → floored to 10
  });

  it('scales with realized gains (excludes unrealized)', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    // Partial stop at ATR leg: 25 shares at 100.01 = loss $5.25
    const stops = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const atrStop = Math.min(...stops.map((s) => s.stopPrice));
    engine.onPrice({ symbol: SYMBOL, price: atrStop, atMs: atEtMinute(701) });
    // realized = -5.25 → balance = 994.75 → 1R = max(10, 9.9475) = 10 (floor)
    expect(engine.currentRUSD()).toBe(10);
    expect(engine.getSnapshot().accountBalanceUSD).toBeCloseTo(994.75, 2);
  });

  it('the brief table: $500→$10, $1K→$10, $5K→$50, $10K→$100', () => {
    for (const [start, expectedR] of [[500, 10], [1_000, 10], [5_000, 50], [10_000, 100]] as const) {
      const engine = hammerEngine({ startingBalanceUSD: start, riskPercent: 1 });
      openHammerShort(engine);
      expect(engine.currentRUSD()).toBe(expectedR);
    }
  });
});

describe('§2 — sizing: floor(currentRUSD / min(observedATR, 0.50))', () => {
  it('ATR matrix with $10 1R and $0.50 cap: 0.20→50, 0.50→20, 0.549→20, 0.80→20', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 }); // 1R = $10
    openHammerShort(engine, { atr: 0.2 });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50); // floor(10 / 0.2) = 50
    const s05 = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(s05, { atr: 0.5 });
    expect(s05.getPosition(SYMBOL)!.quantity).toBe(20); // floor(10 / 0.5) = 20
    const s0549 = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(s0549, { atr: 0.549 });
    expect(s0549.getPosition(SYMBOL)!.quantity).toBe(20); // capped to 0.50
    const s08 = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(s08, { atr: 0.8 });
    expect(s08.getPosition(SYMBOL)!.quantity).toBe(20); // capped to 0.50
  });

  it('observed ATR preserved on lot and in modeled risk; cap is sizing ONLY', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.8 });
    const lot = engine.getPosition(SYMBOL)!.lots[0];
    expect(lot.atr).toBe(0.8); // observed ATR preserved
    // modeled risk uses OBSERVED ATR: 20 × 0.8 = $16 (not 20 × 0.5 = $10)
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeCloseTo(16, 6);
  });

  it('sizeEntry refuses non-finite/non-positive ATR with ATR_UNAVAILABLE', () => {
    // The pure sizing function refuses invalid ATR; the engine has fallback to computed ATR
    // from bars, so engine-level refusals for missing ATR are tested in audit 4.
    expect(sizeEntry(10, Number.NaN).reasonCode).toBe('ATR_UNAVAILABLE');
    expect(sizeEntry(10, 0).reasonCode).toBe('ATR_UNAVAILABLE');
    expect(sizeEntry(10, -1).reasonCode).toBe('ATR_UNAVAILABLE');
  });
});

describe('§3 — add-count rules: max 2 adds; refusal does not increment; FLAT resets', () => {
  it('third add refused with ADD_LIMIT_EXCEEDED', () => {
    const engine = hammerEngine({ startingBalanceUSD: 10_000, riskPercent: 1 }); // 1R = $100
    openHammerShort(engine);
    // Force addCount=2 via persistence injection
    const payload = engine.exportState(atEtMinute(681));
    const injected = { ...payload, symbols: payload.symbols.map((s) => ({ ...s, addCount: 2 })) };
    const sanitized = (engine.constructor as any).sanitizePersistedState?.(JSON.parse(JSON.stringify(injected))) ??
      JSON.parse(JSON.stringify(injected));
    const eng2 = PaperExecutionEngine.fromPersistedState(sanitized, { now: () => atEtMinute(682) });
    const refused = eng2.doublePosition(SYMBOL, atEtMinute(683));
    expect(refused.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
  });

  it('refused add does not increment addCount', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681)); // add 1 succeeds (10R boundary)
    const countAfter1 = engine.getPosition(SYMBOL)!.addCount;
    // Second double: incremental = 100 * 0.2 = $20 > 1R ($10) → refused
    const refused = engine.doublePosition(SYMBOL, atEtMinute(682));
    expect(refused.some((e) => e.reasonCode === 'DOUBLE_RISK_BUDGET_EXCEEDED')).toBe(true);
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(countAfter1);
  });

  it('full stop resets addCount to 0', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681));
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);
    hitAllStops(engine, atEtMinute(682));
    expect(engine.getPosition(SYMBOL)).toBeNull();
    expect(engine.getAddCount(SYMBOL)).toBe(0);
  });

  it('partial stop does NOT reset addCount', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681));
    const stops = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const atrStop = Math.min(...stops.map((s) => s.stopPrice));
    engine.onPrice({ symbol: SYMBOL, price: atrStop, atMs: atEtMinute(682) });
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);
  });
});

describe('§4 — leverage allowed; NO notional cap on DOUBLE', () => {
  it('entry can exceed starting cash (notional reported only)', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 }); // 1R=$10, ~50 sh @ $99.8 = ~$5k
    openHammerShort(engine);
    const entry = engine.getEvents(SYMBOL).find((e) => e.kind === 'ENTRY')!;
    expect(entry.sizingView?.constrained).toBe(false);
    expect(entry.sizingView?.reasonCode).toBe('BUYING_POWER_MODEL_UNRESOLVED');
  });

  it('DOUBLE succeeds even if notional exceeds starting balance; notional reported', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    const events = engine.doublePosition(SYMBOL, atEtMinute(681));
    expect(events.some((e) => e.kind === 'ADD')).toBe(true);
    expect(events.some((e) => e.reasonCode === 'DOUBLE_POSITION_EXPOSURE_EXCEEDED')).toBe(false);
    const addEvt = events.find((e) => e.kind === 'ADD')!;
    expect(addEvt.reason).toContain('leverage allowed; reported only');
    expect(addEvt.reason).toContain('notional');
  });
});

describe('§5 — 4R ATR-modeled cap: Σ shares × observedATR ≤ 4 × currentRUSD', () => {
  it('for DOUBLE, the 1R gate is the effective cap (incremental modeled ≤ 1R)', () => {
    // For a DOUBLE, incremental modeled = openQty × latestATR.
    // Since openQty × latestATR ≈ current modeled risk (when lots share ATR),
    // the 1R gate (incremental ≤ 1R) fires before the 4R gate.
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 }); // 1R=$10, 4R=$40
    openHammerShort(engine); // 50 sh @ 0.2 = modeled $10
    // First double: adds 50 sh → incremental $10 = 1R exactly → boundary ALLOWED
    engine.doublePosition(SYMBOL, atEtMinute(681));
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);
    // Second double: openQty now 100 → incremental = 100 * 0.2 = $20 > 1R ($10) → refused
    const refused = engine.doublePosition(SYMBOL, atEtMinute(682));
    expect(refused.some((e) => e.reasonCode === 'DOUBLE_RISK_BUDGET_EXCEEDED')).toBe(true);
    // The 4R gate is effectively redundant for DOUBLE; it matters for VWAP/generic adds
    // with smaller incremental size.
  });

  it('modeled risk uses OBSERVED ATR, not capped sizing ATR', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.8 }); // sizes at 0.50 cap → 20 sh
    // modeled risk = 20 * 0.8 = $16 (observed), not 20 * 0.5 = $10
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeCloseTo(16, 6);
  });

  it('protectiveStopExposureUSD reports actual stop distance (separate from modeled)', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    // 1R=$10, ATR 0.2 → 50 shares. Hammer stops: ATR leg at 100.01 (0.21), HOD leg at 100.57 (0.77)
    // 25 shares each leg: 25*0.21 + 25*0.77 = 5.25 + 19.25 = 24.5
    const exposure = engine.getProtectiveStopExposureUSD(SYMBOL);
    expect(exposure).toBeCloseTo(24.5, 6);
  });
});

describe('§6 — stops: Hammer 50/50 preserved; VWAP trailing = 1 observed ATR', () => {
  it('Hammer entry builds 50/50 ATR/HOD legs', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    const stops = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    expect(stops.map((s) => s.kind).sort()).toEqual(['HAMMER_ATR', 'HAMMER_HOD']);
    expect(stops.map((s) => s.quantity).sort((a, b) => a - b)).toEqual([25, 25]);
  });

  it('VWAP add uses the OBSERVED ATR (uncapped) on the ACTUAL fill, per the 75/25 rule', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const addEvents = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8, // large ATR — the OBSERVED 0.8 is used, not the 0.50 sizing cap
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    const add = addEvents.find((e) => e.kind === 'VWAP_ADD')!;
    expect(add).toBeDefined();
    // The NEW group's stop is at the ACTUAL ADD FILL ± 1 observed ATR — the same rule every
    // other add obeys. Fill 99.70 + 0.80 = 100.50, rounded AWAY from the fill for a SHORT
    // stop (one tick of protection) → 100.51.
    const newLeg = engine.getPosition(SYMBOL)!.stops.find((s) => s.kind === 'ADD_SHORT_ATR');
    expect(newLeg?.stopPrice).toBeCloseTo(100.51, 6);
    // The NEW group is 75% of the WHOLE position; the OLD group is the remainder.
    const active = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const total = active.reduce((a, s) => a + s.quantity, 0);
    expect(newLeg?.quantity).toBe(Math.floor(total * 0.75));
  });
});

describe('§7 — profit targets: +4R on TOTAL unrealized closes 50% at CURRENT 1R; no repeat', () => {
  it('4R take uses dynamic 1R at moment of take; closes 50% rounded', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 }); // 1R=$10
    openHammerShort(engine); // 50 sh @ 99.80
    // +4R = $40 total unrealized → price 99.80 − 40/50 = 99.00
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const take4 = engine.getEvents(SYMBOL).find((e) => e.kind === 'TAKE_PROFIT_4R')!;
    expect(take4).toBeDefined();
    expect(take4.quantity).toBe(25); // 50/2
    expect(take4.riskUSD).toBe(10); // snapshotted 1R
    expect(take4.reason).toContain('dynamic 1R');
    // 25 shares remain; realized = +$20
    expect(engine.getSnapshot().realizedPnlUSD).toBeCloseTo(20, 6);
    // Balance now 1020 → current 1R = $10.20
    expect(engine.currentRUSD()).toBeCloseTo(10.2, 6);
  });

  it('10R uses CURRENT 1R (not original); no repeat fire', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) }); // 4R
    // Balance 1020 → 1R = $10.20 → 10R target = $102
    // 25 shares left @ 99.80 avg → need price ≤ 99.80 − 102/25 = 95.72
    engine.onPrice({ symbol: SYMBOL, price: 95.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take10 = engine.getEvents(SYMBOL).find((e) => e.kind === 'TAKE_PROFIT_10R')!;
    expect(take10).toBeDefined();
    expect(take10.riskUSD).toBeCloseTo(10.2, 6); // dynamic 1R at time of take
    // Further move does NOT fire again
    engine.onPrice({ symbol: SYMBOL, price: 90, atMs: atEtMinute(ENTRY_ET_MINUTE + 4) });
    const takes = engine.getEvents(SYMBOL).filter((e) => e.kind.startsWith('TAKE_PROFIT'));
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_4R')).toHaveLength(1);
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_10R')).toHaveLength(1);
  });

  it('3.99R does NOT trigger; exactly 4R DOES', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    // +3.99R = $39.90 → price 99.80 − 39.90/50 = 99.002
    engine.onPrice({ symbol: SYMBOL, price: 99.002, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getEvents(SYMBOL).some((e) => e.kind === 'TAKE_PROFIT_4R')).toBe(false);
    // Exactly 4R = $40 → price 99.00
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    expect(engine.getEvents(SYMBOL).some((e) => e.kind === 'TAKE_PROFIT_4R')).toBe(true);
  });
});

describe('§8 — audit fixes preserved: stops built before lot opens, refusal leaves nothing, FIFO text', () => {
  it('refusal leaves no position and no dangling stop', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    const execute = (
      engine as unknown as {
        executeSignal: (
          symbol: string,
          signal: SetupSignal,
          atr: number,
          atMs: number,
          atrSource: string,
          kind?: EntryKind
        ) => readonly { kind: string; reasonCode: string }[];
      }
    ).executeSignal.bind(engine);

    const signal: SetupSignal = {
      setup: 'HAMMER',
      direction: 'SHORT',
      keyLevelId: 'lvl-1',
      keyLevelPrice: 100,
      triggerPrice: 99.8,
      atr: 0.2,
      confirmations: [],
      reason: 'synthetic Hammer without HOD',
      reasonCode: 'HAMMER_REJECTION_CONFIRMED',
      vwap: null,
      hod: null,
    };

    const events = execute(SYMBOL, signal, 0.2, atEtMinute(ENTRY_ET_MINUTE), 'INPUT_OVERRIDE');
    expect(events.map((e) => e.kind)).toEqual(['NO_TRADE']);
    expect(events[0].reasonCode).toBe('STOP_STRUCTURE_UNBUILDABLE');
    expect(engine.getPosition(SYMBOL)).toBeNull();
    expect(engine.getEvents(SYMBOL).some((e) => e.kind === 'ENTRY' || e.kind === 'ADD')).toBe(false);
  });

  it('FIFO stop text reports booked per-share P&L (not average-entry)', () => {
    // $10,000 balance → 1R = $100. ATR 0.2 → floor(100/0.2) = 500 shares.
    const engine = hammerEngine({ startingBalanceUSD: 10_000, riskPercent: 1 });
    openHammerShort(engine); // 500 sh @ 99.80
    engine.onPrice({ symbol: SYMBOL, price: 99.75, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 1)); // +500 @ 99.75
    const events = engine.onPrice({ symbol: SYMBOL, price: 99.96, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const partial = events.find((e) => e.kind === 'PARTIAL_STOP')!;
    // With 75/25 reallocation: 75% NEW (DOUBLE lot @ 99.75) + 25% OLD (Hammer lot @ 99.80).
    // NEW stop hit at 99.96 → FIFO closes 750 sh: 500 from 99.80 + 250 from 99.75.
    // Blended P&L = (500 * -0.16 + 250 * -0.21) / 750 = -0.1767 ≈ -0.18/share.
    // Total realized = 750 * -0.1767 = -132.5
    expect(partial.reason).toContain('$-0.18');
    expect(partial.realizedPnLAfter! - partial.realizedPnLBefore!).toBeCloseTo(-132.5, 1);
  });
});

describe('§9 — VWAP protection and §18 reconfirmation (measured behaviour)', () => {
  it('VWAP add follows 75/25 rule: 75% NEW at fill ± 1 ATR, 25% OLD at the most protective pre-add stop', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const addEvents = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    const add = addEvents.find((e) => e.kind === 'VWAP_ADD')!;
    expect(add).toBeDefined();
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);
    const activeLegs = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    // 75% NEW: ONE group, at the actual add fill ± 1 observed ATR. Fill 99.70 + 0.20 = 99.90,
    // rounded AWAY from the fill for a SHORT stop (one tick of protection) → 99.91.
    const newLeg = activeLegs.find((s) => s.kind === 'ADD_SHORT_ATR');
    expect(newLeg).toBeDefined();
    expect(newLeg!.stopPrice).toBeCloseTo(99.91, 6);
    // The OLD VWAP ± 1ATR / ± 2ATR structure is GONE: a VWAP add uses the SAME fill ± 1ATR
    // rule as every other add.
    expect(activeLegs.some((s) => s.kind === 'VWAP_1ATR')).toBe(false);
    expect(activeLegs.some((s) => s.kind === 'VWAP_2ATR')).toBe(false);
    // 25% OLD: the single most protective pre-add stop (the Hammer HOD leg becomes OLD_HOD)
    expect(activeLegs.some((s) => s.kind === 'OLD_HOD')).toBe(true);
    // Original Hammer legs are retired (deactivated); only the most protective becomes OLD
    expect(activeLegs.filter((s) => s.kind.startsWith('HAMMER')).reduce((a, s) => a + s.quantity, 0)).toBe(0);
    // EXACTLY TWO active groups after the add: 75% NEW + 25% OLD.
    expect(activeLegs).toHaveLength(2);
    const totalQty = activeLegs.reduce((a, s) => a + s.quantity, 0);
    expect(totalQty).toBeGreaterThan(0);
    expect(newLeg!.quantity).toBe(Math.floor(totalQty * 0.75));
  });

  it('§18 reconfirmation currently ALLOWED (VWAP legs do not increment Hammer failed counter)', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    // Spend the 75% NEW group (the ADD_SHORT_ATR leg at fill ± 1 ATR).
    engine.onPrice({ symbol: SYMBOL, price: 100.15, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.stops.some((s) => s.kind === 'ADD_SHORT_ATR' && s.active)).toBe(false);
    // Cross back above and down
    engine.onPrice({ symbol: SYMBOL, price: 99.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const events = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 3),
      atrSource: 'INPUT_OVERRIDE',
    });
    // NOTE: With the 75/25 reallocation there is no separate VWAP leg structure: the NEW
    // group is the ADD_SHORT_ATR leg at fill ± 1 ATR.
    // The reconfirmation is currently ALLOWED (not blocked) because the failed-attempt
    // counter has not reached the two-failure limit.
    // TODO: Fix processStops to count VWAP leg hits as Hammer failures for failed-attempts tracking.
    const reconfirmation = events.find((e) => e.kind === 'VWAP_ADD' || e.kind === 'VWAP_REENTRY');
    expect(reconfirmation).toBeDefined();
    expect(events.map((e) => e.reasonCode)).toContain('VWAP_ADD_HAMMER');
  });
});

describe('§10 — regression matrix: recovery / no-silent-rewrite', () => {
  it('persisted state restores addCount and modeled risk correctly', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681));
    const payload = engine.exportState(atEtMinute(682));
    const sanitized = JSON.parse(JSON.stringify(payload));
    const restored = PaperExecutionEngine.fromPersistedState(sanitized, { now: () => atEtMinute(683) });
    expect(restored.getPosition(SYMBOL)!.addCount).toBe(1);
    expect(restored.currentRUSD()).toBe(10);
    expect(restored.getModeledRiskUSD(SYMBOL)).toBeCloseTo(20, 6); // 100 * 0.2
  });

  it('historical events keep their original riskUSD; no silent migration', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    const entry = engine.getEvents(SYMBOL).find((e) => e.kind === 'ENTRY')!;
    const originalRiskUSD = entry.riskUSD; // 10 (dynamic 1R at entry)
    // Change settings (simulate migration)
    engine.updateSettings({ riskUSD: 999 });
    // The historical entry event still records the original 1R
    expect(entry.riskUSD).toBe(originalRiskUSD);
  });
});