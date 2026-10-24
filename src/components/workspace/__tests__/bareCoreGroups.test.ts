/**
 * `bareCoreGroups` — the rule for collapsing the Dockview tab strip over the three panels
 * that are permanent and always in the same place.
 *
 * THE RULE IS DELIBERATELY CONSERVATIVE. A group loses its strip only when EVERY panel in it
 * is a core panel. A group holding a chart keeps its tab, because a chart's name and its
 * timeframe genuinely ARE its header — the user picks which chart is in which slot, and a
 * tab strip is the only place that choice is legible. Blanket-hiding every tab would have
 * been simpler and would have removed information.
 *
 * An EMPTY group is not bare either: it has no panels, so "every panel is core" is vacuously
 * true, and a group with no panels has no business deciding what it is called. Requiring at
 * least one panel is what makes the rule safe to apply on every layout change.
 */

import { describe, expect, it } from 'vitest';
import {
  BARE_CORE_GROUP_CLASS,
  CORE_PANEL_IDS,
  isBareCoreGroup,
  syncBareCoreGroups,
  type BareGroupHost,
} from '../dockview/bareCoreGroups';

/** A `classList` stand-in that records toggles, so no DOM is needed. */
function fakeClassList(initial: string[] = []) {
  const set = new Set(initial);
  const calls: Array<[string, boolean]> = [];
  return {
    calls,
    has: (token: string) => set.has(token),
    toggle: (token: string, force?: boolean) => {
      const next = force ?? !set.has(token);
      calls.push([token, next]);
      if (next) set.add(token);
      else set.delete(token);
      return next;
    },
  };
}

const group = (ids: string[], initial: string[] = []) => ({
  panels: ids.map((id) => ({ id })),
  element: { classList: fakeClassList(initial) },
});

describe('CORE_PANEL_IDS', () => {
  it('names exactly the three permanent bottom panels', () => {
    expect([...CORE_PANEL_IDS].sort()).toEqual(['depth', 'tape', 'watchlist']);
  });
});

describe('isBareCoreGroup', () => {
  it('is true for a group of one core panel', () => {
    expect(isBareCoreGroup({ panels: [{ id: 'depth' }] })).toBe(true);
    expect(isBareCoreGroup({ panels: [{ id: 'tape' }] })).toBe(true);
    expect(isBareCoreGroup({ panels: [{ id: 'watchlist' }] })).toBe(true);
  });

  it('is true for a group holding several core panels together', () => {
    expect(isBareCoreGroup({ panels: [{ id: 'depth' }, { id: 'tape' }] })).toBe(true);
  });

  it('is FALSE for a group containing a chart, even alongside core panels', () => {
    expect(isBareCoreGroup({ panels: [{ id: 'depth' }, { id: 'chart-main' }] })).toBe(false);
  });

  it('is FALSE for a group holding only charts', () => {
    expect(isBareCoreGroup({ panels: [{ id: 'chart-main' }, { id: 'chart-secondary' }] })).toBe(false);
  });

  it('is FALSE for an EMPTY group: vacuous "every" is not a decision', () => {
    expect(isBareCoreGroup({ panels: [] })).toBe(false);
  });
});

describe('syncBareCoreGroups', () => {
  const host = (groups: ReturnType<typeof group>[]): BareGroupHost => ({ groups });

  it('marks exactly the bare groups and leaves the rest untouched', () => {
    const a = group(['depth']);
    const b = group(['chart-main']);
    syncBareCoreGroups(host([a, b]));
    expect(a.element.classList.calls).toEqual([[BARE_CORE_GROUP_CLASS, true]]);
    expect(b.element.classList.calls).toEqual([[BARE_CORE_GROUP_CLASS, false]]);
  });

  it('is IDEMPOTENT: re-running computes the same decision from the CURRENT contents', () => {
    const g = group(['tape']);
    const h = host([g]);
    syncBareCoreGroups(h);
    syncBareCoreGroups(h);
    expect(g.element.classList.calls).toEqual([
      [BARE_CORE_GROUP_CLASS, true],
      [BARE_CORE_GROUP_CLASS, true],
    ]);
    expect(g.element.classList.has(BARE_CORE_GROUP_CLASS)).toBe(true);
  });

  it('REMOVES the mark when a chart is dropped into a previously bare group', () => {
    // This is the case a construction-time `hideHeader` option gets wrong: layouts are
    // restored and panels move between groups long after the group was created.
    const g = group(['depth']);
    syncBareCoreGroups(host([g]));
    expect(g.element.classList.has(BARE_CORE_GROUP_CLASS)).toBe(true);

    g.panels.push({ id: 'chart-main' });
    syncBareCoreGroups(host([g]));
    expect(g.element.classList.has(BARE_CORE_GROUP_CLASS)).toBe(false);
  });

  it('ADDS the mark when the last chart leaves a group', () => {
    const g = group(['depth', 'chart-main']);
    syncBareCoreGroups(host([g]));
    expect(g.element.classList.has(BARE_CORE_GROUP_CLASS)).toBe(false);

    g.panels = [{ id: 'depth' }];
    syncBareCoreGroups(host([g]));
    expect(g.element.classList.has(BARE_CORE_GROUP_CLASS)).toBe(true);
  });

  it('does nothing at all for an empty host (a dock with no groups yet)', () => {
    expect(() => syncBareCoreGroups(host([]))).not.toThrow();
  });

  it('uses one stable class name, so the stylesheet and the logic cannot drift apart', () => {
    expect(BARE_CORE_GROUP_CLASS).toBe('dv-group-bare');
  });
});