/// <reference types="node" />
/**
 * Beta 0.1.25 — the RADAR SETUP cell carries the five-state setup colour.
 *
 * The SETUP cell used to be plain text. It now takes the SAME colour the chart's setup
 * indicator uses, from the shared `setupStateColor` mapping, so the two surfaces cannot
 * disagree about what "Hammer" or "Volcano + Hammer" looks like.
 *
 * This suite renders the REAL panel (there is no jsdom, but `renderToStaticMarkup` runs the
 * component and serialises its inline styles) and also pins the wiring at the source level.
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
import type { KeyLevelSetupId } from '../../../universe/keyLevelSetupPermission';
import type { Level1Quote } from '../../../types/marketData';
import { RadarPanel } from '../RadarPanel';

function memoryRadarPersistence() {
  const map = new Map<string, string>();
  return {
    load: () => map.get(RADAR_DAY_STORAGE_KEY) ?? null,
    save: (raw: string) => {
      map.set(RADAR_DAY_STORAGE_KEY, raw);
    },
  };
}

function quote(symbol: string): Level1Quote {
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
  };
}

/** Render the panel for one symbol whose ONLY level is armed with the given setups. */
function renderArmedSetups(setups: readonly KeyLevelSetupId[]): string {
  const universe = new TickerUniverseStore(createMemoryUniversePersistence());
  const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
  const radar = new RadarDayStore(memoryRadarPersistence());
  universe.addTicker('SPY');
  radar.add('SPY');
  keyLevels.addKeyLevel('SPY', 100);
  const id = keyLevels.getKeyLevels('SPY')[0].id;
  keyLevels.setKeyLevelUiSetupPermission('SPY', id, setups);
  keyLevels.setKeyLevelArmed('SPY', id, true);

  return renderToStaticMarkup(
    React.createElement(RadarPanel, {
      universe,
      radar,
      keyLevels,
      selectedSymbol: 'SPY',
      quotes: { SPY: quote('SPY') },
      atrBySymbol: { SPY: 0.5 },
      onSelect: () => {},
    })
  );
}

/** The serialised `color:` a `.radar-setup` cell was rendered with, or null. */
function setupCellColor(html: string): string | null {
  const m = html.match(/class="radar-setup"[^>]*style="([^"]*)"/);
  if (!m) return null;
  const c = m[1].match(/color:\s*([^;"]+)/);
  return c ? c[1].trim() : null;
}

describe('RADAR SETUP cell colour — five-state mapping', () => {
  it('Volcano only -> green #22C55E', () => {
    expect(setupCellColor(renderArmedSetups(['VOLCANO']))).toBe('#22C55E');
  });

  it('Hammer only -> purple #A855F7', () => {
    expect(setupCellColor(renderArmedSetups(['HAMMER']))).toBe('#A855F7');
  });

  it('Floor Break only -> red #EF4444', () => {
    expect(setupCellColor(renderArmedSetups(['FLOOR_BREAK']))).toBe('#EF4444');
  });

  it('Volcano + Hammer -> one BLUE #3B82F6 state', () => {
    expect(setupCellColor(renderArmedSetups(['VOLCANO', 'HAMMER']))).toBe('#3B82F6');
  });

  it('an unsupported combination -> neutral yellow #FFD51F (never invented)', () => {
    expect(setupCellColor(renderArmedSetups(['VOLCANO', 'FLOOR_BREAK']))).toBe('#FFD51F');
  });
});

describe('RADAR SETUP cell wiring', () => {
  it('the SETUP cell takes its colour from the shared setupStateColor mapping', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'components', 'panels', 'RadarPanel.tsx'),
      'utf8'
    );
    expect(source).toContain("import { setupStateColor } from '../setupStateColor';");
    expect(source).toContain('setupStateColor(rowModel.setups)');
    expect(source).not.toContain('setupStateColor(rowModel.setups,');
    expect(source).toContain('className="radar-setup"');
  });

  it('shows ONLY the coloured dot — no setup text (0.1.25)', () => {
    const html = renderArmedSetups(['VOLCANO', 'HAMMER']);
    // The cell carries the colour...
    expect(setupCellColor(html)).toBe('#3B82F6');
    // ...but renders no text child: the dot is the whole signal. The other surfaces (this
    // row's tooltip, the chart readout) may still name the setup; only the CELL must not.
    const cell = html.match(/<span class="radar-setup"[^>]*>([\s\S]*?)<\/span>/);
    expect(cell).not.toBeNull();
    expect(cell![0]).toContain('data-setups="HAMMER,VOLCANO"');
    expect(cell![1].trim()).toBe('');
  });
});
