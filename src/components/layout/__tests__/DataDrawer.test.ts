/**
 * Checkpoint E — DATA drawer opening/closing contract.
 *
 * The drawer is pure presentation over the EXISTING `DataSourcePanel`: it adds no
 * routing state, no provider logic and no capability behaviour. What it MUST own is
 * the open/closed contract, so these tests pin the three rules that keep it honest:
 *
 *  - CLOSED is the default. The bar is the only chrome consuming vertical space, and
 *    a dismissed drawer must leave NOTHING behind (no placeholder, no scrim).
 *  - OPEN renders the real control surface with the real snapshot — never a
 *    placeholder, a spinner or a fabricated provider matrix.
 *  - NO SNAPSHOT => NO DRAWER. Until the manager has produced a provider-health
 *    snapshot there is nothing honest to show, so the drawer stays hidden instead of
 *    rendering an empty matrix that reads like "no providers exist".
 *
 * The Escape/CLOSE wiring is a plain `useEffect` + `onClick` affordance exercised in
 * the live browser smoke pass; `renderToStaticMarkup` covers the render gates.
 */

/// <reference types="node" />
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Vitest replaces `.css` imports with an empty module (even with `?raw`), so the
// stylesheet is read from disk for the overlay contract assertion below.
const TERMINAL_CSS = readFileSync(join(process.cwd(), 'src/styles/terminal.css'), 'utf8');
import type { DataSourceControls } from '../../../hooks/useDataSourceStatus';
import type { DataSourcesSnapshot, MarketDataCapability, ProviderHealth } from '../../../types/marketData';
import { DataDrawer } from '../DataDrawer';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function health(provider: string, declared: Partial<Record<MarketDataCapability, boolean>> = {}): ProviderHealth {
  const cap = (capability: MarketDataCapability) => ({
    capability,
    state: (declared[capability] === false ? 'UNAVAILABLE' : 'NOT VERIFIED') as ProviderHealth['capabilities'][number]['state'],
    declared: declared[capability] !== false,
    supplying: false,
    lastDataAgeMs: null,
  });
  return {
    provider,
    connection: 'OFFLINE',
    dataQuality: 'UNAVAILABLE',
    capabilities: [
      cap('quotes'),
      cap('trades'),
      cap('depth'),
      cap('streamingBars'),
      cap('historicalBars'),
    ],
  };
}

function snapshot(overrides: Partial<DataSourcesSnapshot> = {}): DataSourcesSnapshot {
  return {
    providers: [health('Moomoo/OpenD'), health('Alpaca'), health('Webull')],
    overrides: {},
    recovering: [],
    recoveringAll: false,
    networkOffline: false,
    ...overrides,
  } as DataSourcesSnapshot;
}

function controls(overrides: Partial<DataSourceControls> = {}): DataSourceControls {
  return {
    data: snapshot(),
    setCapOverride: () => {},
    setBarsOverride: () => {},
    recoverAll: async () => {},
    recoverProvider: async () => {},
    recoveringProviders: [],
    recoveringAll: false,
    ...overrides,
  };
}

const render = (props: Partial<React.ComponentProps<typeof DataDrawer>> = {}) =>
  renderToStaticMarkup(React.createElement(DataDrawer, { open: false, onClose: () => {}, ...controls(), ...props }));

/**
 * React's server renderer marks the chosen `<option>` with `selected` rather than
 * putting `value` on the `<select>`, so the real selected route is read from there.
 */
function selectedRoute(html: string, label: string): string | null {
  const labelEsc = label.replace(/&/g, '&amp;');
  const block = new RegExp(`<span>${labelEsc}</span>[\\s\\S]*?</select>`).exec(html);
  if (!block) return null;
  return /<option value="([^"]*)" selected=""/.exec(block[0])?.[1] ?? null;
}

// ---------------------------------------------------------------------------

describe('DataDrawer open/closed rendering', () => {
  it('renders nothing at all while closed — no placeholder, no scrim, no panel', () => {
    const html = render({ open: false });
    expect(html).toBe('');
    expect(html).not.toContain('data-drawer');
  });

  it('is an OVERLAY, so opening it cannot resize or push the charts', () => {
    // This is a CSS contract, and it is the whole point of the cleanup: the old drawer was
    // `flex: none` inside the terminal column, so opening it shrank the dock. Reading the
    // stylesheet is the only way to pin that without a browser layout engine.
    const css = TERMINAL_CSS;
    const container = /\.terminal-container\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? '';
    const drawer = /\.data-drawer\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? '';
    expect(container).toContain('position: relative');
    expect(drawer).toContain('position: absolute');
    expect(drawer).not.toContain('flex: none');
    // Anchored under the ticker bar, and never covering the footer.
    expect(drawer).toMatch(/top:\s*30px/);
    expect(drawer).toContain('calc(100vh - 30px - 18px)');
  });

  it('renders the real control surface while open', () => {
    const html = render({ open: true });
    expect(html).toContain('class="data-drawer"');
    expect(html).toContain('DATA · PROVIDERS &amp; ROUTES');
    expect(html).toContain('data-source-bar');
    // The overlay body is sectioned, and the redundant inner title is gone (the drawer
    // head already says DATA).
    expect(html).toContain('PROVIDERS');
    expect(html).toContain('ROUTES');
    expect(html).not.toContain('DATA SOURCES');
  });

  it('exposes a labelled dialog with a labelled close control', () => {
    const html = render({ open: true });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Data sources and provider health"');
    expect(html).toContain('aria-label="Close data drawer"');
    expect(html).toContain('title="Close (Esc)"');
  });

  it('stays hidden while the provider-health snapshot is still null, even when open', () => {
    // A drawer with no real snapshot would render an empty provider matrix, which
    // reads as "these providers do not exist" — a fabrication, not a loading state.
    expect(render({ open: true, data: null })).toBe('');
    expect(render({ open: false, data: null })).toBe('');
  });
});

describe('DataDrawer is pure presentation over DataSourcePanel', () => {
  it('lists every provider from the snapshot, verbatim, with no invented rows', () => {
    const html = render({ open: true, data: snapshot() });
    for (const name of ['Moomoo/OpenD', 'Alpaca', 'Webull']) expect(html).toContain(name);
    expect([...html.matchAll(/class="ds-provider-row"/g)]).toHaveLength(3);
  });

  it('surfaces the offline network badge only when the snapshot says offline', () => {
    expect(render({ open: true })).not.toContain('NETWORK OFFLINE');
    expect(render({ open: true, data: snapshot({ networkOffline: true }) })).toContain('NETWORK OFFLINE');
  });

  it('shows the manager\'s real override, not a local copy of it', () => {
    // The drawer holds NO routing state of its own: whatever the manager reports is
    // what the selects show, so a pin made anywhere else is visible immediately.
    const html = render({ open: true, data: snapshot({ overrides: { quotes: 'Moomoo/OpenD' } }) });
    expect(selectedRoute(html, 'L1')).toBe('Moomoo/OpenD');
    expect(selectedRoute(html, 'T&S')).toBe('AUTO');
  });

  it('returns every capability to AUTO when the manager reports no pins', () => {
    const html = render({ open: true });
    for (const label of ['L1', 'T&S', 'L2', 'BARS']) expect(selectedRoute(html, label)).toBe('AUTO');
    expect([...html.matchAll(/<option value="AUTO"/g)]).toHaveLength(4);
  });

  it('names the AUTO winner only when the manager actually resolved one', () => {
    const resolved = render({ open: true, data: snapshot({ effective: { quotes: 'Webull' } }) });
    expect(resolved).toContain('AUTO → Webull');
    // A capability with no resolved supplier stays a plain AUTO — no invented target.
    const unresolved = render({ open: true, data: snapshot({ effective: { quotes: null } }) });
    expect(unresolved).not.toContain('AUTO →');
  });

  it('offers only providers that DECLARE the capability (L2 never lists a non-book feed)', () => {
    const html = render({
      open: true,
      data: snapshot({
        providers: [
          health('Moomoo/OpenD'),
          health('Alpaca', { depth: false, streamingBars: false }),
          health('Webull', { depth: false, streamingBars: false }),
        ],
      }),
    });
    const l2 = new RegExp(`<span>L2</span>[\\s\\S]*?</select>`).exec(html)?.[0] ?? '';
    expect(l2).toContain('Moomoo/OpenD');
    expect(l2).not.toContain('>Alpaca<');
    expect(l2).not.toContain('>Webull<');
  });

  it('disables both recovery actions while a recovery is already in flight', () => {
    const idle = render({ open: true });
    expect(idle).toContain('RECONNECT ALL DATA');
    expect(idle).not.toMatch(/class="ds-reconnect-all"[^>]*disabled/);

    const busy = render({ open: true, recoveringAll: true, recoveringProviders: ['Moomoo/OpenD'] });
    expect(busy).toContain('RECONNECTING');
    expect(busy).toMatch(/class="ds-reconnect-all"[^>]*disabled/);
  });
});
