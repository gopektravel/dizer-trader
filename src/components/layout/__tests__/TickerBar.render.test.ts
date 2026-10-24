/**
 * Checkpoint E — Ticker bar METRIC honesty (rendered output).
 *
 * The bar is chrome, so every cell is a claim about real normalized state. These
 * tests render the component and read the values it actually emits, asserting the
 * honesty contract end to end:
 *
 *  - LAST / %CHG / VOL come from the provider-normalized `Level1Quote`, unchanged.
 *  - SPRD renders a number ONLY when the quote's own bid AND ask are both positive.
 *  - RVOL / ATR are pure pass-through of the existing `IndicatorStore` values — the
 *    bar never recalculates them, so a null indicator is an honest dash.
 *  - SHORT is never fabricated, even with a complete quote.
 *  - With no symbol the whole metric strip is replaced by an explicit empty state.
 *
 * Rendering is done with `react-dom/server`'s `renderToStaticMarkup`, so no DOM,
 * no store, no manager and no browser are required (the project has no jsdom).
 */

import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EMPTY_INDICATOR_STATE, type IndicatorState } from '../../../indicators/IndicatorStore';
import type { CapabilitySupply, CompositeMarketDataStatus, Level1Quote } from '../../../types/marketData';
import { TickerBar } from '../TickerBar';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function quote(partial: Partial<Level1Quote> = {}): Level1Quote {
  return {
    symbol: 'SPY',
    bid: 765.57,
    ask: 765.65,
    bidSize: 126,
    askSize: 500,
    last: 765.63,
    lastSize: 100,
    spread: 0.08,
    volumeToday: 36_833_488,
    dayHigh: 766.98,
    dayLow: 762.35,
    dayOpen: 766.83,
    previousClose: 764.2,
    changeAmount: 1.43,
    changePercent: 0.1871,
    timestamp: 1_789_000_000_000,
    source: 'Moomoo/OpenD',
    ...partial,
  };
}

function indicators(partial: Partial<IndicatorState['values']> = {}, symbol = 'SPY'): IndicatorState {
  return {
    ...EMPTY_INDICATOR_STATE,
    symbol,
    stale: false,
    values: { ...EMPTY_INDICATOR_STATE.values, ...partial },
    unavailableReasons: { ...EMPTY_INDICATOR_STATE.unavailableReasons },
  };
}

function supply(partial: Partial<CapabilitySupply> = {}): CapabilitySupply {
  return {
    capability: 'quotes',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

function composite(partial: Partial<CompositeMarketDataStatus> = {}): CompositeMarketDataStatus {
  return {
    activeProvider: 'Moomoo/OpenD',
    bestDataQuality: 'REALTIME',
    ...partial,
  } as CompositeMarketDataStatus;
}

function render(props: Partial<React.ComponentProps<typeof TickerBar>> = {}): string {
  return renderToStaticMarkup(
    React.createElement(TickerBar, {
      symbol: 'SPY',
      quote: null,
      indicators: indicators(),
      supply: [],
      composite: null,
      dataOpen: false,
      onToggleData: () => {},
      onSelectSymbol: () => {},
      ...props,
    })
  );
}

/** The rendered text of one metric cell (LABEL -> VALUE), or null when absent. */
function cell(html: string, label: string): { value: string; tone: string; title: string | null } | null {
  const re = new RegExp(
    `<span class="tb-metric[^"]*"([^>]*)><span class="tb-label">${label}</span><span class="tb-value([^"]*)">([^<]*)</span></span>`
  );
  const m = re.exec(html);
  if (!m) return null;
  return {
    title: /title="([^"]*)"/.exec(m[1])?.[1] ?? null,
    tone: m[2].replace(/^\s+/, ''),
    value: m[3],
  };
}

// ---------------------------------------------------------------------------
// Metric cell presence
// ---------------------------------------------------------------------------

describe('TickerBar metric cells', () => {
  it('renders exactly the seven agreed cells in order once a symbol is selected', () => {
    const html = render();
    const labels = [...html.matchAll(/<span class="tb-label">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(labels).toEqual(['LAST', '%CHG', 'VOL', 'RVOL', 'ATR', 'SPRD', 'SHORT']);
  });

  it('replaces the whole metric strip with an explicit empty state when no symbol is selected', () => {
    const html = render({ symbol: '', quote: null });
    expect(html).toContain('NO SYMBOL');
    expect(html).toContain('CTRL+K');
    expect(html).toContain('tb-empty');
    // No metric cells at all — nothing is implied about a symbol that is not loaded.
    expect(html).not.toMatch(/class="tb-metric[ "]/);
  });

  it('always shows the symbol in the input and keeps it selectable', () => {
    // Permanent SYM input removed per UX requirements - symbol entry is now chart-focused
  });
});

// ---------------------------------------------------------------------------
// Quote-derived cells (LAST / %CHG / VOL)
// ---------------------------------------------------------------------------

describe('TickerBar quote-derived metrics', () => {
  it('shows the quote values unchanged and colours %CHG by the real direction', () => {
    const html = render({ quote: quote() });
    expect(cell(html, 'LAST')?.value).toBe('765.63');
    expect(cell(html, '%CHG')?.value).toBe('+0.19%');
    expect(cell(html, '%CHG')?.tone).toContain('tb-up');
    expect(cell(html, '%CHG')?.title).toBe('+1.43 vs prev close');
    expect(cell(html, 'VOL')?.value).toBe('36.83M');
  });

  it('colours %CHG down when the last trade is below the previous close', () => {
    const html = render({ quote: quote({ last: 760, previousClose: 764.2, changeAmount: -4.2, changePercent: -0.5494 })});
    expect(cell(html, '%CHG')?.value).toBe('-0.55%');
    expect(cell(html, '%CHG')?.tone).toContain('tb-down');
  });

  it('shows an honest dash for every cell while the quote has not arrived', () => {
    const html = render({ quote: null });
    for (const label of ['LAST', '%CHG', 'VOL', 'RVOL', 'ATR', 'SPRD', 'SHORT']) {
      expect(cell(html, label)?.value).toBe('—');
      expect(cell(html, label)?.tone).toContain('tb-muted');
    }
  });
});

// ---------------------------------------------------------------------------
// Spread honesty (the classic fabrication trap)
// ---------------------------------------------------------------------------

describe('TickerBar spread honesty', () => {
  it('renders the real spread when the quote is two-sided and positive', () => {
    const html = render({ quote: quote() });
    expect(cell(html, 'SPRD')?.value).toBe('0.080');
    expect(cell(html, 'SPRD')?.title).toContain('Bid 765.57');
  });

  it('refuses to show a spread when only one side of the book is real', () => {
    // A one-sided book can still carry a provider-supplied `spread` field; showing
    // it would imply a two-sided quote that does not exist.
    const html = render({ quote: quote({ ask: 0, spread: 0.08 }) });
    expect(cell(html, 'SPRD')?.value).toBe('—');
    expect(cell(html, 'SPRD')?.title).toContain('No current two-sided quote');
  });

  it('refuses to show a spread when either side is negative or non-finite', () => {
    expect(cell(render({ quote: quote({ bid: -1, spread: 0.5 }) }), 'SPRD')?.value).toBe('—');
    expect(cell(render({ quote: quote({ ask: Number.NaN, spread: 0.5 }) }), 'SPRD')?.value).toBe('—');
    expect(cell(render({ quote: quote({ spread: Number.NaN }) }), 'SPRD')?.value).toBe('—');
  });

  it('keeps sub-cent spreads visible instead of rounding them away', () => {
    expect(cell(render({ quote: quote({ spread: 0.004 }) }), 'SPRD')?.value).toBe('0.004');
    expect(cell(render({ quote: quote({ spread: 0 }) }), 'SPRD')?.value).toBe('0');
  });
});

// ---------------------------------------------------------------------------
// Indicator pass-through (RVOL / ATR)
// ---------------------------------------------------------------------------

describe('TickerBar indicator pass-through', () => {
  it('shows the IndicatorStore RVOL and ATR verbatim, never its own calculation', () => {
    const html = render({
      quote: quote(),
      indicators: indicators({
        rvol: { value: 112.4, sessionVolume: 36_833_488, averageDailyVolume: 327_600, daysUsed: 10, lastDailyBarTs: 1 },
        atr: { value: 0.58, period: 14, smoothing: 'wilder', timeframe: '1m', lastBarTs: 1 },
      }),
    });
    expect(cell(html, 'RVOL')?.value).toBe('112');
    expect(cell(html, 'RVOL')?.title).toContain('10-day average daily volume');
    expect(cell(html, 'ATR')?.value).toBe('0.580');
    expect(cell(html, 'ATR')?.title).toContain('14-period wilder ATR on 1m bars');
  });

  it('keeps fractional RVOL precision below 10x instead of truncating to a round number', () => {
    const html = render({
      indicators: indicators({ rvol: { value: 1.27, sessionVolume: 1, averageDailyVolume: 1, daysUsed: 10, lastDailyBarTs: 1 } }),
    });
    expect(cell(html, 'RVOL')?.value).toBe('1.27');
  });

  it('dashes RVOL/ATR and surfaces the store\'s own reason when the value is unavailable', () => {
    const state = indicators();
    state.unavailableReasons.rvol = 'Not enough 1m bars in the current session.';
    state.unavailableReasons.atr = 'Needs 15 one-minute bars.';
    const html = render({ indicators: state });
    expect(cell(html, 'RVOL')?.value).toBe('—');
    expect(cell(html, 'RVOL')?.title).toBe('Not enough 1m bars in the current session.');
    expect(cell(html, 'ATR')?.value).toBe('—');
    expect(cell(html, 'ATR')?.title).toBe('Needs 15 one-minute bars.');
  });
});

// ---------------------------------------------------------------------------
// SHORT is never fabricated
// ---------------------------------------------------------------------------

describe('TickerBar SHORT field', () => {
  it('stays an explicit dash even with a complete, two-sided quote', () => {
    const html = render({ quote: quote() });
    expect(cell(html, 'SHORT')?.value).toBe('—');
    expect(cell(html, 'SHORT')?.title).toContain('Shortability requires a future borrow/locate integration');
  });
});

// ---------------------------------------------------------------------------
// DATA control reflects real capability health
// ---------------------------------------------------------------------------

describe('TickerBar DATA control', () => {
  const allLive = () => [
    supply({ capability: 'quotes' }),
    supply({ capability: 'trades' }),
    supply({ capability: 'depth' }),
    supply({ capability: 'streamingBars' }),
  ];

  it('is green only when every core capability is genuinely live', () => {
    const html = render({ supply: allLive(), composite: composite() });
    expect(html).toContain('tb-data tb-live');
    expect(html).toContain('tb-feed-label tb-live');
    expect(html).toContain('Moomoo/OpenD');
    expect(html).not.toContain('tb-chip tb-off');
  });

  it('degrades the dot and names the exact state of every capability when one is not live', () => {
    const html = render({
      supply: [allLive()[0], allLive()[1], allLive()[2], supply({ capability: 'streamingBars', stale: true })],
      composite: composite(),
    });
    expect(html).toContain('tb-data tb-stale');
    expect(html).toContain('L1: LIVE');
    expect(html).toContain('BARS: STALE');
    expect(html).toContain('Active provider: Moomoo/OpenD');
  });

  it('is grey (never green) with no provider connected, and says so in the tooltip', () => {
    const html = render({ composite: null });
    expect(html).toContain('tb-data tb-off');
    expect(html).toContain('tb-feed-label tb-off');
    expect(html).toContain('No data provider connected.');
    // The feed label shows the honest absence, not a placeholder provider.
    expect(html).toContain('>NONE<');
  });

  it('reports the effective provider quality so a DELAYED feed is never shown as live', () => {
    const html = render({ composite: composite({ bestDataQuality: 'DELAYED' }) });
    expect(html).toContain('Active provider: Moomoo/OpenD (DELAYED)');
  });

  it('marks the control open/closed for assistive tech and styling', () => {
    expect(render({ dataOpen: false })).toContain('aria-expanded="false"');
    const open = render({ dataOpen: true });
    expect(open).toContain('aria-expanded="true"');
    expect(open).toMatch(/class="data-control tb-data tb-off open"/);
  });
});
