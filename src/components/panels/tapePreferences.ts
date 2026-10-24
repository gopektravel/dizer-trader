/**
 * Paper Party — Time & Sales presentation preferences
 *
 * Persists the user's tape MODE (ALL / SIGNIFICANT) and significance SENSITIVITY
 * (LOW / NORMAL / HIGH) in the WebView's localStorage, so a relaunch restores the tape the
 * trader built rather than the default.
 *
 * HARD RULES (same architecture as `panePreferences`):
 *  - Pure storage. It never touches market data, subscriptions, providers or the panel.
 *  - A saved value is UNTRUSTED input: shape-checked, and an unrecognised value is refused
 *    rather than guessed. Corruption is never fatal — any failure returns null and the caller
 *    uses the defaults.
 *  - These are PRESENTATION preferences only. They change significance THRESHOLDS, never data.
 */

import type { SignificanceSensitivity } from './printSignificance';

export const TAPE_PREFERENCES_STORAGE_KEY = 'dizer.tape-prefs.v1';

export type TapeMode = 'ALL' | 'SIGNIFICANT';

export interface TapePreferences {
  mode: TapeMode;
  sensitivity: SignificanceSensitivity;
}

export const DEFAULT_TAPE_PREFERENCES: TapePreferences = Object.freeze({
  mode: 'ALL',
  sensitivity: 'NORMAL',
});

/** Minimal storage contract so this module is testable without a browser. */
export interface TapeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): TapeStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Validate untrusted parsed preferences; null when not recognisably a valid payload. */
export function sanitizeTapePreferences(raw: unknown): TapePreferences | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { mode?: unknown; sensitivity?: unknown };
  const mode = candidate.mode === 'ALL' || candidate.mode === 'SIGNIFICANT' ? candidate.mode : null;
  const sensitivity =
    candidate.sensitivity === 'LOW' || candidate.sensitivity === 'NORMAL' || candidate.sensitivity === 'HIGH'
      ? candidate.sensitivity
      : null;
  if (mode === null || sensitivity === null) return null;
  return { mode, sensitivity };
}

export function loadTapePreferences(storage: TapeStorage | null = defaultStorage()): TapePreferences | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(TAPE_PREFERENCES_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return sanitizeTapePreferences(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveTapePreferences(
  prefs: TapePreferences,
  storage: TapeStorage | null = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(TAPE_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

/** The preferences to render with: the stored ones when usable, otherwise the defaults. */
export function resolveTapePreferences(storage: TapeStorage | null = defaultStorage()): TapePreferences {
  return loadTapePreferences(storage) ?? { ...DEFAULT_TAPE_PREFERENCES };
}
