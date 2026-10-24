/**
 * Paper Party — Key Levels Persistence (M7)
 *
 * Local-only persistence adapters for `KeyLevelStore`. No cloud. Mirrors the M6
 * universe persistence contract: the app uses the WebView's localStorage (kept on-disk
 * by the OS webview user-data profile), tests use the in-memory adapter.
 *
 * Migration: M6 stored key levels on `TickerEntry.keyLevels` inside
 * `dizer.ticker-universe.v1`. `extractLegacyLevels` folds those into the new
 * symbol-keyed shape (tagged `source: 'manual'`) so previously drawn levels survive
 * the M7 upgrade. The universe payload itself is NOT modified (one-way copy).
 */

import type { KeyLevel, KeyLevelPersistence } from './keyLevels';
import { sanitizeKeyLevel } from './keyLevels';
import { normalizeSymbol, isValidSymbol } from './TickerUniverseStore';

export const KEY_LEVELS_STORAGE_KEY = 'dizer.key-levels.v1';

/** Key of the legacy M6 universe payload (levels embedded on TickerEntry). */
export const LEGACY_UNIVERSE_STORAGE_KEY = 'dizer.ticker-universe.v1';

/** localStorage-backed adapter for the running Tauri/WebView app. */
export function createLocalStorageKeyLevelPersistence(): KeyLevelPersistence {
  return {
    load(): string | null {
      try {
        return window.localStorage.getItem(KEY_LEVELS_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save(raw: string): void {
      try {
        window.localStorage.setItem(KEY_LEVELS_STORAGE_KEY, raw);
      } catch {
        // Tolerate storage failures (private mode / quota) without crashing.
      }
    },
  };
}

/** In-memory adapter for tests / non-browser environments. */
export function createMemoryKeyLevelPersistence(
  initialRaw: string | null = null
): KeyLevelPersistence & { raw(): string | null } {
  let stored = initialRaw;
  return {
    load(): string | null {
      return stored;
    },
    save(raw: string): void {
      stored = raw;
    },
    raw(): string | null {
      return stored;
    },
  };
}

/** Reads the OLD M6 universe payload from localStorage (returns null when unset/corrupt). */
export function legacyUniverseRaw(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(LEGACY_UNIVERSE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Folds M6 `TickerEntry.keyLevels` into the M7 symbol-keyed map. Returns `null` when
 * the payload is malformed or contains no usable levels. Malformed entries/levels are
 * dropped defensively (never fabricated); the returned map is insertion-ordered.
 */
export function extractLegacyLevels(rawUniverse: string): Record<string, KeyLevel[]> | null {
  let parsed: { tickers?: unknown };
  try {
    parsed = JSON.parse(rawUniverse) as { tickers?: unknown };
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tickers)) return null;

  const symbolLevels: Record<string, KeyLevel[]> = {};
  for (const entry of parsed.tickers as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const ticker = entry as Record<string, unknown>;
    const symbol = normalizeSymbol(typeof ticker.symbol === 'string' ? ticker.symbol : '');
    if (!isValidSymbol(symbol) || !Array.isArray(ticker.keyLevels)) continue;
    const levels = (ticker.keyLevels as unknown[])
      .map((value) => sanitizeKeyLevel(value, symbol))
      .filter((level): level is KeyLevel => level !== null);
    if (levels.length === 0) continue;
    symbolLevels[symbol] = [...(symbolLevels[symbol] ?? []), ...levels];
  }

  return Object.keys(symbolLevels).length > 0 ? symbolLevels : null;
}