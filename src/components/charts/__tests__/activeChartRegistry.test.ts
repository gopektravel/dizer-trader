/// <reference types="node" />
/**
 * Beta 0.1.9 — ACTIVE-CHART REGISTRY.
 *
 * Keyboard navigation must go to the chart the user last touched, and charts must unregister
 * cleanly (a symbol change remounts them) without leaving a stale target behind.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  getActiveChartId,
  getActiveChartTarget,
  registerChartTarget,
  resetChartTargetsForTest,
  setActiveChart,
  subscribeActiveChart,
} from '../activeChartRegistry';

const target = (id: string) => ({ id, zoom: () => {}, scroll: () => {}, scrollFast: () => {} });

beforeEach(() => {
  resetChartTargetsForTest();
});

describe('active chart registry', () => {
  it('routes to the last chart touched', () => {
    registerChartTarget(target('1 MINUTE'));
    registerChartTarget(target('10 MINUTE'));
    registerChartTarget(target('DAILY'));
    expect(getActiveChartId()).toBe('1 MINUTE');
    setActiveChart('10 MINUTE');
    expect(getActiveChartId()).toBe('10 MINUTE');
    expect(getActiveChartTarget()?.id).toBe('10 MINUTE');
  });

  it('marks itself active on re-registration', () => {
    registerChartTarget(target('1 MINUTE'));
    setActiveChart('DAILY');
    const daaily = target('DAILY');
    registerChartTarget(daaily);
    expect(getActiveChartId()).toBe('DAILY');
  });

  it('unregistering the active chart leaves no stale target', () => {
    const un1 = registerChartTarget(target('1 MINUTE'));
    const un2 = registerChartTarget(target('DAILY'));
    un1();
    expect(getActiveChartId()).toBe('DAILY');
    setActiveChart('DAILY');
    un2();
    expect(getActiveChartTarget()).toBeNull();
  });

  it('notifies active-chart subscribers', () => {
    let notifications = 0;
    const unsubscribe = subscribeActiveChart(() => {
      notifications += 1;
    });
    registerChartTarget(target('1 MINUTE'));
    registerChartTarget(target('DAILY'));
    expect(notifications).toBe(0);
    setActiveChart('DAILY');
    expect(notifications).toBe(1);
    // Setting the same chart again does not notify.
    setActiveChart('DAILY');
    expect(notifications).toBe(1);
    unsubscribe();
  });

  it('has no active chart before any interaction', () => {
    expect(getActiveChartId()).toBeNull();
    expect(getActiveChartTarget()).toBeNull();
  });
});
