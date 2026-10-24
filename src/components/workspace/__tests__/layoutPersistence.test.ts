/**
 * Paper Party — workspace layout persistence tests
 *
 * A saved layout is UNTRUSTED input (it lives in localStorage, survives upgrades and
 * can be hand-edited). The important behaviours are the negative ones: garbage must
 * never reach `api.fromJSON`, and storage failure must never break the workspace.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_LAYOUT_STORAGE_KEY,
  clearSavedLayout,
  loadSavedLayout,
  sanitizeLayout,
  saveLayout,
  type LayoutStorage,
} from '../layoutPersistence';

/** In-memory stand-in for localStorage. */
function fakeStorage(initial: Record<string, string> = {}): LayoutStorage & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

/** A minimal but structurally valid layout containing all six permanent panels. */
function validLayout(): Record<string, unknown> {
  return {
    grid: { rootData: { type: 'branch', children: [] } },
    panels: {
      'chart-daily': { id: 'chart-daily', contentComponent: 'chart-daily' },
      'chart-10m': { id: 'chart-10m', contentComponent: 'chart-10m' },
      'chart-1m': { id: 'chart-1m', contentComponent: 'chart-1m' },
      depth: { id: 'depth', contentComponent: 'depth' },
      tape: { id: 'tape', contentComponent: 'tape' },
      watchlist: { id: 'watchlist', contentComponent: 'watchlist' },
    },
    activeGroup: 'g1',
  };
}

const ALL_PANEL_KEYS = ['chart-10m', 'chart-1m', 'chart-daily', 'depth', 'tape', 'watchlist'];

describe('sanitizeLayout', () => {
  it('accepts a valid layout and keeps every known panel', () => {
    const result = sanitizeLayout(validLayout());
    expect(result).not.toBeNull();
    expect(Object.keys(result!.panels).sort()).toEqual(ALL_PANEL_KEYS);
  });

  it('rejects anything that is not an object', () => {
    expect(sanitizeLayout(null)).toBeNull();
    expect(sanitizeLayout(undefined)).toBeNull();
    expect(sanitizeLayout('{}')).toBeNull();
    expect(sanitizeLayout(42)).toBeNull();
  });

  it('rejects a layout with no grid tree or no panels map', () => {
    expect(sanitizeLayout({ panels: {} })).toBeNull();
    expect(sanitizeLayout({ grid: {} })).toBeNull();
    expect(sanitizeLayout({ grid: 'nope', panels: {} })).toBeNull();
    expect(sanitizeLayout({ grid: {}, panels: 'nope' })).toBeNull();
  });

  it('rejects a layout that is missing one of the permanent charts', () => {
    const layout = validLayout();
    delete (layout.panels as Record<string, unknown>)['chart-1m'];
    expect(sanitizeLayout(layout)).toBeNull();
  });

  it('rejects a layout that is missing one of the permanent core panels', () => {
    for (const id of ['depth', 'tape', 'watchlist']) {
      const layout = validLayout();
      delete (layout.panels as Record<string, unknown>)[id];
      expect(sanitizeLayout(layout)).toBeNull();
    }
  });

  it('drops unknown / stale panel ids instead of handing them to Dockview', () => {
    const layout = validLayout();
    (layout.panels as Record<string, unknown>)['chart-legacy-5m'] = { id: 'chart-legacy-5m' };
    (layout.panels as Record<string, unknown>)['evil'] = { id: 'evil' };
    const result = sanitizeLayout(layout);
    expect(result).not.toBeNull();
    expect(result!.panels).not.toHaveProperty('chart-legacy-5m');
    expect(result!.panels).not.toHaveProperty('evil');
    // ...and the six permanent panels survive the filtering.
    expect(Object.keys(result!.panels)).toHaveLength(6);
  });

  it('FORCES our own tab renderer onto a restored layout, never the saved one', () => {
    // Real QA finding: a layout saved before the core tab existed came back with Dockview's
    // DEFAULT tab on LEVEL 2 / T&S / RADAR — which draws a close button on a panel that
    // must be permanent. The renderer is part of panel identity, so it is overwritten from
    // the identity table on every restore rather than trusted from storage.
    const layout = validLayout();
    (layout.panels as Record<string, unknown>).depth = { id: 'depth', contentComponent: 'depth' };
    (layout.panels as Record<string, unknown>)['chart-1m'] = {
      id: 'chart-1m',
      contentComponent: 'chart-1m',
      tabComponent: 'some-stale-renderer',
    };
    const result = sanitizeLayout(layout);
    expect(result).not.toBeNull();
    const panels = result!.panels as Record<string, { tabComponent?: string }>;
    expect(panels.depth.tabComponent).toBe('core-tab');
    expect(panels.tape.tabComponent).toBe('core-tab');
    expect(panels.watchlist.tabComponent).toBe('core-tab');
    expect(panels['chart-1m'].tabComponent).toBe('chart-tab');
    expect(panels['chart-daily'].tabComponent).toBe('chart-tab');
  });

  it('refuses to restore a popout window', () => {
    const layout = { ...validLayout(), popoutGroups: [{ id: 'p1' }] };
    const result = sanitizeLayout(layout);
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('popoutGroups');
  });

  it('refuses a layout whose permanent panel entry is corrupt rather than trusting it', () => {
    // Every panel is permanent now, so a corrupt entry for one of them cannot simply be
    // dropped — that would restore a workspace missing its spine. The layout is refused.
    const layout = validLayout();
    (layout.panels as Record<string, unknown>).depth = 'broken';
    expect(sanitizeLayout(layout)).toBeNull();
  });
});

describe('save / load / clear round trip', () => {
  let storage: ReturnType<typeof fakeStorage>;
  beforeEach(() => {
    storage = fakeStorage();
  });

  it('returns null when nothing has been saved', () => {
    expect(loadSavedLayout(storage)).toBeNull();
  });

  it('round-trips a valid layout', () => {
    saveLayout(validLayout() as never, storage);
    const loaded = loadSavedLayout(storage);
    expect(loaded).not.toBeNull();
    expect(Object.keys(loaded!.panels).sort()).toEqual(ALL_PANEL_KEYS);
  });

  it('clears the saved arrangement so the next boot uses the default', () => {
    saveLayout(validLayout() as never, storage);
    expect(storage.map.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(true);
    clearSavedLayout(storage);
    expect(storage.map.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(false);
    expect(loadSavedLayout(storage)).toBeNull();
  });
});

describe('corruption and storage failure are never fatal', () => {
  it('treats unparsable JSON as "no saved layout"', () => {
    const storage = fakeStorage({ [WORKSPACE_LAYOUT_STORAGE_KEY]: '{not json' });
    expect(loadSavedLayout(storage)).toBeNull();
  });

  it('treats a layout that fails validation as "no saved layout"', () => {
    const storage = fakeStorage({ [WORKSPACE_LAYOUT_STORAGE_KEY]: JSON.stringify({ grid: {}, panels: {} }) });
    expect(loadSavedLayout(storage)).toBeNull();
  });

  it('survives a storage that throws on read', () => {
    const storage: LayoutStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(loadSavedLayout(storage)).toBeNull();
  });

  it('never throws when saving fails (private mode / quota)', () => {
    const storage: LayoutStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
    };
    expect(() => saveLayout(validLayout() as never, storage)).not.toThrow();
  });

  it('never throws when clearing fails', () => {
    const storage: LayoutStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {
        throw new Error('nope');
      },
    };
    expect(() => clearSavedLayout(storage)).not.toThrow();
  });

  it('is a no-op (and safe) when there is no storage at all', () => {
    expect(loadSavedLayout(null)).toBeNull();
    expect(() => saveLayout(validLayout() as never, null)).not.toThrow();
    expect(() => clearSavedLayout(null)).not.toThrow();
  });
});
