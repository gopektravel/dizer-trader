/**
 * Last-selected-symbol persistence — regression cover.
 *
 * The behaviour that must never regress:
 *  - a remembered symbol is validated before it is used, and corrupt storage restores
 *    NOTHING rather than throwing or handing junk to the data layer;
 *  - an invalid value is never written, so a good remembered symbol cannot be replaced
 *    by garbage;
 *  - the storage key is its own, so the universe, the key levels and the workspace layout
 *    are untouched by remembering a symbol.
 *
 * The module returns a STRING and nothing else — no store, no manager, no subscription —
 * which is what makes restoring incapable of tracking or arming anything.
 */

import { describe, expect, it } from 'vitest';
import {
  LAST_SYMBOL_STORAGE_KEY,
  clearLastSymbol,
  isRestorableSymbol,
  readLastSymbol,
  writeLastSymbol,
  type SymbolStorage,
} from '../lastSymbol';

function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  const storage: SymbolStorage & { raw(): Record<string, string> } = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    raw: () => Object.fromEntries(map),
  };
  return storage;
}

/** A storage that throws on every operation, like a locked-down WebView. */
const hostileStorage: SymbolStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
  removeItem: () => {
    throw new Error('blocked');
  },
};

describe('symbol validation', () => {
  it('accepts the same conservative shapes the universe accepts', () => {
    for (const symbol of ['AAPL', 'SPY', 'BRK.B', 'BF1', 'ABC-DE', 'X']) {
      expect(isRestorableSymbol(symbol)).toBe(true);
    }
  });

  it('rejects anything the universe would reject', () => {
    for (const bad of ['', 'TOO-LONG-SYMBOL', 'HAS SPACE', 'DROP;TABLE', 123, null, undefined, {}, []]) {
      expect(isRestorableSymbol(bad)).toBe(false);
    }
  });
});

describe('readLastSymbol', () => {
  it('round-trips a written symbol', () => {
    const storage = memoryStorage();
    expect(writeLastSymbol(storage, 'AAPL')).toBe(true);
    expect(readLastSymbol(storage)).toBe('AAPL');
  });

  it('normalizes case and surrounding whitespace on the way in and out', () => {
    const storage = memoryStorage();
    writeLastSymbol(storage, '  aapl  ');
    expect(readLastSymbol(storage)).toBe('AAPL');
  });

  it('restores nothing when nothing was ever stored', () => {
    expect(readLastSymbol(memoryStorage())).toBeNull();
  });

  it('fails safe on every kind of corrupt payload', () => {
    const corrupt = [
      'not json at all',
      '',
      'null',
      '[]',
      '"AAPL"',
      '{"version":2,"symbol":"AAPL"}',
      '{"symbol":"AAPL"}',
      '{"version":1}',
      '{"version":1,"symbol":""}',
      '{"version":1,"symbol":"NOT A SYMBOL"}',
      '{"version":1,"symbol":"WAY-TOO-LONG-SYMBOL"}',
      '{"version":1,"symbol":123}',
      '{"version":1,"symbol":null}',
      '{"version":"1","symbol":"AAPL"}',
    ];
    for (const raw of corrupt) {
      expect(readLastSymbol(memoryStorage({ [LAST_SYMBOL_STORAGE_KEY]: raw }))).toBeNull();
    }
  });

  it('survives hostile storage without throwing', () => {
    expect(() => readLastSymbol(hostileStorage)).not.toThrow();
    expect(readLastSymbol(hostileStorage)).toBeNull();
    expect(readLastSymbol(null)).toBeNull();
    expect(readLastSymbol(undefined)).toBeNull();
  });
});

describe('writeLastSymbol', () => {
  it('refuses to store an invalid or blank symbol, preserving the old value', () => {
    const storage = memoryStorage();
    writeLastSymbol(storage, 'AAPL');
    for (const bad of ['', '   ', 'BAD SYMBOL', 'TOO-LONG-SYMBOL', 42, null, undefined, {}]) {
      expect(writeLastSymbol(storage, bad)).toBe(false);
    }
    expect(readLastSymbol(storage)).toBe('AAPL');
  });

  it('stores a versioned envelope rather than a bare string', () => {
    const storage = memoryStorage();
    writeLastSymbol(storage, 'NVDA');
    expect(JSON.parse(storage.raw()[LAST_SYMBOL_STORAGE_KEY])).toEqual({ version: 1, symbol: 'NVDA' });
  });

  it('returns false instead of throwing when storage is unavailable', () => {
    expect(writeLastSymbol(hostileStorage, 'AAPL')).toBe(false);
    expect(writeLastSymbol(null, 'AAPL')).toBe(false);
  });
});

describe('clearLastSymbol', () => {
  it('removes only its own key', () => {
    const storage = memoryStorage({ 'dizer.workspace-layout.v1': '{"grid":"x"}' });
    writeLastSymbol(storage, 'AAPL');
    clearLastSymbol(storage);
    expect(storage.raw()[LAST_SYMBOL_STORAGE_KEY]).toBeUndefined();
    expect(storage.raw()['dizer.workspace-layout.v1']).toBe('{"grid":"x"}');
  });

  it('is a no-op on hostile storage', () => {
    expect(() => clearLastSymbol(hostileStorage)).not.toThrow();
    expect(() => clearLastSymbol(null)).not.toThrow();
  });
});

describe('storage isolation from other persisted state', () => {
  it('uses a key of its own and touches nothing else', () => {
    const storage = memoryStorage({
      'dizer.ticker-universe.v1': '{"version":1,"tickers":[]}',
      'dizer.workspace-layout.v1': '{"grid":"x"}',
      'dizer.key-levels.v1': '{"version":1,"levels":{}}',
    });
    const before = { ...storage.raw() };
    writeLastSymbol(storage, 'AAPL');
    const after = storage.raw();
    for (const key of Object.keys(before)) expect(after[key]).toBe(before[key]);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length + 1);
    expect(LAST_SYMBOL_STORAGE_KEY).not.toBe('dizer.ticker-universe.v1');
    expect(LAST_SYMBOL_STORAGE_KEY).not.toBe('dizer.workspace-layout.v1');
  });
});