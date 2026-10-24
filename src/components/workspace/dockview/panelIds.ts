/**
 * Paper Party — Dizer workspace panel identities (Checkpoint A)
 *
 * Every dockable surface is registered under a STABLE id. The id is the single
 * source of truth for three things that must never drift apart:
 *
 *  - the `component` name in the module-level Dockview component registry,
 *  - the default-layout construction order / relative sizing, and
 *  - the closed-panel restore bar.
 *
 * The ids are intentionally plain ASCII (`chart-daily`, not `chart:D`) because
 * they are also the keys written into a future serialized layout (Checkpoint G)
 * and into `api.getPanel(id)` lookups.
 *
 * This module is data only — it holds no React, no hooks, and no store.
 */

/** The closed set of workspace panels in V1. */
export const DIZER_PANEL_IDS = [
  'chart-daily',
  'chart-10m',
  'chart-1m',
  'depth',
  'tape',
  'watchlist',
  'paper',
] as const;

export type DizerPanelId = (typeof DIZER_PANEL_IDS)[number];

export interface DizerPanelSpec {
  /** Stable panel id == component registry key. */
  readonly id: DizerPanelId;
  /**
   * Human-facing tab title. Rendered by the custom tab renderer (`tabs.tsx`), which also
   * re-asserts it after a layout restore so a stale persisted title can never win.
   */
  readonly title: string;
}

export const DIZER_PANEL_SPECS: readonly DizerPanelSpec[] = [
  { id: 'chart-daily', title: 'DAILY' },
  { id: 'chart-10m', title: '10 MIN' },
  { id: 'chart-1m', title: '1 MIN' },
  { id: 'depth', title: 'LEVEL 2' },
  { id: 'tape', title: 'T&S' },
  // The panel ID stays `watchlist` because it is a key inside the persisted layout
  // JSON; only the human-facing TITLE was renamed to RADAR.
  { id: 'watchlist', title: 'RADAR' },
  { id: 'paper', title: 'PAPER' },
];

const PANEL_ID_SET: ReadonlySet<string> = new Set<string>(DIZER_PANEL_IDS);

/**
 * Dockview tab-component keys.
 *
 * These live here (a data-only module every other module already imports) because the
 * mapping is part of PANEL IDENTITY, and it has to be writable from places that must not
 * pull in React — most importantly `layoutPersistence.ts`, which FORCES the correct
 * renderer onto a restored layout so a layout saved before a renderer change can never
 * resurrect the old tab (a stale default tab would silently bring the close button back
 * onto a permanent panel).
 */
export const CHART_TAB_KEY = 'chart-tab';
export const CORE_TAB_KEY = 'core-tab';

/** The tab renderer a panel must use. Charts get the header; core panels get a name only. */
export function tabComponentKeyFor(id: DizerPanelId): string {
  return id.startsWith('chart-') ? CHART_TAB_KEY : CORE_TAB_KEY;
}

/** Narrow an arbitrary string to a known panel id (used by drop/close events). */
export function isDizerPanelId(value: string): value is DizerPanelId {
  return PANEL_ID_SET.has(value);
}

/**
 * The three timeframes are the PERMANENT spine of the workspace: they cannot be
 * closed by any route, and `DizerWorkspace` re-adds one if it is ever removed.
 *
 * The three CORE TRADING PANELS are permanent too (interface cleanup pass): the
 * six-panel cockpit IS the product, and a stray close that silently removes LEVEL 2 or
 * the tape mid-session is a safety problem, not a feature. RESET LAYOUT remains the
 * recovery path for a genuinely broken arrangement.
 */
export const PERMANENT_CHART_IDS = ['chart-daily', 'chart-10m', 'chart-1m'] as const;

export type PermanentChartId = (typeof PERMANENT_CHART_IDS)[number];

/** LEVEL 2 / TIME & SALES / RADAR — permanent, like the charts. */
export const CORE_PANEL_IDS = ['depth', 'tape', 'watchlist'] as const;

export type CorePanelId = (typeof CORE_PANEL_IDS)[number];

/** Every panel that can never be closed. */
export const PERMANENT_PANEL_IDS = [...PERMANENT_CHART_IDS, ...CORE_PANEL_IDS] as const;

export type PermanentPanelId = (typeof PERMANENT_PANEL_IDS)[number];

const PERMANENT_CHART_ID_SET: ReadonlySet<string> = new Set<string>(PERMANENT_CHART_IDS);
const PERMANENT_PANEL_ID_SET: ReadonlySet<string> = new Set<string>(PERMANENT_PANEL_IDS);

/** True for the three always-present timeframe charts. */
export function isPermanentChartId(value: string): value is PermanentChartId {
  return PERMANENT_CHART_ID_SET.has(value);
}

/** True for any panel that must always exist (charts + LEVEL 2 / T&S / RADAR). */
export function isPermanentPanelId(value: string): value is PermanentPanelId {
  return PERMANENT_PANEL_ID_SET.has(value);
}

/** Default relative chart widths: DAILY : 10m : 1m = 1 : 1.3 : 1.7. */
export const CHART_WIDTH_WEIGHTS: Record<'chart-daily' | 'chart-10m' | 'chart-1m', number> = {
  'chart-daily': 1,
  'chart-10m': 1.3,
  'chart-1m': 1.7,
};
