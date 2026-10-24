/**
 * Paper Party — KEY LEVEL PERMISSION DIMENSIONS.
 *
 * A key level carries TWO INDEPENDENT permissions: a DIRECTION permission
 * (`KeyLevel.direction`) and a SETUP permission (`KeyLevel.setupPermission`). The governing
 * rule is that NEITHER IS INFERRED FROM THE OTHER.
 *
 * These tests treat that rule as a claim to be falsified rather than a comment to be
 * trusted, so they are written as:
 *
 *  - the four levels from the specification, executed one by one, so a regression that
 *    collapsed the two dimensions into one would fail on a concrete case;
 *  - the full direction x setup grid, so every combination is proved REPRESENTABLE and
 *    round-trips unchanged;
 *  - a deliberately contradictory combination (`LONG` + Hammer-only, a SHORT setup under a
 *    long-only permission), which must be PRESERVED rather than "corrected" — that case is
 *    where an inference would show up;
 *  - a static scan proving the unresolved SHORT AVAILABILITY question has no implementation
 *    anywhere, so it cannot be answered by accident.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  KEY_LEVEL_STATE_VERSION,
  KeyLevelStore,
  sanitizeKeyLevel,
  permitsDirection,
  type KeyLevel,
} from '../keyLevels';
import {
  ALL_KEY_LEVEL_SETUPS,
  KEY_LEVEL_SETUP_IDS,
  describeSetupPermission,
  isKeyLevelSetupId,
  normalizeSetupPermission,
  permittedSetups,
  permitsSetup,
  selectionToSetupPermission,
  setupPermissionSelection,
  type KeyLevelSetupId,
} from '../keyLevelSetupPermission';
import {
  OPEN_STRATEGY_DECISIONS,
  SHORT_AVAILABILITY_DECISION,
  SHORT_AVAILABILITY_QUESTION,
} from '../keyLevelOpenDecisions';
import { DETECTOR_SETUP_IDS } from '../../paper/setups';

/** The two direction permission values a setup has to be gated against. */
const SIDES = ['LONG', 'SHORT'] as const;

/**
 * The project root, found by walking up from this file to the nearest `package.json`.
 *
 * Anchored on the filesystem rather than on `process.cwd()` or on a `../..` guess, so the
 * source scan below still covers the right tree if this test is ever moved or run from a
 * different working directory.
 */
const PROJECT_ROOT = (() => {
  let dir = __dirname;
  for (let i = 0; i < 10; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate the project root (no package.json above this test).');
})();

/** In-memory storage, so these tests never touch localStorage or a WebView. */
function memoryStore(): { store: KeyLevelStore; raw: () => string | null } {
  let payload: string | null = null;
  const store = new KeyLevelStore({
    load: () => payload,
    save: (value) => {
      payload = value;
    },
  });
  return { store, raw: () => payload };
}

describe('the four specified levels, executed', () => {
  /**
   * LEVEL A — SHORT, HAMMER only.
   *   Hammer may qualify at this level. Volcano must NOT.
   */
  const levelA: KeyLevel = {
    id: 'A',
    symbol: 'SPY',
    price: 100,
    enabled: true,
    source: 'manual',
    armed: true,
    monitoring: true,
    direction: 'SHORT',
    setupPermission: ['HAMMER'],
    createdAt: 0,
    updatedAt: 0,
  };

  /**
   * LEVEL B — LONG, VOLCANO only.
   *   Volcano may qualify. Hammer must NOT.
   */
  const levelB: KeyLevel = { ...levelA, id: 'B', direction: 'LONG', setupPermission: ['VOLCANO'] };

  /**
   * LEVEL C — SHORT, HAMMER + VOLCANO.
   *   Either permitted setup may qualify according to its own rules.
   */
  const levelC: KeyLevel = {
    ...levelA,
    id: 'C',
    setupPermission: ['HAMMER', 'VOLCANO'],
  };

  /**
   * LEVEL D — BOTH directions, HAMMER only.
   *   Hammer may potentially qualify in either permitted direction. Volcano is not permitted.
   */
  const levelD: KeyLevel = { ...levelA, id: 'D', direction: 'BOTH', setupPermission: ['HAMMER'] };

  it('Level A permits the Hammer and refuses the Volcano', () => {
    expect(permitsSetup(levelA, 'HAMMER')).toBe(true);
    expect(permitsSetup(levelA, 'VOLCANO')).toBe(false);
    expect(permitsSetup(levelA, 'FLOOR_BREAK')).toBe(false);
    expect(permittedSetups(levelA)).toEqual(['HAMMER']);
    // Direction is the Hammer's own, and permitted independently.
    expect(permitsDirection(levelA, 'SHORT')).toBe(true);
    expect(permitsDirection(levelA, 'LONG')).toBe(false);
  });

  it('Level B permits the Volcano and refuses the Hammer', () => {
    expect(permitsSetup(levelB, 'VOLCANO')).toBe(true);
    expect(permitsSetup(levelB, 'HAMMER')).toBe(false);
    expect(permitsSetup(levelB, 'FLOOR_BREAK')).toBe(false);
    expect(permittedSetups(levelB)).toEqual(['VOLCANO']);
    expect(permitsDirection(levelB, 'LONG')).toBe(true);
    expect(permitsDirection(levelB, 'SHORT')).toBe(false);
  });

  it('Level C permits both setups, and each is judged only by its own permission', () => {
    expect(permitsSetup(levelC, 'HAMMER')).toBe(true);
    expect(permitsSetup(levelC, 'VOLCANO')).toBe(true);
    // Floor Break was never granted, so a third setup does not ride in on a pair.
    expect(permitsSetup(levelC, 'FLOOR_BREAK')).toBe(false);
    expect(permittedSetups(levelC)).toEqual(['HAMMER', 'VOLCANO']);
  });

  it('Level D permits the Hammer in either direction, and still no Volcano', () => {
    expect(permitsSetup(levelD, 'HAMMER')).toBe(true);
    expect(permitsSetup(levelD, 'VOLCANO')).toBe(false);
    // BOTH directions may be EVALUATED. This is not a claim that either will be taken.
    expect(permitsDirection(levelD, 'LONG')).toBe(true);
    expect(permitsDirection(levelD, 'SHORT')).toBe(true);
  });

  it('the four levels keep their two permissions when persisted and reloaded', () => {
    for (const level of [levelA, levelB, levelC, levelD]) {
      const reloaded = sanitizeKeyLevel(JSON.parse(JSON.stringify(level)), level.symbol);
      expect(reloaded).not.toBeNull();
      expect(reloaded!.direction).toBe(level.direction);
      expect(reloaded!.setupPermission).toEqual(level.setupPermission);
    }
  });
});

describe('independence: neither permission is inferred from the other', () => {
  const base: KeyLevel = {
    id: 'base',
    symbol: 'SPY',
    price: 100,
    enabled: true,
    source: 'manual',
    armed: true,
    monitoring: true,
    direction: 'SHORT',
    setupPermission: ['HAMMER'],
    createdAt: 0,
    updatedAt: 0,
  };

  it('the same setup permission behaves identically under every direction permission', () => {
    for (const direction of ['LONG', 'SHORT', 'BOTH'] as const) {
      const level = { ...base, direction };
      expect(permitsSetup(level, 'HAMMER')).toBe(true);
      expect(permitsSetup(level, 'VOLCANO')).toBe(false);
    }
  });

  it('the same direction permission behaves identically under every setup permission', () => {
    for (const setupPermission of [
      ['HAMMER'] as KeyLevelSetupId[],
      ['VOLCANO'] as KeyLevelSetupId[],
      [] as KeyLevelSetupId[],
    ]) {
      const level = { ...base, setupPermission };
      expect(permitsDirection(level, 'SHORT')).toBe(true);
      expect(permitsDirection(level, 'LONG')).toBe(false);
    }
  });

  it('every direction x setup combination is representable and round-trips unchanged', () => {
    // The mechanical form of "do not infer either from the other": if any combination could
    // not be stored, one of the two dimensions would be derived from the other.
    const directions = ['LONG', 'SHORT', 'BOTH'] as const;
    let checked = 0;
    for (const direction of directions) {
      for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
        const setupPermission = KEY_LEVEL_SETUP_IDS.filter(
          (_, index) => (mask & (1 << index)) !== 0
        );
        const level: KeyLevel = { ...base, direction, setupPermission };
        const reloaded = sanitizeKeyLevel(JSON.parse(JSON.stringify(level)), 'SPY');
        expect(reloaded).not.toBeNull();
        expect(reloaded!.direction).toBe(direction);
        expect(reloaded!.setupPermission).toEqual(setupPermission);
        checked += 1;
      }
    }
    expect(checked).toBe(3 * 8);
  });

  it('a contradictory combination is PRESERVED, not silently corrected', () => {
    // LONG permission with a Hammer-only setup: the Hammer is a SHORT pattern, so this
    // combination can never produce an entry. An implementation that inferred direction from
    // setup would "fix" this to SHORT, and one that inferred setup from direction would drop
    // the Hammer. Dizer does neither: it stores what the level says and lets the two
    // independent checks refuse independently.
    const contradictory: KeyLevel = { ...base, direction: 'LONG', setupPermission: ['HAMMER'] };
    const reloaded = sanitizeKeyLevel(JSON.parse(JSON.stringify(contradictory)), 'SPY');
    expect(reloaded!.direction).toBe('LONG');
    expect(reloaded!.setupPermission).toEqual(['HAMMER']);
    // And the two permissions genuinely disagree about it, each on its own terms.
    expect(permitsSetup(reloaded!, 'HAMMER')).toBe(true);
    expect(permitsDirection(reloaded!, 'SHORT')).toBe(false);
  });

  it('changing the setup permission does not change the direction permission', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelDirection('SPY', level.id, 'SHORT');
    store.setKeyLevelSetupPermission('SPY', level.id, ['HAMMER']);
    const after = store.getKeyLevel('SPY', level.id)!;
    expect(after.direction).toBe('SHORT');
    expect(after.setupPermission).toEqual(['HAMMER']);
  });

  it('changing the direction permission does not change the setup permission', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelSetupPermission('SPY', level.id, ['VOLCANO']);
    store.setKeyLevelDirection('SPY', level.id, 'LONG');
    const after = store.getKeyLevel('SPY', level.id)!;
    expect(after.direction).toBe('LONG');
    expect(after.setupPermission).toEqual(['VOLCANO']);
  });

  it('neither predicate can be tricked into answering the other dimension', () => {
    // A level with NO setup permission must not report a direction restriction, and a level
    // with NO direction must not report a setup restriction. Each predicate answers only its
    // own question.
    const noSetups = { ...base, setupPermission: [] };
    expect(permitsDirection(noSetups, 'LONG')).toBe(false);
    expect(permitsSetup(noSetups, 'HAMMER')).toBe(false);

    const noDirection = { ...base, direction: undefined as unknown as KeyLevel['direction'] };
    expect(permitsDirection(noDirection, 'LONG')).toBe(true);
    expect(permitsSetup(noDirection, 'HAMMER')).toBe(true);
  });
});

describe('extensibility: a new setup is a registry entry, not a redesign', () => {
  it('every registered setup id has a detector behind it, and vice versa', () => {
    // Without this, a level could be permitted a setup the engine cannot evaluate, and the
    // mismatch would surface only as a silently inert level at runtime. Checked in both
    // directions: an unbacked permission and a stray detector both fail.
    expect([...DETECTOR_SETUP_IDS].sort()).toEqual([...KEY_LEVEL_SETUP_IDS].sort());
    expect(DETECTOR_SETUP_IDS).toHaveLength(KEY_LEVEL_SETUP_IDS.length);
  });

  it('the registry is the single source of truth for the setup vocabulary', () => {
    for (const id of KEY_LEVEL_SETUP_IDS) {
      expect(isKeyLevelSetupId(id)).toBe(true);
    }
    expect(isKeyLevelSetupId('GHOST_SETUP')).toBe(false);
    expect(isKeyLevelSetupId('BOTH')).toBe(false);
    expect(isKeyLevelSetupId(undefined)).toBe(false);
  });

  it('a setup registered later is NOT granted to an existing permission', () => {
    // A permission covering everything EXCEPT one setup is not `BOTH`, and does not include
    // the excluded setup. This is the upgrade-safety property: adding a setup to the
    // registry must never silently widen what a user's level may do.
    const partial = KEY_LEVEL_SETUP_IDS.filter((id) => id !== KEY_LEVEL_SETUP_IDS[0]);
    expect(partial.length).toBe(KEY_LEVEL_SETUP_IDS.length - 1);
    expect(setupPermissionSelection(partial)).not.toBe('BOTH');
    expect(permitsSetup({ setupPermission: partial }, KEY_LEVEL_SETUP_IDS[0])).toBe(false);
  });

  it('a two-option selector refuses to represent a partial multi-selection', () => {
    // Once more than two setups exist, `HAMMER | VOLCANO | BOTH` cannot express every
    // permission. Returning null forces a multi-select instead of quietly rounding the
    // user's grant up to BOTH or down to a single setup.
    const partial = KEY_LEVEL_SETUP_IDS.slice(0, 2);
    expect(partial.length).toBeGreaterThan(1);
    expect(setupPermissionSelection(partial)).toBeNull();
  });

  it('an unknown id is dropped rather than destroying the level', () => {
    // A rename must not cost the user a price they drew, and must not throw on load.
    expect(normalizeSetupPermission(['HAMMER', 'GHOST_SETUP'])).toEqual(['HAMMER']);
    expect(normalizeSetupPermission(['GHOST_SETUP'])).toEqual([]);
    expect(() => normalizeSetupPermission('HAMMER')).not.toThrow();
    expect(normalizeSetupPermission('HAMMER')).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });
});

describe('BOTH is a presentation alias, never a stored value', () => {
  it("'BOTH' expands to every currently-registered setup", () => {
    expect(selectionToSetupPermission('BOTH')).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });

  it('a single setup selection stores exactly that setup', () => {
    expect(selectionToSetupPermission('HAMMER')).toEqual(['HAMMER']);
    expect(selectionToSetupPermission('VOLCANO')).toEqual(['VOLCANO']);
  });

  it('a single setup round-trips through the selector unchanged', () => {
    expect(setupPermissionSelection(['HAMMER'])).toBe('HAMMER');
    expect(selectionToSetupPermission(setupPermissionSelection(['HAMMER'])!)).toEqual(['HAMMER']);
  });

  it('the full set round-trips as BOTH', () => {
    expect(setupPermissionSelection([...ALL_KEY_LEVEL_SETUPS])).toBe('BOTH');
    expect(selectionToSetupPermission(setupPermissionSelection([...ALL_KEY_LEVEL_SETUPS])!)).toEqual([
      ...ALL_KEY_LEVEL_SETUPS,
    ]);
  });

  it("an empty permission is a fourth state, reported as null rather than rounded to 'BOTH'", () => {
    // "No setup enabled" is a real, deliberate configuration. A selector that returned BOTH
    // for it would arm every setup on a level the user had explicitly emptied.
    expect(setupPermissionSelection([])).toBeNull();
    expect(describeSetupPermission([])).toBe('NONE');
  });

  it('the full set is a frozen snapshot, so a caller cannot push a setup into every level', () => {
    expect(Object.isFrozen(ALL_KEY_LEVEL_SETUPS)).toBe(true);
    const mutable = ALL_KEY_LEVEL_SETUPS as unknown as KeyLevelSetupId[];
    expect(() => mutable.push('GHOST_SETUP' as KeyLevelSetupId)).toThrow();
  });
});

describe('absent permission and empty permission are different states', () => {
  it('an ABSENT setup permission permits everything', () => {
    // Nothing was withheld, so nothing is withheld. The mirror of `direction` being absent.
    expect(normalizeSetupPermission(undefined)).toEqual([...ALL_KEY_LEVEL_SETUPS]);
    expect(normalizeSetupPermission(null)).toEqual([...ALL_KEY_LEVEL_SETUPS]);
    expect(permitsSetup({} as KeyLevel, 'HAMMER')).toBe(true);
  });

  it('an EMPTY setup permission permits nothing', () => {
    expect(normalizeSetupPermission([])).toEqual([]);
    expect(permitsSetup({ setupPermission: [] }, 'HAMMER')).toBe(false);
    expect(permittedSetups({ setupPermission: [] })).toEqual([]);
  });

  it('normalization is deterministic, deduplicating and ordered', () => {
    expect(normalizeSetupPermission(['VOLCANO', 'HAMMER', 'VOLCANO'])).toEqual([
      'HAMMER',
      'VOLCANO',
    ]);
    for (let i = 0; i < 10; i += 1) {
      expect(normalizeSetupPermission(['VOLCANO', 'HAMMER', 'VOLCANO'])).toEqual([
        'HAMMER',
        'VOLCANO',
      ]);
    }
  });
});

describe('store: setting the setup permission', () => {
  it('accepts a valid set and stores it normalized', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    expect(store.setKeyLevelSetupPermission('SPY', level.id, ['VOLCANO', 'HAMMER', 'VOLCANO'])).toEqual(
      { ok: true }
    );
    expect(store.getKeyLevelSetupPermission('SPY', level.id)).toEqual(['HAMMER', 'VOLCANO']);
  });

  it('REFUSES an unknown id rather than dropping it', () => {
    // The opposite of the load path on purpose: a caller stating an intent must be told when
    // part of it cannot be honoured, instead of leaving the level in an unseen state.
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    const result = store.setKeyLevelSetupPermission('SPY', level.id, [
      'HAMMER',
      'GHOST_SETUP' as KeyLevelSetupId,
    ]);
    expect(result).toEqual({ ok: false, reason: 'INVALID_SETUP_PERMISSION' });
    // Nothing changed: a refused write must not half-apply.
    expect(store.getKeyLevelSetupPermission('SPY', level.id)).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });

  it('accepts an empty array as a deliberate "no setup enabled"', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    expect(store.setKeyLevelSetupPermission('SPY', level.id, [])).toEqual({ ok: true });
    expect(store.getKeyLevelSetupPermission('SPY', level.id)).toEqual([]);
  });

  it('is strictly level-scoped and never touches a sibling level', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    store.addKeyLevel('SPY', 200);
    const [first, second] = store.getKeyLevels('SPY');
    store.setKeyLevelSetupPermission('SPY', first.id, ['HAMMER']);
    expect(store.getKeyLevelSetupPermission('SPY', first.id)).toEqual(['HAMMER']);
    expect(store.getKeyLevelSetupPermission('SPY', second.id)).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });

  it('a new level starts fully permitted, because a default must never narrow permission', () => {
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    expect(level.direction).toBe('BOTH');
    expect(level.setupPermission).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });

  it('reports unknown levels and symbols rather than inventing a permission', () => {
    const { store } = memoryStore();
    expect(store.getKeyLevelSetupPermission('SPY', 'nope')).toBeNull();
    expect(store.getKeyLevelSetupPermission('!!!', 'nope')).toBeNull();
    expect(store.setKeyLevelSetupPermission('SPY', 'nope', ['HAMMER'])).toEqual({
      ok: false,
      reason: 'INVALID_KEY_LEVEL',
    });
    expect(store.setKeyLevelSetupPermission('!!!', 'nope', ['HAMMER'])).toEqual({
      ok: false,
      reason: 'INVALID_SYMBOL',
    });
  });

  it('setups a level does not permit are not detectable, so an armed level can be inert', () => {
    // An armed level with no permitted setup is a legitimate configuration: the user armed
    // the price and has not chosen a pattern yet. It must be expressible without arming
    // being interpreted as "run everything".
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelArmed('SPY', level.id, true);
    store.setKeyLevelSetupPermission('SPY', level.id, []);
    const armed = store.getArmedLevels('SPY');
    expect(armed).toHaveLength(1);
    expect(permitsSetup(armed[0], 'HAMMER')).toBe(false);
  });
});

describe('persistence: an older payload is upgraded, never destroyed', () => {
  it('the state version records the new dimension', () => {
    expect(KEY_LEVEL_STATE_VERSION).toBe(3);
  });

  it('a v2 payload with no setup permission becomes FULLY permitted', () => {
    const legacy = {
      id: 'legacy',
      price: 100,
      enabled: true,
      armed: true,
      monitoring: true,
      direction: 'SHORT',
      createdAt: 1,
      updatedAt: 1,
    };
    const level = sanitizeKeyLevel(legacy, 'SPY')!;
    expect(level).not.toBeNull();
    expect(level.direction).toBe('SHORT');
    expect(level.setupPermission).toEqual([...ALL_KEY_LEVEL_SETUPS]);
  });

  it('a v1 payload with neither permission becomes BOTH directions and every setup', () => {
    const ancient = { id: 'ancient', price: 100, enabled: true, createdAt: 1, updatedAt: 1 };
    const level = sanitizeKeyLevel(ancient, 'SPY')!;
    expect(level.direction).toBe('BOTH');
    expect(level.setupPermission).toEqual([...ALL_KEY_LEVEL_SETUPS]);
    // And an upgrade still never arms anything by itself.
    expect(level.armed).toBe(false);
  });

  it('a stored empty permission stays empty through a save/load cycle', () => {
    const { store, raw } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelSetupPermission('SPY', level.id, []);
    const reopened = new KeyLevelStore({ load: raw, save: () => {} });
    expect(reopened.getKeyLevelSetupPermission('SPY', level.id)).toEqual([]);
  });

  it('a partial stored permission survives a save/load cycle unchanged', () => {
    const { store, raw } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelSetupPermission('SPY', level.id, ['HAMMER']);
    const reopened = new KeyLevelStore({ load: raw, save: () => {} });
    expect(reopened.getKeyLevelSetupPermission('SPY', level.id)).toEqual(['HAMMER']);
  });
});

describe('SHORT AVAILABILITY is an open question, not an implementation', () => {
  it('is recorded as UNDECIDED', () => {
    expect(SHORT_AVAILABILITY_DECISION).toBe('UNDECIDED');
    expect(OPEN_STRATEGY_DECISIONS).toHaveLength(1);
    expect(OPEN_STRATEGY_DECISIONS[0].id).toBe('SHORT_AVAILABILITY');
    expect(OPEN_STRATEGY_DECISIONS[0].decision).toBe('UNDECIDED');
    expect(SHORT_AVAILABILITY_QUESTION).toContain('NOT LOCKED');
  });

  it('NO source file outside the open-decisions module references the decision', () => {
    // The point of the constant is that it cannot be honoured by accident. A branch on it, or
    // even a read of it, anywhere else would mean the undecided question had quietly been
    // answered by an implementer.
    //
    // `__tests__` is skipped so this file can name the symbols it is asserting are unused.
    const SELF = path.resolve(PROJECT_ROOT, 'src/universe/keyLevelOpenDecisions.ts');
    const MARKERS = [
      'SHORT_AVAILABILITY',
      'ShortAvailabilityDecision',
      'PREVENT_SHORT_ARMING',
      'AUTO_DISABLE_SHORT',
      'MONITOR_ONLY_BLOCK_EXECUTION',
    ];
    const offenders: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
        if (path.resolve(full) === SELF) continue;
        const source = fs.readFileSync(full, 'utf8');
        if (MARKERS.some((marker) => source.includes(marker))) {
          offenders.push(path.relative(PROJECT_ROOT, full));
        }
      }
    };

    // The whole of `src`, so a reference cannot hide in a directory this file did not guess.
    walk(path.resolve(PROJECT_ROOT, 'src'));
    expect(offenders).toEqual([]);
    // Explicit budget. This is a SYNCHRONOUS whole-`src` filesystem walk: its blocking disk
    // I/O competes with ~135 parallel test workers on a cold transform cache, and under that
    // load the 5s default made it a load-dependent coin flip rather than the assertion it is.
    // The assertion itself is unchanged — any offender still fails, however slow the disk.
  }, 60_000);

  it('does not silently implement PREVENT_SHORT_ARMING', () => {
    // Arming a SHORT-permitted level still succeeds. If the store refused, the product
    // decision would have been made by omission.
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    expect(store.setKeyLevelDirection('SPY', level.id, 'SHORT')).toEqual({ ok: true });
    expect(store.setKeyLevelArmed('SPY', level.id, true)).toEqual({ ok: true });
    const armed = store.getKeyLevel('SPY', level.id)!;
    expect(armed.armed).toBe(true);
    expect(armed.direction).toBe('SHORT');
  });

  it('does not silently implement MONITOR_ONLY_BLOCK_EXECUTION either', () => {
    // Nothing in the domain inspects borrow availability, so a SHORT-permitted armed level
    // is an ordinary armed level. Adding such an inspection is the moment the decision gets
    // made, and it belongs with the constant.
    const { store } = memoryStore();
    store.addKeyLevel('SPY', 100);
    const level = store.getKeyLevels('SPY')[0];
    store.setKeyLevelDirection('SPY', level.id, 'SHORT');
    store.setKeyLevelArmed('SPY', level.id, true);
    expect(store.getMonitoringLevels('SPY')).toHaveLength(1);
  });
});

describe('the direction permission gained no behaviour from the setup dimension', () => {
  it('direction BOTH still means "may be evaluated", not "both entered"', () => {
    const both: KeyLevel = {
      id: 'both',
      symbol: 'SPY',
      price: 100,
      enabled: true,
      source: 'manual',
      armed: true,
      monitoring: true,
      direction: 'BOTH',
      setupPermission: ['HAMMER'],
      createdAt: 0,
      updatedAt: 0,
    };
    // The existing contract is unchanged: BOTH permits either side to be evaluated.
    for (const side of SIDES) {
      expect(permitsDirection(both, side)).toBe(true);
    }
    // ...and it still says nothing whatsoever about which setups may run.
    expect(permitsSetup(both, 'VOLCANO')).toBe(false);
  });
});
