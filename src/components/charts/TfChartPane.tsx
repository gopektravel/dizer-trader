/**
 * Paper Party — Timeframe chart pane (header correction)
 *
 * Framed reusable pane for one of the three workspace charts (DAILY / 10 MIN / 1 MIN).
 * It shows an honest state (waiting for symbol / loading / unavailable / stale / error /
 * no data) and renders the memoized `CandleChart` only when real bars exist.
 *
 * NO HEADER HERE, DELIBERATELY. This pane used to render its own `.chart-header` row
 * (timeframe + symbol chip + `NO SYMBOL` + data state + `DERIVED FROM 1M`) directly
 * UNDERNEATH the Dockview tab that already printed the timeframe — so each chart showed
 * `10 MIN` twice and spent a whole row on plumbing. The chart's single compact header is
 * now the tab in `dockview/tabs.tsx` (headline + status badge + feed pill + MAXIMIZE),
 * which leaves this component PURE PLOT: candles, VWAP, key levels, honest state.
 * Nothing is lost by the move — `chartHeader.ts` still decides the hierarchy and the
 * provenance sentence still reaches the user, in the badge tooltip.
 *
 * NOT RESTORED: the dashed current-price line and its price label stay removed. Nothing
 * in this pass re-adds a horizontal line to the plot.
 *
 * M7: key levels + the H-LINE tool are forwarded straight through to `CandleChart`
 * (dumb pass-through — the pane holds no level state; the store is the source of truth).
 */

import React from 'react';
import type { CandleBar, CapabilitySupply } from '../../types/marketData';
import type { KeyLevel, KeyLevelId } from '../../universe/keyLevels';
import type { KeyLevelSetupId } from '../../universe/keyLevelSetupPermission';
import type { VwapPoint } from '../../indicators/calculations';
import type { Volume1mOverlay } from './volume1mOverlay';
import { CandleChart } from '../charts/CandleChart';
import { chartEmptyState, loadingDetail } from '../charts/chartEmptyState';

interface TfChartPaneProps {
  /**
   * Compact timeframe label, e.g. 'DAILY' / '10 MIN' / '1 MIN'. Used as the plot's own
   * `CandleChart` label; the HEADER copy is owned by `dockview/tabs.tsx`.
   */
  title: string;
  symbol: string;
  loading: boolean;
  bars: CandleBar[];
  supplyItem: CapabilitySupply | null;
  maxCandles?: number;
  shadePremarket?: boolean;
  /** Key levels for THIS symbol (M7). */
  keyLevels?: KeyLevel[];
  /**
   * 1-MINUTE-ONLY volume indicators (Volume Confirmation + RVOL).
   *
   * Forwarded verbatim by this pane, which holds no volume state of its own — it is a dumb
   * pass-through, exactly like `indicatorOverlay`. It appears here so a caller cannot reach
   * past the pane into `CandleChart`, and so the 1-minute-only rule has one visible home:
   * only the `chart-1m` caller sets this prop.
   */
  volumeOverlay?: Volume1mOverlay | null;
  indicatorOverlay?: {
    vwapPoints?: VwapPoint[];
    vwapValue?: number | null;
    vwapEnabled?: boolean;
    showVwap?: boolean;
    atrValue?: number | null;
    atrEnabled?: boolean;
    showAtr?: boolean;
    onToggleVwap?: () => void;
    onToggleAtr?: () => void;
    showVmom?: boolean;
    showRvol?: boolean;
    onToggleVmom?: () => void;
    onToggleRvol?: () => void;
  };
  /** H-LINE tool engaged (M7). */
  hlineActive?: boolean;
  onCreateLevel?: (price: number) => KeyLevelId | null | void;
  onUpdateLevelPrice?: (levelId: KeyLevelId, price: number) => void;
  onSetLevelEnabled?: (levelId: KeyLevelId, enabled: boolean) => void;
  onSetLevelLabel?: (levelId: KeyLevelId, label: string) => void;
  onDeleteLevel?: (levelId: KeyLevelId) => void;
  setHlineActive?: (active: boolean) => void;
  onSetArmed?: (levelId: KeyLevelId, armed: boolean) => void;
  onSetSetupPermission?: (levelId: KeyLevelId, setups: readonly KeyLevelSetupId[]) => void;
  /** Workspace-level single selection (see `DizerPanelsValue`). */
  selectedLevelId?: KeyLevelId | null;
  selectedLevelOwner?: string | null;
  onSelectLevel?: (levelId: KeyLevelId | null, owner: string) => void;
  /** Active paper stop legs for chart rendering + drag editing. */
  paperStopLegs?: ReadonlyArray<{ legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number }>;
  onUpdatePaperStop?: (updates: ReadonlyArray<{ legId: string; stopPrice: number }>) => { ok: boolean; error?: string };
}

export const TfChartPane: React.FC<TfChartPaneProps> = ({
  title,
  symbol,
  loading,
  bars,
  supplyItem,
  maxCandles,
  shadePremarket,
  keyLevels,
  indicatorOverlay,
  volumeOverlay,
  hlineActive,
  onCreateLevel,
  onUpdateLevelPrice,
  onSetLevelEnabled,
  onSetLevelLabel,
  onDeleteLevel,
  setHlineActive,
  onSetArmed,
  onSetSetupPermission,
  selectedLevelId,
  selectedLevelOwner,
  onSelectLevel,
  paperStopLegs,
  onUpdatePaperStop,
}) => (
  // Pure plot. The ONE compact header for this chart — headline, status badge and feed
  // pill — is the Dockview tab in `dockview/tabs.tsx`, so the timeframe is printed once
  // per chart and 24px of the plot's height goes back to the plot.
  <div className="chart-pane">
    <PaneBody
      symbol={symbol}
      title={title}
      loading={loading}
      bars={bars}
      supplyItem={supplyItem}
      maxCandles={maxCandles}
      shadePremarket={shadePremarket}
      keyLevels={keyLevels}
      indicatorOverlay={indicatorOverlay}
      volumeOverlay={volumeOverlay}
      hlineActive={hlineActive}
      onCreateLevel={onCreateLevel}
      onUpdateLevelPrice={onUpdateLevelPrice}
      onSetLevelEnabled={onSetLevelEnabled}
      onSetLevelLabel={onSetLevelLabel}
      onDeleteLevel={onDeleteLevel}
      setHlineActive={setHlineActive}
      onSetArmed={onSetArmed}
      onSetSetupPermission={onSetSetupPermission}
      selectedLevelId={selectedLevelId}
      selectedLevelOwner={selectedLevelOwner}
      onSelectLevel={onSelectLevel}
      paperStopLegs={paperStopLegs}
      onUpdatePaperStop={onUpdatePaperStop}
    />
  </div>
);

const PaneBody: React.FC<{
  symbol: string;
  title: string;
  loading: boolean;
  bars: CandleBar[];
  supplyItem: CapabilitySupply | null;
  maxCandles?: number;
  shadePremarket?: boolean;
  keyLevels?: KeyLevel[];
  /** 1-minute-only; forwarded verbatim. See `TfChartPaneProps`. */
  volumeOverlay?: Volume1mOverlay | null;
  indicatorOverlay?: {
    vwapPoints?: VwapPoint[];
    vwapValue?: number | null;
    vwapEnabled?: boolean;
    showVwap?: boolean;
    atrValue?: number | null;
    atrEnabled?: boolean;
    showAtr?: boolean;
    onToggleVwap?: () => void;
    onToggleAtr?: () => void;
    showVmom?: boolean;
    showRvol?: boolean;
    onToggleVmom?: () => void;
    onToggleRvol?: () => void;
  };
  hlineActive?: boolean;
  onCreateLevel?: (price: number) => KeyLevelId | null | void;
  onUpdateLevelPrice?: (levelId: KeyLevelId, price: number) => void;
  onSetLevelEnabled?: (levelId: KeyLevelId, enabled: boolean) => void;
  onSetLevelLabel?: (levelId: KeyLevelId, label: string) => void;
  onDeleteLevel?: (levelId: KeyLevelId) => void;
  setHlineActive?: (active: boolean) => void;
  onSetArmed?: (levelId: KeyLevelId, armed: boolean) => void;
  onSetSetupPermission?: (levelId: KeyLevelId, setups: readonly KeyLevelSetupId[]) => void;
  selectedLevelId?: KeyLevelId | null;
  selectedLevelOwner?: string | null;
  onSelectLevel?: (levelId: KeyLevelId | null, owner: string) => void;
  /** Active paper stop legs for chart rendering + drag editing. */
  paperStopLegs?: ReadonlyArray<{ legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number }>;
  onUpdatePaperStop?: (updates: ReadonlyArray<{ legId: string; stopPrice: number }>) => { ok: boolean; error?: string };
}> = ({
  symbol,
  title,
  loading,
  bars,
  supplyItem,
  maxCandles,
  shadePremarket,
  keyLevels,
  indicatorOverlay,
  volumeOverlay,
  hlineActive,
  onCreateLevel,
  onUpdateLevelPrice,
  onSetLevelEnabled,
  onSetLevelLabel,
  onDeleteLevel,
  setHlineActive,
  onSetArmed,
  onSetSetupPermission,
  selectedLevelId,
  selectedLevelOwner,
  onSelectLevel,
  paperStopLegs,
  onUpdatePaperStop,
}) => {
  if (!symbol) {
    return (
      <div className="chart-svg-wrap" style={{ height: '100%' }}>
        {/* The workspace owns ticker entry now (type on any chart, or Ctrl+K), so the
            empty chart points at that rather than at a top-bar input that no longer exists. */}
        <StateOverlay
          tone="muted"
          text="WAITING FOR SYMBOL"
          detail="Type a ticker on any chart, or press Ctrl+K."
        />
      </div>
    );
  }
  if (loading) {
    return (
      <div className="chart-svg-wrap" style={{ height: '100%' }}>
        <StateOverlay tone="cyan" text="LOADING…" detail={loadingDetail(supplyItem)} />
      </div>
    );
  }
  if (bars.length === 0) {
    const state = chartEmptyState(symbol, loading, supplyItem);
    return (
      <div className="chart-svg-wrap" style={{ height: '100%' }}>
        <StateOverlay tone={state.tone} text={state.text} detail={state.detail} />
      </div>
    );
  }
  return (
    <CandleChart
      key={symbol}
      symbol={symbol}
      bars={bars}
      label={title}
      maxCandles={maxCandles}
      keyLevels={keyLevels}
      indicatorOverlay={indicatorOverlay}
      volumeOverlay={volumeOverlay}
      shadePremarket={shadePremarket}
      hlineActive={hlineActive}
      onCreateLevel={onCreateLevel}
      onUpdateLevelPrice={onUpdateLevelPrice}
      onSetLevelEnabled={onSetLevelEnabled}
      onSetLevelLabel={onSetLevelLabel}
      onDeleteLevel={onDeleteLevel}
      setHlineActive={setHlineActive}
      onSetArmed={onSetArmed}
      onSetSetupPermission={onSetSetupPermission}
      selectedLevelId={selectedLevelId}
      selectedLevelOwner={selectedLevelOwner}
      onSelectLevel={onSelectLevel}
      paperStopLegs={paperStopLegs}
      onUpdatePaperStop={onUpdatePaperStop}
    />
  );
};

const StateOverlay: React.FC<{ tone: 'muted' | 'cyan' | 'red'; text: string; detail?: string | null }> = ({
  tone,
  text,
  detail,
}) => {
  const color =
    tone === 'cyan'
      ? 'var(--color-cyan)'
      : tone === 'red'
        ? 'var(--color-red)'
        : 'var(--text-muted)';
  return (
    <div className="chart-state" role="status" aria-live="polite">
      <span className="chart-state-text" style={{ color }}>
        {text}
      </span>
      {detail ? (
        // The reason, so an empty chart is never a dead end. Kept to one line and
        // selectable via the title attribute; it is diagnostic text, not chrome.
        <span className="chart-state-detail" title={detail}>
          {detail}
        </span>
      ) : null}
    </div>
  );
};

