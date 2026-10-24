/**
 * ONE compact chart header (regression cover) — the Dockview tab IS the header.
 *
 * Each of the three charts used to render its identity TWICE: the Dockview tab printed the
 * timeframe, and the pane underneath printed the timeframe again alongside `NO SYMBOL`, a
 * data state and a `DERIVED FROM 1M` note. These tests render the real `ChartTab` and pin
 * that:
 *
 *  1. `DAILY`, `10 MIN` and `1 MIN` each appear EXACTLY ONCE in a chart's header,
 *  2. the instrument is folded into that one line, not repeated in a chip,
 *  3. the provenance sentences and status badges are gone from visible copy but reachable
 *     in the tooltip,
 *  4. feed health is a QUIET dot that only prints a word for a genuine problem, and is
 *     suppressed entirely when no symbol is selected.
 *
 * Rendering uses `react-dom/server` (the project has no jsdom); the tab reads only the
 * pre-computed `view` from context, so a plain object is a faithful input here.
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CandleBar, CapabilitySupply, Level1Quote } from '../../../../types/marketData';
import type { TradingWorkspaceView } from '../../../../hooks/useTradingWorkspaceData';
import { DizerPanelsProvider, type DizerPanelsValue } from '../WorkspacePanelContext';
import { DIZER_TAB_COMPONENTS, CHART_TAB_KEY } from '../tabs';
import { CHART_PANEL_SPECS, chartPanelSpec } from '../chartPanelSpecs';

const ChartTab = DIZER_TAB_COMPONENTS[CHART_TAB_KEY];

// ---------------------------------------------------------------------------

/**
 * `index` 0 is 09:30 ET on 2026-01-06 (14:30 UTC), so indices 0..329 run backwards
 * through the whole 04:00-09:30 ET pre-market window.
 */
const bar = (index: number): CandleBar => ({
  symbol: 'AAPL',
  timeframe: '1m',
  timestamp: Date.UTC(2026, 0, 6, 14, 30) - index * 60_000,
  open: 100,
  high: 101,
  low: 99,
  close: 100.5,
  volume: 1000,
});

const bars = (count: number): CandleBar[] => Array.from({ length: count }, (_, i) => bar(i));

const quote = (symbol: string): Level1Quote =>
  ({ symbol, bid: 100, ask: 100.1, last: 100.05, dayHigh: 101, dayLow: 99 }) as Level1Quote;

function view(partial: Partial<TradingWorkspaceView> = {}): TradingWorkspaceView {
  return {
    symbol: 'AAPL',
    dailyBars: bars(120),
    tenMinuteBars: bars(96),
    oneMinuteBars: bars(390),
    quote: quote('AAPL'),
    depth: null,
    trades: [],
    supply: [],
    ...partial,
  } as TradingWorkspaceView;
}

/** Render one chart tab. `api` is only ever read for its `id` and `title`. */
function renderTab(id: string, value: Partial<TradingWorkspaceView>, symbol = 'AAPL'): string {
  // The tab reads only `api.id` and `api.title`; the rest of Dockview's props are unused.
  const api = { id, title: chartPanelSpec(id)?.timeframe ?? id };
  const context = { view: view({ symbol, ...value }) } as DizerPanelsValue;
  return renderToStaticMarkup(
    <DizerPanelsProvider value={context}>
      <ChartTab
        api={api as never}
        params={{} as never}
        containerApi={{} as never}
        tabLocation={{} as never}
      />
    </DizerPanelsProvider>
  );
}

/** Every piece of visible text in the tab, concatenated. */
const visibleText = (markup: string): string => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** Every tooltip string in the tab. */
const tooltips = (markup: string): string[] => [...markup.matchAll(/title="([^"]*)"/g)].map((m) => m[1]);

const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

// ---------------------------------------------------------------------------

describe('the chart header appears ONCE per chart', () => {
  it.each([
    ['chart-daily', 'DAILY'],
    ['chart-10m', '10 MIN'],
    ['chart-1m', '1 MIN'],
  ])('%s prints its timeframe exactly once', (id, timeframe) => {
    const text = visibleText(renderTab(id, {}));
    expect(countOf(text, timeframe)).toBe(1);
  });

  it('folds the instrument into the headline rather than repeating it in a chip', () => {
    expect(visibleText(renderTab('chart-daily', {}))).toContain('AAPL · DAILY');
    // One mention of the instrument, and it is part of the single headline.
    expect(countOf(visibleText(renderTab('chart-daily', {})), 'AAPL')).toBe(1);
  });

  it('shows the bare timeframe, with no instrument, when nothing is selected', () => {
    const text = visibleText(renderTab('chart-daily', {}, ''));
    expect(text).toContain('DAILY');
    expect(text).not.toContain('·');
    expect(text).not.toContain('NO SYMBOL');
  });
});

describe('provenance text is never permanent header copy', () => {
  it.each([
    ['chart-daily', 'DAY SNAPSHOT'],
    ['chart-10m', 'DERIVED FROM 1M'],
    ['chart-1m', 'EXTENDED WHEN SUPPLIED'],
  ])('%s keeps %s out of the visible row', (id, provenance) => {
    expect(visibleText(renderTab(id, {}))).not.toContain(provenance);
  });

  it.each([
    ['chart-daily', 'DAY SNAPSHOT'],
    ['chart-10m', 'DERIVED FROM 1M'],
    ['chart-1m', 'EXTENDED WHEN SUPPLIED'],
  ])('%s keeps %s in a tooltip', (id, provenance) => {
    expect(tooltips(renderTab(id, {})).join('\n')).toContain(provenance);
  });
});

describe('the status badge is tooltip-only (interface cleanup pass)', () => {
  it.each([
    ['chart-1m', { oneMinuteBars: bars(400) }, 'PRE 330'],
    ['chart-10m', { tenMinuteBars: [] }, 'NO DATA'],
    ['chart-daily', {}, 'SESSION AGG'],
  ])('%s keeps %s out of the visible row', (id, value, badge) => {
    const markup = renderTab(id as string, value as Partial<TradingWorkspaceView>);
    expect(visibleText(markup)).not.toContain(badge as string);
    // ...and keeps it reachable in the tab tooltip.
    expect(tooltips(markup).join('\n')).toContain(badge as string);
  });
});

describe('feed health is a quiet dot, loud only when it matters', () => {
  const supply = (partial: Partial<CapabilitySupply> = {}): CapabilitySupply[] => [
    {
      capability: 'streamingBars',
      supplier: 'Moomoo/OpenD',
      connected: true,
      quality: 'REALTIME',
      stale: false,
      lastDataAtMs: Date.now(),
      ...partial,
    },
  ];

  it('prints NO word for a healthy feed — a bare dot only', () => {
    const markup = renderTab('chart-1m', { supply: supply() });
    expect(markup).toContain('supply-health-ok');
    expect(visibleText(markup)).not.toContain('LIVE');
    // The detail is still one hover away.
    expect(tooltips(markup).join('\n')).toContain('Real-time');
  });

  it('prints NO word for connected-but-not-yet-delivered either', () => {
    const markup = renderTab('chart-1m', { supply: supply({ lastDataAtMs: undefined }) });
    expect(visibleText(markup)).not.toContain('CONNECTED');
    expect(tooltips(markup).join('\n')).toContain('awaiting the first genuine data delivery');
  });

  it('reports STALE when fetch failed but historical data exists (bars present)', () => {
    // When hasBars=true (the default view has bars), error is downgraded to STALE
    // because the historical data is still usable
    expect(visibleText(renderTab('chart-1m', { supply: supply({ errorMessage: 'rpc_timeout' }) }))).toContain(
      'STALE'
    );
  });

  it('reports UNAVAILABLE when a declared supplier cannot deliver', () => {
    const text = visibleText(
      renderTab('chart-1m', { supply: supply({ connected: false, quality: 'UNAVAILABLE' }) })
    );
    expect(text).toContain('UNAVAILABLE');
  });

  it('suppresses the indicator with no symbol — there is no feed to judge', () => {
    const markup = renderTab('chart-1m', { supply: supply() }, '');
    expect(markup).not.toContain('supply-health');
    expect(visibleText(markup)).not.toContain('LIVE');
  });
});

describe('chartPanelSpecs is the single identity table', () => {
  it('covers exactly the three permanent charts', () => {
    expect([...Object.keys(CHART_PANEL_SPECS)].sort()).toEqual(['chart-10m', 'chart-1m', 'chart-daily']);
  });

  it('resolves a spec by id and rejects a non-chart panel', () => {
    expect(chartPanelSpec('chart-10m')?.timeframe).toBe('10 MIN');
    expect(chartPanelSpec('tape')).toBeNull();
    expect(chartPanelSpec('watchlist')).toBeNull();
  });

  it('maps each timeframe to its OWN real bar array', () => {
    const v = view({
      dailyBars: bars(1),
      tenMinuteBars: bars(2),
      oneMinuteBars: bars(3),
    });
    expect(CHART_PANEL_SPECS['chart-daily'].barsOf(v)).toHaveLength(1);
    expect(CHART_PANEL_SPECS['chart-10m'].barsOf(v)).toHaveLength(2);
    expect(CHART_PANEL_SPECS['chart-1m'].barsOf(v)).toHaveLength(3);
  });

  it('keeps the CandleChart identity label distinct from the user-visible timeframe', () => {
    // `CandleChart` keys daily formatting and 1m render instrumentation off this label,
    // so it must keep its historical wording while the user sees the short form.
    expect(CHART_PANEL_SPECS['chart-1m'].chartLabel).toBe('1 MINUTE');
    expect(CHART_PANEL_SPECS['chart-1m'].timeframe).toBe('1 MIN');
  });
});