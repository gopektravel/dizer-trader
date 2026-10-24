/// <reference types="node" />
/**
 * REGRESSION COVER — Time & Sales presentation preferences.
 *
 * Mode and sensitivity are PREFERENCES: they must persist, but a corrupted or hand-edited
 * value must never break the panel — it falls back to the defaults.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TAPE_PREFERENCES,
  TAPE_PREFERENCES_STORAGE_KEY,
  loadTapePreferences,
  resolveTapePreferences,
  sanitizeTapePreferences,
  saveTapePreferences,
  type TapeStorage,
} from '../tapePreferences';

function memoryStorage(seed: Record<string, string> = {}): TapeStorage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('sanitizeTapePreferences', () => {
  it('accepts a valid payload', () => {
    expect(sanitizeTapePreferences({ mode: 'SIGNIFICANT', sensitivity: 'HIGH' })).toEqual({
      mode: 'SIGNIFICANT',
      sensitivity: 'HIGH',
    });
  });

  it('refuses anything not recognisably valid (no guessing)', () => {
    expect(sanitizeTapePreferences(null)).toBeNull();
    expect(sanitizeTapePreferences('ALL')).toBeNull();
    expect(sanitizeTapePreferences({ mode: 'MAYBE', sensitivity: 'NORMAL' })).toBeNull();
    expect(sanitizeTapePreferences({ mode: 'ALL', sensitivity: 'ULTRA' })).toBeNull();
    expect(sanitizeTapePreferences({ mode: 'ALL' })).toBeNull();
  });
});

describe('load / save / resolve', () => {
  it('round-trips a saved preference', () => {
    const storage = memoryStorage();
    expect(saveTapePreferences({ mode: 'SIGNIFICANT', sensitivity: 'LOW' }, storage)).toBe(true);
    expect(loadTapePreferences(storage)).toEqual({ mode: 'SIGNIFICANT', sensitivity: 'LOW' });
  });

  it('returns null when nothing is stored, and defaults on resolve', () => {
    const storage = memoryStorage();
    expect(loadTapePreferences(storage)).toBeNull();
    expect(resolveTapePreferences(storage)).toEqual(DEFAULT_TAPE_PREFERENCES);
  });

  it('survives corrupted JSON by falling back to defaults', () => {
    const storage = memoryStorage({ [TAPE_PREFERENCES_STORAGE_KEY]: '{not json' });
    expect(loadTapePreferences(storage)).toBeNull();
    expect(resolveTapePreferences(storage)).toEqual(DEFAULT_TAPE_PREFERENCES);
  });

  it('never throws when storage itself throws', () => {
    const hostile: TapeStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadTapePreferences(hostile)).toBeNull();
    expect(saveTapePreferences({ mode: 'ALL', sensitivity: 'NORMAL' }, hostile)).toBe(false);
    expect(resolveTapePreferences(hostile)).toEqual(DEFAULT_TAPE_PREFERENCES);
  });
});
