/**
 * ARMED KEY LEVEL — domain tests.
 *
 * The rule under test is a domain rule, not a UI one: a TICKER is not armed, a LEVEL is.
 * A ticker holds many levels, each with its own stable identity, its own direction
 * permission (LONG / SHORT / BOTH), its own armed flag and its own monitoring flag, and
 * none of them may disturb any other.
 *
 * Also asserted here, because they are the two couplings that would silently destroy user
 * configuration:
 *   - RADAR MEMBERSHIP IS NOT ARMED CONFIGURATION, and
 *   - THE RADAR'S DAILY RESET CANNOT DESTROY ARMED LEVELS.
 *
 * Everything runs against the REAL non-React stores with in-memory persistence, so the
 * persisted shape is part of what is verified (the level is re-read from storage, not
 * from a cached field).
 */

import { describe, expect, it } from 'vitest';
import { KeyLevelStore, KEY_LEVEL_DIRECTIONS, PROXIMITY_DERIVABLE_PHASES } from '../keyLevels';
import { createMemoryKeyLevelPersistence } from '../keyLevelPersistence';
import { RadarDayStore, RADAR_DAY_STORAGE_KEY, RADAR_DAY_TIME_ZONE } from '../radarDay';
import { nearestArmedLevelIn, type ArmedLevelWorld } from '../keyLevelProximity';

function freshStore(initialRaw: string | null = null): KeyLevelStore {
  return new KeyLevelStore(createMemoryKeyLevelPersistence(initialRaw));
}

/** Re-open from the same raw payload, proving the fields really round-trip. */
function reload(store: KeyLevelStore): KeyLevelStore {
  return new KeyLevelStore(createMemoryKeyLevelPersistence(JSON.stringify(store.getSnapshot())));
}

function radarStore(symbols: readonly string[] = []) {
  const map = new Map<string, string>();
  const persistence = {
    load: () => map.get(RADAR_DAY_STORAGE_KEY) ?? null,
    save: (raw: string) => {
      map.set(RADAR_DAY_STORAGE_KEY, raw);
    },
  };
  // A fixed ET instant keeps "today" stable across the run.
  const store = new RadarDayStore(persistence, {
    now: () => Date.parse('2026-10-01T14:00:00Z'),
    timeZone: RADAR_DAY_TIME_ZONE,
  });
  for (const symbol of symbols) store.add(symbol);
  return { store, map };
}

// ---------------------------------------------------------------------------

describe('one level, one ticker', () => {
  it('creates an unarmed, unmonitored, BOTH-direction level by default', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5);
    const [level] = store.getKeyLevels('AAPL');
    expect(level.armed).toBe(false);
    expect(level.monitoring).toBe(false);
    expect(level.direction).toBe('BOTH');
    expect(store.getArmedLevels('AAPL')).toHaveLength(0);
    expect(store.getMonitoringSymbols()).toHaveLength(0);
  });

  it('arms one level and starts monitoring exactly that level', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5);
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.setKeyLevelArmed('AAPL', id, true)).toEqual({ ok: true });
    const [level] = store.getKeyLevels('AAPL');
    expect(level.armed).toBe(true);
    expect(level.monitoring).toBe(true);
    expect(store.getArmedLevels('AAPL')).toHaveLength(1);
  });

  it('survives a persistence round-trip with every arming field intact', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5, 'prior vwap');
    const id = store.getKeyLevels('AAPL')[0].id;
    store.setKeyLevelArmed('AAPL', id, true);
    store.setKeyLevelDirection('AAPL', id, 'SHORT');
    const restored = reload(store).getKeyLevels('AAPL')[0];
    expect(restored).toMatchObject({
      id,
      symbol: 'AAPL',
      price: 332.5,
      label: 'prior vwap',
      armed: true,
      monitoring: true,
      direction: 'SHORT',
    });
  });

  it('upgrades a pre-arming (version 1) payload WITHOUT losing or arming anything', () => {
    // Exactly the shape an older build wrote: no direction/armed/monitoring/strategyRef.
    const legacy = JSON.stringify({
      version: 1,
      symbolLevels: {
        AAPL: [
          { id: 'legacy-1', price: 100.5, label: 'gap fill', enabled: true, source: 'manual', createdAt: 1, updatedAt: 2 },
        ],
      },
    });
    const store = new KeyLevelStore(createMemoryKeyLevelPersistence(legacy));
    const [level] = store.getKeyLevels('AAPL');
    expect(level).toBeDefined();
    // Nothing destroyed...
    expect(level.price).toBe(100.5);
    expect(level.label).toBe('gap fill');
    expect(level.id).toBe('legacy-1');
    // ...and nothing silently armed.
    expect(level.armed).toBe(false);
    expect(level.monitoring).toBe(false);
    expect(level.direction).toBe('BOTH');
    expect(level.strategyRef).toBeUndefined();
  });

  it('coerces an unknown stored direction to BOTH rather than dropping the level', () => {
    const raw = JSON.stringify({
      version: 1,
      symbolLevels: { AAPL: [{ id: 'x', price: 10, enabled: true, direction: 'UP_ONLY', createdAt: 0, updatedAt: 0 }] },
    });
    const [level] = new KeyLevelStore(createMemoryKeyLevelPersistence(raw)).getKeyLevels('AAPL');
    expect(level.direction).toBe('BOTH');
  });

  it('re-derives monitoring from armed on load, so monitoring => armed always holds', () => {
    // A hand-edited payload claiming to monitor an unarmed level must not survive as such.
    const raw = JSON.stringify({
      version: 2,
      symbolLevels: { AAPL: [{ id: 'x', price: 10, enabled: true, armed: false, monitoring: true, direction: 'LONG', createdAt: 0, updatedAt: 0 }] },
    });
    const [level] = new KeyLevelStore(createMemoryKeyLevelPersistence(raw)).getKeyLevels('AAPL');
    expect(level.monitoring).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('multiple levels on one ticker', () => {
  it('holds several levels and gives each an INDEPENDENT stable id', () => {
    const store = freshStore();
    store.addKeyLevel('MSFT', 510);
    store.addKeyLevel('MSFT', 495);
    store.addKeyLevel('MSFT', 525);
    const ids = store.getKeyLevels('MSFT').map((l) => l.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(store.getKeyLevels('MSFT').map((l) => l.price)).toEqual([510, 495, 525]);
  });

  it('arming ONE level does not arm another on the same ticker', () => {
    const store = freshStore();
    store.addKeyLevel('MSFT', 510);
    store.addKeyLevel('MSFT', 495);
    const [first, second] = store.getKeyLevels('MSFT');
    store.setKeyLevelArmed('MSFT', first.id, true);
    expect(store.getKeyLevel('MSFT', first.id)?.armed).toBe(true);
    expect(store.getKeyLevel('MSFT', second.id)?.armed).toBe(false);
    expect(store.getKeyLevel('MSFT', second.id)?.monitoring).toBe(false);
  });

  it('arming one level on one ticker does not arm a level on another ticker', () => {
    const store = freshStore();
    store.addKeyLevel('MSFT', 510);
    store.addKeyLevel('AAPL', 332.5);
    const msft = store.getKeyLevels('MSFT')[0];
    store.setKeyLevelArmed('MSFT', msft.id, true);
    expect(store.getArmedLevels('AAPL')).toHaveLength(0);
    expect(store.getMonitoringSymbols()).toEqual(['MSFT']);
  });

  it('DISARMING a level does not delete it (price, label and direction survive)', () => {
    const store = freshStore();
    store.addKeyLevel('MSFT', 510, 'prior vwap');
    const id = store.getKeyLevels('MSFT')[0].id;
    store.setKeyLevelArmed('MSFT', id, true);
    store.setKeyLevelDirection('MSFT', id, 'LONG');

    expect(store.setKeyLevelArmed('MSFT', id, false)).toEqual({ ok: true });
    const level = store.getKeyLevel('MSFT', id);
    // Still there, still the same level, still the user's configuration.
    expect(level).not.toBeNull();
    expect(store.getKeyLevels('MSFT')).toHaveLength(1);
    expect(level).toMatchObject({ id, price: 510, label: 'prior vwap', direction: 'LONG', armed: false });
    // Monitoring stops with arming.
    expect(level?.monitoring).toBe(false);

    // Re-arming restores exactly what was configured.
    store.setKeyLevelArmed('MSFT', id, true);
    expect(store.getKeyLevel('MSFT', id)).toMatchObject({ price: 510, direction: 'LONG', armed: true, monitoring: true });
  });

  it('keeps per-symbol isolation', () => {
    const store = freshStore();
    store.addKeyLevel('MSFT', 510);
    store.addKeyLevel('AAPL', 332.5);
    const aapl = store.getKeyLevels('AAPL')[0];
    store.setKeyLevelArmed('AAPL', aapl.id, true);
    expect(store.getArmedLevels('MSFT')).toHaveLength(0);
    expect(store.getArmedLevels('AAPL')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe('direction permission (LONG / SHORT / BOTH)', () => {
  it('exposes exactly the three permissions', () => {
    expect([...KEY_LEVEL_DIRECTIONS]).toEqual(['LONG', 'SHORT', 'BOTH']);
  });

  it.each(['LONG', 'SHORT', 'BOTH'] as const)('stores %s on a level independently', (direction) => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5);
    store.addKeyLevel('AAPL', 340);
    const [first, second] = store.getKeyLevels('AAPL');
    store.setKeyLevelDirection('AAPL', first.id, direction);
    store.setKeyLevelArmed('AAPL', first.id, true);
    expect(store.getKeyLevel('AAPL', first.id)?.direction).toBe(direction);
    // The sibling level is untouched — permissions are per level, not per ticker.
    expect(store.getKeyLevel('AAPL', second.id)?.direction).toBe('BOTH');
  });

  it('rejects an invalid direction without mutating', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5);
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.setKeyLevelDirection('AAPL', id, 'UP_ONLY' as never)).toEqual({
      ok: false,
      reason: 'INVALID_DIRECTION',
    });
    expect(store.getKeyLevel('AAPL', id)?.direction).toBe('BOTH');
  });

  it('stores a reserved strategy reference and validates its length', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 332.5);
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.setKeyLevelStrategyRef('AAPL', id, 'gap-reclaim')).toEqual({ ok: true });
    expect(store.getKeyLevel('AAPL', id)?.strategyRef).toBe('gap-reclaim');
    expect(store.setKeyLevelStrategyRef('AAPL', id, '  ')).toEqual({ ok: true });
    expect(store.getKeyLevel('AAPL', id)?.strategyRef).toBeUndefined();
    expect(store.setKeyLevelStrategyRef('AAPL', id, 'x'.repeat(65))).toEqual({
      ok: false,
      reason: 'INVALID_STRATEGY_REF',
    });
  });

  it('exposes a strategy lifecycle as TYPES ONLY — the derivable whitelist excludes every engine state', () => {
    // No transition is implemented, so the only phases any function may report are these.
    expect([...PROXIMITY_DERIVABLE_PHASES]).toEqual(['DISARMED', 'WATCHING', 'APPROACHING', 'AT_LEVEL']);
    for (const engineState of ['SETUP', 'IN_TRADE', 'IN_POSITION', 'ENTRY', 'MANAGING', 'EXITED']) {
      expect(PROXIMITY_DERIVABLE_PHASES).not.toContain(engineState);
    }
  });
});

// ---------------------------------------------------------------------------

describe('radar membership is NOT armed configuration', () => {
  it('a symbol can sit on the radar with no armed level at all', () => {
    const levels = freshStore();
    const { store: radar } = radarStore();
    radar.add('MSFT');
    expect(radar.getSymbols()).toEqual(['MSFT']);
    expect(levels.getKeyLevels('MSFT')).toHaveLength(0);
    expect(levels.getArmedLevels('MSFT')).toHaveLength(0);
  });

  it('an armed level does not put its symbol on the radar', () => {
    const levels = freshStore();
    const { store: radar } = radarStore();
    levels.addKeyLevel('MSFT', 510);
    const id = levels.getKeyLevels('MSFT')[0].id;
    levels.setKeyLevelArmed('MSFT', id, true);
    expect(radar.getSymbols()).toEqual([]);
  });

  it('the radar DAILY RESET does not destroy persistent armed levels', () => {
    const levels = freshStore();
    levels.addKeyLevel('MSFT', 510);
    levels.addKeyLevel('AAPL', 332.5);
    const msft = levels.getKeyLevels('MSFT')[0];
    const aapl = levels.getKeyLevels('AAPL')[0];
    levels.setKeyLevelArmed('MSFT', msft.id, true);
    levels.setKeyLevelDirection('MSFT', msft.id, 'BOTH');
    levels.setKeyLevelDirection('AAPL', aapl.id, 'SHORT');

    // Day 1: both on the radar.
    const day1 = radarStore(['MSFT', 'AAPL']);
    expect(day1.store.getSymbols()).toEqual(['MSFT', 'AAPL']);

    // Day 2: a NEW trading day. The radar expires to empty...
    const day2 = new RadarDayStore(
      {
        load: () => day1.map.get(RADAR_DAY_STORAGE_KEY) ?? null,
        save: (raw: string) => {
          day1.map.set(RADAR_DAY_STORAGE_KEY, raw);
        },
      },
      { now: () => Date.parse('2026-10-02T14:00:00Z'), timeZone: RADAR_DAY_TIME_ZONE }
    );
    expect(day2.getSymbols()).toEqual([]);

    // ...while the persistent arm configuration is completely untouched.
    expect(levels.getKeyLevel('MSFT', msft.id)).toMatchObject({ armed: true, monitoring: true, direction: 'BOTH' });
    expect(levels.getKeyLevel('AAPL', aapl.id)).toMatchObject({ armed: false, direction: 'SHORT' });
    expect(levels.getMonitoringSymbols()).toEqual(['MSFT']);
  });

  it('removing a symbol from the radar does not disarm its levels', () => {
    const levels = freshStore();
    levels.addKeyLevel('MSFT', 510);
    const id = levels.getKeyLevels('MSFT')[0].id;
    levels.setKeyLevelArmed('MSFT', id, true);
    const { store: radar } = radarStore(['MSFT']);
    radar.remove('MSFT');
    expect(radar.getSymbols()).toEqual([]);
    expect(levels.getKeyLevel('MSFT', id)).toMatchObject({ armed: true, monitoring: true });
  });
});

// ---------------------------------------------------------------------------

describe('multi-symbol monitoring is independent of the displayed chart', () => {
  const seed = () => {
    const store = freshStore();
    for (const [symbol, price] of [['MSFT', 510], ['AAPL', 332.5], ['NVDA', 188.2]] as const) {
      store.addKeyLevel(symbol, price);
      store.setKeyLevelArmed(symbol, store.getKeyLevels(symbol)[0].id, true);
    }
    return store;
  };

  it('monitors several symbols at once regardless of which is displayed', () => {
    const store = seed();
    expect(store.getMonitoringSymbols().sort()).toEqual(['AAPL', 'MSFT', 'NVDA']);

    const world: ArmedLevelWorld = {
      levels: store.getSnapshot().symbolLevels,
      atrBySymbol: { MSFT: 4, AAPL: 2, NVDA: 3 },
    };
    // Measuring any symbol works without it being the displayed one.
    for (const [symbol, price] of [['MSFT', 510.5], ['AAPL', 330], ['NVDA', 190]] as const) {
      const result = nearestArmedLevelIn(symbol, price, world);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.level.symbol).toBe(symbol);
    }
  });

  it('changing the DISPLAYED symbol mutates no monitoring state', () => {
    const store = seed();
    const before = JSON.stringify(store.getSnapshot());
    const beforeSymbols = [...store.getMonitoringSymbols()].sort();

    // Simulate the user clicking through radar rows / typing tickers: nothing about the
    // chart's identity may reach the monitoring configuration.
    for (const displayed of ['MSFT', 'AAPL', 'NVDA', 'AAPL', 'MSFT', '']) {
      void nearestArmedLevelIn(displayed, 500, { levels: store.getSnapshot().symbolLevels });
      void store.getKeyLevels(displayed);
    }

    expect(JSON.stringify(store.getSnapshot())).toBe(before);
    expect([...store.getMonitoringSymbols()].sort()).toEqual(beforeSymbols);
  });

  it('monitoring configuration survives a store reload (it is not chart state)', () => {
    const store = seed();
    const restored = reload(store);
    expect(restored.getMonitoringSymbols().sort()).toEqual(['AAPL', 'MSFT', 'NVDA']);
  });
});