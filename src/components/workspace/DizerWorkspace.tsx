/**
 * Paper Party — Dizer Workspace shell (Checkpoint A; UI-perfection pass)
 *
 * Replaces the fixed M6 grid with a Dockview-managed workspace foundation:
 *
 *   ┌──────────────────────────────────────────────────────────────────────────┐
 *   │ DIZER TICKER BAR            (terminal chrome, owned by `Terminal`)       │
 *   ├──────────────────────────────────────────────────────────────────────────┤
 *   │ CHART TOOLS · session · RESET LAYOUT · restore chips                     │
 *   ├───────────────────────────────────┬──────────────────────────────────────┤
 *   │ Dockview: charts row (1:1.3:1.7) │                                       │
 *   │ L2 | T&S            | WATCHLIST   │                                       │
 *   └───────────────────────────────────┴──────────────────────────────────────┘
 *
 * PERMANENT PANELS: the six trading panels (DAILY / 10 MIN / 1 MIN + LEVEL 2 / T&S /
 * RADAR) can be maximized, floated, resized and re-arranged but never closed. The tab
 * renderers draw no close button, the tab context menu exposes no close entry, and
 * `handleReady` re-adds any permanent panel removed by another route (middle-click,
 * Close All). RESET LAYOUT remains the recovery path.
 *
 * LAYOUT PERSISTENCE: the arrangement is saved to localStorage on every layout
 * change and restored on boot. A saved layout is validated as untrusted input (see
 * `layoutPersistence.ts`); anything that fails validation falls back to the default.
 * "RESET LAYOUT" clears the saved arrangement and rebuilds the canonical workspace.
 *
 * DATA BOUNDARY (hard rule):
 *  - `Terminal` owns the manager. This component passes the already-normalized
 *    `view`, the stores, the pre-computed indicator snapshot, and bound callbacks
 *    DOWN into the dock; Dockview panels are rendering consumers only.
 *  - The only subscription here (`useSyncExternalStore` for key-levels) reads a
 *    NON-React store. It never calls `activateSelection` or
 *    `synchronizeWatchedSymbols`, and neither do any dock lifecycle handlers
 *    (`onReady`, `onDidRemovePanel`, `onDidLayoutChange`).
 *  - Dragging, docking, resizing, floating, hiding and maximizing panels is a
 *    pure geometric operation inside the Dockview container. Market data cannot
 *    observe it. Persisting the layout is storage-only.
 *
 * STRICTMODE: `dockview-react` mounts inside `useEffect([])`, so dev-only double
 * invocation creates two `DockviewApi` instances; the default layout builder is
 * idempotent per instance and `applyDefaultLayout` never duplicates a panel.
 *
 * POPOUT WINDOWS: intentionally unreachable — `'popout'` is excluded from every
 * tab context menu, `popoutUrl` is never set, and a saved layout's popout groups
 * are discarded on load.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type SerializedDockview,
  themeDark,
} from 'dockview-react';
import type { TradingWorkspaceView } from '../../hooks/useTradingWorkspaceData';
import type { TickerUniverseStore } from '../../universe/TickerUniverseStore';
import type { RadarDayStore } from '../../universe/radarDay';
import type { KeyLevelId, KeyLevelStore } from '../../universe/keyLevels';
import type { KeyLevelSetupId } from '../../universe/keyLevelSetupPermission';
import { createUnconfiguredChartLevel } from '../../universe/keyLevelChartWorkflow';
import type { IndicatorStore, IndicatorState } from '../../indicators/IndicatorStore';
import type { Level1Quote } from '../../types/marketData';
import { applyDefaultLayout, resetToDefaultLayout } from './dockview/defaultLayout';
import { DIZER_PANEL_COMPONENTS } from './dockview/panels';
import { ScenarioLabPanel } from '../panels/ScenarioLabPanel';
import { DIZER_TAB_COMPONENTS, CHART_TAB_KEY, CORE_TAB_KEY } from './dockview/tabs';
import { GroupHeaderActions } from './dockview/headerActions';
import { syncBareCoreGroups } from './dockview/bareCoreGroups';
import {
  DizerPanelsProvider,
  type DizerLevelActions,
  type IndicatorToggleKey,
} from './dockview/WorkspacePanelContext';
import {
  DIZER_PANEL_SPECS,
  isPermanentPanelId,
  type DizerPanelId,
} from './dockview/panelIds';
import {
  getTabContextMenuItems,
  permanentPanelInsertion,
} from './dockview/chartPermanence';
import { SystemFooter, sessionSnapshotFor } from './SystemFooter';
import { clearSavedLayout, loadSavedLayout, saveLayout } from './layoutPersistence';
import { PaperTradingStore } from '../../paper/store';
import { buildTradesCsv, countableTrades } from '../../paper/exportCsv';
import { clampRiskPercent } from '../../paper/settingsEdit';
import { SymbolEntryController } from './SymbolEntryController';
import { useFullscreenHotkeys, isEditableTarget } from '../../platform/fullscreen';
import { SettingsPanel } from './SettingsPanel';
import { chartNavAction } from '../charts/chartNavigation';
import { backfillKeyAction } from '../charts/backfillKeys';
import { getActiveChartTarget, resetChartTargetsForTest } from '../charts/activeChartRegistry';
import type { UseHistoricalBackfill } from '../../hooks/useHistoricalBackfill';
import {
  resolveVolumeIndicatorPreferences,
  saveVolumeIndicatorPreferences,
  type VolumeIndicatorPreferences,
} from '../panels/volumeIndicatorPreferences';
import { useAppVersion } from '../../lib/appVersion';

interface DizerWorkspaceProps {
  view: TradingWorkspaceView;
  universe: TickerUniverseStore;
  /** Session-scoped RADAR membership (US trading date). */
  radar: RadarDayStore;
  keyLevels: KeyLevelStore;
  indicatorStore: IndicatorStore;
  /** Already-computed indicator snapshot for the displayed symbol (from Terminal). */
  indicators: IndicatorState;
  /** Latest real quote per RADAR symbol, assembled from the manager by `useRadarQuotes`. */
  radarQuotes: Readonly<Record<string, Level1Quote>>;
  /**
   * Manual historical backfill retry (Ctrl+B) — manager-backed state + trigger created in
   * `Terminal`, so the shortcut, the single-flight guard and the feedback line all share one
   * source of truth. Nothing here can start or re-route a subscription on mount.
   */
  backfill: UseHistoricalBackfill;
  onSelectSymbol: (symbol: string) => void;
}

/**
 * PHASE 4: download the recorded paper fills as a CSV file.
 *
 * The CSV TEXT is produced by the pure `buildTradesCsv`; this only performs the browser
 * download, so the export contract is unit-tested without a DOM. The object URL is revoked
 * immediately after the click — the browser has already captured it by then.
 */
function downloadPaperTradesCsv(store: PaperTradingStore): void {
  const csv = buildTradesCsv(store.getSnapshot().events);
  const stamp = new Date().toISOString().slice(0, 10);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `dizer-paper-trades-${stamp}.csv`;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export const DizerWorkspace: React.FC<DizerWorkspaceProps> = ({
  view,
  universe,
  radar,
  keyLevels,
  indicators,
  radarQuotes,
  backfill,
  onSelectSymbol,
}) => {
  // The REAL running version (Tauri getVersion, else the Vite build constant).
  // The Settings panel used to show a literal "0.1.8" here.
  const appVersion = useAppVersion();
  const [hlineActive, setHlineActive] = useState(false);
  const [paperOpen, setPaperOpen] = useState(false);
  const [labOpen, setLabOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** A one-second clock, but ONLY while Settings is open — it is the only consumer of `nowMs`. */
  const [settingsNowMs, setSettingsNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!settingsOpen) return;
    setSettingsNowMs(Date.now());
    const timer = window.setInterval(() => setSettingsNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [settingsOpen]);
  const [indicatorsEnabled, setIndicatorsEnabled] = useState<Record<IndicatorToggleKey, boolean>>({
    vwap: true,
    atr: true,
  });
  // ONE selected key level for the whole workspace, plus which chart owns its editor.
  const [selectedLevelId, setSelectedLevelId] = useState<KeyLevelId | null>(null);
  const [selectedLevelOwner, setSelectedLevelOwner] = useState<string | null>(null);
  // Intraday volume-indicator preferences (VMOM / RVOL / Better Volume), persisted.
  const [volumeIndicators, setVolumeIndicators] = useState<VolumeIndicatorPreferences>(
    resolveVolumeIndicatorPreferences
  );
  useEffect(() => {
    saveVolumeIndicatorPreferences(volumeIndicators);
  }, [volumeIndicators]);
  const toggleVolumeIndicator = useCallback((key: 'vmom' | 'rvol' | 'betterVolume') => {
    setVolumeIndicators((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const dockviewApiRef = useRef<DockviewApi | null>(null);
  const disposablesRef = useRef<{ dispose: () => void }[]>([]);
  const restoreTimersRef = useRef<number[]>([]);
  /** Set while a reset/restore is rebuilding the tree, so the churn is not saved. */
  const suppressSaveRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);

  // F11 toggles real window fullscreen; Escape leaves it when nothing else wants the key.
  // The returned toggle backs the toolbar button, so fullscreen is reachable WITHOUT a key
  // (the reliable path on Windows, where F11 can be intercepted by the WebView host).
  const { isFullscreen, toggleFullscreen, error: fullscreenError } = useFullscreenHotkeys();

  /**
   * Ctrl+B — MANUAL HISTORICAL BACKFILL RETRY (the one binding this workspace adds).
   *
   * It is decided BEFORE the chart-nav decision below, because the retry targets the ACTIVE
   * SYMBOL rather than the active chart: it has to work while a chart is still showing its
   * empty "WAITING FOR SYMBOL" state, where no chart target is registered at all. The rule
   * itself is the pure `backfillKeyAction`, which refuses consumed events, EDITABLE targets
   * (requirement: never hijack typing) and every Alt/Meta/Shift combo — so Ctrl+K (ticker)
   * and Alt+B (paper BUY/SHORT) keep their bindings untouched. The manager enforces the
   * single-flight rule a second time; `requestBackfillRef` only keeps the latest callback
   * reachable from this mount-once listener.
   */
  const requestBackfillRef = useRef(backfill.requestBackfill);
  requestBackfillRef.current = backfill.requestBackfill;

  /**
   * Beta 0.1.9 — CHART KEYBOARD NAVIGATION, routed to the ACTIVE chart.
   *
   * ONE listener for the whole workspace. Each chart registers itself in the shared registry and
   * marks itself active on its own pointer-down, so the destination never depends on DOM order or
   * a render. The key decision is a pure function that refuses consumed events, editable targets,
   * and every Alt/Meta combo (browser and OS navigation), so nothing here overrides an existing
   * hotkey: the ticker entry owns letters and Ctrl+K, fullscreen owns F11/Escape, paper trading
   * owns Alt+B/S, the backfill retry owns Ctrl+B, and the chart's own `+ / - / 0` price-zoom keys
   * stay chart-local.
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const editableTarget = isEditableTarget(e.target);
      if (
        backfillKeyAction({
          key: e.key,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          defaultPrevented: e.defaultPrevented,
          editableTarget,
        })
      ) {
        e.preventDefault();
        e.stopPropagation();
        requestBackfillRef.current();
        return;
      }
      const action = chartNavAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        defaultPrevented: e.defaultPrevented,
        editableTarget,
      });
      if (!action) return;
      const target = getActiveChartTarget();
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      switch (action) {
        case 'zoomIn':
          target.zoom('in');
          break;
        case 'zoomOut':
          target.zoom('out');
          break;
        case 'scrollBackward':
          target.scroll(-0.5);
          break;
        case 'scrollForward':
          target.scroll(0.5);
          break;
        case 'scrollBackwardFast':
          target.scrollFast(-1);
          break;
        case 'scrollForwardFast':
          target.scrollFast(1);
          break;
      }
    };
    // A fresh mount starts from a clean registry so navigation always begins from a real
    // interaction rather than a stale registration from a previous mount (e.g. a symbol change
    // that remounts the charts).
    resetChartTargetsForTest();
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Per-symbol levels straight from the non-React store (source of truth) — the
  // same subscription TradingWorkspace owned; it lives ABOVE the dock boundary.
  const levels = useSyncExternalStore(
    useCallback((onChange: () => void) => keyLevels.subscribe(onChange), [keyLevels]),
    useCallback(() => keyLevels.getKeyLevels(view.symbol), [keyLevels, view.symbol])
  );

  const toggleIndicator = (key: IndicatorToggleKey) => {
    setIndicatorsEnabled((current) => ({ ...current, [key]: !current[key] }));
  };

  // Paper trading snapshot for toolbar button indicator
  const paperStore = PaperTradingStore.get();
  const paperSnapshot = useSyncExternalStore(
    paperStore.subscribe,
    paperStore.getSnapshot,
    paperStore.getSnapshot
  );

  // TWO-STRIKE LOCKOUT + EOD-RECOVERY, read straight off that same engine snapshot.
  //
  // Both are facts about what the trader is ALLOWED to do right now, so they are shown on the
  // workspace itself rather than inside a panel that may not be open: a lockout you cannot see
  // looks like a broken hotkey, and an unclosed end-of-day position looks like a position that
  // is simply still live.
  const eodPendingSymbols = paperSnapshot.eodRecoveryPending;
  // (Two-Strike lockout display removed: the add-count rule is tracked per position, shown below.)

  const levelActions: DizerLevelActions = useMemo(
    () => ({
      create: (price: number) => createUnconfiguredChartLevel(keyLevels, view.symbol, price),
      updatePrice: (levelId: KeyLevelId, price: number) =>
        keyLevels.updateKeyLevel(view.symbol, levelId, { price }),
      setEnabled: (levelId: KeyLevelId, enabled: boolean) =>
        keyLevels.setKeyLevelEnabled(view.symbol, levelId, enabled),
      setLabel: (levelId: KeyLevelId, label: string) =>
        keyLevels.updateKeyLevel(view.symbol, levelId, { label }),
      remove: (levelId: KeyLevelId) => keyLevels.removeKeyLevel(view.symbol, levelId),
      setArmed: (levelId: KeyLevelId, armed: boolean) =>
        keyLevels.setKeyLevelArmed(view.symbol, levelId, armed),
      setSetupPermission: (levelId: KeyLevelId, setups: readonly KeyLevelSetupId[]) =>
        keyLevels.setKeyLevelUiSetupPermission(view.symbol, levelId, setups),
    }),
    [keyLevels, view.symbol]
  );

  /** Add one panel. Shared by RESET LAYOUT and the permanent-panel guard. */
  const addPanel = useCallback(
    (
      api: DockviewApi,
      id: DizerPanelId,
      anchor?: { referencePanel: string; direction: 'left' | 'right' | 'below' } | null
    ) => {
      if (api.getPanel(id)) return;
      const spec = DIZER_PANEL_SPECS.find((s) => s.id === id);
      const activeGroup = api.activeGroup;
      const position = anchor
        ? { referencePanel: anchor.referencePanel, direction: anchor.direction }
        : activeGroup
          ? { referenceGroup: activeGroup, direction: 'right' as const }
          : undefined;
      api.addPanel({
        id,
        component: id,
        title: spec?.title ?? id,
        // Charts keep the instrument-header tab (identity + quiet feed dot); the core
        // panels keep a name-only tab. NEITHER draws a close affordance.
        tabComponent: id.startsWith('chart-') ? CHART_TAB_KEY : CORE_TAB_KEY,
        position,
        minimumWidth: 200,
        minimumHeight: 120,
      });
    },
    []
  );

  /** Open or focus the Paper panel. */
  const onOpenPaper = useCallback(() => {
    const api = dockviewApiRef.current;
    if (!api) return;
    const panel = api.getPanel('paper');
    if (panel) {
      panel.api.setActive();
    } else {
      addPanel(api, 'paper', { referencePanel: 'watchlist', direction: 'below' });
      setPaperOpen(true);
    }
  }, [addPanel]);

  /**
   * The single selection owner for key levels. A chart reports the level it selected and
   * its own identity; the workspace keeps exactly one selected id and one editor owner, so
   * the same level can never show three editors at once. Selecting `null` closes the editor.
   */
  const onSelectLevel = useCallback((levelId: KeyLevelId | null, owner: string) => {
    setSelectedLevelId(levelId);
    setSelectedLevelOwner(levelId ? owner : null);
  }, []);

  // A level belongs to a symbol, so a symbol change must drop any open editor.
  useEffect(() => {
    setSelectedLevelId(null);
    setSelectedLevelOwner(null);
  }, [view.symbol]);

  // Dock lifecycle: create layout + track closed panels. NOTHING here touches
  // the market-data manager. (Subscriptions return disposables; cleared on
  // unmount so StrictMode double-mounting never leaks listeners.)
  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      const { api } = event;
      dockviewApiRef.current = api;

      // Restore the user's own arrangement when it validates; otherwise build the
      // canonical workspace. `fromJSON` is handed only sanitized input.
      const saved = loadSavedLayout();
      let restored = false;
      if (saved) {
        try {
          api.fromJSON(saved as SerializedDockview);
          restored = true;
        } catch {
          restored = false;
        }
      }
      if (!restored) {
        applyDefaultLayout(api);
      }
      setPaperOpen(Boolean(api.getPanel('paper')));
      // A validated layout always carries the six permanent panels, but never trust it
      // blindly: fill any permanent panel the restore did not produce.
      for (const id of DIZER_PANEL_SPECS.filter((spec) => isPermanentPanelId(spec.id))) {
        if (!api.getPanel(id.id)) addPanel(api, id.id, permanentPanelInsertion(api, id.id));
      }

      // The Dockview tab is each panel's ONLY name now, and a restored layout persists
      // whatever title it was saved with. Re-assert the canonical title for every panel
      // so a layout saved under an older name (e.g. 'WATCHLIST') cannot leave a stale
      // label with nothing below it to correct the impression.
      for (const spec of DIZER_PANEL_SPECS) {
        const panel = api.getPanel(spec.id);
        if (panel && panel.api.title !== spec.title) panel.api.setTitle(spec.title);
      }

      // Collapse the tab strip above the permanent core panels (LEVEL 2 / T&S / RADAR), so
      // their content starts at the top of the pane. Marked once here and re-marked on every
      // layout change, because a panel can move between groups at any time. Chart groups are
      // never touched. See `bareCoreGroups.ts`.
      syncBareCoreGroups(api);
      const bareGroups = api.onDidLayoutChange(() => syncBareCoreGroups(api));

      const removed = api.onDidRemovePanel((panel) => {
        const removedId = panel.id;
        if (removedId === 'paper') setPaperOpen(false);
        if (!isPermanentPanelId(removedId)) return;
        // PERMANENT: no route may close any of the six panels. Re-add it after Dockview
        // has finished its own removal bookkeeping, so we never mutate mid-teardown.
        const timer = window.setTimeout(() => {
          const liveApi = dockviewApiRef.current;
          if (!liveApi || liveApi.getPanel(removedId)) return;
          suppressSaveRef.current = true;
          addPanel(liveApi, removedId, permanentPanelInsertion(liveApi, removedId));
          suppressSaveRef.current = false;
        }, 0);
        restoreTimersRef.current.push(timer);
      });

      const removedGroup = api.onDidRemoveGroup(() => {
        // A removed (empty) group carries no panel; nothing to do for market data.
      });

      // Persist the arrangement (debounced) so dragging/resizing survives a restart.
      const layoutChanged = api.onDidLayoutChange(() => {
        setPaperOpen(Boolean(api.getPanel('paper')));
        if (suppressSaveRef.current) return;
        if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          const liveApi = dockviewApiRef.current;
          if (!liveApi) return;
          try {
            saveLayout(liveApi.toJSON());
          } catch {
            // A serialization failure must never break the workspace.
          }
        }, 400);
      });

      disposablesRef.current.push(removed, removedGroup, layoutChanged, bareGroups);
    },
    [addPanel]
  );

  useEffect(
    () => () => {
      disposablesRef.current.forEach((d) => d.dispose());
      disposablesRef.current = [];
      restoreTimersRef.current.forEach((t) => window.clearTimeout(t));
      restoreTimersRef.current = [];
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    },
    []
  );

  /**
   * RESET LAYOUT: drop the saved arrangement and rebuild the canonical workspace.
   * Pure geometry — no store, no subscription, no market data is touched.
   */
  const resetLayout = useCallback(() => {
    const api = dockviewApiRef.current;
    if (!api) return;
    suppressSaveRef.current = true;
    clearSavedLayout();
    resetToDefaultLayout(api);
    suppressSaveRef.current = false;
    // Persist the freshly-built default so the reset survives a reload too.
    try {
      saveLayout(api.toJSON());
    } catch {
      /* ignore */
    }
  }, []);

  // RADAR PROXIMITY needs a reliable ATR per symbol. Today exactly one is available — the
  // DISPLAYED symbol's indicator value — so it is published as a one-entry MAP rather than
  // pretending to cover the whole radar. Symbols with no entry fall back to a percentage
  // measure and say so; this is data availability, not a coupling of monitoring to the
  // chart. Memoized so a tick of the indicator value does not re-render every panel.
  const radarAtrBySymbol = useMemo(() => {
    const symbol = view.symbol.trim().toUpperCase();
    if (symbol === '') return {} as Readonly<Record<string, number | null>>;
    const atr = indicators.values.atr?.value;
    return {
      [symbol]: typeof atr === 'number' && Number.isFinite(atr) && atr > 0 ? atr : null,
    };
  }, [view.symbol, indicators]);

  // Paper stop legs for chart rendering + drag editing
  const paperStopLegs = useMemo(() => {
    if (!view.symbol) return [];
    const pos = paperSnapshot.positions.find((p) => p.symbol === view.symbol);
    if (!pos) return [];
    return pos.stops
      .filter((s) => s.active && s.quantity > 0)
      .map((s) => ({ legId: s.id, stopPrice: s.stopPrice, direction: pos.direction, quantity: s.quantity }));
  }, [paperSnapshot.positions, view.symbol]);

  const onUpdatePaperStop = useCallback(
    (updates: ReadonlyArray<{ legId: string; stopPrice: number }>) => {
      if (!view.symbol) return { ok: false, error: 'No symbol selected' };
      return paperStore.updatePaperStop(view.symbol, updates);
    },
    [paperStore, view.symbol]
  );

  const contextValue = useMemo(
    () => ({
      view,
      universe,
      radar,
      keyLevels,
      radarQuotes,
      radarAtrBySymbol,
      onSelectSymbol,
      onOpenPaper,
      selectedLevelId,
      selectedLevelOwner,
      onSelectLevel,
      levels,
      indicators,
      indicatorsEnabled,
      toggleIndicator,
      hlineActive,
      setHlineActive,
      levelActions,
      volumeIndicators,
      toggleVolumeIndicator,
      paperStopLegs,
      onUpdatePaperStop,
    }),
    [view, universe, radar, keyLevels, radarQuotes, radarAtrBySymbol, onSelectSymbol, onOpenPaper, selectedLevelId, selectedLevelOwner, onSelectLevel, levels, indicators, indicatorsEnabled, hlineActive, levelActions, volumeIndicators, toggleVolumeIndicator, paperStopLegs, onUpdatePaperStop]
  );

  return (
    <DizerPanelsProvider value={contextValue}>
      <div className="ws-main">
        <div className="ws-center">
          <div className="ws-chart-tools">
            <span className="ws-chart-tools-title">KEY LEVELS</span>
            {/* The active symbol is NOT repeated here: the top ticker bar owns global
                identity, and the whole workspace is synchronized to it. Ticker ENTRY is
                workspace-level now (type on any chart, or Ctrl+K). The count is the only
                fact this row adds. */}
            <span
              className={`ws-chart-tools-count${levels.length > 0 ? ' has' : ''}`}
              title={
                levels.length > 0
                  ? `${levels.length} key level(s) for the active symbol. CLICK A LEVEL TO SELECT · DRAG TO MOVE.`
                  : 'No key levels for the active symbol yet. Use H-LINE to place one.'
              }
            >
              {levels.length}
            </span>
            {/* Ticker entry hint removed; Ctrl+K still opens ticker entry. */}
            <button
              className={`hline-toggle${hlineActive ? ' active' : ''}`}
              onClick={() => setHlineActive((a) => !a)}
              title={
                hlineActive
                  ? 'H-LINE ACTIVE — click an empty chart area to place a key level at that price'
                  : 'H-LINE TOOL — click to arm, then click a chart to place a key level at that price'
              }
            >
              H-LINE
            </button>

            {/* The old session chip is intentionally GONE: the system footer at the
                bottom of the window now carries the ET clock, the session phase and the
                time to the next session event, from the same classifier. Two widgets
                stating the same fact in two places was the clutter this pass removes. */}

            <button
              className="ws-reset-layout"
              onClick={resetLayout}
              title="RESET LAYOUT — restore the default DAILY / 10 MIN / 1 MIN + LEVEL 2 / T&S / RADAR arrangement"
            >
              RESET LAYOUT
            </button>
            <button
              className={`ws-fullscreen-toggle${isFullscreen ? ' active' : ''}${fullscreenError ? ' error' : ''}`}
              aria-pressed={isFullscreen}
              onClick={toggleFullscreen}
              title={fullscreenError ?? (isFullscreen ? 'EXIT FULLSCREEN (F11 / Esc)' : 'FULLSCREEN (F11)')}
            >
              {fullscreenError ? 'FULLSCREEN ERROR' : isFullscreen ? 'EXIT FULL' : 'FULLSCREEN'}
            </button>
            <button
              className={`ws-paper-toggle${paperOpen ? ' active' : ''} ${paperSnapshot.openPositionCount > 0 ? ' has-positions' : ''}`}
              aria-pressed={paperOpen}
              onClick={() => {
                const api = dockviewApiRef.current;
                if (!api) return;
                const panel = api.getPanel('paper');
                if (panel) {
                  panel.api.close();
                  setPaperOpen(false);
                } else {
                  addPanel(api, 'paper', { referencePanel: 'watchlist', direction: 'below' });
                  setPaperOpen(true);
                }
              }}
              title={paperSnapshot.openPositionCount > 0
                ? `PAPER — ${paperSnapshot.openPositionCount} open position(s) | Click to open/focus`
                : 'PAPER — Click to open/focus'}
            >
              PAPER
              {paperSnapshot.openPositionCount > 0 && (
                <span className="ws-paper-badge" aria-label={`${paperSnapshot.openPositionCount} open paper position(s)`}>
                  {paperSnapshot.openPositionCount}
                </span>
              )}
            </button>
            <button
              className={`ws-paper-toggle${labOpen ? ' active' : ''}`}
              aria-pressed={labOpen}
              onClick={() => setLabOpen((o) => !o)}
              title="SCENARIO LAB — isolated simulation, real engine, no live providers (SIMULATION)"
              style={{ background: 'rgba(255,179,0,0.12)', borderColor: 'rgba(255,179,0,0.4)' }}
            >
              LAB · SIM
            </button>
            <button
              className={`ws-settings-toggle${settingsOpen ? ' active' : ''}`}
              aria-pressed={settingsOpen}
              aria-haspopup="dialog"
              onClick={() => setSettingsOpen((o) => !o)}
              title="SETTINGS — market data, charts & indicators, paper trading, application"
            >
              <span aria-hidden="true">⚙</span>
            </button>
          </div>

          {/* TWO-STRIKE LOCKOUT + EOD-RECOVERY. Always rendered on the workspace, beside the
              Ctrl+B status line, because both change what is currently permitted: an invisible
              lockout reads as "the hotkey is broken", and an unpriced EOD close reads as "that
              position is simply still open". The wording never claims a fill that did not
              happen — an EOD close with no real price is reported as PENDING, not as done. */}
          {(eodPendingSymbols.length > 0) && (
            <div
              role="status"
              aria-live="polite"
              data-testid="ws-risk-notice"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                fontFamily: 'var(--font-mono)',
                fontSize: '9px',
                fontWeight: 700,
                letterSpacing: '0.04em',
                padding: '4px 8px',
                borderRadius: 3,
                border: '1px solid rgba(255,179,0,0.45)',
                background: 'rgba(255,179,0,0.10)',
                color: '#ffb300',
              }}
            >
              {eodPendingSymbols.length > 0 && (
                <span data-testid="ws-eod-pending" style={{ color: 'var(--color-red, #ff4d4f)' }}>
                  EOD CLOSE PENDING — {eodPendingSymbols.join(', ')}: no valid market price was
                  available at the regular close, so NO close was performed. New entries are
                  blocked until a real price arrives; stops and flatten stay available.
                </span>
              )}
            </div>
          )}
          {/* Ctrl+B — MANUAL HISTORICAL BACKFILL FEEDBACK. ONE line, never a dialog: a
              retry must not disturb the charts, their panes, a drag in progress, or any
              other view state. It reports the four required states honestly — `requested`
              the instant the key lands, `loading` while the attempt runs (including the
              duplicate-press case, which shows the ALREADY RUNNING attempt rather than
              starting a second one), `completed` with the real bar counts, `failed` with the
              provider's own error. A provider that genuinely has no history answers
              `empty`, which is shown as a completed request that found no data — never as a
              failure and never as a success with invented candles. */}
          {backfill.message && (
            <div
              className={`ws-backfill-status ${backfill.state.phase}`}
              role="status"
              aria-live="polite"
              data-phase={backfill.state.phase}
            >
              <span className="ws-backfill-text">{backfill.message}</span>
              <button
                type="button"
                className="ws-backfill-retry"
                onClick={backfill.requestBackfill}
                title={
                  backfill.busy
                    ? 'BACKFILL RUNNING — Ctrl+B reports its current status instead of starting a second request'
                    : 'RETRY BACKFILL — re-request historical candles for the active symbol (Ctrl+B)'
                }
              >
                RETRY
              </button>
              <button
                type="button"
                className="ws-backfill-dismiss"
                onClick={backfill.dismiss}
                aria-label="Dismiss backfill status"
                title="DISMISS"
              >
                ×
              </button>
            </div>
          )}

          {settingsOpen && (
            <SettingsPanel
              onClose={() => setSettingsOpen(false)}
              supply={view.supply}
              marketOpen={sessionSnapshotFor(settingsNowMs).phase !== 'CLOSED'}
              nowMs={settingsNowMs}
              indicatorsEnabled={indicatorsEnabled}
              toggleIndicator={toggleIndicator}
              volumeIndicators={volumeIndicators}
              toggleVolumeIndicator={toggleVolumeIndicator}
              paper={{
                equityUSD: paperSnapshot.equityUSD,
                startingBalanceUSD: paperSnapshot.settings.startingBalanceUSD,
                realizedPnlUSD: paperSnapshot.realizedPnlUSD,
                openPositionCount: paperSnapshot.openPositionCount,
                entriesEnabled: paperSnapshot.settings.timeRules.entriesEnabled,
                riskPercent: paperSnapshot.settings.riskPercent,
                tradeCount: countableTrades(paperSnapshot.events),
              }}
              selectedSymbol={view.symbol}
              onFlattenAll={() => paperStore.engine.flattenAll(Date.now(), 'Settings panel manual flatten all')}
              onFlattenSymbol={() => {
                if (view.symbol) paperStore.engine.flattenSymbol(view.symbol, Date.now(), 'Settings panel manual flatten');
              }}
              onTogglePaperEntries={() =>
                paperStore.updateSettings({
                  timeRules: { entriesEnabled: !paperSnapshot.settings.timeRules.entriesEnabled },
                })
              }
              onSetStartingBalance={(value) => paperStore.updateSettings({ startingBalanceUSD: value })}
              onSetRiskPercent={(value) => paperStore.updateSettings({ riskPercent: clampRiskPercent(value) })}
              onExportPaperCsv={() => downloadPaperTradesCsv(paperStore)}
              isFullscreen={isFullscreen}
              toggleFullscreen={toggleFullscreen}
              onResetLayout={resetLayout}
              version={appVersion}
            />
          )}

          <div className="dvp-dock">
            <DockviewReact
              theme={themeDark}
              className="dvp-dockview"
              components={DIZER_PANEL_COMPONENTS}
              tabComponents={DIZER_TAB_COMPONENTS}
              onReady={handleReady}
              rightHeaderActionsComponent={GroupHeaderActions}
              getTabContextMenuItems={getTabContextMenuItems}
              // Popout WINDOWS stay disabled: 'popout' is not in any context menu
              // and popoutUrl is unset, so no path to window.open exists.
            />
          </div>
        </div>

        {/* Very compact system status: ET clock, session, time to the next session event,
            and DATA health taken from the real capability supply. */}
        <SystemFooter supply={view.supply} />

        {/* Workspace-level ticker entry. Mounted HERE, not inside a chart, so it is always
            available — including while every chart is still showing WAITING FOR SYMBOL. */}
        <SymbolEntryController onSelectSymbol={onSelectSymbol} />
        {labOpen && (
          <div
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9000,
              background: 'rgba(0,0,0,0.6)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setLabOpen(false);
            }}
          >
            <div
              style={{
                width: '90vw',
                height: '85vh',
                background: 'var(--bg-base, #0b0d13)',
                border: '1px solid rgba(255,179,0,0.4)',
                borderRadius: 6,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div style={{ display: 'flex', gap: 6, padding: '6px 10px', borderBottom: '1px solid rgba(255,179,0,0.25)', background: 'rgba(255,179,0,0.05)' }}>
                <span style={{ fontWeight: 800, letterSpacing: '0.08em', fontSize: 13, color: '#ffb300' }}>
                  SCENARIO LAB · SIMULATION
                </span>
                <span style={{ fontSize: 10, letterSpacing: '0.06em', color: 'var(--text-muted, #5e657d)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 3, padding: '2px 6px' }}>
                  SIM
                </span>
                <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-muted, #8b93a7)' }}>
                  isolated · deterministic · real engine · no live providers
                </span>
                <button
                  onClick={() => setLabOpen(false)}
                  style={{
                    fontSize: '9px',
                    fontFamily: 'var(--font-mono, monospace)',
                    padding: '3px 8px',
                    cursor: 'pointer',
                    background: 'var(--bg-input, #0e1017)',
                    border: '1px solid var(--border-dim, #232838)',
                    borderRadius: 3,
                    color: 'var(--text-muted, #8b93a7)',
                  }}
                >
                  CLOSE
                </button>
              </div>
              <div style={{ flex: 1, overflow: 'hidden' }}>
                <ScenarioLabPanel />
              </div>
            </div>
          </div>
        )}
      </div>
    </DizerPanelsProvider>
  );
};
