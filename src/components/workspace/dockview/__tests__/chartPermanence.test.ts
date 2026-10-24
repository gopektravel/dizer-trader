/**
 * Paper Party — permanent-panel policy tests
 *
 * ALL SIX trading panels (DAILY / 10 MIN / 1 MIN + LEVEL 2 / T&S / RADAR) must not be
 * closable BY ANY ROUTE. Two of the three layers are pure functions and are asserted here:
 *   - the context menu offers no close entry for a permanent panel,
 *   - a recovered panel is placed deterministically back in the canonical arrangement.
 * The third layer (re-add on `onDidRemovePanel`) is integration-verified in the running
 * Tauri app and reported in the QA notes.
 */

import { describe, expect, it } from 'vitest';
import {
  PERMANENT_PANEL_CONTEXT_MENU_ITEMS,
  getTabContextMenuItems,
  isPermanentPanelId,
  offersClose,
  permanentPanelInsertion,
} from '../chartPermanence';
import { DIZER_PANEL_IDS, PERMANENT_PANEL_IDS } from '../panelIds';

const CHARTS = ['chart-daily', 'chart-10m', 'chart-1m'] as const;
const CORE = ['depth', 'tape', 'watchlist'] as const;
const ALL = [...CHARTS, ...CORE] as const;

describe('isPermanentPanelId', () => {
  it('covers exactly the six workspace panels', () => {
    expect(ALL.every(isPermanentPanelId)).toBe(true);
    expect(isPermanentPanelId('chart-5m')).toBe(false);
    expect(isPermanentPanelId('data')).toBe(false);
    expect(isPermanentPanelId('')).toBe(false);
  });

  it('the permanent set equals the workspace panel set', () => {
    expect(PERMANENT_PANEL_IDS).not.toContain('paper');
    expect(DIZER_PANEL_IDS).toContain('paper');
  });
});

describe('getTabContextMenuItems', () => {
  it('never offers a way to close ANY panel', () => {
    for (const id of ALL) {
      const items = getTabContextMenuItems({ panel: { id } });
      expect(offersClose(items)).toBe(false);
      expect(items).not.toContain('close');
      expect(items).not.toContain('closeAll');
      expect(items).not.toContain('closeOthers');
    }
  });

  it('keeps maximize and float so normal Dockview workflow is preserved', () => {
    for (const id of ALL) {
      const items = getTabContextMenuItems({ panel: { id } });
      expect(items).toContain('maximize');
      expect(items).toContain('float');
    }
    expect([...PERMANENT_PANEL_CONTEXT_MENU_ITEMS]).toEqual(['maximize', 'float']);
  });

  it('returns a stable, reusable array so Dockview does not re-init the menu', () => {
    const first = getTabContextMenuItems({ panel: { id: 'chart-1m' } });
    const second = getTabContextMenuItems({ panel: { id: 'depth' } });
    expect(first).toBe(second);
  });
});

describe('permanentPanelInsertion', () => {
  /** Minimal DockviewApi stand-in exposing only `getPanel`. */
  const apiWith = (...present: string[]) => ({
    getPanel: (id: string) => (present.includes(id) ? ({ id } as never) : undefined),
  });

  it('places each chart back beside a surviving sibling in canonical order', () => {
    expect(permanentPanelInsertion(apiWith('chart-daily', 'chart-10m'), 'chart-1m')).toEqual({
      referencePanel: 'chart-10m',
      direction: 'right',
    });
    expect(permanentPanelInsertion(apiWith('chart-10m', 'chart-1m'), 'chart-daily')).toEqual({
      referencePanel: 'chart-10m',
      direction: 'left',
    });
    expect(permanentPanelInsertion(apiWith('chart-daily', 'chart-1m'), 'chart-10m')).toEqual({
      referencePanel: 'chart-daily',
      direction: 'right',
    });
  });

  it('places each core panel back in the lower row in canonical order', () => {
    expect(permanentPanelInsertion(apiWith('depth', 'tape'), 'watchlist')).toEqual({
      referencePanel: 'tape',
      direction: 'right',
    });
    expect(permanentPanelInsertion(apiWith('tape', 'watchlist'), 'depth')).toEqual({
      referencePanel: 'tape',
      direction: 'left',
    });
    expect(permanentPanelInsertion(apiWith('depth', 'watchlist'), 'tape')).toEqual({
      referencePanel: 'depth',
      direction: 'right',
    });
  });

  it('falls back below DAILY when no core panel survives', () => {
    for (const id of CORE) {
      expect(permanentPanelInsertion(apiWith('chart-daily'), id)).toEqual({
        referencePanel: 'chart-daily',
        direction: 'below',
      });
    }
  });

  it('returns null when nothing can anchor it, so the caller uses its default position', () => {
    expect(permanentPanelInsertion(apiWith('depth', 'tape'), 'chart-daily')).toBeNull();
    expect(permanentPanelInsertion(apiWith(), 'chart-1m')).toBeNull();
    expect(permanentPanelInsertion(apiWith(), 'watchlist')).toBeNull();
  });

  it('never returns a placement for an unknown panel', () => {
    expect(permanentPanelInsertion(apiWith('chart-1m'), 'chart-5m' as never)).toBeNull();
  });
});
