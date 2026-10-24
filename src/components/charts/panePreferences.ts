/**
 * Paper Party — 1-minute chart pane-size preferences
 *
 * Stores the user's chosen Price / Volume / RVOL split in the WebView's localStorage, so a
 * relaunch restores the workspace they built rather than the one we guessed at install time.
 *
 * WHY ITS OWN KEY AND NOT THE DOCKVIEW LAYOUT KEY
 *
 * The dockview layout (`dizer.workspace-layout.v1`) describes which panels exist, where they
 * float and which tab is active. This describes the internal proportions of ONE panel's contents.
 * They change at completely different moments — dragging a chart separator every few minutes
 * versus arranging panels once per workspace — so folding them together would mean writing the
 * whole layout on every pointermove and would couple two concerns that must be able to fail
 * independently. Same architecture (a small pure sanitizer plus a never-throwing storage
 * wrapper), separate key, deliberately not bumped.
 *
 * HARD RULES
 *  - This module is pure storage. It never touches market data, subscriptions, providers,
 *    indicators, or the chart itself.
 *  - A saved split is treated as UNTRUSTED input. It is shape-checked and then passed through
 *    `normalizePaneShares`, so a corrupted file, a stale schema, or a hand-edited value cannot
 *    produce a chart with a collapsed price plot.
 *  - Corruption is never fatal: any failure returns `null` and the chart uses its defaults.
 *  - Storage quota / private-mode errors are swallowed on save; a preference that cannot be
 *    written is not worth an error dialog.
 */

import {
  DEFAULT_PANE_SHARES,
  normalizePaneShares,
  type PaneShares,
} from './chartMath';

export const PANE_SIZES_STORAGE_KEY = 'dizer.pane-sizes.v1';

/** Minimal storage contract so this module is testable without a browser. */
export interface PaneStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The WebView's localStorage, or `null` when unavailable (tests / SSR / locked-down webview). */
function defaultStorage(): PaneStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Validate an untrusted parsed split.
 *
 * Returns shares already clamped to what the chart can render, or `null` when the payload is not
 * even recognisably a split — in which case the caller uses the defaults rather than guessing.
 *
 * Note what is deliberately NOT required: the individual numbers need not be positive. A negative
 * or absurd share is a real thing a hand-edited file can contain, and `normalizePaneShares` is
 * precisely the function that knows how to pull it back into range, so re-implementing a second
 * (weaker) validation here would only create a second set of rules to keep in step.
 */
export function sanitizePaneShares(raw: unknown): PaneShares | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { volume?: unknown; rvol?: unknown };
  const hasVolume = typeof candidate.volume === 'number' && Number.isFinite(candidate.volume);
  const hasRvol = typeof candidate.rvol === 'number' && Number.isFinite(candidate.rvol);
  // Half a split is not a split: honouring only the volume share would silently reset the RVOL
  // pane the user had sized, so a partial payload is refused and both defaults are used.
  if (!hasVolume || !hasRvol) return null;
  return normalizePaneShares({ volume: candidate.volume as number, rvol: candidate.rvol as number });
}

/** Read the stored split, or `null` when there is nothing usable. Never throws. */
export function loadPaneShares(storage: PaneStorage | null = defaultStorage()): PaneShares | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(PANE_SIZES_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return sanitizePaneShares(JSON.parse(raw));
  } catch {
    // A truncated or non-JSON value is corruption, not an error worth surfacing.
    return null;
  }
}

/** Persist the split. Never throws; returns whether it was actually written. */
export function savePaneShares(
  shares: PaneShares,
  storage: PaneStorage | null = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(PANE_SIZES_STORAGE_KEY, JSON.stringify(normalizePaneShares(shares)));
    return true;
  } catch {
    return false;
  }
}

/** Forget the stored split so the next render uses the defaults. Never throws. */
export function clearPaneShares(storage: PaneStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(PANE_SIZES_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** The split to render with: the stored one when it is usable, otherwise the defaults. */
export function resolvePaneShares(storage: PaneStorage | null = defaultStorage()): PaneShares {
  return loadPaneShares(storage) ?? { ...DEFAULT_PANE_SHARES };
}