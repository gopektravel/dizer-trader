/**
 * Paper Party — Master Terminal Workspace (M6; Checkpoint E chrome)
 *
 * High-density layout for active day traders (READ-ONLY MARKET DATA — no trading):
 * - Ticker bar (Checkpoint E): the consolidated Dizer chrome — symbol input + the real
 *   metrics we hold (LAST / %CHG / VOL / RVOL / ATR / SPRD / SHORT) + a compact DATA
 *   control whose dot/chips reflect actual capability health. The old TerminalHeader
 *   and the full-width L1 tape were folded into it; provider diagnostics now live
 *   behind the DATA drawer instead of consuming permanent vertical space.
 * - Body: DizerWorkspace — DAILY | 10 MIN | 1 MIN charts, L2 | T&S, RADAR, and the
 *   compact system footer (ET clock · session · next-session countdown · DATA health).
 *
 * LAST SELECTED SYMBOL: the displayed symbol is persisted under its own key
 * (`dizer.last-symbol.v1`, see `workspace/lastSymbol.ts`) and restored on boot through
 * the SAME display-only selection path a typed ticker takes. Restoring is therefore
 * incapable of adding a symbol to the universe, TRACKING it, or ARMING anything — it
 * only re-points the display.
 *
 * Market-data wiring (M4→M6):
 *  - ONE non-React `MarketDataProviderRegistry` + `MarketDataSubscriptionManager` are
 *    held in refs (survive re-renders and StrictMode remounts). The registry connects
 *    Moomoo/OpenD, Alpaca, and Webull independently; capability-based routing lives in
 *    the manager, and ALL normalized data (quotes/bars/trades/depth/supply) stays
 *    reachable outside React for the future automation/strategy engine.
 *  - The UI only consumes the manager through `useTradingWorkspaceData`.
 *  - M6 MULTI-TICKER UNIVERSE: a NON-React `TickerUniverseStore` (localStorage-injected
 *    persistence) owns MONITORED/armed tickers; the KeyLevelStore owns key levels. The
 *    universe's MONITORED set drives `manager.synchronizeWatchedSymbols(...)`. The
 *    workspace selection is a GENERIC display activation (`manager.activateSelection`)
 *    — ANY valid ticker loads without requiring it in the universe and WITHOUT marking
 *    it MONITORED. Viewing never disturbs other symbols' monitoring.
 *  - The default selected symbol is intentionally EMPTY (never a hardcoded ticker).
 *  - TradeZero stays a READ-ONLY broker adapter (M2); no order path exists.
 */

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { TickerBar } from './layout/TickerBar';
import { DataDrawer } from './layout/DataDrawer';
import { DizerWorkspace } from './workspace/DizerWorkspace';
import { useTradingWorkspaceData } from '../hooks/useTradingWorkspaceData';
import { useDataSourceStatus } from '../hooks/useDataSourceStatus';
import { useRadarQuotes } from '../hooks/useRadarQuotes';
import { useHistoricalBackfill } from '../hooks/useHistoricalBackfill';
import { browserSymbolStorage, readLastSymbol, writeLastSymbol } from './workspace/lastSymbol';
import { MarketDataProviderRegistry } from '../market-data/MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import { CapabilityRoutingController } from '../market-data/CapabilityRouting';
import { MoomooMarketDataProvider } from '../market-data/moomoo/MoomooMarketDataProvider';
import { AlpacaMarketDataProvider } from '../market-data/alpaca/AlpacaMarketDataProvider';
import { WebullMarketDataProvider } from '../market-data/webull/WebullMarketDataProvider';
import { TickerUniverseStore } from '../universe/TickerUniverseStore';
import { createLocalStorageUniversePersistence } from '../universe/persistence';
import { RadarDayStore, createLocalStorageRadarDayPersistence } from '../universe/radarDay';
import { KeyLevelStore } from '../universe/keyLevels';
import { createLocalStorageKeyLevelPersistence, legacyUniverseRaw } from '../universe/keyLevelPersistence';
import { IndicatorStore } from '../indicators/IndicatorStore';
import { TradeZeroBrokerAdapter } from '../broker/tradezero/TradeZeroBrokerAdapter';
import { rtLog } from '../market-data/rtLog';
import type { CompositeMarketDataStatus } from '../types/marketData';
import { PaperTradingStore } from '../paper/store';
import { STALE_QUOTE_MS } from '../paper/engine';
import {
  DEV_FIXTURE_SYMBOL,
  buildDevFixtureBars,
  buildDevFixtureQuote,
  devFixtureRequested,
} from '../market-data/devFixture';

export const Terminal: React.FC = () => {
  /** Checkpoint E: the DATA drawer is terminal chrome — closed by default. */
  const [dataDrawerOpen, setDataDrawerOpen] = useState<boolean>(false);

  const adapterRef = useRef<TradeZeroBrokerAdapter | null>(null);
  if (!adapterRef.current) {
    adapterRef.current = new TradeZeroBrokerAdapter();
  }

  // M4: one registry + one subscription manager for the whole app lifetime.
  const registryRef = useRef<MarketDataProviderRegistry | null>(null);
  if (!registryRef.current) {
    const registry = new MarketDataProviderRegistry();
    // Registration order IS the capability-router preference (Moomoo → Alpaca → Webull).
    registry.register(new MoomooMarketDataProvider());
    registry.register(new AlpacaMarketDataProvider());
    registry.register(new WebullMarketDataProvider());
    registryRef.current = registry;
  }
  // M6: one routing controller (AUTO default) honored by the manager AND shown in the
  // Data Sources control, so a manual override genuinely re-routes subscriptions.
  const routingRef = useRef<CapabilityRoutingController | null>(null);
  if (!routingRef.current) {
    routingRef.current = new CapabilityRoutingController();
  }
  const managerRef = useRef<MarketDataSubscriptionManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new MarketDataSubscriptionManager(
      registryRef.current,
      routingRef.current
    );
  }
  const indicatorRef = useRef<IndicatorStore | null>(null);
  if (!indicatorRef.current) {
    indicatorRef.current = new IndicatorStore(managerRef.current);
  }

  // M6: non-React ticker universe (monitored/armed + key levels), persisted locally.
  const universeRef = useRef<TickerUniverseStore | null>(null);
  if (!universeRef.current) {
    universeRef.current = new TickerUniverseStore(createLocalStorageUniversePersistence());
  }

  // RADAR IS FOR TODAY: session-scoped membership under its OWN storage key, so expiring
  // the radar at the US trading-date boundary can never touch the universe (which holds
  // strategy configuration and key levels). On the very first run of this build the radar
  // is seeded from the existing universe so an upgrade is not met with a blank panel; the
  // seed is a no-op forever after.
  const radarRef = useRef<RadarDayStore | null>(null);
  if (!radarRef.current) {
    radarRef.current = new RadarDayStore(createLocalStorageRadarDayPersistence());
    if (radarRef.current.firstRun) {
      radarRef.current.seedFrom(universeRef.current.getSnapshot().tickers.map((t) => t.symbol));
    }
  }

  // M7: non-React symbol-keyed KEY LEVEL store, independent of the universe (creating
  // levels never enables MONITORED/ARMED). On first run it migrates legacy M6 levels
  // stored on `TickerEntry.keyLevels`, so previously drawn levels survive the upgrade.
  const keyLevelsRef = useRef<KeyLevelStore | null>(null);
  if (!keyLevelsRef.current) {
    keyLevelsRef.current = new KeyLevelStore(createLocalStorageKeyLevelPersistence(), legacyUniverseRaw);
  }
  // One app-wide internal paper engine. The store singleton is also what PaperPanel reads.
  const paperStoreRef = useRef(PaperTradingStore.get());

  // Shared closed-bar dedup for the two paper entry paths (the bar listener and the ARM/DISARM
  // listener), so the SAME closed bar can never be evaluated twice — the engine's own
  // duplicate-signal guard is the second line of defence.
  const lastEvaluatedClosedBarRef = useRef(new Map<string, number>());

  const [composite, setComposite] = useState<CompositeMarketDataStatus | null>(null);

  const workspace = useTradingWorkspaceData(managerRef.current);
  const dataSources = useDataSourceStatus(managerRef.current);
  // Ctrl+B manual historical backfill retry (DizerWorkspace owns the key decision and the
  // feedback line; this is where the manager and the ACTIVE symbol meet).
  const backfill = useHistoricalBackfill(managerRef.current!, workspace.symbol);

  // Workspace ref for hotkey access (updated on every render)
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // Latest REAL quote per RADAR symbol, read from the manager's existing API. This adds
  // no subscription: an untracked symbol simply has no entry and the panel says so.
  const radarQuotes = useRadarQuotes(managerRef.current, universeRef.current, keyLevelsRef.current!, workspace.symbol);

  // ---- Last selected symbol is remembered across restarts (display only) ----
  // Restoring goes through the SAME `setSymbol` path a typed ticker takes, which
  // activates data for display and NEVER marks anything TRACKED or ARMED. The value is
  // re-validated on every read and a corrupt/absent entry simply restores nothing.
  const storageRef = useRef(browserSymbolStorage());
  const restoredRef = useRef(false);
  const setSymbol = workspace.setSymbol;
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const remembered = readLastSymbol(storageRef.current);
    if (remembered) setSymbol(remembered);
  }, [setSymbol]);

  // Persist every selection, including one restored on boot, so the next launch agrees.
  useEffect(() => {
    if (workspace.symbol !== '') writeLastSymbol(storageRef.current, workspace.symbol);
  }, [workspace.symbol]);

  // Checkpoint E: the ticker bar shows the same real IndicatorStore state the charts
  // already use (RVOL/ATR) — read here so the bar owns no calculation of its own.
  const indicatorState = useSyncExternalStore(
    useCallback((onChange: () => void) => indicatorRef.current!.subscribe(onChange), []),
    useCallback(() => indicatorRef.current!.getIndicatorState(workspace.symbol), [workspace.symbol])
  );

  // M7 CP2: keep the non-React indicator store coherent with normalized buffer events.
  useEffect(() => {
    const manager = managerRef.current!;
    const indicators = indicatorRef.current!;
    const unsubs = [
      // Indicator state is also consumed by off-screen paper monitoring, so invalidate for
      // every watched symbol rather than only the chart currently being displayed.
      manager.onWatchedBar((bar) => indicators.invalidate(bar.symbol)),
      manager.onQuote((quote) => indicators.invalidate(quote.symbol)),
      manager.onSupplyChange(() => indicators.invalidate()),
    ];
    // Re-evaluate staleness and closed/pre-market boundaries even when no feed event arrives.
    const freshnessTimer = window.setInterval(() => indicators.invalidate(), 60_000);
    return () => {
      window.clearInterval(freshnessTimer);
      unsubs.forEach((unsubscribe) => unsubscribe());
    };
  }, []);

  // ---- Broker lifecycle (read-only M2 adapter) ----
  // Checkpoint E: the compact ticker bar no longer surfaces the TradeZero pill, so no
  // broker state is mirrored into React. The adapter is still connected here so the
  // read-only M2 lifecycle is preserved unchanged (it owns no order path).
  useEffect(() => {
    const adapter = adapterRef.current!;
    void adapter.connect();
  }, []);

  // ---- Single-instance protection: focus the existing window on startup.
  // If another Dizer Trader process is attempted, Tauri v2's single_instance config
  // will prevent a new process and activate this window. This effect ensures the window
  // is focused immediately on mount, which is important when the app is launched from
  // a shell that does not go through Tauri's single-instance gate (e.g. manual .exe launch).
  useEffect(() => {
    // Focus the window on mount if it is not hidden.
    if (!document.hidden) {
      window.focus();
    }
    // Listen for visibility changes so we focus when the window becomes visible.
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        window.focus();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // ---- Paper trading hotkeys: Alt+B (evaluate BUY side), Alt+S (evaluate SHORT side),
  // Alt+F (FLATTEN), Alt+Shift+F (FLATTEN ALL), Alt+D (DOUBLE), Alt+H (HALF) ----
  // These are PAPER-ONLY actions that call the internal PaperExecutionEngine.
  // They NEVER route to live brokerage adapters. Alt+key avoids conflicts with
  // chart navigation (arrows, +/-), fullscreen (F11/Escape), and browser shortcuts.
  //
  // HONESTY RULE: an action is only ever LOGGED as done when the engine actually did it.
  // Every handler reads the events the engine returned and logs the OUTCOME — placed, refused
  // or nothing to do — never a bare "triggered" that implies a fill that never happened.
  useEffect(() => {
    // Ignore auto-repeat / double-fire of the SAME hotkey inside this window.
    const HOTKEY_DEBOUNCE_MS = 400;
    let lastKey = '';
    let lastKeyAtMs = 0;

    const onKeyDown = (event: KeyboardEvent) => {
      // Only trigger on Alt+key combinations, not bare keys or other modifiers
      if (!event.altKey || event.ctrlKey || event.metaKey) return;

      // Don't trigger when typing in an input field
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }

      // Read the LATEST symbol/quote each keypress rather than the values captured at mount.
      const symbol = (workspaceRef.current.symbol || '').trim().toUpperCase();
      if (!symbol) return;

      const paperEngine = paperStoreRef.current.engine;
      const nowMs = Date.now();
      const quote = workspaceRef.current.quote;
      const receivedAtMs = quote?.timestamp;

      const debounceKey = event.shiftKey ? `shift+${event.key.toLowerCase()}` : event.key.toLowerCase();
      if (debounceKey === lastKey && nowMs - lastKeyAtMs < HOTKEY_DEBOUNCE_MS) {
        event.preventDefault();
        return;
      }
      lastKey = debounceKey;
      lastKeyAtMs = nowMs;

      switch (event.key.toLowerCase()) {
        case 'b': // Alt+B = evaluate the BUY side for the displayed ticker
        case 's': { // Alt+S = evaluate the SHORT side for the displayed ticker
          event.preventDefault();
          const side = event.key.toLowerCase() === 'b' ? 'BUY' : 'SHORT';
          const result = paperEngine.evaluate({
            symbol,
            price: quote?.last ?? 0,
            atr: null,
            vwap: null,
            bars: [],
            armedLevels: [],
            atMs: nowMs,
            ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
          });
          const executed = result.events.some(
            (e) =>
              e.kind === 'ENTRY' ||
              e.kind === 'ADD' ||
              e.kind === 'REENTRY' ||
              e.kind === 'VWAP_ADD' ||
              e.kind === 'VWAP_REENTRY'
          );
          rtLog(
            'paper.hotkey',
            executed
              ? `${side} ${symbol}: paper entry placed by evaluation.`
              : `${side} ${symbol}: no paper entry (${result.events[0]?.reasonCode ?? 'no armed setup for this ticker'}).`
          );
          break;
        }

        case 'f': // Alt+F = FLATTEN (current ticker), Alt+Shift+F = FLATTEN ALL
          event.preventDefault();
          if (event.shiftKey) {
            const events = paperEngine.flattenAll(nowMs, 'Hotkey: Flatten All');
            rtLog('paper.hotkey', events.length > 0 ? `FLATTEN ALL: closed ${events.length} ticker(s).` : 'FLATTEN ALL: nothing open.');
          } else {
            const events = paperEngine.flattenSymbol(symbol, nowMs, 'Hotkey: Flatten Ticker');
            rtLog('paper.hotkey', events.length > 0 ? `FLATTEN ${symbol}: closed the open position.` : `FLATTEN ${symbol}: nothing open.`);
          }
          break;

        case 'd': { // Alt+D = DOUBLE — a REAL paper add, or a logged refusal.
          event.preventDefault();
          const events = paperEngine.doublePosition(symbol, nowMs, 'Hotkey: Double Position');
          const added = events.find((e) => e.kind === 'ADD');
          rtLog(
            'paper.hotkey',
            added
              ? `DOUBLE ${symbol}: added ${added.quantity ?? '?'} sh; ${added.remainingAfter ?? '?'} sh now open.`
              : `DOUBLE ${symbol}: not executed (${events[0]?.reasonCode ?? 'no position'}).`
          );
          break;
        }

        case 'h': { // Alt+H = HALF — a REAL partial close, or a logged refusal.
          event.preventDefault();
          const before = paperEngine.getPosition(symbol);
          if (!before || before.quantity <= 1) {
            rtLog('paper.hotkey', `HALF ${symbol}: nothing to halve (${before?.quantity ?? 0} sh open).`);
            break;
          }
          const events = paperEngine.closePositionFraction(symbol, 0.5, nowMs, 'Hotkey: Half Position');
          const closed = events.find((e) => e.kind === 'MANUAL_FLATTEN');
          rtLog(
            'paper.hotkey',
            closed
              ? `HALF ${symbol}: closed ${closed.quantity} of ${before.quantity} sh; ${closed.remainingAfter ?? 0} remain.`
              : `HALF ${symbol}: not executed.`
          );
          break;
        }

        default:
          return;
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  // ---- Feed-stale watchdog: periodically check that the quote feed is not silent ----
  //
  // `onPrice` can only spot DELAYED prints — a print that arrives already old. It cannot see a
  // feed that has stopped entirely, because no event arrives to run it. This is the SECOND half
  // of the staleness model: while the terminal is mounted, a timer polls the engine every 5s and
  // marks any symbol whose last quote is older than STALE_QUOTE_MS as FEED_SILENT. That gate
  // blocks NEW entries (evaluate/evaluateVwapAdd) while leaving the open position and every
  // protective-stop leg untouched — no flatten, no cancellation, no fabrication.
  //
  // The timer-ref guard means a re-mount (React StrictMode renders effects twice in dev) clears
  // the previous interval before starting a new one, so zero and never two timers exist.
  const feedStaleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    // Clear any timer a previous mount created, so we never run two intervals.
    if (feedStaleTimerRef.current !== null) {
      clearInterval(feedStaleTimerRef.current);
      feedStaleTimerRef.current = null;
    }
    const paperEngine = paperStoreRef.current.engine;

    // Run once immediately: a feed that was already silent before mount is reported now.
    const silent = paperEngine.checkFeedFreshness(Date.now());
    if (silent.length > 0) {
      rtLog('feed.stale', `${silent.join(', ')}: feed silent >${STALE_QUOTE_MS}ms; new entries suspended; protective stops preserved.`);
    }

    feedStaleTimerRef.current = setInterval(() => {
      const stale = paperEngine.checkFeedFreshness(Date.now());
      if (stale.length > 0) {
        rtLog('feed.stale', `${stale.join(', ')}: feed silent >${STALE_QUOTE_MS}ms; new entries suspended; protective stops preserved.`);
      }
    }, 5_000);

    return () => {
      if (feedStaleTimerRef.current !== null) {
        clearInterval(feedStaleTimerRef.current);
        feedStaleTimerRef.current = null;
      }
    };
  }, []);

  // ---- Clock-driven EOD: the close must not depend on a quote arriving ----
  //
  // `onPrice` can only flatten when market data happens to arrive. Quit the app at 15:58, lose
  // the feed at 15:59, or restart the next morning with yesterday's position still open, and no
  // tick ever comes to run §23 — so the position silently survived overnight. Polling
  // `checkEodDue` from a clock closes that hole for all three cases.
  //
  // The engine still only ever fills at a REAL observed price. With no valid price it flags EOD
  // RECOVERY (blocking new entries, leaving the position and its stops untouched) rather than
  // inventing a fill, so a dead feed can delay the close but can never fabricate a P&L.
  //
  // The timer-ref guard mirrors the watchdog above: React StrictMode mounts effects twice in
  // dev, so the previous interval is always cleared first and exactly one timer exists.
  const eodTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (eodTimerRef.current !== null) {
      clearInterval(eodTimerRef.current);
      eodTimerRef.current = null;
    }
    const paperEngine = paperStoreRef.current.engine;

    const runEodCheck = () => {
      const closed = paperEngine.checkEodDue(Date.now());
      if (closed.length > 0) {
        rtLog('paper.eod', `EOD flatten: closed ${closed.length} position(s) at the regular close.`);
      }
    };

    // Run immediately: the app may have been restarted ALREADY past the close.
    runEodCheck();
    eodTimerRef.current = setInterval(runEodCheck, 5_000);

    return () => {
      if (eodTimerRef.current !== null) {
        clearInterval(eodTimerRef.current);
        eodTimerRef.current = null;
      }
    };
  }, []);

  // ---- Market data lifecycle: connect all providers + mirror composite status ----
  const connectedRef = useRef(false);
  useEffect(() => {
    if (connectedRef.current) return;
    connectedRef.current = true;

    const manager = managerRef.current!;
    const registry = registryRef.current!;
    const updateComposite = () => setComposite(manager.getCompositeStatus());
    const unsubs = registry.getProviders().map((provider) =>
      provider.onStatusChange(updateComposite)
    );
    updateComposite();
    void registry
      .connectAll()
      .then((results) =>
        results.forEach((r) =>
          rtLog('connect-result', `${r.name} connected=${r.connected} error=${r.errorMessage ?? 'none'}`)
        )
      );

    return () => {
      connectedRef.current = false;
      unsubs.forEach((unsub) => unsub());
    };
  }, []);

  // ---- Universe tracking + armed key levels → manager watched set (diff-reconciled) ----
  useEffect(() => {
    const universe = universeRef.current!;
    const keyLevels = keyLevelsRef.current!;
    const manager = managerRef.current!;
    const syncWatched = () => manager.synchronizeWatchedSymbols([
      ...new Set([...universe.getMonitoredSymbols(), ...keyLevels.getMonitoringSymbols()]),
    ]);
    syncWatched();
    const unsubscribeUniverse = universe.subscribe(syncWatched);
    const unsubscribeLevels = keyLevels.subscribe(syncWatched);
    return () => {
      unsubscribeUniverse();
      unsubscribeLevels();
    };
  }, []);

  // ---- ARM/DISARM Reactivity: a newly armed level is evaluated ONLY against a CLOSED BAR
  //      THAT COMPLETED AFTER THE ARM. ----
  //
  // WHY THIS IS NO LONGER "evaluate immediately on arm": a level can be armed at a moment when
  // its signal is ALREADY satisfied by the bar that just closed. Evaluating on the arm transition
  // would execute that stale, previously-satisfied signal the instant the user flipped a toggle —
  // an entry from a decision made before the level was permitted. A newly armed level therefore
  // waits for the NEXT closed bar and never re-evaluates a bar already evaluated (the shared
  // `lastEvaluatedClosedBarRef` is also what the bar listener uses). The engine's own
  // duplicate-signal guard and stale-quote gate are the next lines of defence.
  useEffect(() => {
    const keyLevels = keyLevelsRef.current!;
    const lastEvaluatedClosedBar = lastEvaluatedClosedBarRef.current;

    // Arm instants, scoped to this effect's lifetime.
    const armedAtMsByLevel = new Map<string, number>();
    let previousArmed = new Set<string>();

    const unsubscribe = keyLevels.subscribe((state) => {
      const symbol = (workspaceRef.current.symbol || '').trim().toUpperCase();
      if (!symbol) return;

      const symLevels = state.symbolLevels[symbol] ?? [];
      const armedLevels = symLevels.filter((l) => l.armed && l.enabled);
      const nowMs = Date.now();

      // Record the arm instant for each level that JUST became armed; forget the ones disarmed,
      // so re-arming later is a fresh decision rather than a remembered one.
      const currentlyArmed = new Set(armedLevels.map((l) => l.id));
      for (const id of currentlyArmed) {
        if (!previousArmed.has(id)) armedAtMsByLevel.set(id, nowMs);
      }
      for (const id of [...armedAtMsByLevel.keys()]) {
        if (!currentlyArmed.has(id)) armedAtMsByLevel.delete(id);
      }
      previousArmed = currentlyArmed;

      if (armedLevels.length === 0) return;

      const manager = managerRef.current!;
      const closedBars = manager
        .getBarSeries(symbol, '1m')
        .filter((candidate) => candidate.timestamp + 60_000 <= nowMs);
      const newestClosed = closedBars[closedBars.length - 1];
      if (!newestClosed) return;

      // The bar must have COMPLETED after the earliest relevant arm, and must not already have
      // been evaluated. Until then, arming executes nothing.
      const completedAtMs = newestClosed.timestamp + 60_000;
      const earliestArmMs = Math.min(...armedLevels.map((l) => armedAtMsByLevel.get(l.id) ?? nowMs));
      if (completedAtMs <= earliestArmMs) return;
      if ((lastEvaluatedClosedBar.get(symbol) ?? 0) >= newestClosed.timestamp) return;
      lastEvaluatedClosedBar.set(symbol, newestClosed.timestamp);

      const quote = manager.getLatestQuote(symbol);
      const indicator = indicatorRef.current!.getIndicatorState(symbol, nowMs);
      const depth = manager.getLatestDepth(symbol);
      const prints = manager.getTradePrints(symbol);

      paperStoreRef.current.engine.evaluate({
        symbol,
        price: quote?.last ?? newestClosed.close,
        atr: null,
        vwap: indicator.values.vwap?.value ?? null,
        bars: closedBars,
        armedLevels,
        feed: {
          level2: depth
            ? { bids: depth.bids, asks: depth.asks, atMs: depth.timestamp }
            : null,
          prints: prints.map((print) => ({
            price: print.price,
            size: print.size,
            atMs: print.timestamp,
          })),
        },
        atMs: nowMs,
        ...(quote?.timestamp !== undefined ? { receivedAtMs: quote.timestamp } : {}),
      });
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // ---- Armed key levels + real normalized data → the ONE internal PaperEngine ----
  useEffect(() => {
    const manager = managerRef.current!;
    const indicators = indicatorRef.current!;
    const keyLevels = keyLevelsRef.current!;
    const paper = paperStoreRef.current.engine;
    const lastEvaluatedClosedBar = new Map<string, number>();

    return manager.onWatchedBar((bar) => {
      if (bar.timeframe !== '1m') return;
      const symbol = bar.symbol.trim().toUpperCase();
      const armedLevels = keyLevels.getArmedLevels(symbol);
      if (armedLevels.length === 0) return;

      const nowMs = Date.now();
      const closedBars = manager
        .getBarSeries(symbol, '1m')
        .filter((candidate) => candidate.timestamp + 60_000 <= nowMs);
      const newestClosed = closedBars[closedBars.length - 1];
      if (!newestClosed || nowMs - newestClosed.timestamp > 180_000) return;
      if ((lastEvaluatedClosedBar.get(symbol) ?? 0) >= newestClosed.timestamp) return;
      lastEvaluatedClosedBar.set(symbol, newestClosed.timestamp);

      const quote = manager.getLatestQuote(symbol);
      const state = indicators.getIndicatorState(symbol, nowMs);
      const depth = manager.getLatestDepth(symbol);
      const prints = manager.getTradePrints(symbol);
      paper.evaluate({
        symbol,
        price: quote?.last ?? newestClosed.close,
        atr: null,
        vwap: state.values.vwap?.value ?? null,
        bars: closedBars,
        armedLevels,
        feed: {
          level2: depth
            ? { bids: depth.bids, asks: depth.asks, atMs: depth.timestamp }
            : null,
          prints: prints.map((print) => ({
            price: print.price,
            size: print.size,
            atMs: print.timestamp,
          })),
        },
        atMs: nowMs,
        ...(quote?.timestamp !== undefined ? { receivedAtMs: quote.timestamp } : {}),
      });
    });
  }, []);

  // ---- DEV-ONLY deterministic fixture (native integration; see `devFixture.ts`) ----
  // Injects closed 1m bars + a quote for ONE synthetic symbol (`FIXT`) straight into the
  // manager's normalized buffers: no provider, no routing change, no subscription change,
  // no persistence, no orders. Re-injects whenever FIXT becomes the displayed symbol (so a
  // live seed/refresh, which merges rather than replaces, cannot leave the chart empty)
  // and re-tops-up on a 10s tick so the series always ends at the last CLOSED minute.
  // The tick matters: arming is deliberately inert until a bar COMPLETES after the arm
  // (see the ARM/DISARM effect below), so a static series could never evidence the
  // ARM → engine path. Each tick rebuilds the same deterministic shape with fresh
  // timestamps and notifies exactly like a bar arrival, so the engine path exercised is
  // the real `onWatchedBar` one. Production builds can never reach this: every use of
  // `devFixtureRequested()` is AND-gated with `import.meta.env.DEV`.
  useEffect(() => {
    if (!import.meta.env.DEV || !devFixtureRequested()) return;
    if ((workspace.symbol || '').trim().toUpperCase() !== DEV_FIXTURE_SYMBOL) return;
    const manager = managerRef.current!;
    const inject = () => {
      const nowMs = Date.now();
      const bars = buildDevFixtureBars(nowMs);
      const last = bars[bars.length - 1];
      manager.injectDevFixture(DEV_FIXTURE_SYMBOL, bars, buildDevFixtureQuote(last.close, nowMs));
    };
    inject();
    rtLog('boundary-qa.dev_fixture', `${DEV_FIXTURE_SYMBOL} fixture live (10s top-up)`);
    const timer = window.setInterval(inject, 10_000);
    return () => window.clearInterval(timer);
  }, [workspace.symbol]);

  // ---- DEV-ONLY engine-eval capture (native integration; disabled in production) ----
  // Records the last paper `evaluate` inputs on `window.__dizerLastEngineEval` so a native
  // run can prove ARM reached the engine with the right level/price/permission — a UI badge
  // alone is not engine evidence. Set ONLY when the fixture is requested in a dev build;
  // production (`import.meta.env.DEV === false`) never writes it.
  useEffect(() => {
    if (!import.meta.env.DEV || !devFixtureRequested()) return;
    const w = window as unknown as { __dizerLastEngineEval?: unknown };
    const paper = paperStoreRef.current.engine;
    const record = (entry: {
      symbol: string;
      price: number;
      vwap: number | null;
      armedLevels: readonly { id: string; price: number; direction: unknown; setupPermission: readonly unknown[]; armed: boolean }[];
      atMs: number;
      signal?: unknown;
      rejections?: unknown;
      eventCount?: number;
    }) => {
      w.__dizerLastEngineEval = entry;
    };
    // Wrap once: Terminal owns the only two `evaluate` call sites for armed levels.
    const origEvaluate = paper.evaluate.bind(paper);
    paper.evaluate = ((input: Parameters<typeof origEvaluate>[0]) => {
      const result = origEvaluate(input);
      try {
        record({
          symbol: input.symbol,
          price: input.price,
          vwap: input.vwap,
          armedLevels: input.armedLevels.map((l) => ({
            id: l.id,
            price: l.price,
            direction: l.direction,
            setupPermission: [...(l.setupPermission ?? [])],
            armed: l.armed,
          })),
          atMs: input.atMs,
          // The engine's VERDICT on those inputs: a fired signal or the rejections that
          // refused each setup. Either way this names the level the engine actually ran.
          signal: result.signal
            ? {
                setup: result.signal.setup,
                direction: result.signal.direction,
                keyLevelId: result.signal.keyLevelId,
                keyLevelPrice: result.signal.keyLevelPrice,
                triggerPrice: result.signal.triggerPrice,
              }
            : null,
          rejections: result.rejections.map((r) => ({
            setup: r.setup,
            keyLevelId: r.keyLevelId,
            reasonCode: r.reasonCode,
          })),
          eventCount: result.events.length,
        });
      } catch {
        // Capture must never break evaluation.
      }
      return result;
    }) as typeof paper.evaluate;
    return () => {
      paper.evaluate = origEvaluate;
    };
  }, []);

  // ---- QA harness (env-gated; no effect on normal runs): boot-display symbol(s) ----
  // Exercises the SAME generic display path as typing a ticker — no universe mutation,
  // so boot selection never marks anything MONITORED.
  useEffect(() => {
    const raw = (import.meta.env.VITE_QA_BOOT_SYMBOL as string | undefined) ?? '';
    const symbols = raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (symbols.length === 0) return;
    const timer = window.setTimeout(() => workspace.setSymbol(symbols[0]), 1200);
    return () => window.clearTimeout(timer);
  }, [workspace]);

  // ---- QA harness (env-gated; no effect on normal runs): boot BARS routing pin ----
  // Applies the SAME `setBarsOverride` call the Data Sources BARS control makes, so a
  // headless run genuinely re-routes historical + streaming bars instead of only
  // relabelling the UI. Unset (the normal case) => AUTO exactly as before.
  useEffect(() => {
    const choice = (import.meta.env.VITE_QA_BARS_PROVIDER as string | undefined) ?? '';
    const trimmed = choice.trim();
    if (trimmed.length === 0) return;
    const timer = window.setTimeout(() => {
      rtLog('boundary-qa.bars_pin', `requesting BARS override -> ${trimmed}`);
      void Promise.resolve(dataSources.setBarsOverride(trimmed)).then(() =>
        rtLog('boundary-qa.bars_pin', `BARS override applied -> ${trimmed}`)
      );
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [dataSources]);

  const handleSelectSymbol = useCallback(
    (symbol: string) => {
      // GENERIC selection: ANY valid ticker is activated for display (quotes, bars,
      // history, L1/live) WITHOUT touching the universe and WITHOUT marking it
      // MONITORED. Monitoring remains an explicit user choice in the Ticker Universe.
      workspace.setSymbol(symbol);
    },
    [workspace]
  );

  return (
    <div className="terminal-container">
      <TickerBar
        symbol={workspace.symbol}
        quote={workspace.quote}
        indicators={indicatorState}
        supply={workspace.supply}
        composite={composite}
        dataOpen={dataDrawerOpen}
        onToggleData={() => setDataDrawerOpen((open) => !open)}
        onSelectSymbol={handleSelectSymbol}
      />
      <DataDrawer
        open={dataDrawerOpen}
        onClose={() => setDataDrawerOpen(false)}
        {...dataSources}
      />
      <DizerWorkspace
        view={workspace}
        universe={universeRef.current}
        radar={radarRef.current}
        keyLevels={keyLevelsRef.current}
        indicatorStore={indicatorRef.current}
        indicators={indicatorState}
        radarQuotes={radarQuotes}
        backfill={backfill}
        onSelectSymbol={handleSelectSymbol}
      />
    </div>
  );
};
