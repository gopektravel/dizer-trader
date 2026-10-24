/**
 * Paper Party — Workspace layout persistence (UI-perfection pass)
 *
 * Stores the Dockview arrangement (panel positions, sizes, active tab, floating
 * groups) in the WebView's localStorage so a relaunch restores the user's own
 * workspace instead of the built-in default.
 *
 * HARD RULES
 *  - This module is pure storage. It never touches market data, subscriptions,
 *    providers or the universe/key-level stores.
 *  - A saved layout is treated as UNTRUSTED input. It is shape-validated, unknown
 *    panel ids are dropped, and popout groups are refused outright (popout windows
 *    are intentionally unreachable in this app). A layout that does not contain all
 *    six PERMANENT panels is rejected so the workspace falls back to the default
 *    rather than opening a workspace missing its spine.
 *  - Corruption is never fatal: any failure returns `null` and the caller uses the
 *    default layout. Storage quota/private-mode errors are swallowed on save.
 */

import type { SerializedDockview } from 'dockview-react';
import { DIZER_PANEL_IDS, PERMANENT_PANEL_IDS, tabComponentKeyFor } from './dockview/panelIds';

export const WORKSPACE_LAYOUT_STORAGE_KEY = 'dizer.workspace-layout.v1';

/** Minimal storage contract so this module is testable without a browser. */
export interface LayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The WebView's localStorage, or `null` when unavailable (tests / SSR). */
function defaultStorage(): LayoutStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const KNOWN_PANEL_IDS: ReadonlySet<string> = new Set<string>(DIZER_PANEL_IDS);

/**
 * Validate an untrusted parsed layout.
 *
 * Returns a layout that is safe to hand to `api.fromJSON`, or `null` when it cannot
 * be trusted. The checks are deliberately conservative: a partially-understood
 * layout is worse than the default, because Dockview would render a workspace the
 * user cannot reason about.
 */
export function sanitizeLayout(raw: unknown): SerializedDockview | null {
  if (!raw || typeof raw !== 'object') return null;
  const layout = raw as Partial<SerializedDockview>;

  // `grid` is the split tree and `panels` the content map; both are mandatory.
  if (!layout.grid || typeof layout.grid !== 'object') return null;
  if (!layout.panels || typeof layout.panels !== 'object') return null;

  const panels = layout.panels as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const [id, panel] of Object.entries(panels)) {
    if (!KNOWN_PANEL_IDS.has(id)) continue; // stale/foreign id — drop it
    if (!panel || typeof panel !== 'object') continue;
    kept[id] = panel;
  }

  // All six panels are permanent: a layout without them is not a workspace we can
  // honour, so fall back to the default instead.
  for (const id of PERMANENT_PANEL_IDS) {
    if (!(id in kept)) return null;
  }

  // TAB RENDERER IS OURS, NOT THE PAYLOAD'S. The tab is where a panel's name (and, for a
  // chart, its data facts) lives, and Dockview's DEFAULT tab draws a close button. A
  // layout saved before the current renderers would therefore silently resurrect the close
  // button on a permanent panel, so the key is overwritten from our own identity table on
  // every restore rather than trusted from storage. (Found in real QA: a layout saved
  // before the core tab existed came back with an X on LEVEL 2 / T&S / RADAR.)
  for (const [id, panel] of Object.entries(kept)) {
    kept[id] = { ...(panel as Record<string, unknown>), tabComponent: tabComponentKeyFor(id as never) };
  }

  // Popout windows are intentionally unreachable; never restore one.
  const { popoutGroups: _discardedPopouts, ...rest } = layout;

  return {
    ...rest,
    panels: kept,
  } as unknown as SerializedDockview;
}

/** Read + validate the saved layout. `null` means "use the default layout". */
export function loadSavedLayout(storage: LayoutStorage | null = defaultStorage()): SerializedDockview | null {
  if (!storage) return null;
  let rawText: string | null;
  try {
    rawText = storage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!rawText) return null;
  try {
    return sanitizeLayout(JSON.parse(rawText));
  } catch {
    return null;
  }
}

/** Persist the current arrangement. Never throws. */
export function saveLayout(
  layout: SerializedDockview,
  storage: LayoutStorage | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Private mode / quota: the workspace simply is not persisted this session.
  }
}

/** Drop the saved arrangement so the next boot uses the default layout. */
export function clearSavedLayout(storage: LayoutStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(WORKSPACE_LAYOUT_STORAGE_KEY);
  } catch {
    // Nothing to do; the in-memory reset already happened.
  }
}
