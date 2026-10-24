/**
 * Paper Party — last-selected-symbol persistence (pure, storage-only)
 *
 * "If AAPL is on screen when Paper Party closes, AAPL is on screen when it reopens."
 *
 * INDEPENDENT BY CONSTRUCTION: this is its OWN storage key and its OWN module. It does
 * not read, write, migrate or invalidate:
 *   - the ticker universe   (`dizer.ticker-universe.v1`)
 *   - the key-level store
 *   - the workspace layout   (`dizer.workspace-layout.v1`)
 * so restoring a symbol can never add to the watchlist, re-arm anything, or disturb a
 * saved panel arrangement.
 *
 * RESTORE IS DISPLAY-ONLY: this module returns a symbol STRING and nothing else. It
 * owns no store, no manager and no subscription. Whatever consumes it must pass it to
 * the same display-only selection path a typed ticker takes, which by construction never
 * marks a symbol monitored and never arms one. (See `Terminal.tsx`.)
 *
 * CORRUPT STORAGE FAILS SAFE: every read is defensive. A non-string, unparseable JSON,
 * a missing/!finite version, a non-string symbol, or a symbol that fails the universe's
 * own conservative pattern all resolve to `null` — "no symbol to restore" — rather than
 * throwing or, worse, being passed to the data layer as an empty or bogus ticker.
 */

import { isValidSymbol, normalizeSymbol } from '../../universe/TickerUniverseStore';

/** Distinct from every other Paper Party key. Bump the suffix to invalidate. */
export const LAST_SYMBOL_STORAGE_KEY = 'dizer.last-symbol.v1';

const ENVELOPE_VERSION = 1;

/** The minimal surface we need; `window.localStorage` satisfies it. */
export interface SymbolStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Validate a persisted value WITHOUT touching storage.
 *
 * Reuses the universe's own symbol rule so the restored ticker is exactly as
 * constrained as one the user could have typed. Exported for tests and so a caller can
 * gate a restore before doing anything observable.
 */
export function isRestorableSymbol(value: unknown): value is string {
  return typeof value === 'string' && isValidSymbol(value);
}

/**
 * Read the last selected symbol.
 *
 * Returns `null` for: nothing stored, corrupt JSON, wrong shape, wrong version, or an
 * invalid symbol. Never throws — a hostile or half-written value is simply ignored.
 */
export function readLastSymbol(storage: SymbolStorage | null | undefined): string | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(LAST_SYMBOL_STORAGE_KEY);
  } catch {
    // Blocked storage (private mode / disabled cookies) is not an error worth raising.
    return null;
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const envelope = parsed as { version?: unknown; symbol?: unknown };
  if (envelope.version !== ENVELOPE_VERSION) return null;
  if (!isRestorableSymbol(envelope.symbol)) return null;

  // A stored symbol is re-normalized on the way out, so lowercase or padded values
  // (which would fail `isValidSymbol` as written) can never reach the data layer.
  const normalized = normalizeSymbol(envelope.symbol);
  return isValidSymbol(normalized) ? normalized : null;
}

/**
 * Persist a symbol selection.
 *
 * Returns whether it was stored. An invalid or blank symbol is NOT written — we never
 * replace a good remembered value with garbage. A throwing storage is swallowed: the
 * app keeps working, it just will not remember next time.
 */
export function writeLastSymbol(storage: SymbolStorage | null | undefined, raw: unknown): boolean {
  if (!storage) return false;
  if (typeof raw !== 'string') return false;
  const normalized = normalizeSymbol(raw.trim());
  if (!isValidSymbol(normalized)) return false;
  try {
    storage.setItem(LAST_SYMBOL_STORAGE_KEY, JSON.stringify({ version: ENVELOPE_VERSION, symbol: normalized }));
    return true;
  } catch {
    return false;
  }
}

/** Forget the remembered symbol (used by "clear workspace selection"). */
export function clearLastSymbol(storage: SymbolStorage | null | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(LAST_SYMBOL_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/** The app's own storage, or null when there is no window (tests / SSR). */
export function browserSymbolStorage(): SymbolStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}