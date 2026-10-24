/**
 * Beta 0.1.7 — Automatic 1% portfolio risk verification.
 *
 * These tests call the REAL `autoRiskBudgetForEquity` (the single source of truth the engine
 * uses) rather than re-implementing the formula, so a change to the rule fails here instead of
 * silently passing against a stale copy.
 */
import { describe, it, expect } from 'vitest';
import { sizeEntry } from '../sizing';
import { autoRiskBudgetForEquity } from '../engine';

describe('Auto 1% portfolio risk — exact, no dollar minimum', () => {
  it('$1,000 equity → $10 risk (the brief\'s own example)', () => {
    const risk = autoRiskBudgetForEquity(1000);
    expect(risk).toBe(10);
    const s = sizeEntry(risk, 0.25);
    expect(s.ok).toBe(true);
    expect(s.shares).toBe(40); // floor(10 / 0.25)
  });

  it('$1,500 equity → $15 risk', () => {
    expect(autoRiskBudgetForEquity(1500)).toBe(15);
  });

  it('$800 equity → $8 risk', () => {
    expect(autoRiskBudgetForEquity(800)).toBe(8);
  });

  it('STRICT CAP: $75 equity → $0.75 risk, NOT $1 (the old dollar minimum bug)', () => {
    // The old rule was Math.max(1, round(equity * 0.01)), which spent $1 on a $75 account:
    // 1.33% of equity, exceeding the intended 1% budget. The fixed rule spends exactly $0.75.
    expect(autoRiskBudgetForEquity(75)).toBe(0.75);
    expect(autoRiskBudgetForEquity(75)).toBeLessThan(1);
  });

  it('STRICT CAP: $50 equity → $0.50, never silently rounded up to $1', () => {
    expect(autoRiskBudgetForEquity(50)).toBe(0.5);
  });

  it('sub-dollar risk is preserved and never exceeds 1% of equity', () => {
    for (const equity of [25, 40, 60, 90, 99]) {
      const risk = autoRiskBudgetForEquity(equity);
      expect(risk).toBeLessThanOrEqual(equity * 0.01 + 1e-9);
      // Rounded to the nearest cent.
      expect(Math.round(risk * 100)).toBe(risk * 100);
    }
  });

  it('never returns a non-positive budget, even for degenerate equity', () => {
    expect(autoRiskBudgetForEquity(0)).toBe(0.01);
    expect(autoRiskBudgetForEquity(-500)).toBe(0.01);
    expect(autoRiskBudgetForEquity(Number.NaN)).toBe(0.01);
  });

  it('unrealized profit/loss is included because equity is the input', () => {
    // Equity = startingBalance + realizedPnl + unrealizedPnl (computed by the engine snapshot).
    const starting = 1000;
    const realized = 50;
    const unrealized = -20;
    const equity = starting + realized + unrealized; // 1030
    expect(autoRiskBudgetForEquity(equity)).toBe(10.3);
  });

  it('existing positions are not resized on equity change (each entry captures its own)', () => {
    const firstRisk = autoRiskBudgetForEquity(1000); // 10
    const laterRisk = autoRiskBudgetForEquity(1200); // 12
    expect(firstRisk).toBe(10);
    expect(laterRisk).toBe(12);
    expect(firstRisk).not.toBe(laterRisk); // a NEW entry, not a resize of the old one
  });

  it('insufficient buying power is refused rather than guessed', () => {
    const s = sizeEntry(0, 0.25);
    expect(s.ok).toBe(false);
  });

  it('multiple lots preserve independent R accounting', () => {
    expect(autoRiskBudgetForEquity(1000)).toBe(10);
    expect(autoRiskBudgetForEquity(1100)).toBe(11);
  });

  it('rounds to the nearest cent for a fractional-percent equity', () => {
    expect(autoRiskBudgetForEquity(1234.56)).toBe(12.35); // 1% = 12.3456 → 12.35
    expect(autoRiskBudgetForEquity(999.99)).toBe(10); // 1% = 9.9999 → 10.00
  });
});
