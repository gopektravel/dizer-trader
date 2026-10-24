/// <reference types="node" />
/**
 * PHASE 4 (Beta 0.1.15) — Paper Settings edit rules.
 *
 * These pin the pure decisions the Settings panel makes when the trader edits the starting
 * balance or the automatic risk percentage: what parses, what is clamped, and WHEN a change
 * that alters existing paper state must be confirmed first.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_RISK_PERCENT,
  MIN_RISK_PERCENT,
  clampRiskPercent,
  needsStartingBalanceConfirmation,
  parseMoneyInput,
  parsePercentInput,
} from '../settingsEdit';

describe('clampRiskPercent', () => {
  it('keeps an in-range percentage', () => {
    expect(clampRiskPercent(1)).toBe(1);
    expect(clampRiskPercent(2.5)).toBe(2.5);
  });

  it('clamps to the supported range', () => {
    expect(clampRiskPercent(0)).toBe(1); // fail safe to the historical default
    expect(clampRiskPercent(-3)).toBe(1);
    expect(clampRiskPercent(Number.NaN)).toBe(1);
    expect(clampRiskPercent(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampRiskPercent(1000)).toBe(MAX_RISK_PERCENT);
    expect(clampRiskPercent(0.0001)).toBe(MIN_RISK_PERCENT);
  });
});

describe('parseMoneyInput', () => {
  it('accepts the shapes a person types', () => {
    expect(parseMoneyInput('1000')).toBe(1000);
    expect(parseMoneyInput(' 250 ')).toBe(250);
    expect(parseMoneyInput('$1,000.50')).toBe(1000.5);
    expect(parseMoneyInput('0.99')).toBe(0.99);
  });

  it('rejects anything that is not a positive amount', () => {
    expect(parseMoneyInput('')).toBeNull();
    expect(parseMoneyInput('abc')).toBeNull();
    expect(parseMoneyInput('0')).toBeNull();
    expect(parseMoneyInput('-5')).toBeNull();
    expect(parseMoneyInput('Infinity')).toBeNull();
  });
});

describe('parsePercentInput', () => {
  it('accepts a positive percentage within range', () => {
    expect(parsePercentInput('1')).toBe(1);
    expect(parsePercentInput('0.5%')).toBe(0.5);
    expect(parsePercentInput('100')).toBe(100);
  });

  it('rejects zero, negatives and anything over 100%', () => {
    expect(parsePercentInput('0')).toBeNull();
    expect(parsePercentInput('-1')).toBeNull();
    expect(parsePercentInput('100.01')).toBeNull();
    expect(parsePercentInput('')).toBeNull();
    expect(parsePercentInput('nope')).toBeNull();
  });
});

describe('needsStartingBalanceConfirmation', () => {
  it('does not prompt when the account has no activity', () => {
    expect(needsStartingBalanceConfirmation(0, 0, 0)).toBe(false);
  });

  it('prompts once there is anything worth protecting', () => {
    expect(needsStartingBalanceConfirmation(0, 1, 0)).toBe(true);
    expect(needsStartingBalanceConfirmation(0, 0, 3)).toBe(true);
    expect(needsStartingBalanceConfirmation(12.5, 0, 0)).toBe(true);
    expect(needsStartingBalanceConfirmation(-4, 0, 0)).toBe(true);
  });
});
