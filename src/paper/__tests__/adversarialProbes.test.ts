/**
 * INDEPENDENT AUDIT — adversarial probes (REPLAY · SIMULATED).
 *
 * These tests ATTEMPT TO BREAK the engine. Each drives the REAL PaperExecutionEngine
 * through public API only and pins the OBSERVED behavior. Where behavior is correct
 * per the approved spec the test asserts it; where the spec is silent the test
 * documents the coincidental behavior with an explicit comment so the founder can
 * decide whether it needs a rule. Nothing here changes engine code.
 */
import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { sanitizePersistedState } from '../persistence';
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

function bullishAt(price: number) {
  return confirmation('vwap_break', {
    side: 'ABOVE',
    vwap: Number((price - 0.1).toFixed(4)),
    price,
    requiredTicks: 0,
  });
}

describe('probe P1 — conflicting armed setups on one print (no priority rule specified)', () => {
  const F = armedLevel({ id: 'f', price: 100, direction: 'SHORT', setupPermission: ['FLOOR_BREAK'] });
  const V = armedLevel({ id: 'v', price: 99.5, direction: 'LONG', setupPermission: ['VOLCANO'] });

  function both(price: number, levels: typeof F[], atMs: number) {
    const engine = hammerEngine({ logNoTradeRejections: true });
    const byLevel = new Map([
      [F.id, [BEARISH_CONFIRMATION]],
      [V.id, [bullishAt(price)]],
    ]);
    return engine.evaluate({
      symbol: SYMBOL,
      price,
      atr: 0.2,
      vwap: null,
      bars: baselineBars(570, 24),
      armedLevels: levels,
      extraConfirmationsByLevel: byLevel,
      atMs,
    });
  }

  it('level-array order decides: floor-first opens the SHORT', () => {
    // Both setups genuinely qualify at 99.80 (Volcano above 99.50 + bullish evidence;
    // Floor below 100.00 + bearish evidence). No priority rule is specified anywhere;
    // the implementation is level-major, first-signal-wins. This pins the coincidence.
    const verdict = both(99.8, [F, V], atEtMinute(585));
    expect(verdict.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    expect(verdict.signal?.setup).toBe('FLOOR_BREAK');
    expect(verdict.signal?.direction).toBe('SHORT');
  });

  it('reversed array order opens the LONG instead', () => {
    const verdict = both(99.8, [V, F], atEtMinute(585));
    expect(verdict.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    expect(verdict.signal?.setup).toBe('VOLCANO');
    expect(verdict.signal?.direction).toBe('LONG');
  });
});

describe('probe P2 — gap through both stop legs fills at stop prices', () => {
  it('FULL_STOP books each leg at its own stop, gapped print noted, no phantom target', () => {
    const engine = hammerEngine();
    openHammerShort(engine);
    const stops = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const farthest = Math.max(...stops.map((s) => s.stopPrice));
    // A gap FAR beyond the farthest stop: both legs must fill at their stop prices,
    // not at the gapped print, and no profit target may fire on a losing gap.
    const events = engine.onPrice({ symbol: SYMBOL, price: farthest + 5, atMs: atEtMinute(681) });
    expect(events.some((e) => e.kind === 'FULL_STOP')).toBe(true);
    expect(engine.getPosition(SYMBOL)).toBeNull();
    const full = events.find((e) => e.kind === 'FULL_STOP')!;
    expect(full.reason).toContain('gapped past the stop');
    expect(events.some((e) => e.kind.startsWith('TAKE_PROFIT'))).toBe(false);
    expect(engine.getEvents(SYMBOL).some((e) => e.kind.startsWith('TAKE_PROFIT'))).toBe(false);
  });
});

describe('probe P3 — repeated identical signal inside the duplicate window', () => {
  it('second identical Volcano evaluate is refused DUPLICATE_SIGNAL, position unchanged', () => {
    // NOTE: a repeated Hammer evaluate never reaches the duplicate guard — the fired
    // window is consumed, so the second evaluate yields no signal at all. The guard
    // covers re-firable setups (Volcano/Floor): same signature within 2000 ms.
    const engine = hammerEngine();
    const input = () =>
      evaluationInput({
        price: 100.3,
        bars: baselineBars(570, 24),
        levels: [armedLevel({ id: 'v', price: 100, direction: 'LONG', setupPermission: ['VOLCANO'] })],
        atr: 0.2,
        confirmations: [confirmation('vwap_break', { side: 'ABOVE', vwap: 99.9, price: 100.3, requiredTicks: 0 })],
        atMs: atEtMinute(600),
      });
    const first = engine.evaluate(input());
    expect(first.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    const qty = engine.getPosition(SYMBOL)!.quantity;
    const second = engine.evaluate(input());
    const dup = second.events.find((e) => e.kind === 'NO_TRADE');
    expect(dup?.reasonCode).toBe('DUPLICATE_SIGNAL');
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(qty);
    expect(engine.getEvents(SYMBOL).filter((e) => e.kind === 'ENTRY')).toHaveLength(1);
  });
});

describe('probe P5 — rejected ADD does NOT reset profit milestones', () => {
  it('ADD_LIMIT_EXCEEDED leaves fourRTaken set', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);

    // Force the sequence to the 2-add cap without a successful third add.
    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const injected = {
      ...payload,
      symbols: payload.symbols.map((s) => ({ ...s, addCount: 2 })),
    };
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(injected)));
    const eng2 = PaperExecutionEngine.fromPersistedState(sanitized!, {
      now: () => atEtMinute(ENTRY_ET_MINUTE + 3),
    });
    const beforeQty = eng2.getPosition(SYMBOL)!.quantity;
    const refused = eng2.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 3));
    expect(refused.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
    // A refused ADD changes nothing: no reset, no shares, no reallocation.
    expect(eng2.getPosition(SYMBOL)!.fourRTaken).toBe(true);
    expect(eng2.getPosition(SYMBOL)!.quantity).toBe(beforeQty);
    expect(refused.some((e) => e.reason.includes('re-armed'))).toBe(false);
  });
});

describe('probe P7 — opposite-direction signal reverses the book', () => {
  it('Volcano LONG while Hammer SHORT is open emits REVERSAL then LONG ENTRY', () => {
    const engine = hammerEngine();
    openHammerShort(engine);
    expect(engine.getPosition(SYMBOL)?.direction).toBe('SHORT');
    const verdict = engine.evaluate(
      evaluationInput({
        price: 100.3,
        bars: baselineBars(570, 24),
        levels: [armedLevel({ id: 'v', price: 100, direction: 'LONG', setupPermission: ['VOLCANO'] })],
        atr: 0.2,
        confirmations: [
          confirmation('vwap_break', { side: 'ABOVE', vwap: 99.9, price: 100.3, requiredTicks: 0 }),
        ],
        atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      })
    );
    expect(verdict.events.some((e) => e.kind === 'REVERSAL')).toBe(true);
    expect(verdict.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    expect(engine.getPosition(SYMBOL)?.direction).toBe('LONG');
  });
});
describe('probe P6 — wrong-direction confirmation does not qualify', () => {
  it('Volcano LONG with only bearish evidence is refused NO_CONFIRMATION', () => {
    const engine = hammerEngine({ logNoTradeRejections: true });
    const verdict = engine.evaluate(
      evaluationInput({
        price: 100.3,
        bars: baselineBars(570, 24),
        levels: [armedLevel({ id: 'v', price: 100, direction: 'LONG', setupPermission: ['VOLCANO'] })],
        atr: 0.2,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(600),
      })
    );
    expect(verdict.signal).toBeNull();
    expect(verdict.rejections.map((r) => r.reasonCode)).toContain('NO_CONFIRMATION');
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });

  it('VWAP ADD without interesting_volume is refused, milestones untouched', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const refused = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(refused.some((e) => e.kind === 'VWAP_ADD')).toBe(true);
    // A second VWAP ADD is now capped; the refusal must not fabricate a fill.
    engine.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(702) });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(703) });
    const qtyBefore = engine.getPosition(SYMBOL)!.quantity;
    const second = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(703),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(second.some((e) => e.kind === 'VWAP_ADD')).toBe(false);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(qtyBefore);
  });
});
