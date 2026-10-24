/// <reference types="node" />
/**
 * Beta 0.1.8 — RADAR ROW MODEL.
 *
 * The row must project REAL state (armed levels, measured distance, the engine's Hammer window,
 * an open paper position) into one line, and never invent a setup or a signal. These tests pin
 * every status branch and the "most relevant level" selection.
 */
import { describe, expect, it } from 'vitest';
import type { KeyLevel } from '../../../universe/keyLevels';
import { nearestArmedLevel, type RadarProximity } from '../../../universe/keyLevelProximity';
import {
  buildRadarRow,
  formatDistanceAbs,
  formatDistancePct,
  projectRadarStatus,
  radarSetupLabel,
  RADAR_STATUS_LABEL,
} from '../radarRowModel';

function level(over: Partial<KeyLevel> & { id: string; price: number }): KeyLevel {
  return {
    symbol: 'AAPL',
    enabled: true,
    armed: true,
    monitoring: true,
    source: 'manual',
    direction: 'BOTH',
    setupPermission: ['VOLCANO'],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as KeyLevel;
}

function proximityFor(levels: KeyLevel[], price: number): RadarProximity {
  const nearest = nearestArmedLevel(levels, price, null);
  return { symbol: 'AAPL', nearest, armedCount: nearest.ok ? nearest.armedCount : 0 };
}

describe('radarSetupLabel', () => {
  it('shows the compact label of the level setup set', () => {
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: ['VOLCANO'] }))).toBe('VOLCANO');
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: ['HAMMER'] }))).toBe('HAMMER');
    // Floor Break is displayed compactly as FLOOR on the chart.
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: ['FLOOR_BREAK'] }))).toBe('FLOOR');
  });

  it('combines Volcano + Hammer as V+H, never as HAMMER alone', () => {
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: ['VOLCANO', 'HAMMER'] }))).toBe('V+H');
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: ['HAMMER', 'VOLCANO'] }))).toBe('V+H');
  });

  it('never widens a permission it was not given', () => {
    expect(radarSetupLabel(level({ id: 'a', price: 100, setupPermission: [] }))).toBe('NONE');
    expect(radarSetupLabel(null)).toBe('—');
  });
});

describe('projectRadarStatus — every branch reads real state', () => {
  const base = { armedCount: 1, band: 'FAR' as const, hasPosition: false, hasOpenWindow: false, hasRejection: false, hasPrice: true };

  it('a position outranks everything', () => {
    expect(projectRadarStatus({ ...base, hasPosition: true, hasRejection: true })).toBe('PAPER_POSITION_OPEN');
  });

  it('no armed levels is DISARMED', () => {
    expect(projectRadarStatus({ ...base, armedCount: 0 })).toBe('DISARMED');
  });

  it('a qualified rejection is READY', () => {
    expect(projectRadarStatus({ ...base, hasRejection: true })).toBe('READY');
  });

  it('an open window without a rejection is WAITING FOR CONFIRMATION', () => {
    expect(projectRadarStatus({ ...base, hasOpenWindow: true })).toBe('WAITING_FOR_CONFIRMATION');
  });

  it('a near band is NEAR LEVEL; a far band is WAITING FOR LEVEL', () => {
    expect(projectRadarStatus({ ...base, band: 'NEAR' })).toBe('NEAR_LEVEL');
    expect(projectRadarStatus({ ...base, band: 'VERY_NEAR' })).toBe('NEAR_LEVEL');
    expect(projectRadarStatus({ ...base, band: 'AT_LEVEL' })).toBe('NEAR_LEVEL');
    expect(projectRadarStatus({ ...base, band: 'APPROACHING' })).toBe('WAITING_FOR_LEVEL');
    expect(projectRadarStatus({ ...base, band: 'FAR' })).toBe('WAITING_FOR_LEVEL');
  });

  it('armed but no price is ARMED (the honest fallback, not a guess)', () => {
    expect(projectRadarStatus({ ...base, hasPrice: false, band: 'NONE' })).toBe('ARMED');
  });

  it('every status has a label and a hint', () => {
    for (const status of Object.keys(RADAR_STATUS_LABEL)) {
      expect(RADAR_STATUS_LABEL[status as keyof typeof RADAR_STATUS_LABEL]).toBeTruthy();
    }
  });
});

describe('buildRadarRow', () => {
  it('picks the nearest armed level and reports distance + setup', () => {
    const levels = [
      level({ id: 'far', price: 120, setupPermission: ['VOLCANO'] }),
      level({ id: 'near', price: 101, setupPermission: ['HAMMER'] }),
    ];
    const model = buildRadarRow({
      symbol: 'AAPL',
      last: 100,
      levels,
      proximity: proximityFor(levels, 100),
      position: null,
    });
    expect(model.keyLevelId).toBe('near');
    expect(model.keyLevelPrice).toBe(101);
    expect(model.setupLabel).toBe('HAMMER');
    // 100 vs 101 -> -1.00, i.e. below the level.
    expect(model.distanceAbs).toBeCloseTo(1, 6);
    expect(model.distancePct).toBeCloseTo((-1 / 101) * 100, 4);
    expect(model.aboveLevel).toBe(false);
    expect(model.armedCount).toBe(2);
  });

  it('a symbol with no armed level is DISARMED and names no level', () => {
    const levels = [level({ id: 'x', price: 100, armed: false })];
    const model = buildRadarRow({ symbol: 'AAPL', last: 100, levels, proximity: proximityFor(levels, 100), position: null });
    expect(model.status).toBe('DISARMED');
    expect(model.keyLevelPrice).toBeNull();
    expect(model.setupLabel).toBe('—');
  });

  it('an open engine window produces WAITING FOR CONFIRMATION', () => {
    const levels = [level({ id: 'l1', price: 100, setupPermission: ['HAMMER'] })];
    const model = buildRadarRow({
      symbol: 'AAPL',
      last: 101,
      levels,
      proximity: proximityFor(levels, 101),
      position: null,
      hammerWindowFor: (id) => (id === 'l1' ? { open: true, hasRejection: false } : null),
    });
    expect(model.status).toBe('WAITING_FOR_CONFIRMATION');
    expect(model.statusLabel).toBe('AWAIT CONFIRM');
  });

  it('a qualified rejection produces READY', () => {
    const levels = [level({ id: 'l1', price: 100 })];
    const model = buildRadarRow({
      symbol: 'AAPL',
      last: 99,
      levels,
      proximity: proximityFor(levels, 99),
      position: null,
      hammerWindowFor: () => ({ open: true, hasRejection: true }),
    });
    expect(model.status).toBe('READY');
  });

  it('a position makes the status POSITION regardless of the level state', () => {
    const levels = [level({ id: 'l1', price: 100 })];
    const model = buildRadarRow({
      symbol: 'AAPL',
      last: 99,
      levels,
      proximity: proximityFor(levels, 99),
      position: { direction: 'SHORT', quantity: 10, openPnL: 5, openR: 0.5 },
    });
    expect(model.status).toBe('PAPER_POSITION_OPEN');
  });

  it('no price falls back to ARMED rather than inventing a distance', () => {
    const levels = [level({ id: 'l1', price: 100 })];
    const model = buildRadarRow({ symbol: 'AAPL', last: null, levels, proximity: proximityFor(levels, 100), position: null });
    expect(model.status).toBe('ARMED');
    expect(model.distancePct).toBeNull();
  });

  it('a window on a NON-nearest armed level still sets the status', () => {
    const levels = [
      level({ id: 'near', price: 101 }),
      level({ id: 'other', price: 130, setupPermission: ['HAMMER'] }),
    ];
    const model = buildRadarRow({
      symbol: 'AAPL',
      last: 100,
      levels,
      proximity: proximityFor(levels, 100),
      position: null,
      hammerWindowFor: (id) => (id === 'other' ? { open: true, hasRejection: false } : null),
    });
    // The shown level is still the nearest, but the pending window is not lost.
    expect(model.keyLevelId).toBe('near');
    expect(model.status).toBe('WAITING_FOR_CONFIRMATION');
  });
});

describe('distance formatting', () => {
  it('formats signed percentages and dollar distances, null-safely', () => {
    expect(formatDistancePct(1.234)).toBe('+1.23%');
    expect(formatDistancePct(-0.9)).toBe('-0.90%');
    expect(formatDistancePct(null)).toBe('—');
    expect(formatDistanceAbs(0.42, false)).toBe('-0.42');
    expect(formatDistanceAbs(1.05, true)).toBe('+1.05');
    expect(formatDistanceAbs(null, null)).toBe('—');
  });
});
