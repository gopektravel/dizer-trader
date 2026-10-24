/**
 * Paper Party — bare-core Dockview groups (displayed-depth presentation pass)
 *
 * THE PROBLEM. Dizer's workspace is a permanent six-panel cockpit: three charts and three
 * core panels (LEVEL 2 / TIME & SALES / RADAR). Dockview draws a 22px tab strip on every
 * group, which for the core panels means the permanently visible labels `LEVEL 2`, `T&S`
 * and `RADAR` sit above a fixed layout the user already knows by heart — and the panel
 * content does not begin at the top of its pane.
 *
 * WHAT THIS DOES. Marks a group as "bare" when EVERY panel in it is a permanent core
 * panel, and `dockview.css` then collapses that group's tab strip so the panel's own
 * content starts at the top of the pane. It is deliberately CSS-driven rather than
 * `hideHeader`, for two reasons:
 *
 *   1. `hideHeader` can only be set when a group is CREATED. Layouts are also RESTORED,
 *      and a restored group would come back with its strip. A class applied to the live
 *      element cannot drift from the actual group contents the way a construction-time
 *      option can.
 *   2. Losing the whole header container would take Dockview's MAXIMIZE control with it.
 *      Collapsing only the strip and floating that control into the corner keeps the
 *      panel maximizable, which is a real capability, not decoration.
 *
 * WHAT THIS IS NOT. This is chrome removal. It changes no panel's data, no store, no
 * subscription and no layout geometry beyond the space the strip was occupying.
 *
 * WHY A CLASS AND NOT A STYLE. Dockview owns `.dv-groupview` and rewrites its children as
 * panels move; a single stable class on the group's root element is the one hook that
 * survives add/remove/reorder/maximize without reaching into Dockview's internals.
 */

/** Stable class applied to a group whose panels are all permanent core panels. */
export const BARE_CORE_GROUP_CLASS = 'dv-group-bare';

/** Panel ids whose groups are permanent and therefore need no name in a strip. */
export const CORE_PANEL_IDS: ReadonlySet<string> = new Set(['depth', 'tape', 'watchlist']);

/**
 * The subset of the Dockview API this module needs. Structural, so it stays testable without
 * a DOM: only `classList.toggle(token, force)` is required, which is the one call this
 * module makes.
 */
export interface BareGroupHost {
  readonly groups: ReadonlyArray<{
    readonly panels: ReadonlyArray<{ readonly id: string }>;
    readonly element: { readonly classList: { toggle(token: string, force?: boolean): unknown } };
  }>;
}

/**
 * A group is bare when it is non-empty and EVERY panel in it is a core panel. A group
 * holding a chart keeps its tab, because a chart's name and timeframe ARE its header.
 */
export function isBareCoreGroup(group: { readonly panels: ReadonlyArray<{ readonly id: string }> }): boolean {
  return group.panels.length > 0 && group.panels.every((panel) => CORE_PANEL_IDS.has(panel.id));
}

/**
 * Re-mark every group from its CURRENT panel contents.
 *
 * Idempotent and cheap: it runs on layout change, panel add and panel remove, but each
 * call is one pass over the groups with a boolean `classList.toggle` and no layout read.
 */
export function syncBareCoreGroups(host: BareGroupHost): void {
  for (const group of host.groups) {
    group.element.classList.toggle(BARE_CORE_GROUP_CLASS, isBareCoreGroup(group));
  }
}
