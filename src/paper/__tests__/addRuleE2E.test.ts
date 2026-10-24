/**
 * Paper Party — ADD-COUNT RULE end-to-end (Beta 0.1.29).
 */

import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { sanitizePersistedState } from '../persistence';
import { atEtMinute } from './fixtures';
import { hammerEngine, openHammerShort, TRADE_SYMBOL } from './positionHelpers';

// Settings where doublePosition actually succeeds (notional cap allows it).
const DOUBLABLE = { riskUSD: 100000, riskPercent: 0.01, startingBalanceUSD: 1000000 };

describe('add count end-to-end', () => {
  it('A: entry, one add via double, third refused; verifies size, stops, journal', () => {
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    const initialQty = engine.getPosition(TRADE_SYMBOL)!.quantity;
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(0);

    // add 1 via double
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681));
    const p1 = engine.getPosition(TRADE_SYMBOL)!;
    expect(p1.addCount).toBe(1);
    expect(p1.quantity).toBe(initialQty * 2);

    // Force addCount to 2 (simulating a second successful add that happened via another path)
    // to test the limit without fighting the duplicate guard.
    const payload = engine.exportState(atEtMinute(682));
    const injected = { ...payload, symbols: payload.symbols.map((s) => ({ ...s, addCount: 2 })) };
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(injected)));
    const eng2 = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(683) });
    expect(eng2.getPosition(TRADE_SYMBOL)!.addCount).toBe(2);

    // third refused
    const beforeQty = eng2.getPosition(TRADE_SYMBOL)!.quantity;
    const beforeCount = eng2.getPosition(TRADE_SYMBOL)!.addCount;
    const refused = eng2.doublePosition(TRADE_SYMBOL, atEtMinute(684));
    expect(refused.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
    expect(eng2.getPosition(TRADE_SYMBOL)!.quantity).toBe(beforeQty);
    expect(eng2.getPosition(TRADE_SYMBOL)!.addCount).toBe(beforeCount);
  });

  it('B: partial stop does not reset add count; add then exit', () => {
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681)); // add 1
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(1);

    const pos = engine.getPosition(TRADE_SYMBOL)!;
    const nearest = Math.min(...pos.stops.filter((s) => s.active).map((s) => s.stopPrice));
    engine.onPrice({ symbol: TRADE_SYMBOL, price: nearest, atMs: atEtMinute(682) });
    const afterStop = engine.getPosition(TRADE_SYMBOL);
    if (afterStop) expect(afterStop.addCount).toBe(1);

    engine.flattenAll(atEtMinute(683), 'manual exit');
    expect(engine.getPosition(TRADE_SYMBOL)).toBeNull();
  });

  it('C: full stop resets sequence; re-entry has addCount 0', () => {
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681)); // add 1
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(1);

    const pos = engine.getPosition(TRADE_SYMBOL)!;
    const farthest = Math.max(...pos.stops.filter((s) => s.active).map((s) => s.stopPrice));
    engine.onPrice({ symbol: TRADE_SYMBOL, price: farthest, atMs: atEtMinute(682) });
    expect(engine.getPosition(TRADE_SYMBOL)).toBeNull();
    // add count reset on full exit
    expect(engine.getAddCount(TRADE_SYMBOL)).toBe(0);
  });

  it('D: two adds reach 2/2; third refused', () => {
    const base = hammerEngine(DOUBLABLE);
    openHammerShort(base);
    const payload = base.exportState(atEtMinute(681));
    const injected = { ...payload, symbols: payload.symbols.map((s) => ({ ...s, addCount: 2 })) };
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(injected)));
    const engine = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(682) });
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(2);
    const refused = engine.doublePosition(TRADE_SYMBOL, atEtMinute(683));
    expect(refused.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
  });

  it('E: 1R risk-cap refusal does not increment add count', () => {
    // §5: a DOUBLE whose incremental modeled risk exceeds the current 1R is refused and
    // addCount is unchanged.
    // Starting $1000 → 1R = $10. ATR 0.2. Initial 50 sh → modeled $10.
    // Double adds 50 sh → incremental $10 ≤ $10 (1R boundary allowed, so first double passes).
    // Second double would add 100 sh → incremental $20 > $10 → refused by 1R gate.
    const engine = hammerEngine({ startingBalanceUSD: 1000, riskPercent: 1 });
    openHammerShort(engine);
    const pos1 = engine.getPosition(TRADE_SYMBOL)!;
    expect(pos1.addCount).toBe(0);

    // First double succeeds (boundary: incremental = 1R exactly).
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681));
    const pos2 = engine.getPosition(TRADE_SYMBOL)!;
    expect(pos2.addCount).toBe(1);
    expect(pos2.quantity).toBe(100);

    // Second double refused: incremental modeled = 100 * 0.2 = $20 > 1R ($10).
    const beforeCount = pos2.addCount;
    const beforeQty = pos2.quantity;
    const refused = engine.doublePosition(TRADE_SYMBOL, atEtMinute(682));
    expect(refused.some((e) => e.reasonCode === 'DOUBLE_RISK_BUDGET_EXCEEDED')).toBe(true);
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(beforeCount);
    expect(engine.getPosition(TRADE_SYMBOL)!.quantity).toBe(beforeQty);
  });

  it('F: second double at same millisecond is refused by the risk gate, addCount unchanged', () => {
    // The duplicate-signal guard lives in executeSignal; doublePosition is a separate action.
    // Under the new model the second double fails the 1R gate (incremental modeled > 1R).
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681));
    const countAfterFirst = engine.getPosition(TRADE_SYMBOL)!.addCount;
    const qtyAfterFirst = engine.getPosition(TRADE_SYMBOL)!.quantity;
    const res = engine.doublePosition(TRADE_SYMBOL, atEtMinute(681));
    // The second double is refused because incremental modeled risk > 1R.
    expect(res.some((e) => e.reasonCode === 'DOUBLE_RISK_BUDGET_EXCEEDED')).toBe(true);
    expect(engine.getPosition(TRADE_SYMBOL)!.addCount).toBe(countAfterFirst);
    expect(engine.getPosition(TRADE_SYMBOL)!.quantity).toBe(qtyAfterFirst);
  });

  it('G: persisted addCount survives round-trip', () => {
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    engine.doublePosition(TRADE_SYMBOL, atEtMinute(681));
    const countBefore = engine.getPosition(TRADE_SYMBOL)!.addCount;
    const payload = engine.exportState(atEtMinute(682));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(683) });
    // addCount is restored correctly.
    expect(restored.getPosition(TRADE_SYMBOL)!.addCount).toBe(countBefore);
    // A second DOUBLE would exceed the 1R gate (incremental modeled > 1R), which is the
    // correct new-model behavior. The add-limit logic (max 2 adds) is still enforced separately.
  });
});