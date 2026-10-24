/**
 * Checkpoint A/E — Dizer workspace panel identities.
 *
 * The stable panel id is the single source of truth for three things that must never
 * drift apart: the Dockview component-registry key, the default-layout construction
 * order, and the closed-panel restore bar. These assertions pin that consistency
 * (and the data-only nature of the module) without needing a live `DockviewApi`,
 * which is exercised in the browser smoke pass.
 *
 * The `title` now carries MORE weight than it used to: LEVEL 2, T&S and RADAR no longer
 * print their own name in the panel body, so the Dockview tab is the only place those
 * surfaces are identified. A stale title is therefore a visible wrong label, not a
 * cosmetic detail, and it is pinned here.
 */

import { describe, expect, it } from 'vitest';
import {
  CHART_WIDTH_WEIGHTS,
  DIZER_PANEL_IDS,
  DIZER_PANEL_SPECS,
  isDizerPanelId,
} from '../panelIds';

describe('Dizer panel identities', () => {
  it('registers the six-panel cockpit plus the optional PAPER surface, with no duplicates', () => {
    expect([...DIZER_PANEL_IDS]).toEqual([
      'chart-daily',
      'chart-10m',
      'chart-1m',
      'depth',
      'tape',
      'watchlist',
      'paper',
    ]);
    expect(new Set(DIZER_PANEL_IDS).size).toBe(DIZER_PANEL_IDS.length);
  });

  it('gives every id exactly one spec, and every spec a unique title', () => {
    expect(DIZER_PANEL_SPECS.map((s) => s.id).sort()).toEqual([...DIZER_PANEL_IDS].sort());
    const titles = DIZER_PANEL_SPECS.map((s) => s.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('gives the watchlist panel the RADAR title, since the tab is its only header', () => {
    // The pane no longer prints its own name, so the Dockview tab is the ONLY place the
    // surface is identified. Any drift between here and the default layout would show a
    // wrong or stale name with nothing below it to correct the impression.
    expect(DIZER_PANEL_SPECS.find((s) => s.id === 'watchlist')?.title).toBe('RADAR');
    expect(DIZER_PANEL_SPECS.some((s) => s.title.includes('WATCHLIST'))).toBe(false);
  });

  it('narrows only real ids — an unknown or hostile string is rejected', () => {
    for (const id of DIZER_PANEL_IDS) expect(isDizerPanelId(id)).toBe(true);
    for (const other of ['', 'chart-5m', 'CHART-DAILY', 'depth ', 'constructor', 'toString', '__proto__']) {
      expect(isDizerPanelId(other)).toBe(false);
    }
  });
});

describe('Dizer chart width weights', () => {
  it('encodes the DAILY : 10m : 1m = 1 : 1.3 : 1.7 ratio that the default layout applies', () => {
    expect(CHART_WIDTH_WEIGHTS['chart-daily']).toBe(1);
    expect(CHART_WIDTH_WEIGHTS['chart-10m']).toBe(1.3);
    expect(CHART_WIDTH_WEIGHTS['chart-1m']).toBe(1.7);
  });

  it('resolves to the exact 25% / 32.5% / 42.5% shares measured in the browser', () => {
    const total = CHART_WIDTH_WEIGHTS['chart-daily'] + CHART_WIDTH_WEIGHTS['chart-10m'] + CHART_WIDTH_WEIGHTS['chart-1m'];
    const share = (id: keyof typeof CHART_WIDTH_WEIGHTS) => CHART_WIDTH_WEIGHTS[id] / total;
    expect(share('chart-daily')).toBeCloseTo(0.25, 6);
    expect(share('chart-10m')).toBeCloseTo(0.325, 6);
    expect(share('chart-1m')).toBeCloseTo(0.425, 6);
  });
});
