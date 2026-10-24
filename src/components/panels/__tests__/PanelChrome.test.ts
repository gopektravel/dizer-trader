/// <reference types="node" />
/**
 * THE THREE BOTTOM PANELS HAVE NO TITLE BAR. A regression cover for that, and for the one
 * thing that must not quietly come back with it.
 *
 * WHAT WAS REMOVED, and why it was a real change rather than a rename:
 *
 *   LEVEL 2 / TIME & SALES / RADAR each rendered a `.panel-header` — a 22px strip carrying a
 *   title and a close control. Six permanent panels sit in a fixed cockpit whose layout the
 *   user already knows by heart, so those titles were labels for a layout that never varies,
 *   and the 22px was 22px of book levels, prints or radar rows that could not be read. The
 *   panels are permanent and cannot be closed, so the close control was not a control at all.
 *
 *   The element is GONE from the markup, not hidden with CSS. That distinction is the whole
 *   point of this file: `display: none` would have left the height reserved on every future
 *   refactor, and would have left a screen reader announcing a title that is not visible.
 *
 * WHAT MUST SURVIVE THE REMOVAL (the easy mistake):
 *   - FAILURE VISIBILITY. Removing the strip must not cost the health dot or the freshness
 *     age. Both moved INTO each panel's column row — content, not chrome — so nothing needs
 *     a reserved header to show them (§13).
 *   - THE RADAR'S CANONICAL ARCHITECTURE. `+ ADD` was the only thing in the radar's header.
 *     It is a table control, so it moved into the column row; it was NOT deleted, and
 *     TICKER = TRACKED / NOT TRACKED with KEY LEVEL = ARMED / DISARMED is untouched.
 *
 * The CSS half of this file reads the stylesheets from disk. Vitest replaces `.css` imports
 * with an empty module, so a contract about a rule that is no longer written can only be
 * checked against the file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CapabilitySupply, Level2Depth, MarketDataTrade } from '../../../types/marketData';
import { Level2DepthPanel } from '../Level2DepthPanel';
import { TimeAndSalesPanel } from '../TimeAndSalesPanel';
import { RadarPanel } from '../RadarPanel';
import { RadarProximityGallery } from '../RadarProximityGallery';
import { TickerUniverseStore } from '../../../universe/TickerUniverseStore';
import { createMemoryUniversePersistence } from '../../../universe/persistence';
import { RadarDayStore, RADAR_DAY_STORAGE_KEY } from '../../../universe/radarDay';
import { KeyLevelStore } from '../../../universe/keyLevels';
import { createMemoryKeyLevelPersistence } from '../../../universe/keyLevelPersistence';

// ---------------------------------------------------------------------------
// Fixtures — enough content that every panel renders its table, not its empty state.
// ---------------------------------------------------------------------------

const supply: CapabilitySupply = {
  capability: 'depth',
  supplier: 'Moomoo/OpenD',
  connected: true,
  quality: 'REALTIME',
  stale: false,
};

const liveDepth: Level2Depth = {
  symbol: 'SPY',
  bids: [
    { price: 765.57, size: 10_000, orderCount: 6 },
    { price: 765.56, size: 250, orderCount: 3 },
    { price: 765.55, size: 80, orderCount: 1 },
  ],
  asks: [
    { price: 765.65, size: 150, orderCount: 2 },
    { price: 765.66, size: 50, orderCount: 1 },
  ],
  timestamp: Date.now(),
  source: 'Moomoo/OpenD',
};

const liveTrades: MarketDataTrade[] = [
  { symbol: 'SPY', source: 'Webull', price: 765.65, size: 20_000, timestamp: 1_700_000_000_000 },
  { symbol: 'SPY', source: 'Webull', price: 765.57, size: 120, timestamp: 1_700_000_000_001 },
  { symbol: 'SPY', source: 'Webull', price: 765.61, size: 40, timestamp: 1_700_000_000_002 },
];

function renderRadar(): string {
  const map = new Map<string, string>();
  const radar = new RadarDayStore({
    load: () => map.get(RADAR_DAY_STORAGE_KEY) ?? null,
    save: (raw: string) => void map.set(RADAR_DAY_STORAGE_KEY, raw),
  });
  const universe = new TickerUniverseStore(createMemoryUniversePersistence());
  const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
  universe.addTicker('SPY');
  universe.addTicker('QQQ');
  // One row per canonical ticker state, so both are provable from a single rendering.
  universe.setMonitored('QQQ', false);
  radar.add('SPY');
  radar.add('QQQ');
  return renderToStaticMarkup(
    React.createElement(RadarPanel, {
      universe,
      radar,
      keyLevels,
      selectedSymbol: 'SPY',
      quotes: {},
      onSelect: () => {},
    })
  );
}

/**
 * Every rendering of the three bottom panels this file needs to inspect: each panel both
 * EMPTY (where a header used to hide behind an empty-state overlay) and FULL.
 */
function allRenderings(): Array<{ name: string; html: string }> {
  return [
    { name: 'LEVEL 2 (empty)', html: renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: '', loading: false, depth: null, supplyItem: null })) },
    { name: 'LEVEL 2 (waiting)', html: renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: 'SPY', loading: true, depth: null, supplyItem: supply })) },
    { name: 'LEVEL 2 (book)', html: renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: 'SPY', loading: false, depth: liveDepth, supplyItem: supply })) },
    { name: 'T&S (empty)', html: renderToStaticMarkup(React.createElement(TimeAndSalesPanel, { symbol: '', loading: false, trades: [], supplyItem: null, quote: null })) },
    { name: 'T&S (waiting)', html: renderToStaticMarkup(React.createElement(TimeAndSalesPanel, { symbol: 'SPY', loading: true, trades: [], supplyItem: { ...supply, capability: 'trades' }, quote: null })) },
    { name: 'T&S (tape)', html: renderToStaticMarkup(React.createElement(TimeAndSalesPanel, { symbol: 'SPY', loading: false, trades: liveTrades, supplyItem: { ...supply, capability: 'trades' }, quote: null })) },
    { name: 'RADAR (empty)', html: renderToStaticMarkup(React.createElement(RadarPanel, {
      universe: new TickerUniverseStore(createMemoryUniversePersistence()),
      radar: new RadarDayStore({ load: () => null, save: () => {} }),
      keyLevels: new KeyLevelStore(createMemoryKeyLevelPersistence()),
      selectedSymbol: '',
      quotes: {},
      onSelect: () => {},
    })) },
    { name: 'RADAR (rows)', html: renderRadar() },
    { name: 'RADAR (fixture gallery)', html: renderToStaticMarkup(React.createElement(RadarProximityGallery)) },
  ];
}

const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// The strip itself
// ---------------------------------------------------------------------------

describe('the three bottom panels render no title bar at all', () => {
  const cases = allRenderings();

  it('renders no `.panel-header` element in ANY state of ANY of the three panels', () => {
    for (const { name, html } of cases) {
      expect(html, name).not.toContain('panel-header');
    }
  });

  it('prints no panel TITLE anywhere: no element whose entire text is the panel name', () => {
    // Content may legitimately contain the word (an empty radar says "ON THE RADAR", the
    // remove button says "REMOVE FROM RADAR"); what must not exist is a TITLE ELEMENT.
    const titleElement = />(LEVEL 2|LEVEL2|TIME &amp; SALES|TIME & SALES|T&S|RADAR)</;
    for (const { name, html } of cases) {
      expect(html, `${name} must not render a panel title element`).not.toMatch(titleElement);
    }
  });

  it('prints none of the old title strings in visible text', () => {
    for (const { name, html } of cases) {
      const body = visibleText(html).toUpperCase();
      // `RADAR` is deliberately NOT in this list: an empty radar honestly says "NO SYMBOLS
      // ON THE RADAR" and the row button says "REMOVE FROM RADAR". Those are content. A
      // title element carrying the panel name is what would be chrome, and it is checked
      // in the test above.
      for (const title of ['LEVEL 2', 'LEVEL2', 'T&S', 'TIME & SALES', 'TIME AND SALES']) {
        expect(body, `${name} must not print ${title}`).not.toContain(title);
      }
    }
  });

  it('offers no close / dismiss / collapse affordance in the panel content', () => {
    for (const { name, html } of cases) {
      // A close control would be a button, and its accessible name would say so.
      expect(html, name).not.toMatch(/aria-label="[^"]*(close|dismiss|collapse|minimi[sz]e)/i);
      expect(html, name).not.toMatch(/title="[^"]*(close|dismiss|collapse)/i);
      expect(html, name).not.toContain('panel-close');
      expect(html, name).not.toContain('panel-title-main');
    }
  });

  it('leaves no empty first row: the first thing in the pane is content', () => {
    // The old strip was 22px of nothing above the content. These are the first real
    // elements each panel now puts at the top of its own body.
    const l2 = cases.find((c) => c.name === 'LEVEL 2 (book)')!.html;
    expect(l2.indexOf('l2-cols')).toBeLessThan(l2.indexOf('l2-row'));
    const tns = cases.find((c) => c.name === 'T&S (tape)')!.html;
    expect(tns.indexOf('tns-cols')).toBeLessThan(tns.indexOf('tns-row'));
    const radar = cases.find((c) => c.name === 'RADAR (rows)')!.html;
    expect(radar.indexOf('mon-head')).toBeLessThan(radar.indexOf('mon-row'));
    const gallery = cases.find((c) => c.name === 'RADAR (fixture gallery)')!.html;
    expect(gallery.indexOf('mon-head')).toBeLessThan(gallery.indexOf('mon-row'));
  });
});

// ---------------------------------------------------------------------------
// §13 — failure visibility survives
// ---------------------------------------------------------------------------

describe('health and freshness moved into the content, not into a reserved strip', () => {
  it('keeps the feed-health dot and the freshness age in the L2 column row', () => {
    const html = renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: 'SPY', loading: false, depth: liveDepth, supplyItem: supply }));
    expect(html).toContain('l2-cols-status');
    expect(html).toContain('supply-health');
    expect(html).toMatch(/l2-age[^>]*>updated \d+s ago/);
  });

  it('keeps the feed-health dot, the count and the pace in the T&S column row', () => {
    const html = renderToStaticMarkup(React.createElement(TimeAndSalesPanel, { symbol: 'SPY', loading: false, trades: liveTrades, supplyItem: { ...supply, capability: 'trades' }, quote: null }));
    expect(html).toContain('tns-cols-status');
    expect(html).toContain('supply-health');
    expect(html).toContain('tns-cnt');
  });

  it('still names the unavailable / waiting / stale state in the CONTENT area', () => {
    const unavailable = renderToStaticMarkup(React.createElement(Level2DepthPanel, {
      symbol: 'SPY',
      loading: false,
      depth: null,
      supplyItem: { ...supply, quality: 'UNAVAILABLE', connected: false, supplier: null },
    }));
    expect(visibleText(unavailable)).toContain('UNAVAILABLE');

    const waiting = renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: 'SPY', loading: false, depth: null, supplyItem: supply }));
    expect(visibleText(waiting).toUpperCase()).toContain('WAITING FOR BOOK');

    const stale = renderToStaticMarkup(React.createElement(Level2DepthPanel, { symbol: 'SPY', loading: false, depth: liveDepth, supplyItem: { ...supply, stale: true } }));
    // A stale book is a trading fact, so it is stated rather than hidden behind a dot colour.
    expect(stale).toContain('supply-health');
    expect(stale).toMatch(/data-tone="(warn|stale|bad)/);
  });
});

// ---------------------------------------------------------------------------
// §12 — the radar's own contract is untouched
// ---------------------------------------------------------------------------

describe('the radar keeps its architecture while losing its title bar', () => {
  it('keeps `+ ADD`, integrated into the column row rather than a title bar', () => {
    const html = renderRadar();
    expect(html).toContain('mon-add-btn');
    expect(html).toContain('ADD');
    // It lives in the header ROW, alongside the TRACK label it belongs beside.
    const head = /<div class="mon-head radar-head">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    expect(head).toContain('mon-head-tools');
    expect(head).toContain('mon-add-btn');
  });

  it('keeps ticker state separate from key-level ARMED', () => {
    const html = renderRadar();
    // The TRK control is the only ticker-level control; no ticker-level ARMED state exists.
    expect(html).toContain('aria-label="TRACKED"');
    // QQQ is neither manually tracked nor armed, so canonical effective membership omits it.
    expect(html).not.toContain('>QQQ<');
    // A ticker-level ARMED must never return as a third state.
    expect(html).not.toMatch(/mon-state[^>]*>ARMED/);
  });

  it('projects the strategy status from the level store', () => {
    const html = renderRadar();
    expect(html).toMatch(/radar-status radar-status-(DISARMED|ARMED|WAITING_FOR_LEVEL|NEAR_LEVEL)/);
  });

  it('renders the same seven compact column labels the rows use', () => {
    const html = renderRadar();
    const labels = [...html.matchAll(/class="mon-head-label[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(labels).toEqual(['SYMBOL', 'LAST', 'LEVEL', 'SETUP', 'DIST', 'STATUS', 'TRACK']);
  });
});

// ---------------------------------------------------------------------------
// The stylesheets — the removal must not be re-introduced as a CSS reservation
// ---------------------------------------------------------------------------

const ROOT = join(__dirname, '..', '..', '..', '..');
const css = (file: string) => readFileSync(join(ROOT, 'src', 'styles', file), 'utf8');

describe('no stylesheet reserves a strip for a panel that has none', () => {
  const stylesheets = ['terminal.css', 'polish.css', 'dockview.css'];

  it('no rule targets `.l2-panel .panel-header` or `.tns-panel .panel-header`', () => {
    for (const file of stylesheets) {
      const source = css(file);
      expect(source, file).not.toMatch(/\.(l2-panel|tns-panel|radar-panel)\s+\.panel-header/);
      expect(source, file).not.toMatch(/\.panel-header\s+\.(l2|tns|radar)/);
    }
  });

  it('no bottom-panel rule reserves vertical space above the content', () => {
    // `padding-top` / a spacer height on the panel body would silently reinstate the strip.
    for (const file of stylesheets) {
      const source = css(file);
      expect(source, file).not.toMatch(/\.(l2-panel|tns-panel|radar-panel)\s*\{[^}]*padding-top/);
      expect(source, file).not.toMatch(/\.(l2-head|tns-head|radar-head-row)\s*\{/);
    }
  });

  it('still sets the header height for the panels that KEEP one', () => {
    const source = css('polish.css');
    const rule = /\.panel-header\s*\{[^}]*height:\s*22px/.exec(source);
    expect(rule).not.toBeNull();
  });

  it('collapses the Dockview tab strip for bare core groups so content starts at the top', () => {
    const source = css('dockview.css');
    // A bare group's tabs container goes to zero height — the space is GIVEN BACK, not hidden.
    expect(source).toMatch(/dv-group-bare[^}]*\.dv-tabs-and-actions-container\s*\{[^}]*height:\s*0/);
    // ...and the MAXIMIZE control is kept and floated, because a permanent panel should stay
    // maximizable.
    expect(source).toMatch(/dv-group-bare[^}]*\.dv-right-actions-container\s*\{[^}]*position:\s*absolute/);
  });
});
