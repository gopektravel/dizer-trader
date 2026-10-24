/**
 * Paper Party — Dizer workspace panel context (Checkpoint A)
 *
 * Dockview mounts panel components through its own portal store, so a panel's
 * React subtree is created lazily, destroyed when the panel is closed, and
 * recreated when it is restored. That makes prop-drilling through Dockview's
 * component registry awkward and — more importantly — makes it tempting to
 * move subscription logic down into panels. This context exists to make the
 * opposite explicit:
 *
 *  - ALL market-data and store subscriptions live ABOVE the Dockview boundary,
 *    in `DizerWorkspace`. This context only carries already-computed values and
 *    already-bound callbacks to the panels.
 *  - A panel that is closed and re-opened therefore re-renders from the same
 *    manager buffers; it can never start, stop, or re-route a subscription.
 *
 * HARD RULE (M7 safety): nothing reachable from this context may call
 * `manager.activateSelection()` or `manager.synchronizeWatchedSymbols()` as a
 * side effect of mounting, unmounting, resizing, dragging, docking, maximizing
 * or closing. The ONLY legitimate caller is an explicit user action that selects
 * a different ticker.
 */

import React, { createContext, useContext } from 'react';
import type { IndicatorState } from '../../../indicators/IndicatorStore';
import type { TradingWorkspaceView } from '../../../hooks/useTradingWorkspaceData';
import type { KeyLevel, KeyLevelId, KeyLevelStore } from '../../../universe/keyLevels';
import type { KeyLevelSetupId } from '../../../universe/keyLevelSetupPermission';
import type { TickerUniverseStore } from '../../../universe/TickerUniverseStore';
import type { RadarDayStore } from '../../../universe/radarDay';
import type { Level1Quote } from '../../../types/marketData';
import type { VolumeIndicatorPreferences } from '../../panels/volumeIndicatorPreferences';

export type IndicatorToggleKey = 'vwap' | 'atr';

/** Bound, symbol-scoped key-level mutations. Each one writes ONLY the store. */
export interface DizerLevelActions {
  create: (price: number) => KeyLevelId | null;
  updatePrice: (levelId: KeyLevelId, price: number) => void;
  setEnabled: (levelId: KeyLevelId, enabled: boolean) => void;
  setLabel: (levelId: KeyLevelId, label: string) => void;
  remove: (levelId: KeyLevelId) => void;
  setArmed: (levelId: KeyLevelId, armed: boolean) => void;
  setSetupPermission: (levelId: KeyLevelId, setups: readonly KeyLevelSetupId[]) => void;
}

export interface DizerPanelsValue {
  /** Normalized manager view for the SELECTED symbol (read-only snapshot). */
  view: TradingWorkspaceView;
  universe: TickerUniverseStore;
  /**
   * Session-scoped RADAR membership for the CURRENT US trading date. Separate from the
   * universe (which also holds strategy configuration and key levels) so expiring the
   * radar can never destroy either.
   */
  radar: RadarDayStore;
  keyLevels: KeyLevelStore;
  /**
   * Latest REAL quote per RADAR symbol, assembled from the manager's existing read API
   * by `useRadarQuotes`. A symbol with no entry here renders an honest unavailable cell;
   * nothing is fetched or fabricated to fill it in.
   */
  radarQuotes: Readonly<Record<string, Level1Quote>>;
  /**
   * Per-symbol ATR for the RADAR proximity readout, supplied only where a reliable ATR
   * genuinely exists (today: the displayed symbol's indicator value).
   *
   * It is a MAP, not a single number, and the radar degrades honestly per symbol: an entry
   * that is missing leaves that symbol on a percentage measure with `basis: 'PERCENT'`
   * rather than a fabricated ATR multiple. Nothing about MONITORING depends on this — an
   * armed level is measured with or without it.
   */
  radarAtrBySymbol: Readonly<Record<string, number | null>>;
  /** Explicit user action: select a different ticker for display. */
  onSelectSymbol: (symbol: string) => void;
  /** Open or focus the Paper panel. */
  onOpenPaper: () => void;

  /**
   * WORKSPACE-LEVEL KEY-LEVEL SELECTION (single editor across all charts).
   *
   * The selected level id is shared by every chart so the line is highlighted everywhere,
   * but only ONE chart renders the editor: the one the user last selected on
   * (`selectedLevelOwner`, identified by the chart's timeframe label). This is what stops
   * the same level from opening three editors at once.
   */
  selectedLevelId: KeyLevelId | null;
  selectedLevelOwner: string | null;
  /** Report a selection change from a chart. `owner` is that chart's label. */
  onSelectLevel: (levelId: KeyLevelId | null, owner: string) => void;

  /** Key levels for the SELECTED symbol only, straight from the store. */
  levels: KeyLevel[];
  indicators: IndicatorState;
  indicatorsEnabled: Record<IndicatorToggleKey, boolean>;
  toggleIndicator: (key: IndicatorToggleKey) => void;

  /** H-LINE tool engagement — shared by all three chart panels (M7 behavior). */
  hlineActive: boolean;
  setHlineActive: (active: boolean) => void;
  levelActions: DizerLevelActions;

  /**
   * Intraday volume-indicator preferences (1-minute chart): VMOM / RVOL / Better Volume and
   * the VMOM sensitivity. Presentation only; persisted by the workspace.
   */
  volumeIndicators: VolumeIndicatorPreferences;
  toggleVolumeIndicator: (key: 'vmom' | 'rvol' | 'betterVolume') => void;

  /**
   * Active paper stop legs for the SELECTED symbol (for chart rendering + drag editing).
   * Empty array when no position is open. Each leg carries its id, price, direction and quantity.
   */
  paperStopLegs: ReadonlyArray<{ legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number }>;
  /** Commit a paper stop price change through the engine. Returns { ok, error? }. */
  onUpdatePaperStop: (updates: ReadonlyArray<{ legId: string; stopPrice: number }>) => { ok: boolean; error?: string };
}

const DizerPanelsContext = createContext<DizerPanelsValue | null>(null);

export const DizerPanelsProvider: React.FC<{
  value: DizerPanelsValue;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <DizerPanelsContext.Provider value={value}>{children}</DizerPanelsContext.Provider>
);

/**
 * Read the workspace value from inside a Dockview panel. Throws rather than
 * returning a partial value so a mis-wired panel fails loudly in development
 * instead of silently rendering an empty chart.
 */
export function useDizerPanels(): DizerPanelsValue {
  const value = useContext(DizerPanelsContext);
  if (!value) {
    throw new Error('useDizerPanels must be used inside <DizerPanelsProvider>');
  }
  return value;
}
