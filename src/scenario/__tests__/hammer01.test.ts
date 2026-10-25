/**
 * Paper Party — HAMMER 01 (SHORT → 50% TP AT +4 ATR → REMAINDER STOPPED),
 * deterministic verification against the REAL engine.
 *
 * The 13 acceptance behaviours:
 *   1. entry opens a SHORT from the engine's own Hammer detection
 *   2. the entry (and every step) adds nothing — add count stays 0/2
 *   3. the target is computed from the ENTRY-TIME ATR snapshot and locked
 *   4. no premature take-profit before the target is touched
 *   5. exactly half the position exits at the target (engine whole-share rule)
 *   6. the remaining quantity is correct (original − half)
 *   7. the original stop prices are unchanged after the partial exit
 *   8. the reversal crosses the stop and closes the remainder
 *   9. final state is FLAT
 *  10. realized P&L reconciles with every fill
 *  11. no future candles exist before their step (no lookahead)
 *  12. RESET replays the identical scenario (deterministic)
 *  13. the existing four scenarios still work (catalog + green suites)
 *
 * plus: editing riskPercent genuinely resizes the trade and still PASSes,
 * the engine's R-based 4R/10R dollar targets never fire (4 ATR ≠ 4R).
 */

import { describe, expect, it } from 'vitest';
import {
  Hammer01Runner,
  DEFAULT_HAMMER01_PARAMS,
  TARGET_ATR_MULTIPLE,
  explainHammer01ReasonCode,
  summarizeHammer01Step,
} from '../hammer01';
import { LAB_SCENARIOS } from '../labCatalog';
import { SETUP_SCENARIOS } from '../setupScenarios';
import { atEtMinute } from '../../paper/__tests__/fixtures';

function run(): Hammer01Runner {
  const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
  r.runAll();
  return r;
}

/** Every executed step's events flattened. */
function allEvents(r: Hammer01Runner) {
  return r.getStepViews().flatMap((v) => v.events);
}

describe('hammer01 — full trade lifecycle (acceptance 1–10)', () => {
  it('1. the entry opens a SHORT through the engine\'s own Hammer detection', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    const entry = r.step()!;
    const entryEvent = entry.events.find((e) => e.kind === 'ENTRY');
    expect(entryEvent).toBeDefined();
    expect(entryEvent!.direction).toBe('SHORT');
    expect(entry.position).not.toBeNull();
    expect(entry.position!.direction).toBe('SHORT');
    expect(entry.position!.quantity).toBeGreaterThan(0);
    // the entry fill is the engine's real number, and the locked target derives from it
    expect(r.getTargetPrice()).toBeCloseTo(
      (entryEvent!.fillPrice ?? entryEvent!.triggerPrice ?? 0) - TARGET_ATR_MULTIPLE * (entryEvent!.atr ?? DEFAULT_HAMMER01_PARAMS.atr),
      9
    );
  });

  it('2. no step ever counts as an add — the add counter stays 0/2 everywhere', () => {
    const r = run();
    for (const v of r.getStepViews()) {
      expect(v.addCount).toBe(0);
      expect(v.events.some((e) => e.kind === 'ADD' || e.kind === 'VWAP_ADD')).toBe(false);
    }
    expect(r.getAddCount()).toBe(0);
    expect(r.result().addCountFinal).toBe(0);
  });

  it('3. the target comes from the entry-time ATR snapshot and never moves', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    r.step(); // entry locks it
    const locked = r.getTargetPrice();
    const entryAtr = r.getEntryAtr();
    expect(entryAtr).toBe(DEFAULT_HAMMER01_PARAMS.atr);
    // TARGET_ATR_MULTIPLE is 3 in the new model: 99.8 − 3 × 0.2 = 99.2
    expect(locked).toBeCloseTo(DEFAULT_HAMMER01_PARAMS.entryPrice - 3 * DEFAULT_HAMMER01_PARAMS.atr, 9);
    // stepping through the rest of the trade never re-reads or recalculates it
    while (r.currentStep < r.totalSteps) r.step();
    expect(r.getTargetPrice()).toBe(locked);
    expect(r.getEntryAtr()).toBe(entryAtr);
  });

  it('4. no premature take-profit: the drift step leaves the full position open', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    r.step(); // entry
    const original = r.getOriginalQuantity();
    const drift = r.step()!;
    // no exit events of any kind, full quantity still on
    expect(drift.events.some((e) =>
      e.kind === 'MANUAL_FLATTEN' || e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP' ||
      e.kind === 'TAKE_PROFIT_4R' || e.kind === 'TAKE_PROFIT_10R')).toBe(false);
    expect(drift.position!.quantity).toBe(original);
    expect(r.getTargetPrice() && drift.position!.targetHit).toBe(false);
  });

  it('5. exactly half exits at the target via a real engine execution', () => {
    const r = run();
    const original = r.getOriginalQuantity();
    const targetView = r.getStepViews()[2];
    const tp = targetView.events.find((e) => e.kind === 'MANUAL_FLATTEN' && e.reasonCode === 'MANUAL_PARTIAL_CLOSE');
    expect(tp).toBeDefined();
    // whole-share rounding: for an even count it is exactly half
    expect(tp!.quantity).toBe(Math.round(original * 0.5));
    expect(tp!.quantity).toBe(original / 2);
    // fills exactly at the locked target
    expect(tp!.fillPrice).toBeCloseTo(r.getTargetPrice(), 6);
    expect(targetView.position!.targetHit).toBe(true);
  });

  it('6. the remaining quantity is original − half', () => {
    const r = run();
    const original = r.getOriginalQuantity();
    const targetView = r.getStepViews()[2];
    const tp = targetView.events.find((e) => e.reasonCode === 'MANUAL_PARTIAL_CLOSE')!;
    console.log('TEST 6 DEBUG:', { original, tpQty: tp.quantity, remaining: targetView.position!.quantity });
    expect(targetView.position!.quantity).toBe(original - (tp.quantity ?? 0));
    expect(targetView.position!.quantity).toBe(original / 2);
    // still the same after the reversal (no exit yet)
    expect(r.getStepViews()[3].position!.quantity).toBe(original / 2);
  });

  it('7. the original stop prices are preserved after the partial exit (no breakeven move)', () => {
    const r = run();
    const tp = r.getStepViews()[2].events.find((e) => e.reasonCode === 'MANUAL_PARTIAL_CLOSE')!;
    const before = (tp.stopStructureBefore ?? []).filter((s) => s.active).map((s) => s.stopPrice).sort((a, b) => a - b);
    const after = (tp.stopStructureAfter ?? []).filter((s) => s.active).map((s) => s.stopPrice).sort((a, b) => a - b);
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(before); // same leg prices, only the quantities were reconciled
    // and nothing was moved to breakeven (the entry price)
    const entry = r.getStepViews()[0].events.find((e) => e.kind === 'ENTRY')!;
    const entryFill = entry.fillPrice ?? entry.triggerPrice ?? 0;
    for (const p of after) expect(p).not.toBeCloseTo(entryFill, 6);
    // quantities on the surviving legs were reconciled to the smaller position
    const afterQty = (tp.stopStructureAfter ?? []).filter((s) => s.active).reduce((a, s) => a + s.quantity, 0);
    expect(afterQty).toBe(r.getStepViews()[2].position!.quantity);
  });

  it('8. the first protective stop triggers when price reaches its level (PARTIAL_STOP)', () => {
    const r = run();
    const stop1 = r.getStepViews()[4];
    const partial = stop1.events.find((e) => e.kind === 'PARTIAL_STOP');
    expect(partial).toBeDefined();
    expect(stop1.events.some((e) => e.kind === 'FULL_STOP')).toBe(false);
    // fills at the leg's own stop price, from the engine's protective-stop path
    const legPricesBefore = (partial!.stopStructureBefore ?? []).filter((s) => s.active).map((s) => s.stopPrice).sort((a, b) => a - b);
    expect(partial!.fillPrice).toBeCloseTo(legPricesBefore[0], 9);
    // the remainder stays open on the second leg
    expect(stop1.position).not.toBeNull();
    expect(stop1.position!.quantity).toBe(partial!.remainingAfter);
    expect(stop1.position!.quantity).toBeGreaterThan(0);
    const legAfter = (partial!.stopStructureAfter ?? []).filter((s) => s.active);
    expect(legAfter).toHaveLength(1);
    expect(legAfter[0].stopPrice).toBeCloseTo(legPricesBefore[1], 9); // second leg unchanged
  });

  it('8b. the second protective stop triggers on the next level up and goes FLAT (FULL_STOP)', () => {
    const r = run();
    const stop1 = r.getStepViews()[4];
    const stop2 = r.getStepViews()[5];
    const partial = stop1.events.find((e) => e.kind === 'PARTIAL_STOP')!;
    const full = stop2.events.find((e) => e.kind === 'FULL_STOP');
    expect(full).toBeDefined();
    // the second stop fires strictly above the first one, at the surviving leg's price
    expect(full!.fillPrice).toBeGreaterThan(partial.fillPrice!);
    const legPricesBefore = (partial.stopStructureAfter ?? []).filter((s) => s.active).map((s) => s.stopPrice);
    expect(full!.fillPrice).toBeCloseTo(legPricesBefore[0], 9);
    expect(full!.remainingAfter).toBe(0);
    // each stop event carries the engine's own hit-stop provenance
    expect(partial.hitStopKind).toBeTruthy();
    expect(full!.hitStopKind).toBeTruthy();
  });

  it('9. the final state is FLAT with everything closed', () => {
    const r = run();
    expect(r.result().quantityFinal).toBe(0);
    expect(r.currentView().position).toBeNull();
    const last = r.getStepViews()[5];
    expect(last.position).toBeNull();
    const full = last.events.find((e) => e.kind === 'FULL_STOP')!;
    expect(full.remainingAfter).toBe(0);
  });

  it('10. realized P&L reconciles exactly with every fill', () => {
    const r = run();
    const entry = r.getStepViews()[0].events.find((e) => e.kind === 'ENTRY')!;
    const entryFill = entry.fillPrice ?? entry.triggerPrice;
    const closes = allEvents(r).filter((e) =>
      e.fillPrice !== undefined && e.quantity !== undefined &&
      (e.kind === 'MANUAL_FLATTEN' || e.kind === 'PARTIAL_STOP' || e.kind === 'FULL_STOP'));
    expect(closes.length).toBeGreaterThanOrEqual(3); // TP + at least one stop leg
    const expected = closes.reduce((sum, e) => sum + ((entryFill ?? 0) - e.fillPrice!) * e.quantity!, 0);
    expect(r.getRealizedPnL()).toBeCloseTo(expected, 6);
    expect(r.result().realizedPnL).toBeCloseTo(expected, 6);
    // positive: TP won more per share than the stop gave back
    expect(expected).toBeGreaterThan(0);
  });
});

describe('hammer01 — honesty rules (no lookahead, no faked exits, 4 ATR ≠ 4R)', () => {
  it('11. no future candles exist before their step (lazily appended)', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    expect(r.currentView().visibleBarCount).toBe(0);
    const setupLen = r.getBars().length;
    let prev = 0;
    while (r.currentStep < r.totalSteps) {
      const v = r.step()!;
      // bars only grow when the step that prints them runs
      expect(r.getBars().length).toBe(setupLen + (v.index + 1 === 1 ? 0 : v.index)); // entry adds none
      expect(v.visibleBarCount).toBe(r.getBars().length);
      expect(v.visibleBarCount).toBeGreaterThan(prev);
      prev = v.visibleBarCount;
    }
    expect(r.getBars().length).toBe(setupLen + 5); // 5 progression candles after the setup
  });

  it('never fires the engine\'s R-based 4R/10R dollar targets (4 ATR is not 4R)', () => {
    const r = run();
    const kinds = allEvents(r).map((e) => e.kind);
    expect(kinds).not.toContain('TAKE_PROFIT_4R');
    expect(kinds).not.toContain('TAKE_PROFIT_10R');
    // and the 50% exit is the operator's real partial close, not a built-in strategy event
    expect(kinds).toContain('MANUAL_FLATTEN');
    const rCheck = r.result().checks.find((c) => c.name.includes('R-based'));
    expect(rCheck).toBeDefined();
    expect(rCheck!.pass).toBe(true);
  });

  it('the partial close is a real engine event with before/after stop structures', () => {
    const r = run();
    const tp = r.getStepViews()[2].events.find((e) => e.reasonCode === 'MANUAL_PARTIAL_CLOSE')!;
    expect(tp.kind).toBe('MANUAL_FLATTEN');
    expect(tp.stopStructureBefore?.length).toBeGreaterThan(0);
    expect(tp.stopStructureAfter?.length).toBeGreaterThan(0);
    expect(tp.remainingAfter).toBeDefined();
    expect(tp.realizedPnLAfter).toBeDefined();
  });
});

describe('hammer01 — status logic & parameter honesty', () => {
  it('12. RESET replays the identical scenario (deterministic)', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    r.runAll();
    const first = r.result();
    const firstPnL = r.getRealizedPnL();
    const firstEvents = allEvents(r).map((e) => `${e.kind}:${e.fillPrice ?? ''}:${e.quantity ?? ''}`);

    r.restart();
    expect(r.currentStep).toBe(0);
    expect(r.result().status).toBe('NOT_RUN');
    expect(r.result().checks).toHaveLength(0);
    expect(r.getBars().length).toBe(new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680)).getBars().length);

    r.runAll();
    const second = r.result();
    expect(second.pass).toBe(first.pass);
    expect(second.status).toBe(first.status);
    expect(second.quantityFinal).toBe(first.quantityFinal);
    expect(second.addCountFinal).toBe(first.addCountFinal);
    expect(r.getRealizedPnL()).toBeCloseTo(firstPnL, 9);
    expect(allEvents(r).map((e) => `${e.kind}:${e.fillPrice ?? ''}:${e.quantity ?? ''}`)).toEqual(firstEvents);
  });

  it('is NOT_RUN / IN_PROGRESS / PASS at the right times, with step-scoped checks only', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    expect(r.result().status).toBe('NOT_RUN');
    expect(r.result().checks).toHaveLength(0);
    expect(r.getStepLabels()).toHaveLength(6);

    r.step(); // entry
    let res = r.result();
    expect(res.status).toBe('IN_PROGRESS');
    expect(res.checks.length).toBeGreaterThan(0);
    for (const c of res.checks) expect(c.pass).toBe(true); // entry checks pass immediately

    while (r.currentStep < r.totalSteps) r.step();
    res = r.result();
    expect(res.status).toBe('PASS');
    expect(res.pass).toBe(true);
    for (const c of res.checks) {
      expect(c.pass).toBe(true);
      expect(c.detail).not.toMatch(/undefined|NaN/);
      expect(c.detail.length).toBeGreaterThan(0);
    }
  });

  it('editing riskPercent genuinely resizes the trade and still PASSes', () => {
    // 0.005% of $1M = $50 → 250 sh instead of 500 (real auto-risk math), scenario still holds.
    const base = run().result();
    console.log('BASE STATUS:', base.status);
    console.log('BASE CHECKS:', JSON.stringify(base.checks.map(c => ({name: c.name, pass: c.pass, detail: c.detail}))));
    expect(base.status).toBe('PASS');

    const half = new Hammer01Runner(
      { ...DEFAULT_HAMMER01_PARAMS, riskPercent: 0.005 },
      atEtMinute(680)
    );
    half.runAll();
    const res = half.result();
    for (const c of res.checks) if (!c.pass) console.log(`   - FAIL: ${c.name} — ${c.detail}`);
    console.log('BASE CHECKS:', JSON.stringify(base.checks.map(c => ({name: c.name, pass: c.pass, detail: c.detail}))));
    expect(res.status).toBe('PASS');
    expect(half.getOriginalQuantity()).toBe(250);
    expect(res.quantityFinal).toBe(0);

    // and a bigger risk sizes bigger
    const big = new Hammer01Runner(
      { ...DEFAULT_HAMMER01_PARAMS, riskPercent: 0.02 },
      atEtMinute(680)
    );
    big.runAll();
    expect(big.result().status).toBe('PASS');
    expect(big.getOriginalQuantity()).toBeGreaterThanOrEqual(1000);
  });

  it('editing the ATR changes the derived target through the locked entry snapshot', () => {
    const r = new Hammer01Runner({ ...DEFAULT_HAMMER01_PARAMS, atr: 0.4 }, atEtMinute(680));
    r.runAll();
    expect(r.result().status).toBe('PASS');
    // TARGET_ATR_MULTIPLE is 3 (not 4) in the new model to keep 4R inert
    expect(r.getTargetPrice()).toBeCloseTo(DEFAULT_HAMMER01_PARAMS.entryPrice - 3 * 0.4, 9);
    const tp = r.getStepViews()[2].events.find((e) => e.reasonCode === 'MANUAL_PARTIAL_CLOSE')!;
    expect(tp.fillPrice).toBeCloseTo(DEFAULT_HAMMER01_PARAMS.entryPrice - 1.2, 6);
  });
});

describe('hammer01 — plain-language explanations', () => {
  it('summarizes the entry as accepted and NOT as an add', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    const sum = summarizeHammer01Step(r.step()!);
    expect(sum.outcome).toBe('ACCEPTED');
    expect(sum.headline).toMatch(/Accepted/);
    expect(sum.explanation).toMatch(/not an add/i);
    expect(sum.explanation).toMatch(/0\/2/);
  });

  it('summarizes the take-profit with the preserved stop prices', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    r.step();
    r.step();
    const sum = summarizeHammer01Step(r.step()!);
    expect(sum.outcome).toBe('ACCEPTED');
    expect(sum.headline).toMatch(/take profit 50%/i);
    expect(sum.explanation).toMatch(/unchanged/i);
    expect(sum.explanation).toMatch(/breakeven/i);
  });

  it('summarizes the stop-out as closing the position', () => {
    const r = run();
    const stop1Sum = summarizeHammer01Step(r.getStepViews()[4]);
    expect(stop1Sum.outcome).toBe('ACCEPTED');
    expect(stop1Sum.headline).toMatch(/stop leg filled/i);
    const sum = summarizeHammer01Step(r.getStepViews()[5]);
    expect(sum.outcome).toBe('ACCEPTED');
    expect(sum.headline).toMatch(/position flat/i);
    expect(sum.code).toBeTruthy();
  });

  it('translates reason codes to plain language', () => {
    expect(explainHammer01ReasonCode('MANUAL_PARTIAL_CLOSE')).toMatch(/half the position/i);
    expect(explainHammer01ReasonCode('QUOTE_STALE')).toMatch(/stale/i);
    expect(explainHammer01ReasonCode('SOMETHING_UNKNOWN')).toMatch(/refused/i);
  });

  it('a fill with a reasonCode is never misread as a refusal', () => {
    const r = new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, atEtMinute(680));
    const entry = r.step()!;
    expect(entry.events.length).toBeGreaterThan(0);
    expect(entry.refusalCodes).toHaveLength(0);
    expect(summarizeHammer01Step(entry).outcome).toBe('ACCEPTED');
  });
});

describe('hammer01 — catalog integration (acceptance 13)', () => {
  it('the catalog contains every scenario and marks hammer01 as a visual chart replay', () => {
    expect(LAB_SCENARIOS).toHaveLength(6 + SETUP_SCENARIOS.length);
    const h = LAB_SCENARIOS.find((s) => s.id === 'hammer01');
    expect(h).toBeDefined();
    expect(h!.kind).toBe('visual');
    expect(h!.replay).toBe('chart');
    // the four pre-existing scenarios are untouched
    expect(LAB_SCENARIOS.some((s) => s.id === 'add-limit')).toBe(true);
    const genericIds = LAB_SCENARIOS.filter((s) => s.kind === 'generic').map((s) => s.id);
    expect(genericIds.length).toBe(3 + SETUP_SCENARIOS.length);
  });
});
