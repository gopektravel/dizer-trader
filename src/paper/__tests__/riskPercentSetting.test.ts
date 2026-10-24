/// <reference types="node" />
/**
 * PHASE 4 (Beta 0.1.15) — the editable automatic-risk percentage.
 *
 * The long-standing rule was a hard-coded 1% of equity per new entry. Settings can now tune
 * that percentage. These pin: the default is unchanged (1%), the budget is a real percent,
 * a bad percentage fails safe to 1% (never to a 0% budget that would refuse every entry),
 * a nested settings patch does not drop sibling time rules, and the value survives
 * persistence.
 */
import { describe, expect, it } from 'vitest';
import { autoRiskBudgetForEquity, PaperExecutionEngine } from '../engine';
import { sanitizePersistedState } from '../persistence';

describe('autoRiskBudgetForEquity with a configurable percent', () => {
  it('keeps the historical 1% default', () => {
    expect(autoRiskBudgetForEquity(1000)).toBe(10);
    expect(autoRiskBudgetForEquity(75)).toBe(0.75);
    expect(autoRiskBudgetForEquity(1000, 1)).toBe(10);
  });

  it('scales with the configured percentage', () => {
    expect(autoRiskBudgetForEquity(1000, 2)).toBe(20);
    expect(autoRiskBudgetForEquity(1000, 0.5)).toBe(5);
    expect(autoRiskBudgetForEquity(2500, 2)).toBe(50);
  });

  it('fails safe to 1% for a non-positive percentage, never to 0%', () => {
    expect(autoRiskBudgetForEquity(1000, 0)).toBe(10);
    expect(autoRiskBudgetForEquity(1000, -1)).toBe(10);
    expect(autoRiskBudgetForEquity(1000, Number.NaN)).toBe(10);
  });
});

describe('PaperExecutionEngine.riskPercent', () => {
  it('defaults to 1 and is settable through updateSettings', () => {
    const engine = new PaperExecutionEngine();
    expect(engine.getSettings().riskPercent).toBe(1);
    engine.updateSettings({ riskPercent: 2 });
    expect(engine.getSettings().riskPercent).toBe(2);
  });

  it('a nested timeRules patch never drops the other time rules', () => {
    const engine = new PaperExecutionEngine();
    const before = engine.getSettings().timeRules;
    expect(before.entriesEnabled).toBe(true);
    engine.updateSettings({ timeRules: { entriesEnabled: false } });
    const after = engine.getSettings().timeRules;
    expect(after.entriesEnabled).toBe(false);
    expect(after.floorBreakCutoffEtMinute).toBe(before.floorBreakCutoffEtMinute);
    expect(after.newTradesCutoffEtMinute).toBe(before.newTradesCutoffEtMinute);
    // and the risk percentage is untouched by an unrelated patch
    expect(engine.getSettings().riskPercent).toBe(1);
  });
});

describe('persistence of riskPercent', () => {
  it('defaults a legacy payload (no riskPercent) to 1', () => {
    const out = sanitizePersistedState({
      version: 1,
      savedAtMs: 0,
      settings: { startingBalanceUSD: 1000, riskUSD: 10 },
    });
    expect(out?.settings.riskPercent).toBe(1);
  });

  it('clamps a corrupt value into the supported range', () => {
    const huge = sanitizePersistedState({
      version: 1,
      savedAtMs: 0,
      settings: { startingBalanceUSD: 1000, riskUSD: 10, riskPercent: 5000 },
    });
    expect(huge?.settings.riskPercent).toBe(100);

    const negative = sanitizePersistedState({
      version: 1,
      savedAtMs: 0,
      settings: { startingBalanceUSD: 1000, riskUSD: 10, riskPercent: -3 },
    });
    expect(negative?.settings.riskPercent).toBe(1);
  });
});
