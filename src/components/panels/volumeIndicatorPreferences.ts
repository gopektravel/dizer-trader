/**
 * Paper Party — intraday volume-indicator preferences (1-minute chart only)
 *
 * Persists which of the three SEPARATE volume concepts are shown, and the significance
 * sensitivity. These are PRESENTATION preferences: they change what is drawn and the
 * thresholds used, never any market data.
 *
 *   VMOM          — the smoothed participation-momentum line (default ON)
 *   RVOL          — the conventional time-of-day relative volume (default OFF, optional)
 *   BETTER VOLUME — anomaly highlighting on the histogram (default ON)
 *
 * Untrusted-input safe, like `tapePreferences` / `panePreferences`: a corrupted or hand-edited
 * value falls back to the defaults and never throws.
 */

import type { VmomSensitivity } from '../charts/vmom';

export const VOLUME_INDICATOR_PREFS_STORAGE_KEY = 'dizer.volume-indicators.v1';

export interface VolumeIndicatorPreferences {
  /** Show the VMOM momentum line. */
  vmom: boolean;
  /** Show the conventional RVOL line (optional, off by default). */
  rvol: boolean;
  /** Highlight anomalous volume bars (Better Volume). */
  betterVolume: boolean;
  /** VMOM window sensitivity. */
  sensitivity: VmomSensitivity;
}

export const DEFAULT_VOLUME_INDICATOR_PREFERENCES: VolumeIndicatorPreferences = Object.freeze({
  vmom: true,
  rvol: false,
  betterVolume: true,
  sensitivity: 'NORMAL',
});

export interface VolumeIndicatorStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): VolumeIndicatorStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Validate untrusted parsed preferences; null when not recognisably a valid payload. */
export function sanitizeVolumeIndicatorPreferences(raw: unknown): VolumeIndicatorPreferences | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as { vmom?: unknown; rvol?: unknown; betterVolume?: unknown; sensitivity?: unknown };
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const vmom = bool(c.vmom);
  const rvol = bool(c.rvol);
  const betterVolume = bool(c.betterVolume);
  const sensitivity =
    c.sensitivity === 'LOW' || c.sensitivity === 'NORMAL' || c.sensitivity === 'HIGH' ? c.sensitivity : null;
  if (vmom === null || rvol === null || betterVolume === null || sensitivity === null) return null;
  return { vmom, rvol, betterVolume, sensitivity };
}

export function loadVolumeIndicatorPreferences(
  storage: VolumeIndicatorStorage | null = defaultStorage()
): VolumeIndicatorPreferences | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(VOLUME_INDICATOR_PREFS_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return sanitizeVolumeIndicatorPreferences(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveVolumeIndicatorPreferences(
  prefs: VolumeIndicatorPreferences,
  storage: VolumeIndicatorStorage | null = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(VOLUME_INDICATOR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export function resolveVolumeIndicatorPreferences(
  storage: VolumeIndicatorStorage | null = defaultStorage()
): VolumeIndicatorPreferences {
  return loadVolumeIndicatorPreferences(storage) ?? { ...DEFAULT_VOLUME_INDICATOR_PREFERENCES };
}
