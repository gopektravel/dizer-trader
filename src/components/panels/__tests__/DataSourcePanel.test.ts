/**
 * M7 / Checkpoint E — Data Sources control semantics.
 *
 * Two layers are covered:
 *
 *  1. BARS candidate semantics. `declaresBars` must accept providers that declare
 *     EITHER live 1m streaming OR historical 1m bars (Webull declares only
 *     historical). The BARS dropdown orders its options display-only (Moomoo/OpenD,
 *     Webull, Alpaca) without touching the AUTO tie-break registration order.
 *  2. HONEST PROVIDER STATUS AND FRESHNESS as actually rendered. A capability cell is
 *     LIVE only from real, recent data; every other state is labelled truthfully, the
 *     freshness age sits next to the state, and a connected-but-silent provider is
 *     never green.
 */

import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DataSourcesSnapshot,
  MarketDataCapability,
  ProviderCapabilityHealth,
  ProviderCapabilityState,
  ProviderHealth,
} from '../../../types/marketData';
import { DataSourcePanel, ProviderCapabilityCells, barsProviderOptions, declaresBars } from '../DataSourcePanel';

type CapOverrides = Partial<Record<MarketDataCapability, Partial<ProviderCapabilityHealth>>>;

function cap(
  capability: MarketDataCapability,
  overrides: Partial<ProviderCapabilityHealth> = {}
): ProviderCapabilityHealth {
  return {
    capability,
    state: 'NOT VERIFIED',
    declared: true,
    supplying: false,
    lastDataAgeMs: null,
    ...overrides,
  };
}

/** Provider with the full capability set; `overrides` tune individual cells. */
function provider(
  name: string,
  overrides: CapOverrides = {},
  connection: ProviderHealth['connection'] = 'CONNECTED'
): ProviderHealth {
  const pick = (capability: MarketDataCapability) => cap(capability, overrides[capability] ?? {});
  return {
    provider: name,
    connection,
    dataQuality: 'REALTIME',
    capabilities: [
      pick('quotes'),
      pick('trades'),
      pick('depth'),
      pick('streamingBars'),
      pick('historicalBars'),
    ],
  };
}

/** Minimal provider used by the pure BARS-candidate assertions. */
function health(
  name: string,
  bars: { historical?: boolean; streaming?: boolean }
): ProviderHealth {
  const state = (declared: boolean): ProviderCapabilityState => (declared ? 'NOT VERIFIED' : 'UNAVAILABLE');
  return {
    provider: name,
    connection: 'CONNECTED',
    dataQuality: 'REALTIME',
    capabilities: [
      { capability: 'quotes', state: state(true), declared: true, supplying: false, lastDataAgeMs: null },
      { capability: 'trades', state: state(true), declared: true, supplying: false, lastDataAgeMs: null },
      { capability: 'depth', state: state(true), declared: true, supplying: false, lastDataAgeMs: null },
      {
        capability: 'streamingBars',
        state: state(bars.streaming ?? false),
        declared: bars.streaming ?? false,
        supplying: false,
        lastDataAgeMs: null,
      },
      {
        capability: 'historicalBars',
        state: state(bars.historical ?? false),
        declared: bars.historical ?? false,
        supplying: false,
        lastDataAgeMs: null,
      },
    ],
  };
}

function render(
  snapshot: Partial<DataSourcesSnapshot>,
  controls: { recoveringProviders?: string[]; recoveringAll?: boolean } = {}
): string {
  const data = {
    providers: [provider('Moomoo/OpenD')],
    overrides: {},
    recovering: [],
    recoveringAll: false,
    networkOffline: false,
    ...snapshot,
  } as DataSourcesSnapshot;
  return renderToStaticMarkup(
    React.createElement(DataSourcePanel, {
      data,
      setCapOverride: () => {},
      setBarsOverride: () => {},
      recoverAll: async () => {},
      recoverProvider: async () => {},
      recoveringProviders: controls.recoveringProviders ?? [],
      recoveringAll: controls.recoveringAll ?? false,
    })
  );
}

/** The four capability cells of one provider, rendered on their own. */
function renderCells(p: ProviderHealth): string {
  return renderToStaticMarkup(React.createElement(ProviderCapabilityCells, { provider: p }));
}

/** Rendered text of the n-th `ds-cap` cell (L1 · T&S · L2 · BARS). */
function cellText(html: string, index: number): string {
  const cells = [...html.matchAll(/<span class="ds-cap"[^>]*>([\s\S]*?)<\/span>\s*(?=<span|$)/g)];
  return (cells[index]?.[1] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Rendered tooltip of the n-th `ds-cap` cell. */
function cellTitle(html: string, index: number): string {
  const titles = [...html.matchAll(/<span class="ds-cap"[^>]*title="([^"]*)"/g)];
  return titles[index]?.[1] ?? '';
}

describe('DataSourcePanel is a compact overlay by default', () => {
  it('does NOT permanently show the capability matrix', () => {
    const html = render({ providers: [provider('Moomoo/OpenD')] });
    // Normal trading view: providers + routes only. The matrix lives under ADVANCED.
    expect(html).not.toContain('ds-cap');
    expect(html).not.toContain('NOT VERIFIED');
    expect(html).toContain('ds-advanced-toggle');
    expect(html).toContain('ADVANCED');
  });

  it('lists every provider with its real connection state and a RETRY control', () => {
    const html = render({ providers: [provider('Moomoo/OpenD'), provider('Alpaca')] });
    for (const name of ['Moomoo/OpenD', 'Alpaca']) expect(html).toContain(name);
    expect([...html.matchAll(/class="ds-provider-row"/g)]).toHaveLength(2);
    expect(html).toContain('ds-conn-dot');
  });

  it('keeps the routing controls available without expanding anything', () => {
    const html = render({ providers: [provider('Moomoo/OpenD')] });
    // Four route selects, always visible (routing is the point of this surface).
    expect([...html.matchAll(/class="ds-route"/g)]).toHaveLength(4);
    for (const label of ['L1', 'T&amp;S', 'L2', 'BARS']) expect(html).toContain(`<span>${label}</span>`);
  });
});

describe('DataSourcePanel declaresBars', () => {
  it('accepts history-only providers (Webull) and stream-only providers as Bars candidates', () => {
    expect(declaresBars(health('Webull', { historical: true }))).toBe(true);
    expect(declaresBars(health('Stream-only', { streaming: true }))).toBe(true);
    expect(declaresBars(health('Both', { historical: true, streaming: true }))).toBe(true);
    expect(declaresBars(health('Neither', {}))).toBe(false);
  });
});

describe('DataSourcePanel BARS option ordering (display-only)', () => {
  it('lists candidates Moomoo/OpenD → Webull → Alpaca regardless of registration order', () => {
    const providers = [
      health('Alpaca', { historical: true, streaming: true }),
      health('Webull', { historical: true }),
      health('Moomoo/OpenD', { historical: true, streaming: true }),
    ];
    expect(barsProviderOptions(providers)).toEqual(['Moomoo/OpenD', 'Webull', 'Alpaca']);
  });

  it('keeps unknown providers after the known preference order, stable', () => {
    const providers = [
      health('Alpaca', { historical: true, streaming: true }),
      health('MysteryFeed', { historical: true }),
      health('Webull', { historical: true }),
    ];
    expect(barsProviderOptions(providers)).toEqual(['Webull', 'Alpaca', 'MysteryFeed']);
  });
});

describe('DataSourcePanel honest capability state', () => {
  it('never renders LIVE for a CONNECTED provider that has delivered nothing', () => {
    // Connection alone is not evidence: every cell stays NOT VERIFIED, and no age is
    // invented for data that never arrived.
    const html = renderCells(provider('Moomoo/OpenD'));
    expect(cellText(html, 0)).toBe('NOT VERIFIED');
    expect(html).not.toContain('LIVE');
    expect(cellTitle(html, 0)).toContain('NOT VERIFIED (declared)');
  });

  it('renders LIVE with the real freshness age once data actually flowed', () => {
    const html = renderCells(
      provider('Moomoo/OpenD', { quotes: { state: 'LIVE', supplying: true, lastDataAgeMs: 3200, lastSupplierSeen: 'Moomoo/OpenD' } })
    );
    expect(cellText(html, 0)).toBe('LIVE 3s');
    expect(cellTitle(html, 0)).toContain('supplying (Moomoo/OpenD)');
    expect(cellTitle(html, 0)).toContain('last data 3s ago');
  });

  it('labels a connected-but-stale feed STALE and still shows how old it is', () => {
    const html = renderCells(
      provider('Moomoo/OpenD', { quotes: { state: 'STALE', supplying: true, lastDataAgeMs: 65_000 } })
    );
    expect(cellText(html, 0)).toBe('STALE 1m');
    expect(cellTitle(html, 0)).toContain('STALE (declared)');
  });

  it('labels a failed capability ERROR, distinct from NO DATA', () => {
    const html = renderCells(
      provider('Moomoo/OpenD', { depth: { state: 'ERROR', supplying: false, lastDataAgeMs: null } })
    );
    expect(cellText(html, 2)).toBe('ERROR');
  });

  it('reports an UNDECLARED capability as UNAVAILABLE and never shows an age for it', () => {
    const html = renderCells(
      provider('Webull', {
        depth: { state: 'UNAVAILABLE', declared: false, supplying: false, lastDataAgeMs: 4200 },
      })
    );
    expect(cellText(html, 2)).toBe('UNAVAILABLE');
    // An age for a capability the provider cannot deliver would be meaningless.
    expect(cellText(html, 2)).not.toMatch(/\d/);
    expect(cellTitle(html, 2)).toContain('not declared');
  });

  it('scales the freshness age from ms to s to m so a stale feed cannot read as fresh', () => {
    const at = (ms: number) =>
      cellText(
        renderCells(provider('Moomoo/OpenD', { quotes: { state: 'STALE', supplying: true, lastDataAgeMs: ms } })),
        0
      );
    expect(at(120)).toBe('STALE 120ms');
    expect(at(4_500)).toBe('STALE 5s');
    expect(at(300_000)).toBe('STALE 5m');
  });
});

describe('DataSourcePanel BARS cell combines streaming + history honestly', () => {
  it('shows the streaming state first and the historical state beside it', () => {
    const html = renderCells(
      provider('Moomoo/OpenD', {
        streamingBars: { state: 'LIVE', supplying: true, lastDataAgeMs: 1000 },
        historicalBars: { state: 'STALE', supplying: true, lastDataAgeMs: 120_000 },
      })
    );
    expect(cellText(html, 3)).toBe('LIVE / STALE');
    expect(cellTitle(html, 3)).toContain('streamingBars: LIVE');
    expect(cellTitle(html, 3)).toContain('historicalBars: STALE (2m)');
  });

  it('falls back to the REST backfill when the provider does not stream bars at all', () => {
    const html = renderCells(
      provider('Webull', {
        streamingBars: { state: 'UNAVAILABLE', declared: false },
        historicalBars: { state: 'LIVE', supplying: true, lastDataAgeMs: 8000 },
      })
    );
    // The backfill's state leads, and the missing live stream is still disclosed
    // beside it rather than being silently hidden.
    expect(cellText(html, 3)).toBe('LIVE / UNAVAILABLE');
    expect(cellTitle(html, 3)).toContain('streamingBars: UNAVAILABLE (not declared)');
    expect(cellTitle(html, 3)).toContain('historicalBars: LIVE (8s)');
  });

  it('shows a single state when streaming and history agree', () => {
    const html = renderCells(
      provider('Alpaca', {
        streamingBars: { state: 'NOT VERIFIED' },
        historicalBars: { state: 'NOT VERIFIED' },
      })
    );
    expect(cellText(html, 3)).toBe('NOT VERIFIED');
  });
});

describe('DataSourcePanel provider row honesty', () => {
  it('shows the real connection state and an error message as a tooltip', () => {
    const failing = provider('Moomoo/OpenD', {}, 'ERROR');
    failing.errorMessage = 'OpenD gateway not reachable';
    const html = render({ providers: [failing] });
    expect(html).toContain('ds-conn');
    expect(html).toContain('ERROR');
    expect(html).toContain('title="OpenD gateway not reachable"');
    // An error is abnormal, so it surfaces without expanding ADVANCED.
    expect(html).toContain('ds-provider-error');
  });

  it('disables a per-provider RETRY exactly for the providers currently recovering', () => {
    const html = render(
      { providers: [provider('Moomoo/OpenD'), provider('Alpaca')] },
      { recoveringProviders: ['Moomoo/OpenD'] }
    );
    const retries = [...html.matchAll(/<button class="ds-retry"([^>]*)>/g)];
    expect(retries).toHaveLength(2);
    expect(retries[0][1]).toContain('disabled');
    expect(retries[1][1]).not.toContain('disabled');
    // The recovering provider shows progress instead of a clickable RETRY.
    expect(html).toMatch(/<button class="ds-retry"[^>]*disabled[^>]*>…<\/button>/);
  });

  it('surfaces the Moomoo OpenD lifecycle chip when the backend reports one', () => {
    const withStatus = provider('Moomoo/OpenD');
    (withStatus as { statusLabel?: string }).statusLabel = 'WAITING FOR LOGIN';
    const html = render({ providers: [withStatus] });
    expect(html).toContain('ds-opd-chip');
    expect(html).toContain('WAITING FOR LOGIN');
  });

  it('omits the lifecycle chip entirely for a healthy provider', () => {
    const html = render({ providers: [provider('Moomoo/OpenD')] });
    expect(html).not.toContain('ds-opd-chip');
  });
});
