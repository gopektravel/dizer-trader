/**
 * Checkpoint E — PERSISTENT STORAGE INTEGRITY of the real localStorage adapters.
 *
 * The unit tests for the stores use the in-memory adapters, so the localStorage
 * adapters themselves (key names, corrupt-payload recovery, quota/private-mode
 * tolerance, and the M6 → M7 level migration) are covered here against a stub
 * `window.localStorage` that behaves like the real WebView one.
 *
 * What is deliberately NOT covered here: the app's actual on-disk profile. The
 * integrity rules below are the ones the app depends on, and the browser smoke pass
 * confirms a real reload round-trip in the live app.
 *
 * Nothing in this file writes to, reconstructs or clears real user storage — the
 * stub is created and destroyed per test.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TickerUniverseStore } from '../TickerUniverseStore';
import {
  KEY_LEVELS_STORAGE_KEY,
  LEGACY_UNIVERSE_STORAGE_KEY,
  createLocalStorageKeyLevelPersistence,
  extractLegacyLevels,
  legacyUniverseRaw,
} from '../keyLevelPersistence';
import { createLocalStorageUniversePersistence } from '../persistence';
import { KeyLevelStore } from '../keyLevels';

// ---------------------------------------------------------------------------
// Minimal WebView-like localStorage stub
// ---------------------------------------------------------------------------

class StubStorage {
  private map = new Map<string, string>();
  /** When set, every operation throws (private mode / blocked storage). */
  blocked = false;
  /** When set, `setItem` throws (quota exceeded). */
  full = false;

  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    if (this.blocked) throw new Error('SecurityError');
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.blocked) throw new Error('SecurityError');
    if (this.full) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
}

let storage: StubStorage;

beforeEach(() => {
  storage = new StubStorage();
  (globalThis as { window?: unknown }).window = { localStorage: storage };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const raw = (key: string) => storage.getItem(key);

// ---------------------------------------------------------------------------

describe('universe localStorage adapter', () => {
  it('persists under the versioned key the app reads on boot', () => {
    const adapter = createLocalStorageUniversePersistence();
    adapter.save('{"version":1,"tickers":[]}');
    expect(raw('dizer.ticker-universe.v1')).toBe('{"version":1,"tickers":[]}');
    expect(adapter.load()).toBe('{"version":1,"tickers":[]}');
  });

  it('returns null for a key that was never written (a genuinely empty profile)', () => {
    expect(createLocalStorageUniversePersistence().load()).toBeNull();
  });

  it('never throws when storage is blocked (private mode) — it degrades to memory', () => {
    storage.blocked = true;
    const adapter = createLocalStorageUniversePersistence();
    expect(() => adapter.save('{"version":1}')).not.toThrow();
    expect(adapter.load()).toBeNull();
  });

  it('never throws when the quota is exhausted — the change stays in memory', () => {
    storage.full = true;
    expect(() => createLocalStorageUniversePersistence().save('{"version":1}')).not.toThrow();
  });

  it('round-trips the real store: tickers, flags and ids survive a restart', () => {
    const first = new TickerUniverseStore(createLocalStorageUniversePersistence());
    first.addTicker('AAPL');
    first.addTicker('SPY');
    first.setArmed('SPY', true);
    first.setMonitored('AAPL', false);

    const restarted = new TickerUniverseStore(createLocalStorageUniversePersistence());
    const state = restarted.getSnapshot();
    expect(state.tickers.map((t) => t.symbol)).toEqual(['AAPL', 'SPY']);
    expect(state.tickers.find((t) => t.symbol === 'SPY')?.armed).toBe(true);
    expect(state.tickers.find((t) => t.symbol === 'AAPL')?.monitored).toBe(false);
  });

  it('recovers to an empty universe from a corrupt payload instead of crashing', () => {
    storage.setItem('dizer.ticker-universe.v1', '{not json at all');
    const store = new TickerUniverseStore(createLocalStorageUniversePersistence());
    expect(store.getSnapshot().tickers).toEqual([]);
  });

  it('keeps the valid entries of a partially corrupt payload', () => {
    storage.setItem(
      'dizer.ticker-universe.v1',
      JSON.stringify({
        version: 1,
        tickers: [
          { symbol: 'AAPL', monitored: true, armed: false, createdAt: 1, updatedAt: 1, keyLevels: [] },
          { symbol: 'not a symbol!', monitored: true, armed: false, createdAt: 1, updatedAt: 1, keyLevels: [] },
          'garbage',
        ],
      })
    );
    const store = new TickerUniverseStore(createLocalStorageUniversePersistence());
    expect(store.getSnapshot().tickers.map((t) => t.symbol)).toEqual(['AAPL']);
  });

  it('re-establishes ARMED => MONITORED on reload by disarming, never by re-enabling a feed', () => {
    // A payload that claims armed-but-not-monitored can only exist if it was
    // hand-edited or written by a buggy build. The invariant is restored by dropping
    // the ARM — silently turning monitoring back ON would resurrect a feed the user
    // deliberately turned off and would start subscriptions they never asked for.
    storage.setItem(
      'dizer.ticker-universe.v1',
      JSON.stringify({
        version: 1,
        tickers: [{ symbol: 'AAPL', monitored: false, armed: true, createdAt: 1, updatedAt: 1, keyLevels: [] }],
      })
    );
    const store = new TickerUniverseStore(createLocalStorageUniversePersistence());
    const entry = store.getSnapshot().tickers[0];
    expect(entry.monitored).toBe(false);
    expect(entry.armed).toBe(false);
    expect(store.getMonitoredSymbols()).toEqual([]);
  });
});

describe('key-level localStorage adapter', () => {
  it('persists under its own versioned key, separate from the universe payload', () => {
    const adapter = createLocalStorageKeyLevelPersistence();
    adapter.save('{"version":1,"symbolLevels":{}}');
    expect(raw(KEY_LEVELS_STORAGE_KEY)).toBe('{"version":1,"symbolLevels":{}}');
    expect(KEY_LEVELS_STORAGE_KEY).not.toBe(LEGACY_UNIVERSE_STORAGE_KEY);
  });

  it('never writes into the universe payload when a level changes', () => {
    const universe = createLocalStorageUniversePersistence();
    universe.save('{"version":1,"tickers":[]}');
    const before = raw(LEGACY_UNIVERSE_STORAGE_KEY);
    const levels = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    levels.addKeyLevel('AAPL', 111.5);
    expect(raw(LEGACY_UNIVERSE_STORAGE_KEY)).toBe(before);
    expect(raw(KEY_LEVELS_STORAGE_KEY)).toContain('111.5');
  });

  it('never throws when storage is blocked or full', () => {
    storage.blocked = true;
    expect(() => createLocalStorageKeyLevelPersistence().save('{}')).not.toThrow();
    storage.blocked = false;
    storage.full = true;
    expect(() => createLocalStorageKeyLevelPersistence().save('{}')).not.toThrow();
  });

  it('round-trips levels, labels, enabled flags and ids across a restart', () => {
    const first = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    first.addKeyLevel('AAPL', 111.5, 'prior VWAP');
    const [level] = first.getKeyLevels('AAPL');
    first.setKeyLevelEnabled('AAPL', level.id, false);
    first.addKeyLevel('NVDA', 42);

    const restarted = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    const aapl = restarted.getKeyLevels('AAPL');
    expect(aapl).toHaveLength(1);
    expect(aapl[0]).toMatchObject({ symbol: 'AAPL', price: 111.5, label: 'prior VWAP', enabled: false });
    expect(aapl[0].id).toBe(level.id);
    expect(restarted.getKeyLevels('NVDA').map((l) => l.price)).toEqual([42]);
  });

  it('recovers to empty from a corrupt payload and then keeps working', () => {
    storage.setItem(KEY_LEVELS_STORAGE_KEY, '<<<not json');
    const store = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    expect(store.getKeyLevels('AAPL')).toEqual([]);
    expect(store.addKeyLevel('AAPL', 10).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')).toHaveLength(1);
  });

  it('drops a malformed level but keeps the valid ones in the same bucket', () => {
    storage.setItem(
      KEY_LEVELS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        symbolLevels: {
          AAPL: [
            { id: 'keep', symbol: 'AAPL', price: 10, enabled: true, source: 'manual', createdAt: 1, updatedAt: 1 },
            { id: 'bad', symbol: 'AAPL', price: -1, enabled: true, source: 'manual', createdAt: 1, updatedAt: 1 },
            'garbage',
          ],
        },
      })
    );
    const store = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    expect(store.getKeyLevels('AAPL').map((l) => l.id)).toEqual(['keep']);
  });

  it('writes under a lowercase-normalised symbol key so AAPL and aapl never split', () => {
    const store = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    store.addKeyLevel('aapl', 111.5);
    store.addKeyLevel('AAPL', 222.5);
    expect(Object.keys(JSON.parse(raw(KEY_LEVELS_STORAGE_KEY)!).symbolLevels)).toEqual(['AAPL']);
    expect(store.getKeyLevels('AaPl')).toHaveLength(2);
  });
});

describe('M6 → M7 key-level migration on boot', () => {
  it('folds legacy TickerEntry.keyLevels into the dedicated key-level storage', () => {
    const universe = createLocalStorageUniversePersistence();
    universe.save(
      JSON.stringify({
        version: 1,
        tickers: [
          {
            symbol: 'AAPL',
            monitored: true,
            armed: false,
            createdAt: 1,
            updatedAt: 1,
            keyLevels: [
              { id: 'legacy-1', price: 100, enabled: true, label: 'old', createdAt: 1 },
              { id: 'legacy-2', price: 0, enabled: true, createdAt: 1 },
            ],
          },
        ],
      })
    );
    const store = new KeyLevelStore(createLocalStorageKeyLevelPersistence(), legacyUniverseRaw);
    const levels = store.getKeyLevels('AAPL');
    expect(levels.map((l) => l.id)).toEqual(['legacy-1']);
    expect(levels[0]).toMatchObject({ symbol: 'AAPL', price: 100, label: 'old', source: 'manual' });
  });

  it('does NOT modify the legacy universe payload — the migration is a one-way copy', () => {
    const before = JSON.stringify({
      version: 1,
      tickers: [
        {
          symbol: 'AAPL',
          monitored: true,
          armed: false,
          createdAt: 1,
          updatedAt: 1,
          keyLevels: [{ id: 'legacy-1', price: 100, enabled: true, createdAt: 1 }],
        },
      ],
    });
    storage.setItem(LEGACY_UNIVERSE_STORAGE_KEY, before);
    new KeyLevelStore(createLocalStorageKeyLevelPersistence(), legacyUniverseRaw);
    expect(raw(LEGACY_UNIVERSE_STORAGE_KEY)).toBe(before);
  });

  it('ignores the legacy payload once real key-level storage exists', () => {
    storage.setItem(LEGACY_UNIVERSE_STORAGE_KEY, JSON.stringify({
      version: 1,
      tickers: [{ symbol: 'AAPL', monitored: true, armed: false, createdAt: 1, updatedAt: 1,
        keyLevels: [{ id: 'legacy-1', price: 100, enabled: true, createdAt: 1 }] }],
    }));
    const existing = new KeyLevelStore(createLocalStorageKeyLevelPersistence());
    existing.addKeyLevel('AAPL', 7);

    const rebooted = new KeyLevelStore(createLocalStorageKeyLevelPersistence(), legacyUniverseRaw);
    expect(rebooted.getKeyLevels('AAPL').map((l) => l.price)).toEqual([7]);
  });

  it('extractLegacyLevels returns null for malformed, level-less and empty payloads', () => {
    expect(extractLegacyLevels('not json')).toBeNull();
    expect(extractLegacyLevels('[]')).toBeNull();
    expect(extractLegacyLevels('{}')).toBeNull();
    expect(extractLegacyLevels(JSON.stringify({ version: 1, tickers: [{ symbol: 'AAPL', keyLevels: [] }] }))).toBeNull();
  });

  it('extractLegacyLevels merges levels for a symbol that appears twice', () => {
    const legacy = JSON.stringify({
      version: 1,
      tickers: [
        { symbol: 'AAPL', keyLevels: [{ id: 'a', price: 1, enabled: true, createdAt: 1 }] },
        { symbol: 'aapl', keyLevels: [{ id: 'b', price: 2, enabled: true, createdAt: 1 }] },
      ],
    });
    expect(extractLegacyLevels(legacy)?.AAPL.map((l) => l.id)).toEqual(['a', 'b']);
  });

  it('extractLegacyLevels never migrates levels under an invalid symbol key', () => {
    const legacy = JSON.stringify({
      version: 1,
      tickers: [
        { symbol: 'bad symbol!', keyLevels: [{ id: 'x', price: 1, enabled: true, createdAt: 1 }] },
        { symbol: 'AAPL', keyLevels: [{ id: 'ok', price: 1, enabled: true, createdAt: 1 }] },
      ],
    });
    const migrated = extractLegacyLevels(legacy);
    expect(Object.keys(migrated ?? {})).toEqual(['AAPL']);
  });
});
