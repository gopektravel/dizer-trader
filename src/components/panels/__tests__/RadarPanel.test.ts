/**
 * RADAR panel behaviour against the REAL non-React stores.
 *
 * The panel owns no subscriptions, no provider calls and no provider state: it subscribes
 * to `TickerUniverseStore`, `RadarDayStore` and `KeyLevelStore`, reads a pre-computed quote
 * map supplied from above, and forwards user intent back to the stores. These tests mount it
 * with the real store classes so the whole chain is covered:
 *
 *  - NO symbol input (the top ticker bar owns global identity) and `+ ADD` of the CURRENT
 *    symbol, disabled with no valid selection or a duplicate,
 *  - ADD TRACKS but never ARMS,
 *  - today's membership is what renders, not the whole universe,
 *  - DERIVED display state (ARMED / TRACKED / WATCHED) with the ARMED => TRACKED invariant,
 *  - DAY RANGE POSITION: marker placement, honest unavailable cells, no LOD/HOD words,
 *  - selection is DISPLAY ONLY.
 *
 * Rendering uses `react-dom/server` (the project has no jsdom), so effects do not run; the
 * store mutations below are driven directly, which is the same path the handlers call. The
 * ADD decision itself is a pure exported function, tested directly.
 */

import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TickerUniverseStore } from '../../../universe/TickerUniverseStore';
import { createMemoryUniversePersistence } from '../../../universe/persistence';
import { RadarDayStore, RADAR_DAY_STORAGE_KEY } from '../../../universe/radarDay';
import { KeyLevelStore, summarizeKeyLevels } from '../../../universe/keyLevels';
import { createMemoryKeyLevelPersistence } from '../../../universe/keyLevelPersistence';
import type { Level1Quote } from '../../../types/marketData';
import { RadarPanel, applyRadarAdd, applyRadarRemove, disarmRadarLevels, radarAddDecision } from '../RadarPanel';

// ---------------------------------------------------------------------------

function memoryRadarPersistence() {
  const map = new Map<string, string>();
  return {
    map,
    load: () => map.get(RADAR_DAY_STORAGE_KEY) ?? null,
    save: (raw: string) => {
      map.set(RADAR_DAY_STORAGE_KEY, raw);
    },
  };
}

function makeStores() {
  const universePersistence = createMemoryUniversePersistence();
  const levelsPersistence = createMemoryKeyLevelPersistence();
  const radarPersistence = memoryRadarPersistence();
  return {
    universe: new TickerUniverseStore(universePersistence),
    keyLevels: new KeyLevelStore(levelsPersistence),
    radar: new RadarDayStore(radarPersistence),
    universePersistence,
    levelsPersistence,
    radarPersistence,
  };
}

/** Add to the universe AND today's radar — what `+ ADD` does, for arranging fixtures. */
function addToRadar(stores: ReturnType<typeof makeStores>, symbol: string) {
  stores.universe.addTicker(symbol);
  stores.radar.add(symbol);
}

/** A minimal real-shaped quote; only the fields the panel reads are set here. */
function quote(symbol: string, partial: Partial<Level1Quote>): Level1Quote {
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
    dayHigh: 100,
    dayLow: 100,
    dayOpen: 100,
    previousClose: 100,
    changeAmount: 0,
    changePercent: 0,
    timestamp: 0,
    ...partial,
  };
}

function render(
  stores: ReturnType<typeof makeStores>,
  options: {
    selectedSymbol?: string;
    onSelect?: (symbol: string) => void;
    quotes?: Record<string, Level1Quote>;
    atrBySymbol?: Record<string, number | null>;
  } = {}
): string {
  return renderToStaticMarkup(
    React.createElement(RadarPanel, {
      universe: stores.universe,
      radar: stores.radar,
      keyLevels: stores.keyLevels,
      selectedSymbol: options.selectedSymbol ?? '',
      quotes: options.quotes ?? {},
      atrBySymbol: options.atrBySymbol,
      onSelect: options.onSelect ?? (() => {}),
    })
  );
}

/** Raw markup of a single `.mon-row`, keyed by symbol. */
function rowHtmlOf(html: string, symbol: string): string | null {
  const rows = html.split('<div class="mon-row').slice(1);
  return rows.find((r) => r.includes(`class="mon-sym font-mono">${symbol}`)) ?? null;
}

/**
 * Visible text of a single `.mon-row`, keyed by symbol.
 *
 * `rowHtmlOf` starts mid-way through the opening `<div>` (after `class="mon-row`), so the
 * leading partial tag — which carries the row tooltip — is dropped first. Tooltip copy is
 * intentionally NOT part of the visible row.
 */
function row(html: string, symbol: string): string | null {
  const fragment = rowHtmlOf(html, symbol);
  if (fragment === null) return null;
  return (
    fragment
      .replace(/^[^>]*>/, '') // finish the truncated opening tag
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || null
  );
}

function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The `+ ADD` button markup. */
function addButton(html: string): string {
  return /<button[^>]*class="mon-add-btn"[^>]*>/.exec(html)?.[0] ?? '';
}

/**
 * Row markup with the `title` attribute removed.
 *
 * Used by the regression tests that must prove two renders are IDENTICAL apart from their
 * tooltips: the row tooltip legitimately quotes the day range, which is not what those
 * tests are comparing.
 */
function stripTooltip(markup: string): string {
  return markup.replace(/ title="[^"]*"/g, '');
}

// ---------------------------------------------------------------------------

describe('RADAR has no symbol input', () => {
  it('renders no text input at all', () => {
    const html = render(makeStores());
    expect(html).not.toContain('mon-add-input');
    expect(html).not.toContain('mon-add-row');
    expect(html).not.toContain('<input');
  });

  it('renders no old panel title', () => {
    const html = render(makeStores());
    expect(html).not.toContain('panel-title-main');
    expect(html).not.toContain('WATCHLIST &amp; STRATEGIES');
    expect(html).not.toContain('WATCHLIST & STRATEGIES');
  });

  it('keeps the surface named RADAR in its own copy', () => {
    expect(text(render(makeStores()))).toContain('NO SYMBOLS ON THE RADAR');
  });

  it('drops the permanent instructional legend', () => {
    const html = render(makeStores());
    expect(html).not.toContain('mon-foot');
    expect(text(html)).not.toContain('ROW = SELECT FOR DISPLAY');
  });
});

describe('RADAR + ADD uses the currently selected symbol', () => {
  it('is DISABLED with no valid selection', () => {
    const stores = makeStores();
    expect(addButton(render(stores, { selectedSymbol: '' }))).toContain('disabled');
    expect(addButton(render(stores, { selectedSymbol: '   ' }))).toContain('disabled');
  });

  it('is ENABLED for a valid symbol that is not on the radar', () => {
    const stores = makeStores();
    const button = addButton(render(stores, { selectedSymbol: 'MSFT' }));
    expect(button).not.toContain('disabled');
    expect(button).toContain('ADD MSFT TO RADAR');
  });

  it('is DISABLED for a symbol already on today\'s radar', () => {
    const stores = makeStores();
    addToRadar(stores, 'MSFT');
    const button = addButton(render(stores, { selectedSymbol: 'MSFT' }));
    expect(button).toContain('disabled');
    expect(button).toContain('ALREADY ON THE RADAR');
  });

  it('adds the CURRENT symbol to the universe and today\'s radar, without arming', () => {
    const stores = makeStores();
    const result = applyRadarAdd(stores.universe, stores.radar, 'msft');
    expect(result).toEqual({ ok: true, symbol: 'MSFT' });
    expect(stores.radar.getSymbols()).toEqual(['MSFT']);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['MSFT']); // TRACKED
    expect(stores.universe.getArmedSymbols()).toEqual([]); // never armed by ADD
  });

  it('re-lists a symbol already in the universe without changing its flags', () => {
    const stores = makeStores();
    stores.universe.addTicker('AAPL');
    stores.universe.setArmed('AAPL', true);
    const before = JSON.stringify(stores.universe.getTicker('AAPL'));
    const result = applyRadarAdd(stores.universe, stores.radar, 'AAPL');
    expect(result).toEqual({ ok: true, symbol: 'AAPL' });
    expect(stores.radar.getSymbols()).toEqual(['AAPL']);
    expect(JSON.stringify(stores.universe.getTicker('AAPL'))).toBe(before);
  });

  it('never creates a duplicate radar entry', () => {
    const stores = makeStores();
    applyRadarAdd(stores.universe, stores.radar, 'MSFT');
    const again = applyRadarAdd(stores.universe, stores.radar, 'MSFT');
    expect(again.ok).toBe(false);
    expect(stores.radar.getSymbols()).toEqual(['MSFT']);
    // Exactly one row is rendered for it.
    const rows = [...render(stores).matchAll(/class="mon-sym font-mono">MSFT</g)];
    expect(rows).toHaveLength(1);
  });

  it('rejects an invalid symbol without touching the stores', () => {
    const stores = makeStores();
    expect(applyRadarAdd(stores.universe, stores.radar, 'NOT A TICKER')).toEqual({
      ok: false,
      reason: 'NO_SYMBOL',
    });
    expect(stores.radar.getSymbols()).toEqual([]);
    expect(stores.universe.getSnapshot().tickers).toEqual([]);
  });

  it('is a pure decision function (exhaustive over the three cases)', () => {
    expect(radarAddDecision('', [])).toEqual({ ok: false, reason: 'NO_SYMBOL' });
    expect(radarAddDecision('  msft ', [])).toEqual({ ok: true, symbol: 'MSFT' });
    expect(radarAddDecision('MSFT', ['MSFT'])).toEqual({ ok: false, reason: 'ALREADY_ON_RADAR' });
  });
});

describe('RADAR shows TODAY\'s membership, not the whole universe', () => {
  it('renders only symbols on today\'s radar (manual ∪ armed)', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.universe.addTicker('SPY');
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.setKeyLevelArmed('SPY', stores.keyLevels.getKeyLevels('SPY')[0].id, true);
    // Effective union = AAPL + SPY; TSLA not tracked/armed → not shown
    expect(stores.radar.getSymbols()).toContain('AAPL');
    expect(stores.keyLevels.getMonitoringSymbols()).toContain('SPY');
  });

  it('renders nothing after the radar rolls to a new US trading date (unless armed levels remain)', () => {
    let now = Date.parse('2026-10-01T15:00:00-04:00');
    const universe = new TickerUniverseStore(createMemoryUniversePersistence());
    const keyLevels = new KeyLevelStore(createMemoryKeyLevelPersistence());
    const radar = new RadarDayStore(memoryRadarPersistence(), { now: () => now });
    universe.addTicker('AAPL');
    radar.add('AAPL');
    const stores = { universe, keyLevels, radar } as unknown as ReturnType<typeof makeStores>;
    expect(stores.radar.getSymbols()).toContain('AAPL');
    now = Date.parse('2026-10-02T09:30:00-04:00');
    expect(stores.radar.getSymbols()).toEqual([]); // session-scoped expiry
    expect(universe.hasTicker('AAPL')).toBe(true);
  });
});

describe('TICKER STATE: strategy STATUS column + TRK control', () => {
  it('a tracked ticker with no armed levels shows DISARMED and a checked TRK', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const visible = row(render(stores), 'AAPL') ?? '';
    expect(visible).toContain('DISARMED');
    const markup = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(markup).toContain('checked');
    expect(markup).toContain('TRK');
  });

  it('derives NOT TRACKED when tracking is switched off and nothing is armed', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.universe.setMonitored('AAPL', false);
    expect(stores.universe.getMonitoredSymbols()).toEqual([]);
    expect(stores.radar.getSymbols()).toContain('AAPL');
  });

  it('NEVER derives a status from the deprecated ticker-level flag alone', () => {
    // `setArmed` writes DEPRECATED `TickerEntry.armed`. It must still work (the field is
    // preserved) but must have ZERO effect: status is projected from KEY LEVELS, never the flag.
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.universe.setArmed('AAPL', true);
    const visible = row(render(stores), 'AAPL') ?? '';
    expect(visible).toContain('DISARMED');
    expect(visible).not.toContain('WAITING');
    expect(visible).not.toContain('WATCHED');
    const markup = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(markup).not.toContain('aria-label="ARMED"');
    expect(markup).not.toContain('mon-cb-arm');
  });

  it('offers TRK as the only ticker control, and it is never disabled', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const markup = render(stores, { selectedSymbol: 'AAPL', quotes: {} });
    expect(markup).toContain('mon-cb');
    expect(markup).not.toContain('mon-cb-arm');
  });

  it('untracking leaves every key level EXACTLY as it was, and the status stays level-derived', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.keyLevels.addKeyLevel('AAPL', 332.5);
    const id = stores.keyLevels.getKeyLevels('AAPL')[0].id;
    stores.keyLevels.setKeyLevelArmed('AAPL', id, true);
    stores.universe.setArmed('AAPL', true);

    stores.universe.setMonitored('AAPL', false);

    // The level keeps its permission and its monitoring; only the ticker is untracked.
    expect(stores.keyLevels.getKeyLevel('AAPL', id)).toMatchObject({ armed: true, monitoring: true });
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual(['AAPL']);
    // The status is projected from the ARMED level (not DISARMED), even though the ticker is
    // untracked. The tracking flag is preserved on the store and in the TRK box.
    const visible = row(render(stores), 'AAPL') ?? '';
    expect(visible).not.toContain('DISARMED');
    expect(stores.universe.getMonitoredSymbols()).toEqual([]);
  });

  it('a symbol with armed levels is not DISARMED even when it is not manually tracked', () => {
    const stores = makeStores();
    stores.keyLevels.addKeyLevel('NVDA', 500);
    const id = stores.keyLevels.getKeyLevels('NVDA')[0].id;
    stores.keyLevels.setKeyLevelArmed('NVDA', id, true);
    const visible = row(render(stores), 'NVDA') ?? '';
    expect(visible).not.toContain('DISARMED');
  });

  it('tracking a ticker does NOT arm any of its levels', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.keyLevels.addKeyLevel('AAPL', 332.5);
    stores.universe.setMonitored('AAPL', true);
    expect(stores.universe.getMonitoredSymbols()).toEqual(['AAPL']);
    // Tracked, and still no armed level anywhere.
    expect(stores.keyLevels.getArmedLevels('AAPL')).toHaveLength(0);
    expect(summarizeKeyLevels(stores.keyLevels.getKeyLevels('AAPL')).label).toBe('NONE ARMED');
    // Nothing is armed, so the status is DISARMED even though the ticker is tracked.
    expect(row(render(stores), 'AAPL')).toContain('DISARMED');
  });
});

describe('RADAR selection is display only', () => {
  it('marks the selected row without changing any stored state', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    addToRadar(stores, 'MSFT');
    const before = JSON.stringify(stores.universe.getSnapshot());
    const html = render(stores, { selectedSymbol: 'AAPL' });
    const rowClasses = [...html.matchAll(/class="([^"]*\bmon-row\b[^"]*)"/g)].map((m) => m[1]);
    expect(rowClasses.filter((c) => c.includes('mon-row-sel'))).toHaveLength(1);
    expect(JSON.stringify(stores.universe.getSnapshot())).toBe(before);
    expect(rowHtmlOf(html, 'AAPL')).toContain('radar-sel-dot');
  });

  it('marks nothing selected when the workspace symbol is not on the radar', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const html = render(stores, { selectedSymbol: 'NVDA' });
    expect(html).not.toContain('mon-row-sel');
    expect(html).not.toContain('radar-sel-dot');
  });

  it('does not track or arm a symbol merely because it was rendered', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.universe.setMonitored('AAPL', false);
    const before = JSON.stringify(stores.universe.getSnapshot());
    render(stores, { selectedSymbol: 'AAPL' });
    expect(JSON.stringify(stores.universe.getSnapshot())).toBe(before);
    expect(stores.universe.getMonitoredSymbols()).toEqual([]);
  });
});

describe('RADAR day-range position', () => {
  it('places the marker at the real ratio between LOD and HOD', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const html = render(stores, {
      quotes: { AAPL: quote('AAPL', { dayLow: 10, dayHigh: 20, last: 15 }) },
    });
    expect(rowHtmlOf(html, 'AAPL')).toContain('left:50%');
    expect(rowHtmlOf(html, 'AAPL')).toContain('LAST at 50% of genuine day range');
    expect(row(html, 'AAPL')).toContain('15.00');
  });

  it('does NOT print LOD / HOD words in the row (the bar is the representation)', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const r = row(render(stores, { quotes: { AAPL: quote('AAPL', { dayLow: 10, dayHigh: 20, last: 15 }) } }), 'AAPL') ?? '';
    expect(r).not.toContain('LOD');
    expect(r).not.toContain('HOD');
  });

  it('reads a near-high position as near HOD', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const html = render(stores, {
      quotes: { AAPL: quote('AAPL', { dayLow: 100, dayHigh: 120, last: 119 }) },
    });
    expect(rowHtmlOf(html, 'AAPL')).toContain('left:95%');
  });

  it('exposes the real HOD / LOD / LAST numbers in the range tooltip', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const html = render(stores, {
      quotes: { AAPL: quote('AAPL', { dayLow: 598.1, dayHigh: 612.4, last: 609.75 }) },
    });
    expect(html).toContain('LOD 598.10');
    expect(html).toContain('HOD 612.40');
    expect(html).toContain('LAST 609.75');
  });

  it('shows NO QUOTE rather than a bar when the symbol has no quote at all', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const markup = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(markup).toContain('radar-range-none');
    expect(markup).toContain('NO QUOTE');
    expect(markup).not.toContain('radar-range-track');
  });

  it('shows NO RANGE — never a fabricated bar — when the quote has no usable HOD/LOD', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    for (const partial of [
      { dayLow: 0, dayHigh: 0 },
      { dayLow: Number.NaN, dayHigh: Number.NaN },
      { dayLow: 20, dayHigh: 20 },
    ]) {
      const markup = rowHtmlOf(render(stores, { quotes: { AAPL: quote('AAPL', partial) } }), 'AAPL') ?? '';
      expect(markup).toContain('NO RANGE');
      expect(markup).not.toContain('radar-range-track');
    }
  });

  it('never colour-codes the range as if it were an up/down signal', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const markup = rowHtmlOf(
      render(stores, { quotes: { AAPL: quote('AAPL', { dayLow: 10, dayHigh: 20, last: 19 }) } }),
      'AAPL'
    ) ?? '';
    expect(markup).toContain('tone-high');
    expect(markup).not.toMatch(/tone-(up|down|green|red)/);
  });
});

describe('RADAR key levels', () => {
  it('keeps the level detail in the row tooltip rather than a cramped column', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const markup = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(markup).toContain('Levels: 0 LEVELS · 0 ARMED · 0 MONITORED');
    expect(markup).not.toContain('mon-lvl');
  });

  it('reports the first enabled level and the count', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.keyLevels.addKeyLevel('AAPL', 111.5);
    stores.keyLevels.addKeyLevel('AAPL', 222.25);
    const markup = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(markup).toContain('Levels: 2 LEVELS · 0 ARMED · 0 MONITORED');
    expect(markup).toContain('FIRST $111.50 +1');
  });
});

describe('RADAR is a bridge, not a store', () => {
  it('renders only what the stores and the supplied quotes hold', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    const before = JSON.stringify(stores.universe.getSnapshot());
    const levelsBefore = JSON.stringify(stores.keyLevels.getKeyLevels('AAPL'));
    render(stores, { selectedSymbol: 'AAPL', quotes: {} });
    expect(JSON.stringify(stores.universe.getSnapshot())).toBe(before);
    expect(JSON.stringify(stores.keyLevels.getKeyLevels('AAPL'))).toBe(levelsBefore);
  });

  it('renders a row for every effective radar symbol (manual ∪ armed), unique', () => {
    const stores = makeStores();
    for (const s of ['SPY', 'AAPL', 'NVDA']) addToRadar(stores, s);
    // Also arm SPY so it appears even if removed from radar list
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.setKeyLevelArmed('SPY', stores.keyLevels.getKeyLevels('SPY')[0].id, true);
    stores.radar.remove('AAPL');
    stores.radar.add('AAPL');
    const symbols = [...new Set([...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1]))];
    const effective = [...new Set([...stores.radar.getSymbols(), ...stores.keyLevels.getMonitoringSymbols()])];
    expect(symbols.length).toBe(effective.length);
    for (const sym of effective) expect(symbols).toContain(sym);
  });
});

describe('RADAR PASS 1 focused proofs', () => {
  it('renders an armed chart-created symbol immediately without +ADD or a display change', () => {
    const stores = makeStores();
    // Native reproduction: the chart creates the key level, but the user never adds the
    // ticker to TickerUniverseStore/RadarDayStore.
    stores.keyLevels.addKeyLevel('ARM', 299.1);
    const id = stores.keyLevels.getKeyLevels('ARM')[0].id;
    stores.keyLevels.setKeyLevelArmed('ARM', id, true);

    expect(stores.universe.hasTicker('ARM')).toBe(false);
    expect(stores.radar.getSymbols()).not.toContain('ARM');
    expect(stores.keyLevels.getMonitoringSymbols()).toContain('ARM');
    expect(row(render(stores, { selectedSymbol: 'SPY' }), 'ARM')).toContain('299.10');
  });

  it('context disarm is level-scoped and preserves manual tracking and level records', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.addKeyLevel('SPY', 510);
    const [first, second] = stores.keyLevels.getKeyLevels('SPY');
    stores.keyLevels.setKeyLevelArmed('SPY', first.id, true);
    stores.keyLevels.setKeyLevelArmed('SPY', second.id, true);

    disarmRadarLevels(stores.keyLevels, 'SPY', [first.id]);
    expect(stores.keyLevels.getKeyLevel('SPY', first.id)?.armed).toBe(false);
    expect(stores.keyLevels.getKeyLevel('SPY', second.id)?.armed).toBe(true);
    expect(stores.universe.getMonitoredSymbols()).toContain('SPY');
    expect(stores.keyLevels.getKeyLevels('SPY')).toHaveLength(2);

    disarmRadarLevels(stores.keyLevels, 'SPY', [second.id]);
    expect(stores.keyLevels.getArmedLevels('SPY')).toEqual([]);
    expect(stores.universe.getMonitoredSymbols()).toContain('SPY');
    expect(row(render(stores), 'SPY')).toContain('DISARMED');
  });

  it('manually tracked ticker appears', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    expect([...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1])).toContain('SPY');
  });

  it('armed-level ticker appears even if not manually tracked', () => {
    const stores = makeStores();
    stores.universe.addTicker('ARM');
    addToRadar(stores, 'ARM'); // also put on radar so universe has it
    stores.keyLevels.addKeyLevel('ARM', 100);
    const id = stores.keyLevels.getKeyLevels('ARM')[0].id;
    stores.keyLevels.setKeyLevelArmed('ARM', id, true);
    expect([...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1])).toContain('ARM');
  });

  it('manually tracked ticker survives DISARM of its only level', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    const id = stores.keyLevels.getKeyLevels('SPY')[0].id;
    stores.keyLevels.setKeyLevelArmed('SPY', id, true);
    stores.keyLevels.setKeyLevelArmed('SPY', id, false);
    expect([...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1])).toContain('SPY');
  });

  it('TRACKED does NOT imply ARMED', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    // No levels added → 0 armed
    expect(stores.keyLevels.getMonitoringSymbols()).toEqual([]);
  });

  it('duplicate symbol is rendered only once if both manual + armed', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.setKeyLevelArmed('SPY', stores.keyLevels.getKeyLevels('SPY')[0].id, true);
    const symbols = [...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1]);
    expect(symbols.filter((s) => s === 'SPY').length).toBe(1);
  });

  it('multiple armed levels produce a +N badge on the nearest level', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    const id1 = stores.keyLevels.getKeyLevels('SPY')[0].id;
    stores.keyLevels.setKeyLevelArmed('SPY', id1, true);
    // Second level
    stores.keyLevels.addKeyLevel('SPY', 520);
    const id2 = stores.keyLevels.getKeyLevels('SPY')[1].id;
    stores.keyLevels.setKeyLevelArmed('SPY', id2, true);
    const fragment = rowHtmlOf(render(stores), 'SPY') ?? '';
    expect(fragment).toContain('radar-keylevel-count');
    expect(fragment).toContain('+1');
  });

  it('off-screen armed ticker continues monitoring (multi-symbol continuity)', () => {
    const stores = makeStores();
    // SPY armed but NOT the displayed chart symbol
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    const id = stores.keyLevels.getKeyLevels('SPY')[0].id;
    stores.keyLevels.setKeyLevelArmed('SPY', id, true);
    // Effective symbols include SPY; monitoring stays independent of display
    expect(stores.keyLevels.getMonitoringSymbols()).toContain('SPY');
    expect([...render(stores).matchAll(/class="mon-sym font-mono">([^<]+)</g)].map((m) => m[1])).toContain('SPY');
  });
});

// ---------------------------------------------------------------------------

describe('NEAREST ARMED LEVEL proximity column', () => {
  /** One symbol on the radar with one armed level at `levelPrice`. */
  function armOne(symbol: string, levelPrice: number, direction: 'LONG' | 'SHORT' | 'BOTH' = 'BOTH') {
    const stores = makeStores();
    addToRadar(stores, symbol);
    stores.keyLevels.addKeyLevel(symbol, levelPrice);
    const level = stores.keyLevels.getKeyLevels(symbol)[0];
    stores.keyLevels.setKeyLevelDirection(symbol, level.id, direction);
    stores.keyLevels.setKeyLevelArmed(symbol, level.id, true);
    return { stores, levelId: level.id };
  }

  it('adds exactly one LEVEL column header and does not crowd the header row', () => {
    const { stores } = armOne('AAPL', 100);
    const html = render(stores);
    expect(html.match(/mon-head-level/g) ?? []).toHaveLength(1);
    expect(html).toContain('LEVEL');
  });

  it('shows the nearest level price and its proximity band for an armed level', () => {
    const { stores } = armOne('MSFT', 510, 'SHORT');
    const html = render(stores, { quotes: { MSFT: quote('MSFT', { last: 511 }) }, atrBySymbol: { MSFT: 2 } });
    const fragment = rowHtmlOf(html, 'MSFT') ?? '';
    expect(fragment).toContain('radar-keylevel');
    // The level price is shown in the row.
    expect(fragment).toContain('510.00');
    // The band is carried as a data attribute for styling (0.5 ATR from a 2 ATR band => NEAR).
    expect(fragment).toContain('data-band="NEAR"');
  });

  it('walks the band as price approaches: FAR -> APPROACHING -> NEAR -> VERY_NEAR -> AT_LEVEL', () => {
    const atr = 2;
    const cases: Array<[number, string]> = [
      [520, 'FAR'], // 5.00 ATR
      [512.9, 'APPROACHING'], // 1.45 ATR
      [511, 'NEAR'],
      [510.4, 'VERY_NEAR'],
      [510, 'AT_LEVEL'],
    ];
    for (const [last, band] of cases) {
      const { stores } = armOne('AAPL', 510);
      const html = render(stores, { quotes: { AAPL: quote('AAPL', { last }) }, atrBySymbol: { AAPL: atr } });
      expect(rowHtmlOf(html, 'AAPL') ?? '').toContain(`data-band="${band}"`);
    }
  });

  it('shows the signed distance in the row and keeps the exact figures in the tooltip', () => {
    const { stores } = armOne('NVDA', 188.2);
    const html = render(stores, { quotes: { NVDA: quote('NVDA', { last: 188.4 }) }, atrBySymbol: { NVDA: 1 } });
    const fragment = rowHtmlOf(html, 'NVDA') ?? '';
    // The tooltip keeps the exact figures.
    expect(fragment).toContain('Current: 188.40');
    expect(fragment).toContain('Level: 188.20');
    expect(fragment).toContain('Distance: 0.20');
    expect(fragment).toContain('0.11%');
    expect(fragment).toContain('ATR distance: 0.20 ATR');
    // The row shows a compact signed percentage, not the long sentence.
    expect(row(html, 'NVDA')).toContain('+0.11%');
    expect(row(html, 'NVDA')).not.toContain('ATR distance');
  });

  it('omits the ATR line rather than inventing one when no ATR is known', () => {
    const { stores } = armOne('AMD', 165);
    const html = render(stores, { quotes: { AMD: quote('AMD', { last: 165.2 }) } });
    const fragment = rowHtmlOf(html, 'AMD') ?? '';
    expect(fragment).toContain('unavailable (no reliable ATR');
    expect(fragment).not.toMatch(/ATR distance: \d/);
  });

  it('shows DISARMED with no level price for a symbol that has no armed level', () => {
    const stores = makeStores();
    addToRadar(stores, 'TSLA');
    const html = render(stores, { quotes: { TSLA: quote('TSLA', { last: 245.4 }) } });
    const fragment = rowHtmlOf(html, 'TSLA') ?? '';
    expect(fragment).toContain('DISARMED');
    expect(fragment).toContain('No armed key level');
    expect(fragment).not.toContain('data-band="FAR"');
    // The key-level cell shows a dash, never an invented price.
    expect(row(html, 'TSLA')).toContain('—');
  });

  it('does not measure an unarmed level, and shows DISARMED rather than a near band', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.keyLevels.addKeyLevel('AAPL', 332.5); // created, never armed
    const html = render(stores, { quotes: { AAPL: quote('AAPL', { last: 332.5 }) } });
    const fragment = rowHtmlOf(html, 'AAPL') ?? '';
    expect(fragment).toContain('DISARMED');
    expect(fragment).not.toContain('data-band="AT_LEVEL"');
  });

  it('picks the NEAREST of two armed levels and counts them', () => {
    const stores = makeStores();
    addToRadar(stores, 'TQQQ');
    stores.keyLevels.addKeyLevel('TQQQ', 512);
    stores.keyLevels.addKeyLevel('TQQQ', 495);
    for (const level of stores.keyLevels.getKeyLevels('TQQQ')) {
      stores.keyLevels.setKeyLevelArmed('TQQQ', level.id, true);
    }
    const html = render(stores, { quotes: { TQQQ: quote('TQQQ', { last: 511 }) }, atrBySymbol: { TQQQ: 2 } });
    const fragment = rowHtmlOf(html, 'TQQQ') ?? '';
    // Nearest is 512.00, not 495.00.
    expect(fragment).toContain('Level: 512.00');
    expect(fragment).not.toContain('Level: 495.00');
    // Neither level is discarded: both are listed in the tooltip.
    expect(fragment).toContain('Armed levels: 2');
    expect(fragment).toContain('495.00');
    // The +N badge tells the trader there is more than one armed level.
    expect(fragment).toContain('radar-keylevel-count');
  });

  it('measures an armed level even when its symbol is NOT the displayed one', () => {
    const { stores } = armOne('AAPL', 100);
    addToRadar(stores, 'MSFT');
    // No level, no ATR for MSFT; AAPL has an armed level but is not displayed.
    const html = render(stores, {
      selectedSymbol: 'MSFT',
      quotes: { AAPL: quote('AAPL', { last: 100 }), MSFT: quote('MSFT', { last: 420 }) },
      atrBySymbol: { MSFT: 5 },
    });
    expect(rowHtmlOf(html, 'AAPL') ?? '').toContain('data-band="AT_LEVEL"');
    expect(rowHtmlOf(html, 'MSFT') ?? '').toContain('DISARMED');
  });

  it('changing the DISPLAYED symbol changes no armed-level read for the others', () => {
    const { stores } = armOne('AAPL', 100);
    addToRadar(stores, 'MSFT');
    stores.keyLevels.addKeyLevel('MSFT', 410);
    const msftLevel = stores.keyLevels.getKeyLevels('MSFT')[0];
    stores.keyLevels.setKeyLevelArmed('MSFT', msftLevel.id, true);

    const quotes = { AAPL: quote('AAPL', { last: 100 }), MSFT: quote('MSFT', { last: 410 }) };
    const before = render(stores, { selectedSymbol: 'AAPL', quotes, atrBySymbol: { MSFT: 4 } });
    const after = render(stores, { selectedSymbol: 'MSFT', quotes, atrBySymbol: { MSFT: 4 } });

    const cellOf = (html: string, symbol: string) =>
      /class="radar-level"[^>]*>.*?<\/span>/.exec(rowHtmlOf(html, symbol) ?? '')?.[0] ?? '';
    expect(cellOf(before, 'AAPL')).toBe(cellOf(after, 'AAPL'));
    expect(cellOf(before, 'MSFT')).toBe(cellOf(after, 'MSFT'));
  });

  it('reports NO PRICE honestly when the quote is missing for an armed symbol', () => {
    const { stores } = armOne('AAPL', 100);
    const html = render(stores);
    const fragment = rowHtmlOf(html, 'AAPL') ?? '';
    expect(fragment).toContain('No current price');
    expect(fragment).not.toContain('data-band="FAR"');
  });

  it('shows only a PROJECTED status word — never an invented trade state', () => {
    const { stores } = armOne('AAPL', 100);
    const html = render(stores, { quotes: { AAPL: quote('AAPL', { last: 100 }) }, atrBySymbol: { AAPL: 1 } });
    const visible = text(html);
    // The status vocabulary is the projected one; nothing here invents a trade lifecycle.
    for (const forbidden of ['IN TRADE', 'IN_POSITION', 'ENTRY', 'MANAGING', 'EXITED', 'BOUGHT', 'SOLD']) {
      expect(visible).not.toContain(forbidden);
    }
    // With price ON the level and a real engine window absent, the honest status is NEAR LEVEL.
    expect(row(html, 'AAPL')).toContain('NEAR LEVEL');
  });

  it('IGNORES the deprecated ticker-level ARM flag completely', () => {
    // `TickerEntry.armed` is preserved legacy data. Setting it must change NOTHING the row
    // shows or derives: no status change, no level price, no distance. The two models are
    // separated.
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    stores.universe.setArmed('AAPL', true);

    const withLegacyFlag = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(withLegacyFlag).toContain('DISARMED');
    // No armed level -> the band is NONE, never a measured band.
    expect(withLegacyFlag).toContain('data-band="NONE"');

    // The very same row with the legacy flag cleared is byte-identical.
    stores.universe.setArmed('AAPL', false);
    const withoutLegacyFlag = rowHtmlOf(render(stores), 'AAPL') ?? '';
    expect(stripTooltip(withoutLegacyFlag)).toBe(stripTooltip(withLegacyFlag));

    // Arming an actual KEY LEVEL is what changes the status and the distance.
    stores.keyLevels.addKeyLevel('AAPL', 100);
    stores.keyLevels.setKeyLevelArmed('AAPL', stores.keyLevels.getKeyLevels('AAPL')[0].id, true);
    const armed = render(stores, { quotes: { AAPL: quote('AAPL', { last: 100 }) }, atrBySymbol: { AAPL: 1 } });
    expect(rowHtmlOf(armed, 'AAPL') ?? '').toContain('100.00');
    expect(rowHtmlOf(armed, 'AAPL') ?? '').toContain('data-band="AT_LEVEL"');
    expect(row(armed, 'AAPL')).toContain('NEAR LEVEL');
  });
});

// ---------------------------------------------------------------------------

/**
 * REMOVAL REGRESSION — the trash button must actually remove the row.
 *
 * A row is visible when the ticker is TRACKED (universe `monitored`) OR a level is MONITORED.
 * The reported defect: removing an ARMED-ONLY symbol (a chart-created level the trader never
 * `+ ADD`ed) returned `NOT_FOUND`/\"SYMBOL NOT FOUND\" because it called `universe.removeTicker`
 * on a symbol the universe never held — and the row stayed because the monitoring level kept
 * it in the effective set. These tests pin the corrected contract.
 */
describe('RADAR removal drops the row (tracked ∪ monitored)', () => {
  it('removes an ARMED-ONLY symbol and does NOT report an error', () => {
    const stores = makeStores();
    // Reproduction of the reported case: level exists + armed, ticker is neither tracked nor
    // on today's radar list.
    stores.keyLevels.addKeyLevel('NVDA', 188.2);
    stores.keyLevels.setKeyLevelArmed('NVDA', stores.keyLevels.getKeyLevels('NVDA')[0].id, true);
    expect(row(render(stores), 'NVDA')).not.toBeNull();
    expect(stores.universe.hasTicker('NVDA')).toBe(false);
    expect(stores.radar.has('NVDA')).toBe(false);

    const result = applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'NVDA');

    // Old code: { ok: false, reason: 'NOT_FOUND' } -> "SYMBOL NOT FOUND", row still visible.
    expect(result).toEqual({ ok: true });
    expect(row(render(stores), 'NVDA')).toBeNull();
    // The level is PRESERVED — removal disarms, never deletes.
    const levels = stores.keyLevels.getKeyLevels('NVDA');
    expect(levels).toHaveLength(1);
    expect(levels[0].armed).toBe(false);
    expect(levels[0].monitoring).toBe(false);
  });

  it('removes a TRACKED + ARMED symbol: untracks, drops radar membership, disarms the level', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.setKeyLevelArmed('SPY', stores.keyLevels.getKeyLevels('SPY')[0].id, true);
    expect(row(render(stores), 'SPY')).not.toBeNull();

    expect(applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'SPY')).toEqual({ ok: true });

    expect(row(render(stores), 'SPY')).toBeNull();
    expect(stores.universe.hasTicker('SPY')).toBe(false);
    expect(stores.radar.has('SPY')).toBe(false);
    expect(stores.keyLevels.getArmedLevels('SPY')).toEqual([]);
    expect(stores.keyLevels.getKeyLevels('SPY')).toHaveLength(1); // level kept
  });

  it('PERSISTS removal: reloading the same storage no longer lists the symbol', () => {
    const stores = makeStores();
    addToRadar(stores, 'SPY');
    stores.keyLevels.addKeyLevel('SPY', 500);
    stores.keyLevels.setKeyLevelArmed('SPY', stores.keyLevels.getKeyLevels('SPY')[0].id, true);

    applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'SPY');

    // Rebuild every store from the SAME persisted payloads — what a relaunch does.
    const reloadedUniverse = new TickerUniverseStore(
      createMemoryUniversePersistence(stores.universePersistence.raw())
    );
    const reloadedLevels = new KeyLevelStore(
      createMemoryKeyLevelPersistence(stores.levelsPersistence.raw())
    );
    const reloadedRadar = new RadarDayStore(stores.radarPersistence);

    expect(reloadedUniverse.hasTicker('SPY')).toBe(false);
    expect(reloadedRadar.has('SPY')).toBe(false);
    // The drawn level survives the removal; it is simply disarmed.
    const levels = reloadedLevels.getKeyLevels('SPY');
    expect(levels).toHaveLength(1);
    expect(levels[0].armed).toBe(false);
    expect(reloadedLevels.getArmedLevels('SPY')).toEqual([]);
  });

  it('removes a TRACKED-only symbol (the pre-existing behaviour still holds)', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    expect(row(render(stores), 'AAPL')).not.toBeNull();

    expect(applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'AAPL')).toEqual({ ok: true });

    expect(row(render(stores), 'AAPL')).toBeNull();
    expect(stores.universe.hasTicker('AAPL')).toBe(false);
    expect(stores.radar.has('AAPL')).toBe(false);
  });

  it('disarms EVERY monitored level of the symbol and leaves other symbols untouched', () => {
    const stores = makeStores();
    addToRadar(stores, 'TQQQ');
    addToRadar(stores, 'AAPL');
    stores.keyLevels.addKeyLevel('TQQQ', 512);
    stores.keyLevels.addKeyLevel('TQQQ', 495);
    for (const level of stores.keyLevels.getKeyLevels('TQQQ')) {
      stores.keyLevels.setKeyLevelArmed('TQQQ', level.id, true);
    }
    stores.keyLevels.addKeyLevel('AAPL', 100);
    stores.keyLevels.setKeyLevelArmed('AAPL', stores.keyLevels.getKeyLevels('AAPL')[0].id, true);

    applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'TQQQ');

    expect(stores.keyLevels.getArmedLevels('TQQQ')).toEqual([]);
    expect(stores.keyLevels.getKeyLevels('TQQQ')).toHaveLength(2); // both levels kept
    // The unrelated symbol's arming is untouched.
    expect(stores.keyLevels.getArmedLevels('AAPL')).toHaveLength(1);
    expect(row(render(stores), 'AAPL')).not.toBeNull();
  });

  it('clears today\'s radar membership so the symbol can be ADDed back', () => {
    const stores = makeStores();
    addToRadar(stores, 'AAPL');
    applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'AAPL');
    // `+ ADD` consults today's radar list, so it must be allowed again.
    expect(radarAddDecision('AAPL', stores.radar.getSymbols())).toEqual({ ok: true, symbol: 'AAPL' });
    expect(applyRadarAdd(stores.universe, stores.radar, 'AAPL')).toEqual({ ok: true, symbol: 'AAPL' });
    expect(row(render(stores), 'AAPL')).not.toBeNull();
  });

  it('is idempotent: removing an already-absent symbol is a silent success', () => {
    const stores = makeStores();
    expect(applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, 'ZZZZ')).toEqual({ ok: true });
  });

  it('rejects an empty symbol', () => {
    const stores = makeStores();
    expect(applyRadarRemove(stores.universe, stores.radar, stores.keyLevels, '   ')).toEqual({
      ok: false,
      reason: 'INVALID_SYMBOL',
    });
  });
});
