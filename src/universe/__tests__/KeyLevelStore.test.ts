/**
 * M7 — KeyLevelStore domain tests.
 *
 * Covers the M7 contract: create / exact price update / label edit / enable-disable /
 * delete, persistence round-trip, per-symbol isolation (ticker switching), malformed +
 * legacy-payload recovery, and the guarantee that key-level mutations NEVER touch the
 * Ticker Universe MONITORED/ARMED surface or market-data routing.
 */

import { describe, expect, it } from 'vitest';
import { KeyLevelStore } from '../keyLevels';
import { createMemoryKeyLevelPersistence, extractLegacyLevels, KEY_LEVELS_STORAGE_KEY } from '../keyLevelPersistence';
import { TickerUniverseStore } from '../TickerUniverseStore';
import { createMemoryUniversePersistence } from '../persistence';

function freshStore(initialRaw: string | null = null): KeyLevelStore {
  return new KeyLevelStore(createMemoryKeyLevelPersistence(initialRaw));
}

describe('create / validate / edit', () => {
  it('creates a level: enabled by default, source manual, symbol normalized', () => {
    const store = freshStore();
    expect(store.addKeyLevel(' nvda ', 123.45).ok).toBe(true);
    const [level] = store.getKeyLevels('NVDA');
    expect(level?.symbol).toBe('NVDA');
    expect(level?.price).toBe(123.45);
    expect(level?.enabled).toBe(true);
    expect(level?.source).toBe('manual');
    expect(typeof level?.id).toBe('string');
    expect(level?.id.length).toBeGreaterThan(0);
    // Default label is now descriptive: "SYMBOL · PRICE"
    expect(level?.label).toBe('NVDA · 123.45');
  });

  it('rejects invalid symbol/price/label without mutating', () => {
    const store = freshStore();
    expect(store.addKeyLevel('BAD$$', 10)).toEqual({ ok: false, reason: 'INVALID_SYMBOL' });
    expect(store.addKeyLevel('AAPL', 0)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', -5)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', NaN)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', 10, 'x'.repeat(49))).toEqual({ ok: false, reason: 'INVALID_LABEL' });
    expect(store.getKeyLevels('AAPL')).toHaveLength(0);
    expect(store.getKeyLevels('BAD$$')).toHaveLength(0);
  });

  it('updates price EXACTLY as validated (no silent snapping/shifting)', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 123.45);
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.updateKeyLevel('AAPL', id, { price: 1.2345 }).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')[0].price).toBe(1.2345);
  });

  it('supports optional label, clears it via empty string, rejects over-length', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 123.45, '  prior vwap  ');
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.getKeyLevels('AAPL')[0].label).toBe('prior vwap');
    expect(store.updateKeyLevel('AAPL', id, { label: '' }).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')[0].label).toBeUndefined();
    expect(store.updateKeyLevel('AAPL', id, { label: 'y'.repeat(49) })).toEqual({
      ok: false,
      reason: 'INVALID_LABEL',
    });
    // Failed mutation is a no-op: label stays cleared.
    expect(store.getKeyLevels('AAPL')[0].label).toBeUndefined();
  });

  it('toggles enable/disable and reports INVALID_KEY_LEVEL for unknown ids', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 123.45);
    const id = store.getKeyLevels('AAPL')[0].id;
    expect(store.setKeyLevelEnabled('AAPL', id, false).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')[0].enabled).toBe(false);
    expect(store.setKeyLevelEnabled('AAPL', id, true).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')[0].enabled).toBe(true);
    expect(store.setKeyLevelEnabled('AAPL', 'nope', false)).toEqual({ ok: false, reason: 'INVALID_KEY_LEVEL' });
    expect(store.updateKeyLevel('AAPL', 'nope', { price: 9 })).toEqual({ ok: false, reason: 'INVALID_KEY_LEVEL' });
    expect(store.removeKeyLevel('AAPL', 'nope')).toEqual({ ok: false, reason: 'INVALID_KEY_LEVEL' });
  });

  it('deletes a level; removing the last level drops the symbol bucket', () => {
    const store = freshStore();
    store.addKeyLevel('AAPL', 10);
    store.addKeyLevel('AAPL', 20);
    expect(store.getKeyLevels('AAPL')).toHaveLength(2);
    const firstId = store.getKeyLevels('AAPL')[0].id;
    expect(store.removeKeyLevel('AAPL', firstId).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')).toHaveLength(1);
    const secondId = store.getKeyLevels('AAPL')[0].id;
    expect(store.removeKeyLevel('AAPL', secondId).ok).toBe(true);
    expect(store.getKeyLevels('AAPL')).toHaveLength(0);
    expect(store.getSnapshot().symbolLevels['AAPL']).toBeUndefined();
  });
});

describe('per-symbol isolation (ticker switching)', () => {
  it('shows only the queried symbol\u2019s levels; edits are scoped', () => {
    const store = freshStore();
    store.addKeyLevel('NVDA', 100);
    store.addKeyLevel('NVDA', 200);
    store.addKeyLevel('TSLA', 300);
    expect(store.getKeyLevels('NVDA')).toHaveLength(2);
    expect(store.getKeyLevels('TSLA')).toHaveLength(1);
    expect(store.getKeyLevels('MSFT')).toHaveLength(0);

    const nvdaId = store.getKeyLevels('NVDA')[0].id;
    const tslaId = store.getKeyLevels('TSLA')[0].id;
    store.updateKeyLevel('TSLA', tslaId, { price: 310 });
    store.setKeyLevelEnabled('NVDA', nvdaId, false);
    // NVDA was only disabled, TSLA was only re-priced — neither leaked across.
    expect(store.getKeyLevels('NVDA')[0].enabled).toBe(false);
    expect(store.getKeyLevels('NVDA')[0].price).toBe(100);
    expect(store.getKeyLevels('TSLA')[0].enabled).toBe(true);
    expect(store.getKeyLevels('TSLA')[0].price).toBe(310);
  });

  it('key levels do NOT enable monitoring or arming, and never mutate the universe', () => {
    const universe = new TickerUniverseStore(createMemoryUniversePersistence());
    const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
    universe.addTicker('TSLA');
    expect(universe.getTicker('TSLA')?.monitored).toBe(true);
    expect(universe.getTicker('TSLA')?.armed).toBe(false);

    // Creating/editing levels for TSLA (and for a never-tracked symbol) must not:
    // add tickers, change monitored/armed, or touch the universe's own key levels.
    keyLevels.addKeyLevel('TSLA', 123.45);
    keyLevels.addKeyLevel('GME', 20.1); // not in universe at all
    expect(universe.getSnapshot().tickers).toHaveLength(1);
    expect(universe.getTicker('TSLA')?.monitored).toBe(true);
    expect(universe.getTicker('TSLA')?.armed).toBe(false);
    expect(universe.getTicker('TSLA')?.keyLevels).toHaveLength(0);
    expect(universe.getMonitoredSymbols()).toEqual(['TSLA']);
    expect(universe.getArmedSymbols()).toEqual([]);

    // Level edits continue to have zero universe side effects.
    const id = keyLevels.getKeyLevels('TSLA')[0].id;
    keyLevels.updateKeyLevel('TSLA', id, { price: 130 });
    keyLevels.setKeyLevelEnabled('TSLA', id, false);
    keyLevels.removeKeyLevel('GME', keyLevels.getKeyLevels('GME')[0].id);
    expect(universe.getSnapshot().tickers).toHaveLength(1);
    expect(universe.getArmedSymbols()).toEqual([]);
  });
});

describe('persistence', () => {
  it('round-trips through the injected adapter', () => {
    const mem = createMemoryKeyLevelPersistence();
    const store = new KeyLevelStore(mem);
    store.addKeyLevel('NVDA', 100);
    store.addKeyLevel('NVDA', 101.5, 'resistance');
    store.setKeyLevelEnabled('NVDA', store.getKeyLevels('NVDA')[0].id, false);
    store.addKeyLevel('TSLA', 300);

    const reloaded = new KeyLevelStore(createMemoryKeyLevelPersistence(mem.raw()));
    expect(reloaded.getKeyLevels('NVDA').map((l) => [l.price, l.enabled, l.label])).toEqual([
      [100, false, 'NVDA · 100.00'],
      [101.5, true, 'resistance'],
    ]);
    expect(reloaded.getKeyLevels('TSLA')).toHaveLength(1);
  });

  it('recovers to empty from malformed payloads', () => {
    expect(freshStore('not json at all').getSnapshot().symbolLevels).toEqual({});
    expect(freshStore('{"version":1,"symbolLevels":"nope"}').getSnapshot().symbolLevels).toEqual({});
    expect(freshStore('42').getSnapshot().symbolLevels).toEqual({});
  });

  it('drops individual malformed levels but keeps the valid ones', () => {
    const mem = createMemoryKeyLevelPersistence(
      JSON.stringify({
        version: 1,
        symbolLevels: {
          NVDA: [
            { id: 'ok', price: 100, enabled: true, createdAt: 1, updatedAt: 2 },
            { id: 'bad-price', price: 0, enabled: true, createdAt: 1, updatedAt: 2 },
            { id: 'bad-enabled', price: 50, enabled: 'yes', createdAt: 1, updatedAt: 2 },
            { id: 'bad-sym', symbol: 'NVDA', price: NaN, enabled: true }, // NaN -> invalid
          ],
        },
      })
    );
    const store = new KeyLevelStore(mem);
    const levels = store.getKeyLevels('NVDA');
    expect(levels).toHaveLength(1);
    expect(levels[0].id).toBe('ok');
    // Coerced cleanly on load regardless of what was stored.
    expect(levels[0].source).toBe('manual');
  });

  it('rejects malformed symbols in persisted symbolLevels keys', () => {
    const mem = createMemoryKeyLevelPersistence(
      JSON.stringify({
        version: 1,
        symbolLevels: {
          'NOT VALID!': [{ id: 'x', price: 1, enabled: true }],
          AAPL: [{ id: 'y', price: 2, enabled: true }],
        },
      })
    );
    const store = new KeyLevelStore(mem);
    expect(store.getKeyLevels('NOT VALID!')).toHaveLength(0);
    expect(store.getKeyLevels('AAPL')).toHaveLength(1);
  });
});

describe('legacy M6 migration', () => {
  const legacyUniverseRaw = JSON.stringify({
    version: 1,
    tickers: [
      {
        symbol: 'NVDA',
        monitored: true,
        armed: false,
        createdAt: 1,
        updatedAt: 1,
        keyLevels: [
          { id: 'l1', price: 99.5, label: 'gap', enabled: true, createdAt: 1, updatedAt: 2 },
          { id: 'l2', price: 0, enabled: true, createdAt: 1, updatedAt: 2 }, // invalid -> dropped
        ],
      },
      {
        symbol: 'msft',
        monitored: false,
        armed: false,
        createdAt: 1,
        updatedAt: 1,
        keyLevels: [{ id: 'l3', price: 300, enabled: false, createdAt: 1, updatedAt: 2 }],
      },
      { symbol: 'EMPTY', monitored: true, armed: false, createdAt: 1, updatedAt: 1, keyLevels: [] },
    ],
  });

  it('extracts legacy levels into the new symbol-keyed shape', () => {
    const extracted = extractLegacyLevels(legacyUniverseRaw);
    expect(extracted).not.toBeNull();
    expect(extracted!['NVDA'].map((l) => [l.price, l.enabled, l.label])).toEqual([
      [99.5, true, 'gap'],
    ]);
    expect(extracted!['MSFT'][0].price).toBe(300);
    expect(extracted!['MSFT'][0].source).toBe('manual');
    expect(extracted!['EMPTY']).toBeUndefined();
  });

  it('returns null for malformed or level-less legacy payloads', () => {
    expect(extractLegacyLevels('garbage')).toBeNull();
    expect(extractLegacyLevels('{"tickers":"nope"}')).toBeNull();
    expect(extractLegacyLevels(JSON.stringify({ tickers: [] }))).toBeNull();
  });

  it('seeds a fresh store from the legacy payload and persists it (idempotent)', () => {
    const mem = createMemoryKeyLevelPersistence(); // new storage: empty
    const store = new KeyLevelStore(mem, () => legacyUniverseRaw);
    expect(store.getKeyLevels('NVDA')[0]).toMatchObject({ price: 99.5, label: 'gap', enabled: true });
    expect(store.getKeyLevels('MSFT')[0].price).toBe(300);
    expect(mem.raw()).not.toBeNull(); // migrated data persisted for future loads
    expect(JSON.parse(mem.raw()!).symbolLevels.NVDA).toHaveLength(1);

    // Reloading from the already-migrated storage must NOT re-run extraction (no dupes).
    const reloaded = new KeyLevelStore(createMemoryKeyLevelPersistence(mem.raw()));
    expect(reloaded.getKeyLevels('NVDA')).toHaveLength(1);
  });

  it('ignores the legacy payload when real key-level storage exists', () => {
    const mem = createMemoryKeyLevelPersistence(
      JSON.stringify({ version: 1, symbolLevels: { NVDA: [{ id: 'n', price: 500, enabled: true }] } })
    );
    const store = new KeyLevelStore(mem, () => legacyUniverseRaw);
    expect(store.getKeyLevels('NVDA')).toHaveLength(1);
    expect(store.getKeyLevels('NVDA')[0].price).toBe(500);
  });

  it('still migrates legacy levels when the new storage is corrupt', () => {
    const mem = createMemoryKeyLevelPersistence('{corrupt-json');
    const store = new KeyLevelStore(mem, () => legacyUniverseRaw);
    expect(store.getKeyLevels('NVDA')[0]).toMatchObject({ price: 99.5, label: 'gap' });
    // The recovered migrated state is persisted over the corrupt payload.
    expect(JSON.parse(mem.raw()!).symbolLevels.NVDA).toHaveLength(1);
  });

  it('persists under the new dedicated storage key', () => {
    expect(KEY_LEVELS_STORAGE_KEY).toBe('dizer.key-levels.v1');
  });
});