/// <reference types="node" />
/**
 * REGRESSION COVER — intraday volume-indicator preferences.
 *
 * The three volume concepts (VMOM / RVOL / Better Volume) are toggled here and persisted.
 * A corrupted or hand-edited value must fall back to defaults and never throw.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOLUME_INDICATOR_PREFERENCES,
  VOLUME_INDICATOR_PREFS_STORAGE_KEY,
  loadVolumeIndicatorPreferences,
  resolveVolumeIndicatorPreferences,
  sanitizeVolumeIndicatorPreferences,
  saveVolumeIndicatorPreferences,
  type VolumeIndicatorStorage,
} from '../volumeIndicatorPreferences';

function memoryStorage(seed: Record<string, string> = {}): VolumeIndicatorStorage {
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

describe('volume indicator preferences', () => {
  it('defaults: VMOM on, RVOL off, Better Volume on, NORMAL', () => {
    expect(DEFAULT_VOLUME_INDICATOR_PREFERENCES).toEqual({
      vmom: true,
      rvol: false,
      betterVolume: true,
      sensitivity: 'NORMAL',
    });
  });

  it('accepts a valid payload and round-trips it', () => {
    const storage = memoryStorage();
    const prefs = { vmom: false, rvol: true, betterVolume: false, sensitivity: 'HIGH' as const };
    expect(saveVolumeIndicatorPreferences(prefs, storage)).toBe(true);
    expect(loadVolumeIndicatorPreferences(storage)).toEqual(prefs);
  });

  it('refuses a partial or invalid payload (no guessing)', () => {
    expect(sanitizeVolumeIndicatorPreferences(null)).toBeNull();
    expect(sanitizeVolumeIndicatorPreferences({ vmom: true })).toBeNull();
    expect(
      sanitizeVolumeIndicatorPreferences({ vmom: true, rvol: false, betterVolume: true, sensitivity: 'ULTRA' })
    ).toBeNull();
  });

  it('survives corrupted JSON and throwing storage', () => {
    const corrupted = memoryStorage({ [VOLUME_INDICATOR_PREFS_STORAGE_KEY]: '{not json' });
    expect(loadVolumeIndicatorPreferences(corrupted)).toBeNull();
    expect(resolveVolumeIndicatorPreferences(corrupted)).toEqual(DEFAULT_VOLUME_INDICATOR_PREFERENCES);

    const hostile: VolumeIndicatorStorage = {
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
    expect(loadVolumeIndicatorPreferences(hostile)).toBeNull();
    expect(saveVolumeIndicatorPreferences(DEFAULT_VOLUME_INDICATOR_PREFERENCES, hostile)).toBe(false);
  });
});
