/**
 * Dizer Trader — FULL TRADE LIFECYCLE EVIDENCE (REPLAY · SIMULATED).
 *
 * One file that genuinely exercises every lifecycle stage against the REAL
 * `PaperExecutionEngine` through its PUBLIC API only. Each test records engine
 * inputs, events, position state, and rejection reasons — no confirmations are
 * weakened to manufacture a trade, and no rule is changed.
 *
 * Two policy questions stay explicitly open (asserted as CURRENT behavior, with the
 * alternatives documented in the acceptance report, not in code):
 *  - +4R/ADD stop-allocation ordering (50/50 → whole-position 75/25 on a later ADD).
 *  - Floor Break clean-flush definition (`CLEAN_FLUSH_DEFINITION = 'UNDEFINED'`).
 */
import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { CLEAN_FLUSH_DEFINITION } from '../setups';
import { sanitizePersistedState } from '../persistence';
import {
  atEtMinute,
  armedLevel,
  baselineBars,
  evaluationInput,
  hammerBars,
  shapeCandle2mBars,
  interestingCandleMinutes,
  BEARISH_CONFIRMATION,
  BULLISH_CONFIRMATION,
  INTERESTING_VOLUME_CONFIRMATION,
} from './fixtures';
import {
  ENTRY_ET_MINUTE,
  FIRST_CANDLE,
  TRADE_SYMBOL,
  hammerEngine,
  hammerLevel,
  openHammerShort,
  hitNearestStop,
  hitAllStops,
} from './positionHelpers';

const SYMBOL = TRADE_SYMBOL;
/** Settings where doublePosition succeeds (notional cap allows it). */
const DOUBLABLE = { riskUSD: 100000, riskPercent: 0.01, startingBalanceUSD: 1000000 };
const ATR = 0.2;

function volcanoLongLevel(id = 'volc-1') {
  return armedLevel({ id, price: 100, direction: 'LONG', setupPermission: ['VOLCANO'] });
}

function floorShortLevel(id: string, price: number) {
  return armedLevel({ id, price, direction: 'SHORT', setupPermission: ['FLOOR_BREAK'] });
}

describe('lifecycle 1 — Volcano entry and initial protective stop', () => {
  it('confirmed break above opens LONG 50 shares with a single 1-ATR stop', () => {
    const engine = hammerEngine();
    const verdict = engine.evaluate(
      evaluationInput({
        price: 100.3,
        bars: baselineBars(570, 24),
        levels: [volcanoLongLevel()],
        atr: ATR,
        confirmations: [BULLISH_CONFIRMATION],
        atMs: atEtMinute(600),
      })
    );
    expect(verdict.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    const pos = engine.getPosition(SYMBOL)!;
    expect(pos.direction).toBe('LONG');
    expect(pos.quantity).toBe(50);
    const active = pos.stops.filter((s) => s.active);
    expect(active).toHaveLength(1);
    expect(active[0].stopPrice).toBeCloseTo(100.09, 6);
  });
});

describe('lifecycle 2 — Hammer failed breakout, split stops, special RE-ENTRY', () => {
  it('partial stop, then a second qualifying attempt re-enters a full 1R lot', () => {
    const engine = hammerEngine();
    const attempt1 = hammerBars({
      firstMinute: FIRST_CANDLE,
      shapes: [
        { high: 100.55, close: 100.2 },
        { high: 100.5, close: 99.8 },
      ],
      levelPrice: 100,
      interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
    });
    const first = engine.evaluate(
      evaluationInput({
        price: 99.8,
        bars: attempt1,
        levels: [hammerLevel('lvl-1')],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(ENTRY_ET_MINUTE),
      })
    );
    expect(first.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    const stops = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    expect(stops.map((s) => s.kind).sort()).toEqual(['HAMMER_ATR', 'HAMMER_HOD']);
    expect(stops.map((s) => s.quantity).sort((a, b) => a - b)).toEqual([25, 25]);

    // Walk to the ATR stop only: PARTIAL stop, 25 shares remain, stoppedSinceEntry set.
    expect(hitNearestStop(engine, atEtMinute(681)).some((e) => e.kind === 'PARTIAL_STOP')).toBe(true);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25);

    // Second qualifying attempt on cumulative bars: the window state machine advances
    // ONE transition per evaluate, so step through it — hold above (fired window → DONE),
    // print back below (→ re-armed IDLE), then the fresh breakout + rejection on volume.
    const extra = shapeCandle2mBars(
      FIRST_CANDLE + 4,
      [
        { high: 100.55, close: 100.2 },
        { high: 100.55, close: 100.2 },
        { high: 99.9, close: 99.8 },
        { high: 100.9, close: 100.3 },
        { high: 101.0, close: 99.75 },
      ],
      100,
      { interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 12) }
    );
    const stepEval = (bars: typeof attempt1, price: number, atMs: number) =>
      engine.evaluate(
        evaluationInput({
          price,
          bars,
          levels: [hammerLevel('lvl-1')],
          atr: ATR,
          confirmations: [BEARISH_CONFIRMATION],
          confirmationsForLevelId: 'lvl-1',
          atMs,
        })
      );
    stepEval([...attempt1, ...extra.slice(0, 4)], 100.2, atEtMinute(682));
    stepEval([...attempt1, ...extra.slice(0, 6)], 99.8, atEtMinute(683));
    const second = stepEval([...attempt1, ...extra], 99.75, atEtMinute(684));
    expect(second.events.some((e) => e.kind === 'REENTRY')).toBe(true);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25 + 50);
  });
});

describe('lifecycle 3 — Hammer VWAP ADD (measured volume, one-successful-ADD limit)', () => {
  it('first VWAP ADD fills; second is refused VWAP_ADD_LIMIT_EXCEEDED', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const first = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: ATR,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(first.some((e) => e.kind === 'VWAP_ADD')).toBe(true);

    engine.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(702) });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(703) });
    const second = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: ATR,
      atMs: atEtMinute(703),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(second.some((e) => e.kind === 'VWAP_ADD')).toBe(false);
    expect(second.some((e) => e.reasonCode === 'VWAP_ADD_LIMIT_EXCEEDED')).toBe(true);
  });
});

describe('lifecycle 4 — Floor Break entry, stopout, permitted retry', () => {
  it('entry → full stop → independent retry re-enters', () => {
    const engine = hammerEngine();
    const entry = engine.evaluate(
      evaluationInput({
        price: 99.8,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-1', 100)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(585),
      })
    );
    expect(entry.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    expect(hitAllStops(engine, atEtMinute(586)).some((e) => e.kind === 'FULL_STOP')).toBe(true);

    const retry = engine.evaluate(
      evaluationInput({
        price: 99.3,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-2', 99.5)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(590),
      })
    );
    expect(retry.events.some((e) => e.kind === 'ENTRY')).toBe(true);
    expect(engine.getEvents(SYMBOL).filter((e) => e.kind === 'ENTRY')).toHaveLength(2);
  });
});

describe('lifecycle 5 — Floor Break ADD: 75/25 allocation and stop lineage', () => {
  it('confirmed lower break adds; NEW group holds 75%, lineage recorded', () => {
    const engine = hammerEngine();
    engine.evaluate(
      evaluationInput({
        price: 99.8,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-1', 100)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(585),
      })
    );
    const add = engine.evaluate(
      evaluationInput({
        price: 99.3,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-2', 99.5)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(590),
      })
    );
    expect(add.events.some((e) => e.kind === 'ADD')).toBe(true);
    const active = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const total = active.reduce((a, s) => a + s.quantity, 0);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR');
    expect(newLeg).toBeDefined();
    expect(newLeg!.quantity).toBe(Math.floor(total * 0.75));
  });
});

describe('lifecycle 6 — spread, time, volume, setup rejections', () => {
  it('clean-flush stays unquantified: Floor Break remains confirmation-gated by approval', () => {
    // Founder-approved: keep confirmation-gated, no clean-flush thresholds, no L2/T&S
    // confirmation. This fails loudly if anyone quantifies the refinement.
    expect(CLEAN_FLUSH_DEFINITION).toBe('UNDEFINED');
  });
  it('NO_CONFIRMATION without evidence; NEW_TRADE_CUTOFF after 11:30; SETUP_NOT_PERMITTED on empty permission; QUOTE_STALE on old prints', () => {
    // Volume/confirmation refusal.
    const noConf = hammerEngine({ logNoTradeRejections: true });
    const refused = noConf.evaluate(
      evaluationInput({
        price: 99.8,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-1', 100)],
        atr: ATR,
        atMs: atEtMinute(585),
      })
    );
    expect(refused.signal).toBeNull();
    expect(refused.rejections.map((r) => r.reasonCode)).toContain('NO_CONFIRMATION');

    // Time refusal: first entry after the 11:30 new-trade cutoff.
    const late = hammerEngine({ logNoTradeRejections: true });
    const lateVerdict = late.evaluate(
      evaluationInput({
        price: 99.8,
        bars: baselineBars(570, 15),
        levels: [floorShortLevel('floor-1', 100)],
        atr: ATR,
        confirmations: [BEARISH_CONFIRMATION],
        atMs: atEtMinute(691),
      })
    );
    expect(lateVerdict.signal).toBeNull();
    expect(lateVerdict.rejections.map((r) => r.reasonCode)).toContain('NEW_TRADE_CUTOFF');

    // Setup refusal: armed but nothing permitted.
    const noperm = hammerEngine({ logNoTradeRejections: true });
    const bare = armedLevel({ id: 'bare-1', price: 100, setupPermission: [] });
    const setupVerdict = noperm.evaluate(
      evaluationInput({
        price: 100.3,
        bars: baselineBars(570, 24),
        levels: [bare],
        atr: ATR,
        confirmations: [BULLISH_CONFIRMATION],
        atMs: atEtMinute(600),
      })
    );
    expect(setupVerdict.signal).toBeNull();
    expect(setupVerdict.rejections.map((r) => r.reasonCode)).toContain('SETUP_NOT_PERMITTED');

    // Staleness refusal: 40s-old quote.
    const stale = new PaperExecutionEngine({ settings: { riskUSD: 10 }, now: () => 42000000 });
    const staleVerdict = stale.evaluate({
      symbol: SYMBOL,
      price: 99.5,
      atr: ATR,
      vwap: 99.5,
      bars: [],
      armedLevels: [hammerLevel('lvl-stale')],
      atMs: 42000000,
      receivedAtMs: 42000000 - 40_000,
    });
    expect(staleVerdict.events.find((e) => e.kind === 'NO_TRADE')?.reasonCode).toBe('QUOTE_STALE');
  });
});

describe('lifecycle 7 — +4R and +10R profit-taking (approved rules)', () => {
  it('4R closes 50% at dynamic 1R; 10R closes 50% of remainder; each fires once', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const take4 = engine.getEvents(SYMBOL).find((e) => e.kind === 'TAKE_PROFIT_4R')!;
    expect(take4).toBeDefined();
    expect(take4.quantity).toBe(25);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25);

    engine.onPrice({ symbol: SYMBOL, price: 95.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take10 = engine.getEvents(SYMBOL).find((e) => e.kind === 'TAKE_PROFIT_10R')!;
    expect(take10).toBeDefined();
    engine.onPrice({ symbol: SYMBOL, price: 90, atMs: atEtMinute(ENTRY_ET_MINUTE + 4) });
    const takes = engine.getEvents(SYMBOL).filter((e) => e.kind.startsWith('TAKE_PROFIT'));
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_4R')).toHaveLength(1);
    expect(takes.filter((e) => e.kind === 'TAKE_PROFIT_10R')).toHaveLength(1);
  });
});

describe('lifecycle 8 — ordinary VWAP stop tightening', () => {
  it('SHORT ATR stop tightens down toward VWAP + 1 observed ATR with STOP_TRAILED', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    const before = engine.getPosition(SYMBOL)!.stops.find((s) => s.kind === 'HAMMER_ATR')!;
    expect(before.stopPrice).toBeCloseTo(100.01, 6);
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: ATR,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const after = engine.getPosition(SYMBOL)!.stops.find((s) => s.kind === 'HAMMER_ATR')!;
    expect(after.stopPrice).toBeCloseTo(99.71, 6);
    expect(after.stopPrice).toBeLessThan(before.stopPrice);
    expect(engine.getEvents(SYMBOL).some((e) => e.kind === 'STOP_TRAILED')).toBe(true);
  });
});

describe('lifecycle 9 — ADD milestone: partial stop retains count, full stop resets', () => {
  it('addCount 1 survives a partial stop and resets to 0 on full exit', () => {
    const engine = hammerEngine(DOUBLABLE);
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681));
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);

    hitNearestStop(engine, atEtMinute(682));
    expect(engine.getPosition(SYMBOL)?.addCount).toBe(1);

    hitAllStops(engine, atEtMinute(683));
    expect(engine.getPosition(SYMBOL)).toBeNull();
    expect(engine.getAddCount(SYMBOL)).toBe(0);
  });
});

describe('lifecycle 10 — EOD flattening with an actual open position', () => {
  it('open SHORT flattens at 16:00 with EOD_FLATTEN + STOP_CANCELLED per leg', () => {
    const engine = hammerEngine();
    openHammerShort(engine);
    const legCount = engine.getPosition(SYMBOL)!.stops.length;
    const events = engine.onPrice({ symbol: SYMBOL, price: 99.8, atMs: atEtMinute(960) });
    expect(events.some((e) => e.kind === 'EOD_FLATTEN')).toBe(true);
    expect(engine.getEvents(SYMBOL).filter((e) => e.kind === 'STOP_CANCELLED')).toHaveLength(legCount);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });
});

describe('lifecycle 11 — restart and recovery of supported state', () => {
  it('position, stops, addCount and flags survive export → sanitize → restore, and keep working', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1000, riskPercent: 1 });
    openHammerShort(engine);
    engine.doublePosition(SYMBOL, atEtMinute(681));
    expect(engine.getPosition(SYMBOL)!.addCount).toBe(1);
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(true);

    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, {
      now: () => atEtMinute(700),
    });
    expect(restored.getPosition(SYMBOL)?.quantity).toBe(engine.getPosition(SYMBOL)?.quantity);
    expect(restored.getPosition(SYMBOL)?.fourRTaken).toBe(true);
    expect(restored.getAddCount(SYMBOL)).toBe(engine.getAddCount(SYMBOL));

    // The restored engine keeps managing: a stop print books a real PARTIAL_STOP.
    expect(hitNearestStop(restored, atEtMinute(701)).some((e) => e.kind === 'PARTIAL_STOP')).toBe(true);
  });
});
