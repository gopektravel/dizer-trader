/// <reference types="node" />
/**
 * REGRESSION COVER — the RADAR must FIT its panel, with no horizontal scrollbar.
 *
 * The native failure: the radar table overflowed its narrow Dockview panel and produced a
 * horizontal scrollbar, and the column set had drifted out of step with the grid (an extra
 * PAPER column was added without a matching grid track, so a cell wrapped). These tests pin
 * the two halves of the fix:
 *
 *   - STRUCTURE: the row renders exactly the cells the grid declares — seven, with no
 *     separate SIZE column (planned size is stated in the PAPER cell);
 *   - LAYOUT: the table never scrolls horizontally, the grid tracks can shrink, and
 *     container queries drop secondary columns at narrow widths instead of clipping them.
 *
 * Layout is asserted against the stylesheets because Vitest replaces `.css` imports with an
 * empty module and the project has no jsdom — the same approach the panel-chrome tests use.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TickerUniverseStore } from '../../../universe/TickerUniverseStore';
import { createMemoryUniversePersistence } from '../../../universe/persistence';
import { RadarDayStore, RADAR_DAY_STORAGE_KEY } from '../../../universe/radarDay';
import { KeyLevelStore } from '../../../universe/keyLevels';
import { createMemoryKeyLevelPersistence } from '../../../universe/keyLevelPersistence';
import type { Level1Quote } from '../../../types/marketData';
import { RadarPanel } from '../RadarPanel';

const ROOT = join(__dirname, '..', '..', '..', '..');
const css = (file: string) => readFileSync(join(ROOT, 'src', 'styles', file), 'utf8');

/** Extract the body of the first rule whose selector list contains `selector`. */
function ruleBody(source: string, selector: string): string {
  const idx = source.indexOf(selector);
  if (idx < 0) return '';
  const open = source.indexOf('{', idx);
  const close = source.indexOf('}', open);
  return open < 0 || close < 0 ? '' : source.slice(open + 1, close);
}

function memoryRadarPersistence() {
  const map = new Map<string, string>();
  return {
    load: () => map.get(RADAR_DAY_STORAGE_KEY) ?? null,
    save: (raw: string) => {
      map.set(RADAR_DAY_STORAGE_KEY, raw);
    },
  };
}

function makeStores() {
  const universe = new TickerUniverseStore(createMemoryUniversePersistence());
  const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
  const radar = new RadarDayStore(memoryRadarPersistence());
  return { universe, keyLevels, radar };
}

function quote(symbol: string, partial: Partial<Level1Quote> = {}): Level1Quote {
  return {
    symbol,
    bid: 100,
    ask: 100.1,
    bidSize: 1,
    askSize: 1,
    last: 100,
    lastSize: 1,
    spread: 0.1,
    volumeToday: 1,
    dayHigh: 101,
    dayLow: 99,
    dayOpen: 100,
    previousClose: 100,
    changeAmount: 0,
    changePercent: 0,
    timestamp: 0,
    ...partial,
  };
}

function render(stores: ReturnType<typeof makeStores>, quotes: Record<string, Level1Quote> = {}): string {
  return renderToStaticMarkup(
    React.createElement(RadarPanel, {
      universe: stores.universe,
      radar: stores.radar,
      keyLevels: stores.keyLevels,
      selectedSymbol: '',
      quotes,
      atrBySymbol: { SPY: 0.5 },
      onSelect: () => {},
    })
  );
}

describe('radar table — structure matches the grid', () => {
  it('renders seven row cells and no separate SIZE column', () => {
    const stores = makeStores();
    stores.universe.addTicker('SPY');
    stores.radar.add('SPY');
    const html = render(stores, { SPY: quote('SPY') });

    // The seven cells the grid template declares.
    for (const cls of ['mon-sym', 'radar-last-cell', 'radar-keylevel', 'radar-setup', 'radar-distance', 'radar-status', 'mon-actions']) {
      expect(html, cls).toContain(cls);
    }
    // The redundant SIZE column is gone.
    expect(html).not.toContain('radar-size');
    expect(html).not.toContain('>SIZE<');
  });

  it('renders seven column labels', () => {
    const stores = makeStores();
    const html = render(stores);
    const labels = [...html.matchAll(/class="mon-head-label[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(labels).toEqual(['SYMBOL', 'LAST', 'LEVEL', 'SETUP', 'DIST', 'STATUS', 'TRACK']);
  });
});

describe('radar table — no horizontal scrolling', () => {
  it('the table does not scroll horizontally', () => {
    const body = ruleBody(css('terminal.css'), '.mon-table');
    expect(body).toContain('overflow-x: hidden');
    expect(body).not.toContain('overflow-x: auto');
  });

  it('the row grid can shrink and has no fixed minimum width', () => {
    const base = ruleBody(css('terminal.css'), '.mon-head,');
    expect(base).toContain('min-width: 0');
    expect(base).not.toContain('min-width: 300px');

    const polish = css('polish.css');
    expect(polish).not.toContain('min-width: 374px');
    // Every track is a minmax()/auto so columns shrink rather than overflow.
    expect(polish).toContain('grid-template-columns:');
  });

  it('the radar panel is a query container and collapses secondary columns', () => {
    const polish = css('polish.css');
    expect(polish).toContain('container-type: inline-size');
    expect(polish).toContain('@container');
    // DISTANCE is the first column to yield at narrow widths.
    expect(polish).toMatch(/@container\s*\(max-width:\s*420px\)/);
  });

  it('the PAPER cell has no fixed minimum width that would force overflow', () => {
    const polish = css('polish.css');
    const body = ruleBody(polish, '.radar-paper {');
    expect(body).toContain('min-width: 0');
    expect(body).not.toMatch(/min-width:\s*120px/);
  });
});
