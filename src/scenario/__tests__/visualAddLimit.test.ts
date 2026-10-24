/**
 * Paper Party — VISUAL ADD-LIMIT SCENARIO, deterministic verification.
 *
 * Proves the visual runner drives the REAL engine: entry, two real adds (DOUBLE then VWAP),
 * a refused third add with NO mutation, and that editing parameters changes actual engine
 * outcomes (not just labels).
 */

import { describe, expect, it } from 'vitest';
import {
  VisualAddLimitRunner,
  DEFAULT_VISUAL_PARAMS,
  explainReasonCode,
  summarizeStep,
} from '../visualAddLimit';
import { atEtMinute } from '../../paper/__tests__/fixtures';

function run(): VisualAddLimitRunner {
  const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
  r.runAll();
  return r;
}

describe('visual add-limit scenario', () => {
  it('runs entry -> add -> add -> refused and reports PASS', () => {
    const r = run();
    const result = r.result();
    for (const c of result.checks) {
      if (!c.pass) console.log(`   - FAIL: ${c.name} — ${c.detail}`);
    }
    expect(result.pass).toBe(true);
    expect(result.addCountFinal).toBe(2);
    expect(result.refusalCodes).toContain('ADD_LIMIT_EXCEEDED');
  });

  it('produces the expected add-count progression 0 -> 1 -> 2 -> 2', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step(); // entry
    expect(r.currentView().addCount).toBe(0);
    r.step(); // double
    expect(r.currentView().addCount).toBe(1);
    r.step(); // vwap add
    expect(r.currentView().addCount).toBe(2);
    r.step(); // refused
    expect(r.currentView().addCount).toBe(2);
  });

  it('the second add is a real VWAP add (VWAP_ADD event carries a vwap value)', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step();
    r.step();
    const vwapView = r.step();
    // The VWAP add path must be recorded as its OWN kind. Before the correction it was
    // mislabelled ADD and the §17 37.5/37.5/25 protection was never applied.
    const addEvent = vwapView!.events.find((e) => e.kind === 'VWAP_ADD');
    expect(addEvent).toBeDefined();
    // Only the VWAP add path records a vwap on the add event; a manual DOUBLE does not.
    expect(addEvent!.vwap).toBeGreaterThan(0);
    // §75/25: the WHOLE position is re-protected into exactly TWO groups after the
    // add — 75% NEW at the actual add fill ± 1 observed ATR, and 25% OLD at the most
    // protective valid pre-add stop. The old §17 VWAP±1ATR/±2ATR structure is GONE: a VWAP
    // add uses the SAME fill ± 1 ATR rule as every other add.
    const stops = vwapView!.position!.stops;
    const active = stops.filter((s) => s.active);
    expect(active).toHaveLength(2);
    expect(active.some((s) => s.kind === 'ADD_SHORT_ATR')).toBe(true);
    expect(active.some((s) => s.kind.startsWith('OLD_'))).toBe(true);
    expect(active.some((s) => s.kind === 'VWAP_1ATR')).toBe(false);
    expect(active.some((s) => s.kind === 'VWAP_2ATR')).toBe(false);
    const totalQty = active.reduce((a, s) => a + s.quantity, 0);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    expect(newLeg.quantity).toBe(Math.floor(totalQty * 0.75));
  });

  it('the refused third add changes neither quantity nor add count', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step();
    r.step();
    const after2 = r.step();
    const qty2 = after2!.position!.quantity;
    const refused = r.step();
    expect(refused!.position!.quantity).toBe(qty2);
    expect(refused!.addCount).toBe(2);
    expect(refused!.refusalCodes).toContain('ADD_LIMIT_EXCEEDED');
    expect(refused!.events.some((e) => e.reasonCode === 'ADD_LIMIT_EXCEEDED')).toBe(true);
  });

  it('reveals candles one step at a time and never shows future bars', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    const total = r.getBars().length;
    expect(r.currentView().visibleBarCount).toBe(0);
    let prev = 0;
    while (r.currentStep < r.totalSteps) {
      const v = r.step()!;
      expect(v.visibleBarCount).toBeGreaterThan(prev);
      expect(v.visibleBarCount).toBeLessThanOrEqual(total);
      prev = v.visibleBarCount;
    }
  });

  it('reset replays the identical scenario', () => {
    const r = run();
    const first = r.result();
    r.restart();
    expect(r.currentStep).toBe(0);
    r.runAll();
    const second = r.result();
    expect(second.pass).toBe(first.pass);
    expect(second.addCountFinal).toBe(first.addCountFinal);
    expect(second.quantityFinal).toBe(first.quantityFinal);
  });

  it('editing parameters changes actual engine outcomes', () => {
    const base = run().result();
    const baseQty = base.quantityFinal;

    // A much larger riskPercent sizes a bigger position through the REAL auto-risk math.
    const bigger = new VisualAddLimitRunner(
      { ...DEFAULT_VISUAL_PARAMS, riskPercent: 0.05 },
      atEtMinute(680)
    );
    bigger.runAll();
    expect(bigger.result().quantityFinal).toBeGreaterThan(baseQty);
  });

  it('a smaller riskPercent still completes PASS but sizes a genuinely smaller position', () => {
    // Proves an editable input changes the real engine outcome WITHOUT breaking the scenario:
    // entry 250 sh instead of 500, both adds still accepted, third still refused.
    const base = run().result();
    const small = new VisualAddLimitRunner(
      { ...DEFAULT_VISUAL_PARAMS, riskPercent: 0.005 },
      atEtMinute(680)
    );
    small.runAll();
    const res = small.result();
    expect(res.status).toBe('PASS');
    expect(res.quantityFinal).toBeGreaterThan(0);
    expect(res.quantityFinal).toBeLessThan(base.quantityFinal);
  });

  it('a DOUBLE whose incremental modeled risk exceeds 1R is refused (1R gate)', () => {
    // In the new model, the 1R gate uses dynamic 1R (based on riskPercent + balance), NOT riskUSD.
    // To trigger the 1R gate: use a small balance so 1R = $10 (floor), but with a larger ATR
    // so incremental modeled risk (openQty × observedATR) > 1R.
    // $1,000 balance, 1% riskPercent → 1R = max(10, 1000*0.01) = $10.
    // ATR 1.0 → sizes at capped 0.50 → 20 shares initial, observed ATR 1.0.
    // DOUBLE adds 20 shares × 1.0 observed ATR = $20 incremental > $10 1R → refused.
    const r = new VisualAddLimitRunner(
      { ...DEFAULT_VISUAL_PARAMS, startingBalanceUSD: 1_000, riskPercent: 1, atr: 1.0, riskUSD: 100 },
      atEtMinute(680)
    );
    r.step(); // entry
    const add1 = r.step()!;
    expect(add1.refusalCodes).toContain('DOUBLE_RISK_BUDGET_EXCEEDED');
    expect(add1.addCount).toBe(0);
  });
});

describe('scenario status logic', () => {
  it('is NOT_RUN before anything executes, with zero checks', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    const res = r.result();
    expect(res.status).toBe('NOT_RUN');
    // Nothing has run, so there must be NO assertion that could render a red ✗.
    expect(res.checks).toHaveLength(0);
    expect(res.pass).toBe(false);
    expect(r.completedSteps).toBe(0);
    expect(r.getStepLabels()).toHaveLength(4);
  });

  it('is IN_PROGRESS while steps remain — never a PASS/FAIL verdict', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step();
    expect(r.result().status).toBe('IN_PROGRESS');
    r.step();
    expect(r.result().status).toBe('IN_PROGRESS');
    r.step();
    // Three of four done: still no verdict, but the checks for the executed steps exist.
    const partial = r.result();
    expect(partial.status).toBe('IN_PROGRESS');
    expect(partial.pass).toBe(false);
    expect(partial.checks).toHaveLength(6);
    r.step();
    expect(r.result().status).toBe('PASS');
  });

  it('only ever contains checks for steps that HAVE executed', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step(); // entry only
    const res = r.result();
    // entry produces 2 checks; nothing about add 1, add 2 or the refusal may appear yet.
    expect(res.checks).toHaveLength(2);
    for (const c of res.checks) expect(c.pass).toBe(true);
    // No detail may ever leak an undefined "expected" value.
    for (const c of res.checks) expect(c.detail).not.toMatch(/undefined|NaN/);
  });

  it('never prints undefined in any check detail across the whole run', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    while (r.currentStep < r.totalSteps) r.step();
    for (const c of r.result().checks) {
      expect(c.detail).not.toMatch(/undefined|NaN/);
      expect(c.detail.length).toBeGreaterThan(0);
    }
    expect(r.result().status).toBe('PASS');
  });
});

describe('plain-language explanations', () => {
  it('translates ADD_LIMIT_EXCEEDED to the rule, not a token', () => {
    expect(explainReasonCode('ADD_LIMIT_EXCEEDED')).toBe('Third add rejected: maximum two adds per trade.');
  });

  it('translates the other refusal codes too', () => {
    expect(explainReasonCode('DOUBLE_RISK_BUDGET_EXCEEDED')).toMatch(/risk budget/i);
    expect(explainReasonCode('SOMETHING_UNKNOWN')).toMatch(/refused/i);
  });

  it('summarizes the entry as accepted and NOT as an add', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    const entry = r.step()!;
    const sum = summarizeStep(entry);
    expect(sum.outcome).toBe('ACCEPTED');
    expect(sum.headline).toMatch(/Accepted/);
    expect(sum.explanation).toMatch(/not an add/i);
    expect(sum.explanation).toMatch(/0\/2/);
  });

  it('summarizes both successful adds as accepted with the running count', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step();
    expect(summarizeStep(r.step()!).headline).toMatch(/add 1\/2 filled/);
    expect(summarizeStep(r.step()!).headline).toMatch(/add 2\/2 filled/);
  });

  it('summarizes the third add as REFUSED with the human sentence first', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.runAll();
    const refused = r.getStepViews()[3];
    const sum = summarizeStep(refused);
    expect(sum.outcome).toBe('REFUSED');
    expect(sum.headline).toBe('Third add rejected: maximum two adds per trade.');
    // The raw token stays available for expandable technical details.
    expect(sum.code).toBe('ADD_LIMIT_EXCEEDED');
    expect(sum.raw).toMatch(/already has 2\/2 adds/);
  });

  it('a successful fill is never misread as a refusal just because it has a reasonCode', () => {
    const r = new VisualAddLimitRunner(DEFAULT_VISUAL_PARAMS, atEtMinute(680));
    r.step();
    const add1 = r.step()!;
    expect(add1.events.length).toBeGreaterThan(0);
    // Fills carry reasonCodes too (MANUAL_DOUBLE / VWAP_ADD) but are NOT refusals.
    expect(add1.refusalCodes).toHaveLength(0);
    expect(add1.events.every((e) => e.reasonCode.length > 0)).toBe(true);
    expect(summarizeStep(add1).outcome).toBe('ACCEPTED');
  });
});
