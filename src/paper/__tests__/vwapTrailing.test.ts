/**
 * Paper Party — EXIT RULES + VWAP TRAILING regression suite.
 *
 * Pins the OWNER-CLARIFIED behaviour that a refactor can silently break:
 *
 *   1. 4R IS A PROFIT TARGET, NOT A RISK LIMIT. There is NO 4R-based rejection gate
 *      anywhere in the engine: no ADD_MODELED_4R_EXCEEDED, no ADD_ACTUAL_4R_EXCEEDED.
 *   2. +4R closes 50% of the currently open shares.
 *   3. +10R closes 50% of the shares remaining at that moment.
 *   4. The final runner stays open until a protective stop fills or EOD flattens it.
 *   5. VWAP TRAILING is directional and monotonic: a stop can only tighten, never loosen.
 *   6. The 75/25 NEW/OLD share allocation survives a trail (prices move, quantities do not).
 *   7. Stops execute correctly after a partial exit, with FIFO realized P&L.
 *   8. Everything above survives persistence and recovery.
 */

import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { sanitizePersistedState } from '../persistence';
import type { SetupSignal } from '../setups';
import type { Direction, EntryKind, SetupId } from '../types';
import { atEtMinute } from './fixtures';
import { ENTRY_ET_MINUTE, TRADE_SYMBOL, hammerEngine, openHammerShort } from './positionHelpers';

const SYMBOL = TRADE_SYMBOL;
const ENTRY_MS = atEtMinute(ENTRY_ET_MINUTE);

/**
 * Opens ONE position through the engine's own execution path, without going through setup
 * detection. That is deliberate: these tests are about STOP and EXIT behaviour, and the
 * setups that produce a LONG (VOLCANO) have their own window rules that would make every
 * assertion here a test of the window instead.
 */
function openPosition(
  engine: PaperExecutionEngine,
  options: {
    direction: Direction;
    setup?: SetupId;
    atr: number;
    fillPrice: number;
    hod?: number | null;
    atMs?: number;
  }
): void {
  const setup = options.setup ?? (options.direction === 'SHORT' ? 'HAMMER' : 'VOLCANO');
  const signal: SetupSignal = {
    setup,
    direction: options.direction,
    keyLevelId: 'lvl-1',
    keyLevelPrice: options.fillPrice,
    triggerPrice: options.fillPrice,
    atr: options.atr,
    confirmations: [],
    reason: 'synthetic entry for the exit/trailing rules',
    reasonCode: 'TEST_ENTRY',
    vwap: null,
    hod: options.hod ?? (setup === 'HAMMER' ? options.fillPrice + 0.77 : null),
  };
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
  const events = execute(SYMBOL, signal, options.atr, options.atMs ?? ENTRY_MS, 'INPUT_OVERRIDE');
  expect(events.some((e) => e.kind === 'NO_TRADE')).toBe(false);
}

/** The engine's own event journal for the symbol under test. */
function eventsOf(engine: PaperExecutionEngine) {
  return engine.getEvents(SYMBOL);
}

/** The active stop legs of the position under test. */
function activeStops(engine: PaperExecutionEngine) {
  return (engine.getPosition(SYMBOL)?.stops ?? []).filter((s) => s.active && s.quantity > 0);
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// 1. NO 4R-BASED RISK REJECTION
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§A — 4R is a PROFIT TARGET, not a risk limit: no 4R rejection gate exists', () => {
  it('an add whose MODELED risk exceeds 4R is still accepted', () => {
    // 1R = $10 ($1,000 balance, 1%). ATR 0.8 sizes at the $0.50 CAP -> 20 shares, but the
    // MODELED risk uses the OBSERVED 0.8 -> $16 per lot.
    //
    //   entry 20 sh -> modeled $16
    //   vwap add 20 sh -> modeled $32
    //   vwap add 20 sh -> modeled $48  > 4R ($40)
    //
    // The old gate refused that third action with ADD_MODELED_4R_EXCEEDED. It must now be
    // ACCEPTED: 4R is a profit target, and an add is not refused for exceeding it.
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.8 });
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeCloseTo(16, 6);

    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const first = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    expect(first.some((e) => e.kind === 'VWAP_ADD')).toBe(true);
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeCloseTo(32, 6);

    // A fresh print ABOVE VWAP, then a cross back DOWN through it: that is the second add.
    engine.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const second = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 3),
      atrSource: 'INPUT_OVERRIDE',
    });

    // The third action takes the modeled risk to $48, which is ABOVE 4R ($40). It is
    // ACCEPTED, and no 4R reason code is produced.
    expect(second.some((e) => e.kind === 'VWAP_ADD')).toBe(true);
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeCloseTo(48, 6);
    expect(engine.getModeledRiskUSD(SYMBOL)).toBeGreaterThan(4 * engine.currentRUSD());
    const reasonCodes = second.map((e) => e.reasonCode);
    expect(reasonCodes).not.toContain('ADD_MODELED_4R_EXCEEDED');
    expect(reasonCodes).not.toContain('ADD_ACTUAL_4R_EXCEEDED');
  });

  it('no engine event ever carries a 4R risk-rejection code', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.8 });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 2));
    engine.onPrice({ symbol: SYMBOL, price: 95, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });

    const codes = eventsOf(engine).map((e) => e.reasonCode);
    expect(codes).not.toContain('ADD_MODELED_4R_EXCEEDED');
    expect(codes).not.toContain('ADD_ACTUAL_4R_EXCEEDED');
  });

  it('the legitimate safeguards are still in force', () => {
    // The ADD LIMIT (max two adds per sequence) survives the removal of the 4R gates.
    const engine = hammerEngine({ startingBalanceUSD: 1_000_000, riskPercent: 0.01, riskUSD: 100 });
    openHammerShort(engine, { atr: 0.2 });

    // One DOUBLE succeeds; the SECOND is refused by the INCREMENTAL 1R GATE (the open
    // quantity's ATR would exceed 1R), which is a legitimate, separately approved rule.
    engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 1));
    expect(engine.getAddCount(SYMBOL)).toBe(1);
    const refused = engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 2));
    expect(refused.some((e) => e.reasonCode === 'DOUBLE_RISK_BUDGET_EXCEEDED')).toBe(true);
    expect(engine.getAddCount(SYMBOL)).toBe(1);

    // And the ADD LIMIT is enforced when the counter is already at two.
    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 3));
    const injected = {
      ...payload,
      symbols: payload.symbols.map((s) => ({ ...s, addCount: 2 })),
    };
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(injected)));
    const eng2 = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });
    const limited = eng2.doublePosition(SYMBOL, atEtMinute(701));
    expect(limited.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
    expect(eng2.getAddCount(SYMBOL)).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// 2. THE +4R / +10R / RUNNER EXIT LADDER
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§B — +4R closes 50%, +10R closes 50% of the remainder, the runner waits for a stop or EOD', () => {
  // $20,000 balance at 1% -> 1R = $200; ATR 0.2 -> 1,000 shares. The ladder is
  // 1,000 -> 500 -> 250 -> a 250-share runner.
  //
  // `riskUSD` is set to $200 so the configured base risk and the dynamic 1R are the same
  // number here; the profit-target THRESHOLD is denominated in the configured base risk.
  const LADDER = { startingBalanceUSD: 20_000, riskPercent: 1, riskUSD: 200 };

  it('the ladder halves twice and leaves a runner', () => {
    const engine = hammerEngine(LADDER);
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(1000);

    // +4R: 1R = $200, so 4R = $800. 1,000 sh needs a $0.80 move -> price 99.00.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    expect(take4!.quantity).toBe(500);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(500);

    // +10R: 10R = 10 x $200 = $2,000. On the 500 shares left that is $4.00 a share ->
    // price 95.80.
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const take10 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_10R');
    expect(take10).toBeDefined();
    expect(take10!.quantity).toBe(250);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(250);
  });

  it('the runner is closed by the EOD flatten, not by a second 10R', () => {
    const engine = hammerEngine(LADDER);
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(250);

    // EOD flatten at 16:00 ET closes the runner.
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(960) });
    expect(eventsOf(engine).some((e) => e.kind === 'EOD_FLATTEN')).toBe(true);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });

  it('each target fires at most once per sequence', () => {
    const engine = hammerEngine(LADDER);
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    engine.onPrice({ symbol: SYMBOL, price: 70, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const takes = eventsOf(engine).filter((e) => e.kind.startsWith('TAKE_PROFIT'));
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_4R')).toHaveLength(1);
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_10R')).toHaveLength(1);
  });

  it('the target-fired flags survive persistence and recovery', () => {
    const engine = hammerEngine(LADDER);
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);

    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });
    expect(restored.getPosition(SYMBOL)!.fourRTaken).toBe(true);
    expect(restored.getPosition(SYMBOL)!.tenRTaken).toBe(false);

    // A recovered engine must not fire the 4R take a second time.
    const before = restored.getEvents(SYMBOL).filter((e) => e.kind === 'TAKE_PROFIT_4R').length;
    restored.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(701) });
    expect(restored.getEvents(SYMBOL).filter((e) => e.kind === 'TAKE_PROFIT_4R').length).toBe(before);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// 3. VWAP TRAILING
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§C — VWAP trailing is directional and monotonic', () => {
  it('a SHORT stop tightens DOWN toward VWAP + 1 observed ATR', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    const before = activeStops(engine);
    expect(before.length).toBeGreaterThan(0);
    const atrLeg = before.find((s) => s.kind === 'HAMMER_ATR')!;
    expect(atrLeg.stopPrice).toBeCloseTo(100.01, 6);

    // VWAP 99.50 + 0.20 observed ATR = 99.70, rounded to 99.71 for a SHORT stop.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const after = activeStops(engine);
    const trailed = after.find((s) => s.kind === 'HAMMER_ATR')!;
    expect(trailed.stopPrice).toBeCloseTo(99.71, 6);
    expect(trailed.stopPrice).toBeLessThan(atrLeg.stopPrice);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_TRAILED')).toBe(true);
  });

  it('a LONG stop tightens UP toward VWAP − 1 observed ATR', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    // A LONG entry gets a single full-quantity 1-ATR leg: 100.00 − 0.20 -> 99.79.
    openPosition(engine, { direction: 'LONG', setup: 'VOLCANO', atr: 0.2, fillPrice: 100 });
    const before = activeStops(engine);
    expect(before).toHaveLength(1);
    expect(before[0].stopPrice).toBeCloseTo(99.79, 6);

    // VWAP 100.50 − 0.20 observed ATR = 100.30, rounded to 100.29 for a LONG stop.
    engine.onPrice({
      symbol: SYMBOL,
      price: 100.4,
      vwap: 100.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const after = activeStops(engine);
    expect(after[0].stopPrice).toBeCloseTo(100.29, 6);
    expect(after[0].stopPrice).toBeGreaterThan(before[0].stopPrice);
  });

  it('a VWAP that moves the WRONG way never loosens a stop', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // Tighten first: VWAP 99.50 -> the ATR leg moves to 99.71.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const tightened = activeStops(engine).find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;
    expect(tightened).toBeCloseTo(99.71, 6);

    // Now the VWAP RISES: 99.60 + 0.20 = 99.80, which is ABOVE the current stop. The min()
    // must keep the stop where it is. The print stays below the stop so nothing fills.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.0,
      vwap: 99.6,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    const after = activeStops(engine).find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;
    expect(after).toBeCloseTo(tightened, 6);
  });

  it('the trailing offset is the OBSERVED ATR, not the $0.50 sizing ATR', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.8, fillPrice: 99.8, hod: 100.57 });
    const before = activeStops(engine).find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;

    // The lot's ATR is 0.8 (the sizing ATR was capped at 0.50, so the entry was 20 shares).
    // The trail uses 0.8: VWAP 99.50 + 0.80 = 100.30 -> 100.31 for a SHORT stop.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const after = activeStops(engine).find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;
    expect(after).toBeCloseTo(100.31, 6);
    expect(after).not.toBeCloseTo(100.01, 6); // 99.50 + 0.50 (the sizing cap) would be 100.01
    expect(after).toBeLessThan(before); // a SHORT tightens DOWN
  });

  it('a trail changes PRICES only — the total assigned shares are untouched, and the VWAP merge consolidates the groups', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // Add once: the 75/25 reallocation installs NEW (75%) and OLD (25%).
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    const beforeTrail = activeStops(engine);
    const beforeQty = beforeTrail.reduce((sum, s) => sum + s.quantity, 0);
    const newQty = beforeTrail.find((s) => s.kind === 'ADD_SHORT_ATR')!.quantity;
    const oldQty = beforeTrail.find((s) => s.kind === 'OLD_HOD')!.quantity;
    expect(beforeQty).toBe(100);
    expect(newQty).toBe(Math.floor(beforeQty * 0.75));
    expect(oldQty).toBe(beforeQty - newQty);

    // Now trail. The prices move toward the VWAP band; the quantities do not. The print
    // stays above the 4R threshold (99.50 -> 3R) and below every stop, so nothing else
    // happens.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.5,
      vwap: 99.4,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });

    // Both groups qualified (both sit ABOVE VWAP 99.40 for a SHORT), so the VWAP MERGE
    // consolidated them into ONE stop at the LOWEST of their prices, carrying the SUM.
    const afterTrail = activeStops(engine);
    expect(afterTrail).toHaveLength(1);
    expect(afterTrail[0].quantity).toBe(beforeQty);
    expect(afterTrail[0].stopPrice).toBeCloseTo(99.61, 6);
    // The total assigned shares are untouched: nothing was duplicated or lost.
    expect(afterTrail.reduce((sum, s) => sum + s.quantity, 0)).toBe(beforeQty);
    // The superseded legs are retired, not resurrected.
    const retired = engine.getPosition(SYMBOL)!.stops.filter((s) => !s.active);
    expect(retired.length).toBeGreaterThan(0);
    for (const leg of retired) expect(leg.active).toBe(false);
    // The legs the MERGE superseded carry no shares, so no share is counted twice.
    for (const leg of retired) {
      if (beforeTrail.some((b) => b.id === leg.id)) {
        expect(leg.quantity).toBe(0);
      }
    }
  });

  it('a retired stop is never resurrected by a trail', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });

    const allStops = engine.getPosition(SYMBOL)!.stops;
    const retired = allStops.filter((s) => !s.active);
    expect(retired.length).toBeGreaterThan(0);
    const retiredIds = retired.map((s) => s.id);

    engine.onPrice({
      symbol: SYMBOL,
      price: 99.5,
      vwap: 99.4,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });

    const after = engine.getPosition(SYMBOL)!.stops;
    for (const id of retiredIds) {
      const leg = after.find((s) => s.id === id)!;
      expect(leg).toBeDefined();
      expect(leg.active).toBe(false);
    }
  });

  it('the runner is trailed after the +4R and +10R partial exits', () => {
    const engine = hammerEngine({ startingBalanceUSD: 20_000, riskPercent: 1, riskUSD: 200 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // +4R: 1R = $200 -> 4R = $800. 1,000 sh needs $0.80 -> price 99.00.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(500);

    // The runner's legs are trailed: VWAP 99.40 + 0.20 = 99.60 -> 99.61.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.5,
      vwap: 99.4,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    const afterTrail = activeStops(engine);
    expect(afterTrail.length).toBeGreaterThan(0);
    for (const leg of afterTrail) {
      expect(leg.stopPrice).toBeLessThanOrEqual(99.61);
    }
    // The quantities were reconciled to the 500-share runner, never above it.
    expect(afterTrail.reduce((sum, s) => sum + s.quantity, 0)).toBeLessThanOrEqual(500);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(500);

    // +10R: 10R = 10 x $200 = $2,000 -> $4.00 a share on 500 sh -> price 95.80.
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(250);
    expect(engine.getPosition(SYMBOL)!.tenRTaken).toBe(true);

    // And the 250-share runner is trailed too.
    engine.onPrice({
      symbol: SYMBOL,
      price: 95.6,
      vwap: 95.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 4),
    });
    const runnerStops = activeStops(engine);
    expect(runnerStops.length).toBeGreaterThan(0);
    expect(runnerStops.reduce((sum, s) => sum + s.quantity, 0)).toBeLessThanOrEqual(250);
    for (const leg of runnerStops) {
      expect(leg.stopPrice).toBeLessThanOrEqual(95.71);
    }
  });

  it('a stop still executes after a trailing, with FIFO realized P&L', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // Trail the ATR leg down to 99.71.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    // The VWAP MERGE consolidated the two groups into ONE stop carrying all 50 shares.
    const merged = activeStops(engine);
    expect(merged).toHaveLength(1);
    expect(merged[0].stopPrice).toBeCloseTo(99.71, 6);
    const mergedQty = merged[0].quantity;
    expect(mergedQty).toBe(50);

    // Walk the price up to the merged stop: it fills, and it closes the whole position.
    // A SHORT bought back at 99.71 against a 99.80 sell is a GAIN of 0.09 a share, because the
    // trailing stop has moved into profit and locks it in.
    const realizedBefore = engine.getSnapshot().realizedPnlUSD;
    engine.onPrice({ symbol: SYMBOL, price: 99.71, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const stop = eventsOf(engine).find((e) => e.kind === 'FULL_STOP' || e.kind === 'PARTIAL_STOP');
    expect(stop).toBeDefined();
    expect(stop!.quantity).toBe(mergedQty);
    const perShare = 99.8 - 99.71;
    expect(stop!.realizedPnLAfter! - stop!.realizedPnLBefore!).toBeCloseTo(perShare * mergedQty, 6);
    expect(engine.getSnapshot().realizedPnlUSD - realizedBefore).toBeCloseTo(perShare * mergedQty, 6);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });

  it('the trailed stop prices and the runner survive persistence and recovery', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const before = activeStops(engine).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));

    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });

    const after = activeStops(restored).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));
    expect(after).toEqual(before);
  });

  it('a trail with no VWAP supplied does nothing at all', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    const before = activeStops(engine).map((s) => s.stopPrice);

    engine.onPrice({ symbol: SYMBOL, price: 99.6, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const after = activeStops(engine).map((s) => s.stopPrice);
    expect(after).toEqual(before);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_TRAILED')).toBe(false);
  });
});



// ─────────────────────────────────────────────────────────────────────────────────────────
// 4. VWAP STOP MERGING
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§D — VWAP stop merging consolidates the qualifying groups into ONE', () => {
  it('a SHORT merges the stops ABOVE VWAP into one at the LOWEST price, summing the shares', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // The Hammer entry has two legs: HAMMER_ATR @ 100.01 and HAMMER_HOD @ 100.59 (the HOD
    // is the high of day plus two ticks).
    const before = activeStops(engine);
    expect(before).toHaveLength(2);
    expect(before.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice).toBeCloseTo(100.01, 6);
    expect(before.find((s) => s.kind === 'HAMMER_HOD')!.stopPrice).toBeCloseTo(100.59, 6);
    const beforeQty = before.reduce((sum, s) => sum + s.quantity, 0);
    expect(beforeQty).toBe(50);

    // VWAP 99.90: BOTH legs are above it, so both qualify. The trail has nothing to tighten
    // (the candidate 100.10 is above both), and the MERGE combines them at the LOWEST
    // qualifying price, 100.01, carrying the SUM.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].stopPrice).toBeCloseTo(100.01, 6);
    expect(after[0].quantity).toBe(beforeQty);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_MERGED')).toBe(true);
  });

  it('a LONG merges the stops BELOW VWAP into one at the HIGHEST price, summing the shares', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    // A LONG entry, then a LONG add: the 75/25 reallocation gives two groups at different
    // prices — ADD_LONG_ATR at the add's fill less 1 ATR, and OLD_* at the tightest
    // pre-add stop.
    openPosition(engine, {
      direction: 'LONG',
      setup: 'VOLCANO',
      atr: 0.2,
      fillPrice: 100,
      atMs: ENTRY_MS,
    });
    openPosition(engine, {
      direction: 'LONG',
      setup: 'VOLCANO',
      atr: 0.2,
      fillPrice: 100.5,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const before = activeStops(engine);
    expect(before).toHaveLength(2);
    const beforeQty = before.reduce((sum, s) => sum + s.quantity, 0);
    const prices = before.map((s) => s.stopPrice).sort((a, b) => a - b);
    expect(prices[0]).toBeCloseTo(99.79, 6); // the OLD, tightest pre-add stop
    expect(prices[1]).toBeCloseTo(100.29, 6); // the NEW group, at the add's fill less 1 ATR

    // VWAP 100.50: BOTH legs are below it, so both qualify. The merged stop sits at the
    // HIGHEST qualifying price (100.29) and carries the SUM.
    engine.onPrice({
      symbol: SYMBOL,
      price: 100.4,
      vwap: 100.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });

    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].stopPrice).toBeCloseTo(100.29, 6);
    expect(after[0].quantity).toBe(beforeQty);
  });

  it('never loosens protection: a stop already tighter than the VWAP anchor is left alone', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    const before = activeStops(engine);
    const atrStop = before.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;

    // VWAP 100.10: only the HOD leg (100.59) is above it, so ONE stop qualifies and NOTHING
    // is merged. The ATR leg at 100.01 is BELOW the VWAP, so it is not a merge candidate, and
    // the trail's min() leaves it exactly where it was — protection never loosens.
    engine.onPrice({
      symbol: SYMBOL,
      price: 100.0,
      vwap: 100.1,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const after = activeStops(engine);
    expect(after).toHaveLength(2);
    expect(after.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice).toBeCloseTo(atrStop, 6);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_MERGED')).toBe(false);
  });

  it('is IDEMPOTENT: merging again changes nothing', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const first = activeStops(engine);
    expect(first).toHaveLength(1);
    const firstQty = first[0].quantity;
    const firstPrice = first[0].stopPrice;

    // The same VWAP again: one qualifying stop, so nothing to merge.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    const second = activeStops(engine);
    expect(second).toHaveLength(1);
    expect(second[0].quantity).toBe(firstQty);
    expect(second[0].stopPrice).toBeCloseTo(firstPrice, 6);
  });

  it('the merged stop and its FULL quantity survive persistence and recovery', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const before = activeStops(engine).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));
    expect(before).toHaveLength(1);

    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });

    const after = activeStops(restored).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));
    expect(after).toEqual(before);
    // And it is still ONE stop after the restart: the merge did not split.
    expect(activeStops(restored)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// 5. 75/25 -> 50/50 AFTER THE FIRST PROFIT
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§E — after the FIRST profit the stop allocation switches from 75/25 to 50/50', () => {
  /**
   * A SHORT with a VWAP add, so the position carries the 75% NEW / 25% OLD groups.
   *
   * 50 sh @ 99.80 + 50 sh @ 99.70 = 100 sh, average entry 99.75.
   * 1R = $10, so 4R = $40 -> $0.40 a share -> price 99.35.
   */
  function shortWithAdd(): PaperExecutionEngine {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    return engine;
  }

  it('before the first profit the allocation is still 75/25', () => {
    const engine = shortWithAdd();
    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(100);
    expect(active.find((s) => s.kind === 'ADD_SHORT_ATR')!.quantity).toBe(75);
    expect(active.find((s) => s.kind === 'OLD_HOD')!.quantity).toBe(25);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(false);
  });

  it('immediately after the +4R take the remaining shares are re-allocated 50/50', () => {
    const engine = shortWithAdd();
    // Price 99.35: 100 sh x (99.75 - 99.35) = $40 = 4R. Neither stop triggers (the NEW
    // group is at 99.91, the OLD at 100.59).
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });

    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    expect(take4!.quantity).toBe(50);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);

    const active = activeStops(engine);
    expect(active).toHaveLength(2);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(50);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    expect(newLeg.quantity).toBe(25);
    expect(oldLeg.quantity).toBe(25);
    // The take's journal says the switch happened.
    expect(take4!.reason).toContain('50/50');
  });

  it('the 50/50 allocation is RETAINED for the runner at +10R', () => {
    const engine = shortWithAdd();
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);

    // 10R = $100. The 4R take closed the FIRST lot (50 sh @ 99.80) FIFO, so the 50 shares
    // left are the ones filled at 99.70: 50 x (99.70 - 97.70) = $100 -> price 97.70.
    engine.onPrice({ symbol: SYMBOL, price: 97.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take10 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_10R');
    expect(take10).toBeDefined();
    expect(take10!.quantity).toBe(25);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25);

    // The runner keeps a 50/50 split, as close as whole shares allow.
    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(25);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    expect(Math.abs(newLeg.quantity - oldLeg.quantity)).toBeLessThanOrEqual(1);
  });

  it('an ODD remaining quantity splits with the extra share on the MORE protective group', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 1));
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(100);

    // Close 49 shares by hand so 51 remain, then take the profit: the 4R take closes half of
    // 51 (26), leaving 25.
    engine.closePositionFraction(SYMBOL, 0.49, atEtMinute(ENTRY_ET_MINUTE + 2));
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(51);

    // 51 sh x (99.80 - price) >= $40 -> price <= 99.016. Use 99.00.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    expect(take4!.quantity).toBe(26);
    const left = engine.getPosition(SYMBOL)!.quantity;
    expect(left).toBe(25);

    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(left);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    // The extra share goes to the OLD group, the MORE protective one.
    expect(newLeg.quantity).toBe(Math.floor(left / 2));
    expect(oldLeg.quantity).toBe(left - Math.floor(left / 2));
  });

  it('a VWAP MERGE that left ONE stop is not artificially split back into two', () => {
    const engine = shortWithAdd();
    // The merge collapses the two groups into one BEFORE the take.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.5,
      vwap: 99.4,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    expect(activeStops(engine)).toHaveLength(1);

    // The +4R take still closes 50%, and the single merged stop keeps its full assigned
    // quantity for the runner.
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].quantity).toBe(engine.getPosition(SYMBOL)!.quantity);
  });

  it('the EOD runner is closed with the 50/50 allocation intact', () => {
    const engine = shortWithAdd();
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);
    const active = activeStops(engine);
    expect(active).toHaveLength(2);
    expect(active.reduce((sum, s) => sum + s.quantity, 0)).toBe(50);

    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(960) });
    expect(eventsOf(engine).some((e) => e.kind === 'EOD_FLATTEN')).toBe(true);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });
});
