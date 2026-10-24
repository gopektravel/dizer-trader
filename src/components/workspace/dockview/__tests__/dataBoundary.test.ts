/**
 * Checkpoint E — the DATA BOUNDARY between Dockview and market data.
 *
 * The workspace is a dock: panels are dragged, re-docked, resized, floated, closed
 * and restored. Market data must be structurally unable to observe any of that. The
 * invariant is documented in `DizerWorkspace` / `panels.tsx`, so this file enforces it
 * as an executable rule instead of a comment:
 *
 *  - NO module under `components/workspace/dockview/` may import the subscription
 *    manager, the provider registry, the routing controller, or any provider.
 *  - NO module under `components/workspace/dockview/` may call a subscription
 *    lifecycle method (`watchSymbol`, `unwatchSymbol`, `synchronizeWatchedSymbols`,
 *    `activateSelection`, `selectSymbol`, `setCapabilityOverride`, `setBarsOverride`,
 *    `reconnectAll`, `recoverProvider`).
 *  - `Terminal` remains the single owner: it is the only module allowed to call the
 *    subscription entry points, and it must own exactly one manager instance.
 *
 * The modules are read through Vite's raw glob so the guard needs no node types and
 * no filesystem access, and so it keeps holding even if a future edit reaches for the
 * manager from a dock lifecycle handler.
 */

import { describe, expect, it } from 'vitest';

/**
 * Raw source of the modules under guard, keyed by glob path relative to this file:
 * `../*` is the `dockview/` directory, `../../*` the workspace shell, and
 * `../../../Terminal.tsx` the single module that owns the manager.
 */
const DOCK_RAW = import.meta.glob('../*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const SHELL_RAW = import.meta.glob('../../*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const TERMINAL_RAW = import.meta.glob('../../../Terminal.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Dock modules — every surface the user can drag, float, close or restore. */
const DOCK_SOURCES: Record<string, string> = DOCK_RAW;

/** Workspace shell — the components that sit above the dock, plus `Terminal`. */
const SHELL_SOURCES: Record<string, string> = { ...SHELL_RAW, ...TERMINAL_RAW };

/** Look a module up by its path tail, so the guard is not tied to glob key shape. */
const source = (sources: Record<string, string>, suffix: string): string => {
  const match = Object.entries(sources).find(([path]) => path.endsWith(suffix));
  if (!match) throw new Error(`data boundary guard: no module matching "${suffix}" was globbed`);
  return match[1];
};

/** Strip comments so a documented "never call X" cannot satisfy — or trip — the rule. */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Method names that would create, move or tear down a subscription. */
const SUBSCRIPTION_CALLS = [
  'watchSymbol',
  'unwatchSymbol',
  'synchronizeWatchedSymbols',
  'activateSelection',
  'selectSymbol',
  'setCapabilityOverride',
  'setBarsOverride',
  'reconnectAll',
  'recoverProvider',
] as const;

const MARKET_DATA_MODULES = [
  'MarketDataSubscriptionManager',
  'MarketDataProviderRegistry',
  'CapabilityRoutingController',
  'MoomooMarketDataProvider',
  'AlpacaMarketDataProvider',
  'WebullMarketDataProvider',
  'AutoDataRouter',
] as const;

const TERMINAL = 'Terminal.tsx';
const DIZER_WORKSPACE = 'DizerWorkspace.tsx';
const DOCK_PANELS = 'panels.tsx';
const DOCK_LAYOUT = 'defaultLayout.ts';

describe('dockview modules cannot reach market data', () => {
  it('finds the dock modules this guard covers (it must not silently pass on zero files)', () => {
    expect(Object.keys(DOCK_SOURCES).length).toBeGreaterThanOrEqual(5);
    for (const required of [DOCK_PANELS, DOCK_LAYOUT]) expect(source(DOCK_SOURCES, required)).toBeTruthy();
  });

  it('imports no manager, registry, router or provider', () => {
    const offenders: string[] = [];
    for (const [path, raw] of Object.entries(DOCK_SOURCES)) {
      const body = code(raw);
      for (const symbol of MARKET_DATA_MODULES) {
        if (body.includes(symbol)) offenders.push(`${path} references ${symbol}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('calls no subscription lifecycle method', () => {
    const offenders: string[] = [];
    for (const [path, raw] of Object.entries(DOCK_SOURCES)) {
      const body = code(raw);
      for (const method of SUBSCRIPTION_CALLS) {
        if (new RegExp(`\\.${method}\\s*\\(`).test(body)) offenders.push(`${path} calls ${method}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('reaches market data only through the pre-computed view the workspace supplies', () => {
    // The panels never import the view type or the manager themselves: they read the
    // single READ-ONLY context value the workspace publishes.
    const panels = code(source(DOCK_SOURCES, DOCK_PANELS));
    expect(panels).toContain('useDizerPanels');
    expect(panels).toContain('WorkspacePanelContext');
    expect(panels).not.toContain('TradingWorkspaceView');
  });

  it('builds the default layout from a DockviewApi alone', () => {
    const layout = code(source(DOCK_SOURCES, DOCK_LAYOUT));
    expect(layout).toContain('export function applyDefaultLayout(api: DockviewApi)');
    for (const symbol of MARKET_DATA_MODULES) expect(layout).not.toContain(symbol);
  });
});

describe('the workspace shell is not a subscription owner', () => {
  const dizer = () => code(source(SHELL_SOURCES, DIZER_WORKSPACE));

  it('calls no subscription lifecycle method', () => {
    const offenders = SUBSCRIPTION_CALLS.filter((m) => new RegExp(`\\.${m}\\s*\\(`).test(dizer()));
    expect(offenders).toEqual([]);
  });

  it('holds no reference to the manager, registry, router or any provider', () => {
    const offenders = MARKET_DATA_MODULES.filter((symbol) => dizer().includes(symbol));
    expect(offenders).toEqual([]);
  });

  it('reads the non-React key-level store directly (its only data-side subscription)', () => {
    expect(dizer()).toContain('useSyncExternalStore');
    expect(dizer()).toContain('keyLevels.subscribe');
  });

  it('disposes every Dockview listener on unmount so a remount cannot double-subscribe', () => {
    expect(dizer()).toMatch(/useEffect\(\s*\(\)\s*=>\s*\(\)\s*=>/);
    expect(dizer()).toContain('d.dispose()');
  });

  it('lists no workspace module that talks to market data outside Terminal', () => {
    const offenders = Object.entries(SHELL_SOURCES)
      .filter(([path]) => !path.endsWith(TERMINAL))
      .flatMap(([path, raw]) => {
        const body = code(raw);
        return MARKET_DATA_MODULES.filter((symbol) => body.includes(symbol)).map((symbol) => `${path} -> ${symbol}`);
      });
    expect(offenders).toEqual([]);
  });
});

describe('Terminal is the single, display-only subscription owner', () => {
  const terminal = () => code(source(SHELL_SOURCES, TERMINAL));

  it('holds exactly one manager, one registry and one routing controller for the app lifetime', () => {
    // All three are built once behind a ref guard, so a StrictMode remount or a
    // re-render cannot create a second set of subscriptions.
    for (const symbol of ['MarketDataProviderRegistry', 'CapabilityRoutingController', 'MarketDataSubscriptionManager']) {
      const constructions = terminal().match(new RegExp(`new ${symbol}\\s*\\(`, 'g')) ?? [];
      expect(`${symbol}: ${constructions.length}`).toBe(`${symbol}: 1`);
    }
    expect(terminal()).toContain('managerRef');
    expect(terminal()).toContain('connectedRef');
  });

  it('drives the watched set from tracked tickers and independently armed key-level symbols', () => {
    expect(terminal()).toContain('universe.getMonitoredSymbols()');
    expect(terminal()).toContain('keyLevels.getMonitoringSymbols()');
    expect(terminal()).toContain('keyLevels.subscribe(syncWatched)');
  });

  it('treats ticker selection as a pure display activation', () => {
    // `handleSelectSymbol` must be exactly `workspace.setSymbol(symbol)`. A second
    // statement would mean selecting a ticker also mutates monitoring.
    const handler = /const handleSelectSymbol = useCallback\([\s\S]*?\n  \);/.exec(terminal())?.[0] ?? '';
    expect(handler).not.toBe('');
    const calls = [...handler.matchAll(/(\w+)\.(\w+)\(/g)].map((m) => `${m[1]}.${m[2]}`);
    expect(calls).toEqual(['workspace.setSymbol']);
  });

  it('never lets the ticker bar or the DATA drawer own routing state', () => {
    // The DATA control is a boolean toggle plus the manager-backed snapshot; the
    // drawer adds only presentation. Neither may open itself.
    expect(terminal()).toMatch(/const \[dataDrawerOpen, setDataDrawerOpen\] = useState<boolean>\(false\)/);
    expect(terminal()).toContain('onToggleData={() => setDataDrawerOpen((open) => !open)}');
    expect(terminal()).not.toContain('setDataDrawerOpen(true)');
  });

  it('feeds the drawer the manager-backed controls, not a local override map', () => {
    expect(terminal()).toContain('<DataDrawer');
    expect(terminal()).toContain('{...dataSources}');
  });
});
