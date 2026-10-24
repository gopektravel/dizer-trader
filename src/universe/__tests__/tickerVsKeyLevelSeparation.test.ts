/**
 * REGRESSION: TICKER STATE AND KEY-LEVEL ARMING ARE TWO DIFFERENT THINGS
 * ============================================================================
 *
 * THE RULE UNDER TEST (canonical terminology, authoritative):
 *
 *     TICKER    = TRACKED / NOT TRACKED
 *     KEY LEVEL = ARMED / DISARMED
 *
 * There must ultimately be no independent ticker-level meaning of ARMED. This file pins
 * that separation so it cannot quietly come back:
 *
 *   1. `TickerEntry.armed` is marked legacy/deprecated in the domain model.
 *   2. No new behaviour depends on ticker-level armed.
 *   3. The RADAR never presents ticker-level ARMED as equivalent to key-level arming.
 *   4. Any ticker summary is derived from its KEY LEVELS (NO LEVELS / 1 ARMED / 2 ARMED).
 *   5. `KeyLevel.armed` is the canonical automation permission.
 *   6. Tracking a ticker means maintaining the market data required to monitor it.
 *   7. Arming a key level means that specific level may progress into future evaluation.
 *   8. Tracking a ticker never arms a level.
 *   9. Disarming every level never untracks a ticker.
 *  10. The legacy field is preserved safely for a later explicit migration/removal.
 *
 * Rules 1-5 are the model; 6-10 are the no-cascade guarantees; 10 is the "do not destroy
 * user data" promise. Each has at least one test below, named for the rule it proves.
 *
 * @see `src/universe/types.ts` (canonical terminology + the field deprecation)
 * @see `src/universe/keyLevels.ts` (`summarizeKeyLevels`, the only sanctioned summary)
 */

/// <reference types="node" />

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TickerUniverseStore } from '../TickerUniverseStore';
import { createMemoryUniversePersistence } from '../persistence';
import { KeyLevelStore, summarizeKeyLevels } from '../keyLevels';
import { createMemoryKeyLevelPersistence } from '../keyLevelPersistence';
import { RadarDayStore } from '../radarDay';

// ---------------------------------------------------------------------------

function makeStores(initialRaw: string | null = null) {
  return {
    universe: new TickerUniverseStore(createMemoryUniversePersistence(initialRaw)),
    keyLevels: new KeyLevelStore(createMemoryKeyLevelPersistence()),
  };
}

/** Add a level to a symbol and return its stable id. */
function addLevel(keyLevels: KeyLevelStore, symbol: string, price: number): string {
  const before = new Set(keyLevels.getKeyLevels(symbol).map((level) => level.id));
  const result = keyLevels.addKeyLevel(symbol, price);
  if (!result.ok) throw new Error(`addKeyLevel failed: ${result.reason}`);
  const added = keyLevels.getKeyLevels(symbol).find((level) => !before.has(level.id));
  if (!added) throw new Error('addKeyLevel reported success but stored no level');
  return added.id;
}

function arm(keyLevels: KeyLevelStore, symbol: string, id: string): void {
  const result = keyLevels.setKeyLevelArmed(symbol, id, true);
  if (!result.ok) throw new Error(`setKeyLevelArmed failed: ${result.reason}`);
}

/**
 * The `/** ... *\/` doc comment immediately preceding a declaration.
 *
 * Used to assert that a deprecation notice is attached to the RIGHT declaration rather
 * than merely present somewhere in the file — a loose regex would happily match a
 * neighbouring doc comment.
 */
function docCommentBefore(source: string, declaration: string): string {
  const at = source.indexOf(declaration);
  expect(at, `declaration not found: ${declaration}`).toBeGreaterThan(-1);
  const open = source.lastIndexOf('/**', at);
  expect(open, `no doc comment before: ${declaration}`).toBeGreaterThan(-1);
  return source.slice(open, at);
}

// ===========================================================================
// RULE 1 - the legacy field is marked deprecated in the DOMAIN MODEL
// ===========================================================================

describe('RULE 1  TickerEntry.armed is documented as legacy in the domain model', () => {
  it('still EXISTS on the type (not destructively removed)', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    // If the field were deleted this would not type-check; it is preserved deliberately.
    const entry = stores.universe.getSnapshot().tickers[0];
    expect(typeof entry.armed).toBe('boolean');
  });

  it('carries an @deprecated JSDoc contract naming the canonical replacement', () => {
    // The deprecation is documentation the compiler can see, so an editor warns before a
    // future contributor builds behaviour on it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const source = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');
    const field = /@deprecated[^]*?armed: boolean;/.exec(source)?.[0] ?? '';
    expect(field).toContain('@deprecated');
    expect(field).toMatch(/LEGACY TICKER-LEVEL `?ARMED`?/);
    // It points at the canonical flag and states that removal is a LATER migration.
    expect(field).toContain('KeyLevel.armed');
    expect(field).toMatch(/LATER MIGRATION/i);
  });

  it('states the canonical terminology at the top of the model', () => {
    const source = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/TICKER\s+= TRACKED \/ NOT TRACKED/);
    expect(source).toMatch(/KEY LEVEL = ARMED \/ DISARMED/);
  });
});

// ===========================================================================
// RULE 2 - no new behaviour depends on ticker-level armed
// ===========================================================================

describe('RULE 2  nothing derives a decision from the legacy ticker-level flag', () => {
  it('toggling it changes NO key level and NO monitoring decision', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const id = addLevel(stores.keyLevels, 'AAPL', 100);

    const before = {
      levels: JSON.stringify(stores.keyLevels.getSnapshot()),
      armed: stores.keyLevels.getArmedLevels('AAPL').length,
      monitoringSymbols: stores.keyLevels.getMonitoringSymbols(),
    };

    stores.universe.setArmed('AAPL', true);
    stores.universe.setArmed('AAPL', false);

    expect(JSON.stringify(stores.keyLevels.getSnapshot())).toBe(before.levels);
    expect(stores.keyLevels.getArmedLevels('AAPL')).toHaveLength(before.armed);
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual(before.monitoringSymbols);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({ armed: false, monitoring: false });
  });

  it('does not change what data is maintained (the ONLY ticker-level decision)', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.addTicker('MSFT');
    stores.universe.setMonitored('MSFT', false);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);

    // `setArmed` force-tracks its own symbol: that is the legacy field's old coupling,
    // retained only so the deprecated payload stays loadable. It moves nothing else, and
    // the maintained-data set it describes is TRACKING, not arming.
    stores.universe.setArmed('AAPL', true);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.universe.getSnapshot().tickers[0]).toMatchObject({ monitored: true, armed: true });

    stores.universe.setArmed('AAPL', false);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.universe.getSnapshot().tickers[0]).toMatchObject({ monitored: true, armed: false });
  });

  it('summarizeKeyLevels CANNOT see the legacy flag at all', () => {
    // The signature only accepts `armed`/`enabled`/`monitoring` per LEVEL, so there is no
    // way to feed it a ticker. This is a compile-time guarantee, asserted structurally.
    const summary = summarizeKeyLevels([]);
    expect(summary).toEqual({
      totalLevels: 0,
      armedCount: 0,
      monitoringCount: 0,
      label: 'NO LEVELS',
    });
    expect(Object.keys(summary)).not.toContain('tickerArmed');
  });
});

// ===========================================================================
// RULE 3 - the RADAR never presents ticker-level ARMED as equivalent
//          (domain half; the rendered half is asserted in RadarPanel.test.ts)
// ===========================================================================

describe('RULE 3  the arming picture is counted from key levels, never from the legacy flag', () => {
  it('a ticker-level ARM on a symbol with NO levels still reports NO LEVELS', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.setArmed('AAPL', true); // legacy ticker-level, zero levels

    const summary = summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL'));
    expect(summary.totalLevels).toBe(0);
    expect(summary.armedCount).toBe(0);
    expect(summary.label).toBe('NO LEVELS');
  });

  it('the same levels report the same summary no matter what the ticker flag says', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    arm(stores.keyLevels, 'AAPL', id);

    const withLegacy = summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL'));
    stores.universe.setArmed('AAPL', true);
    const withoutLegacy = summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL'));

    expect(withLegacy).toEqual(withoutLegacy);
    expect(withoutLegacy.label).toBe('1 ARMED');
  });

  it('the deprecated accessors are labelled @deprecated in the store', () => {
    const source = readFileSync(new URL('../TickerUniverseStore.ts', import.meta.url), 'utf8');
    const getArmed = docCommentBefore(source, 'getArmedSymbols(): string[]');
    expect(getArmed).toContain('@deprecated');
    expect(getArmed).toMatch(/DEPRECATED/);
    expect(getArmed).toContain('KeyLevelStore.getMonitoringSymbols');

    const setArmed = docCommentBefore(source, 'setArmed(raw: string, armed: boolean)');
    expect(setArmed).toContain('@deprecated');
    expect(setArmed).toContain('setKeyLevelArmed');
  });
});

// ===========================================================================
// RULE 4 - the ticker summary comes from its key levels
// ===========================================================================

describe('RULE 4  the summary is derived from key levels', () => {
  it('NO LEVELS when the ticker has none', () => {
    expect(summarizeKeyLevels([]).label).toBe('NO LEVELS');
    expect(summarizeKeyLevels(undefined).label).toBe('NO LEVELS');
    expect(summarizeKeyLevels(null).label).toBe('NO LEVELS');
  });

  it('NONE ARMED when levels exist but the user armed none of them', () => {
    // Deliberately distinct from NO LEVELS: "none armed" is the user's own decision and
    // collapsing it would hide that decision.
    expect(summarizeKeyLevels([{ armed: false, enabled: true }]).label).toBe('NONE ARMED');
  });

  it('1 ARMED / 2 ARMED counts only armed AND enabled levels', () => {
    expect(summarizeKeyLevels([{ armed: true, enabled: true }]).label).toBe('1 ARMED');
    expect(
      summarizeKeyLevels([
        { armed: true, enabled: true },
        { armed: true, enabled: true },
      ]).label
    ).toBe('2 ARMED');
    // An armed but DISABLED level is not armed in practice - `enabled` is the live toggle.
    expect(
      summarizeKeyLevels([
        { armed: true, enabled: false },
        { armed: false, enabled: true },
      ]).label
    ).toBe('NONE ARMED');
    expect(summarizeKeyLevels([{ armed: true, enabled: true }]).armedCount).toBe(1);
  });

  it('counts total levels, armed and monitoring independently', () => {
    const summary = summarizeKeyLevels([
      { armed: true, enabled: true, monitoring: true },
      { armed: true, enabled: true, monitoring: true },
      { armed: false, enabled: true, monitoring: false },
    ]);
    expect(summary).toEqual({ totalLevels: 3, armedCount: 2, monitoringCount: 2, label: '2 ARMED' });
  });

  it('agrees with the store, so presentation and domain cannot diverge', () => {
    const stores = makeStores();
    stores.universe.addTicker('TQQQ');
    const a = addLevel(stores.keyLevels, 'TQQQ', 512);
    const b = addLevel(stores.keyLevels, 'TQQQ', 495);
    arm(stores.keyLevels, 'TQQQ', a);

    const summary = summarizeKeyLevels(stores.keyLevels.getKeyLevels('TQQQ'));
    expect(summary.armedCount).toBe(stores.keyLevels.getArmedLevels('TQQQ').length);
    expect(summary.monitoringCount).toBe(
      stores.keyLevels.getKeyLevels('TQQQ').filter((l) => l.monitoring).length
    );
    expect(summary.label).toBe('1 ARMED');

    arm(stores.keyLevels, 'TQQQ', b);
    expect(summarizeKeyLevels(stores.keyLevels.getKeyLevels('TQQQ')).label).toBe('2 ARMED');
  });
});

// ===========================================================================
// RULES 5 & 7 - KeyLevel.armed is the canonical automation permission
// ===========================================================================

describe('RULES 5 & 7  KeyLevel.armed is the canonical automation permission', () => {
  it('arming a level is per level and never touches another level', () => {
    const stores = makeStores();
    const a = addLevel(stores.keyLevels, 'AAPL', 100);
    const b = addLevel(stores.keyLevels, 'AAPL', 200);
    arm(stores.keyLevels, 'AAPL', a);

    expect(stores.keyLevels.getKeyLevel('AAPL', a)?.armed).toBe(true);
    expect(stores.keyLevels.getKeyLevel('AAPL', b)?.armed).toBe(false);
    expect(stores.keyLevels.getArmedLevels('AAPL').map((l) => l.id)).toEqual([a]);
  });

  it('arming is per symbol too: one ticker arming never arms another ticker', () => {
    const stores = makeStores();
    const aapl = addLevel(stores.keyLevels, 'AAPL', 100);
    const msft = addLevel(stores.keyLevels, 'MSFT', 300);
    arm(stores.keyLevels, 'AAPL', aapl);

    expect(stores.keyLevels.getKeyLevel('MSFT', msft)?.armed).toBe(false);
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual(['AAPL']);
  });

  it('a NEW level is never born armed', () => {
    const stores = makeStores();
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({
      armed: false,
      monitoring: false,
    });
  });

  it('arming starts monitoring and disarming stops it (invariant monitoring => armed)', () => {
    const stores = makeStores();
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    arm(stores.keyLevels, 'AAPL', id);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({ armed: true, monitoring: true });
    expect(stores.keyLevels.getMonitoringLevels('AAPL')).toHaveLength(1);

    stores.keyLevels.setKeyLevelArmed('AAPL', id, false);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({ armed: false, monitoring: false });
    expect(stores.keyLevels.getMonitoringLevels('AAPL')).toHaveLength(0);
  });

  it('disarming never destroys the level: price, direction and label survive', () => {
    const stores = makeStores();
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    stores.keyLevels.setKeyLevelDirection('AAPL', id, 'SHORT');
    arm(stores.keyLevels, 'AAPL', id);
    stores.keyLevels.setKeyLevelArmed('AAPL', id, false);

    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({
      price: 100,
      direction: 'SHORT',
      armed: false,
    });
  });
});

// ===========================================================================
// RULE 6 - tracking a ticker is a DATA decision
// ===========================================================================

describe('RULE 6  tracking a ticker maintains the market data required to monitor it', () => {
  it('getMonitoredSymbols is the single, whole-ticker data decision', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.addTicker('MSFT');
    stores.universe.addTicker('NVDA');
    stores.universe.setMonitored('NVDA', false);

    // Untracked symbols are simply absent: the only thing a missing entry can mean is
    // "do not maintain data for this symbol".
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL', 'MSFT']);
  });

  it('tracking is independent of how many key levels the ticker has', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);

    const first = addLevel(stores.keyLevels, 'AAPL', 100);
    addLevel(stores.keyLevels, 'AAPL', 200);
    arm(stores.keyLevels, 'AAPL', first);
    // Two levels exist and one is armed; the data decision has not moved an inch.
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
  });
});

// ===========================================================================
// RULES 8 & 9 - the two vocabularies never cascade into each other
// ===========================================================================

describe('RULE 8  tracking a ticker does NOT arm a level', () => {
  it('a tracked ticker with levels still has NO armed level', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    addLevel(stores.keyLevels, 'AAPL', 100);
    addLevel(stores.keyLevels, 'AAPL', 200);

    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.keyLevels.getArmedLevels('AAPL')).toHaveLength(0);
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual([]);
    expect(summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL')).label).toBe('NONE ARMED');
  });

  it('re-tracking a ticker does not arm anything either', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    stores.universe.setMonitored('AAPL', false);
    stores.universe.setMonitored('AAPL', true);

    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)?.armed).toBe(false);
  });

  it('arming a level does not track its ticker', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.setMonitored('AAPL', false);
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    arm(stores.keyLevels, 'AAPL', id);

    expect(stores.universe.getMonitoredSymbols()).toEqual([]);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)?.armed).toBe(true);
  });
});

describe('RULE 9  disarming every level does NOT untrack a ticker', () => {
  it('the ticker stays tracked with every level disarmed', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const a = addLevel(stores.keyLevels, 'AAPL', 100);
    const b = addLevel(stores.keyLevels, 'AAPL', 200);
    arm(stores.keyLevels, 'AAPL', a);
    arm(stores.keyLevels, 'AAPL', b);

    stores.keyLevels.setKeyLevelArmed('AAPL', a, false);
    stores.keyLevels.setKeyLevelArmed('AAPL', b, false);

    expect(stores.keyLevels.getArmedLevels('AAPL')).toHaveLength(0);
    // TRACKED: the market data required to monitor the symbol is still maintained.
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.universe.getSnapshot().tickers[0].monitored).toBe(true);
  });

  it('removing every level does NOT untrack a ticker', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const a = addLevel(stores.keyLevels, 'AAPL', 100);
    stores.keyLevels.setKeyLevelArmed('AAPL', a, true);
    stores.keyLevels.removeKeyLevel('AAPL', a);

    expect(stores.keyLevels.getKeyLevels('AAPL')).toHaveLength(0);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
  });

  it('untracking a ticker does NOT disarm or delete its levels', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const a = addLevel(stores.keyLevels, 'AAPL', 100);
    const b = addLevel(stores.keyLevels, 'AAPL', 200);
    arm(stores.keyLevels, 'AAPL', a);

    stores.universe.setMonitored('AAPL', false);

    expect(stores.universe.getMonitoredSymbols()).toEqual([]);
    // Levels are untouched - their permission and monitoring survive an untrack.
    expect(stores.keyLevels.getKeyLevel('AAPL', a)).toMatchObject({ armed: true, monitoring: true });
    expect(stores.keyLevels.getKeyLevel('AAPL', b)).toMatchObject({ armed: false });
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual(['AAPL']);
    expect(summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL')).label).toBe('1 ARMED');
  });

  it('a new RADAR DAY does not untrack a ticker or disarm a level', () => {
    const stores = makeStores();
    const map = new Map<string, string>();
    const day = () => new RadarDayStore({ load: () => map.get('d') ?? null, save: () => {} });
    const firstDay = day();
    stores.universe.addTicker('AAPL');
    firstDay.add('AAPL');
    const id = addLevel(stores.keyLevels, 'AAPL', 100);
    arm(stores.keyLevels, 'AAPL', id);

    // A brand-new radar day: no membership, but nothing persistent may change.
    const secondDay = day();
    expect(secondDay.getSymbols()).toEqual([]);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    expect(stores.keyLevels.getKeyLevel('AAPL', id)?.armed).toBe(true);
  });
});

// ===========================================================================
// RULE 10 - the legacy field is preserved for a later explicit migration
// ===========================================================================

describe('RULE 10  the legacy field is preserved, not destructively migrated', () => {
  it('round-trips a legacy armed payload unchanged through a save/load cycle', () => {
    const persistence = createMemoryUniversePersistence();
    const first = new TickerUniverseStore(persistence);
    first.addTicker('AAPL');
    first.setArmed('AAPL', true);

    const second = new TickerUniverseStore(createMemoryUniversePersistence(persistence.raw()));
    expect(second.getSnapshot().tickers[0]).toMatchObject({
      symbol: 'AAPL',
      monitored: true,
      armed: true,
    });
    expect(second.getArmedSymbols()).toEqual(['AAPL']);
  });

  it('loads a pre-existing v1 payload with armed:true and does not silently drop it', () => {
    // A real `dizer.ticker-universe.v1` payload written before the deprecation. The user's
    // data must survive this change untouched, even though nothing reads it any more.
    const legacyRaw = JSON.stringify({
      version: 1,
      tickers: [
        {
          symbol: 'AAPL',
          monitored: true,
          armed: true,
          createdAt: 1,
          updatedAt: 1,
          keyLevels: [{ id: 'legacy-1', price: 100, enabled: true, createdAt: 1, updatedAt: 1 }],
        },
      ],
    });

    const store = new TickerUniverseStore(createMemoryUniversePersistence(legacyRaw));
    const entry = store.getSnapshot().tickers[0];
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({ symbol: 'AAPL', monitored: true, armed: true });
    // ...and the embedded legacy level is preserved verbatim too.
    expect(entry.keyLevels).toEqual([
      { id: 'legacy-1', price: 100, label: undefined, enabled: true, createdAt: 1, updatedAt: 1 },
    ]);
  });

  it('preserves the legacy flag across a migration to the canonical level store', () => {
    // Adding an armed canonical level must NOT rewrite the universe payload's legacy flag:
    // the two models are stored separately and the old one is left exactly as found.
    const persistence = createMemoryUniversePersistence();
    const universe = new TickerUniverseStore(persistence);
    universe.addTicker('AAPL');
    universe.setArmed('AAPL', true);
    const rawAfterLegacyWrite = persistence.raw();

    const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
    const id = addLevel(keyLevels, 'AAPL', 100);
    arm(keyLevels, 'AAPL', id);

    expect(persistence.raw()).toBe(rawAfterLegacyWrite);
    // The canonical store has its own, independent permission.
    expect(keyLevels.getArmedLevels('AAPL')).toHaveLength(1);
  });

  it('keeps the legacy armed => monitored invariant so old payloads stay loadable', () => {
    // Untracking clears the DEPRECATED flag, purely so the payload never violates the
    // legacy invariant. This touches nothing else.
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.setArmed('AAPL', true);
    stores.universe.setMonitored('AAPL', false);

    expect(stores.universe.getSnapshot().tickers[0]).toMatchObject({
      monitored: false,
      armed: false,
    });
  });

  it('creates new tickers with the legacy flag OFF — nothing is silently armed', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    const entry = stores.universe.getSnapshot().tickers[0];
    expect(entry.armed).toBe(false);
    expect(entry.monitored).toBe(true);
    // And the canonical model agrees: no level, therefore nothing armed.
    expect(summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL')).label).toBe('NO LEVELS');
  });

  it('the key-level store migration never writes back to the universe payload', () => {
    // Levels migrate ONE WAY into the key-level store. The universe payload is left alone,
    // so no future migration has to guess what was lost.
    const persistence = createMemoryUniversePersistence();
    const store = new TickerUniverseStore(persistence);
    store.addTicker('AAPL');
    const before = persistence.raw();

    const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
    keyLevels.addKeyLevel('AAPL', 100);

    expect(persistence.raw()).toBe(before);
  });
});