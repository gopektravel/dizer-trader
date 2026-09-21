/**
 * Paper Party — Ticker Universe Persistence (M6)
 *
 * Local-only persistence adapters for `TickerUniverseStore`. No cloud. The storage
 * contract is tiny so tests can use the in-memory adapter and the app uses the
 * WebView's localStorage (kept on-disk by the OS webview user-data profile, so the
 * user's prepared universe/key levels survive closing and reopening Dizer).
 *
 * NOTE: only the ticker universe + key levels are persisted. Market-data buffers are
 * runtime memory and are explicitly NOT persisted.
 */

import type { UniversePersistence } from './types';

const UNIVERSE_STORAGE_KEY = 'dizer.ticker-universe.v1';

/** localStorage-backed adapter for the running Tauri/WebView app. */
export function createLocalStorageUniversePersistence(): UniversePersistence {
  return {
    load(): string | null {
      try {
        return window.localStorage.getItem(UNIVERSE_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save(raw: string): void {
      try {
        window.localStorage.setItem(UNIVERSE_STORAGE_KEY, raw);
      } catch {
        // Tolerate storage failures (private mode / quota) without crashing.
      }
    },
  };
}

/** In-memory adapter for tests / non-browser environments. */
export function createMemoryUniversePersistence(
  initialRaw: string | null = null
): UniversePersistence & { raw(): string | null } {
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