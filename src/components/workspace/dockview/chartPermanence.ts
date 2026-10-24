/**
 * Paper Party — permanent-panel policy (UI-perfection pass + interface cleanup pass)
 *
 * The six trading panels (DAILY / 10 MIN / 1 MIN + LEVEL 2 / T&S / RADAR) are the spine
 * of the workspace: they may be maximized, floated, resized, re-arranged and moved
 * between groups, but they can never be closed. Dockview 8.3.1 exposes no
 * `closable: false` flag, so the guarantee is layered, and this module owns the two pure
 * layers:
 *
 *   1. AFFORDANCE — `getTabContextMenuItems` returns a menu with every close entry
 *      removed for a permanent tab, so the user is never offered a control that
 *      silently does nothing. The tab renderers (see `tabs.tsx`) likewise draw
 *      no close button.
 *   2. RECOVERY — `permanentPanelInsertion` says where a panel should be re-added
 *      after an unavoidable close (middle-click, "Close All", a programmatic
 *      `api.close()`). `DizerWorkspace` calls `addPanel` with this on
 *      `onDidRemovePanel`, which is the layer that actually guarantees permanence.
 *
 * Everything here is pure and synchronous: it reads a panel id and a DockviewApi
 * and returns a decision. It never renders, never subscribes and never touches
 * market data — a user closing a tab must not be able to reach the data layer.
 */

import type { BuiltInContextMenuItem, DockviewApi } from 'dockview-react';
import {
  isPermanentPanelId,
  PERMANENT_PANEL_IDS,
  type DizerPanelId,
} from './panelIds';

/** The menu for a permanent panel: re-arrange, but never destroy. */
export const PERMANENT_PANEL_CONTEXT_MENU_ITEMS: readonly BuiltInContextMenuItem[] = Object.freeze([
  'maximize',
  'float',
]);

/** Stable identity: Dockview diffs this option to decide whether to re-init the menu. */
export function getTabContextMenuItems(_params: {
  panel: { id: string };
}): BuiltInContextMenuItem[] {
  // Every panel in the workspace is permanent now, so there is exactly one menu.
  return PERMANENT_PANEL_CONTEXT_MENU_ITEMS as BuiltInContextMenuItem[];
}

/** True when the item list would let the user destroy a panel. */
export function offersClose(items: readonly BuiltInContextMenuItem[]): boolean {
  return items.some((item) => item === 'close' || item === 'closeAll' || item === 'closeOthers');
}

/** Where a re-added panel belongs, relative to a sibling that is still present. */
export interface PanelInsertion {
  referencePanel: string;
  direction: 'left' | 'right' | 'below';
}

const has = (api: Pick<DockviewApi, 'getPanel'>, id: DizerPanelId): boolean =>
  api.getPanel(id) !== undefined;

/**
 * Deterministic placement for a recovered panel, so re-adding one does not reshuffle the
 * workspace. Charts anchor to the nearest surviving chart; core panels anchor to the
 * nearest surviving core panel, and fall back to sitting below DAILY (which is exactly
 * where the default layout puts the lower row).
 *
 * Returns `null` when nothing can anchor it, and the caller then falls back to its
 * default position.
 */
export function permanentPanelInsertion(
  api: Pick<DockviewApi, 'getPanel'>,
  id: DizerPanelId
): PanelInsertion | null {
  if (!isPermanentPanelId(id)) return null;

  // ---- charts: canonical order DAILY | 10 MIN | 1 MIN --------------------------------
  if (id === 'chart-daily') {
    if (has(api, 'chart-10m')) return { referencePanel: 'chart-10m', direction: 'left' };
    if (has(api, 'chart-1m')) return { referencePanel: 'chart-1m', direction: 'left' };
    return null;
  }
  if (id === 'chart-10m') {
    if (has(api, 'chart-daily')) return { referencePanel: 'chart-daily', direction: 'right' };
    if (has(api, 'chart-1m')) return { referencePanel: 'chart-1m', direction: 'left' };
    return null;
  }
  if (id === 'chart-1m') {
    if (has(api, 'chart-10m')) return { referencePanel: 'chart-10m', direction: 'right' };
    if (has(api, 'chart-daily')) return { referencePanel: 'chart-daily', direction: 'right' };
    return null;
  }

  // ---- core panels: canonical order LEVEL 2 | T&S | RADAR, in the lower row -----------
  if (id === 'depth') {
    if (has(api, 'tape')) return { referencePanel: 'tape', direction: 'left' };
    if (has(api, 'watchlist')) return { referencePanel: 'watchlist', direction: 'left' };
    if (has(api, 'chart-daily')) return { referencePanel: 'chart-daily', direction: 'below' };
    return null;
  }
  if (id === 'tape') {
    if (has(api, 'depth')) return { referencePanel: 'depth', direction: 'right' };
    if (has(api, 'watchlist')) return { referencePanel: 'watchlist', direction: 'left' };
    if (has(api, 'chart-daily')) return { referencePanel: 'chart-daily', direction: 'below' };
    return null;
  }
  // watchlist is last in the canonical core order.
  if (has(api, 'tape')) return { referencePanel: 'tape', direction: 'right' };
  if (has(api, 'depth')) return { referencePanel: 'depth', direction: 'right' };
  if (has(api, 'chart-daily')) return { referencePanel: 'chart-daily', direction: 'below' };
  return null;
}

/** Every permanent panel id, re-exported so callers need only this module. */
export { PERMANENT_PANEL_IDS, isPermanentPanelId };
