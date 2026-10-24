/**
 * Paper Party — SETTINGS panel.
 *
 * The panel must render only REAL, wired controls: market-data status from the capability
 * supply, the actual indicator toggles, the real paper figures, and the application actions.
 * No decorative toggles.
 *
 * Beta 0.1.15 (improvement session) reorganised the panel into five purpose-named sections,
 * in the order a trader needs them:
 *
 *   MARKET DATA          — is the feed live?
 *   PAPER TRADING        — the account: enable, balance, risk, equity, export, flatten
 *   CHARTS & INDICATORS  — what the charts draw
 *   ADVANCED DIAGNOSTICS — opt-in, bounded recorders (OFF by default)
 *   APPLICATION          — fullscreen, layout, version
 *
 * The Paper Trading section became a real settings surface: an entries master switch, an
 * editable starting balance (confirmed once the account has activity), an editable automatic
 * risk percentage, and a CSV export of the recorded fills.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { CapabilitySupply } from '../../types/marketData';
import type { VolumeIndicatorPreferences } from '../panels/volumeIndicatorPreferences';
import type { IndicatorToggleKey } from './dockview/WorkspacePanelContext';
import { autoRiskBudgetForEquity } from '../../paper/engine';
import {
  clampRiskPercent,
  needsStartingBalanceConfirmation,
  parseMoneyInput,
  parsePercentInput,
} from '../../paper/settingsEdit';
import { marketDataStatus, formatAge } from './marketDataStatus';
import {
  liveDiagnosticsEnabled,
  liveDiagnosticsSummary,
  setLiveDiagnosticsEnabled,
} from '../../market-data/liveDiagnostics';
import { dragDiagnosticsEnabled, dragDiagnosticsSnapshot, setDragDiagnosticsEnabled } from '../charts/dragDiagnostics';
import { tsAuditEnabled, tsAuditSnapshot, setTsAuditEnabled } from '../../market-data/tsPipelineAudit';
import { auditEnabled, auditSnapshot, setAuditEnabled } from '../../market-data/livePipelineAudit';
import { buildAppVersion, isTauri } from '../../lib/appVersion';

/**
 * The COPY REPORT payload: a bounded, credential-free snapshot for native acceptance.
 *
 * `version` is the RUNTIME value (Tauri `getVersion()` in the packaged app); `buildVersion`
 * is the constant Vite baked into this bundle. If the two disagree, the running executable
 * is stale; `runtime` distinguishes the packaged app from a browser/dev session.
 *
 * Each recorder contributes ONLY while its own toggle is on, so the payload can never carry
 * a fabricated reading. With diagnostics OFF the whole payload is still a useful, stable
 * shape (version/buildVersion/runtime/selection) — it just has no measurements.
 */
export function buildDiagnosticsReport(input: {
  version: string;
  selectedSymbol: string;
}): Record<string, unknown> {
  return {
    version: input.version,
    buildVersion: buildAppVersion(),
    runtime: isTauri() ? 'tauri' : 'browser',
    selectedTicker: input.selectedSymbol,
    live: liveDiagnosticsEnabled() ? liveDiagnosticsSummary() : null,
    drag: dragDiagnosticsEnabled() ? dragDiagnosticsSnapshot() : null,
    tape: tsAuditEnabled() ? tsAuditSnapshot() : null,
    pipeline: auditEnabled() ? auditSnapshot() : null,
  };
}

export interface SettingsPanelProps {
  onClose: () => void;
  /** Market data (REAL capability supply + session phase). */
  supply: readonly CapabilitySupply[];
  marketOpen: boolean;
  nowMs: number;
  /** Charts & indicators. */
  indicatorsEnabled: Record<IndicatorToggleKey, boolean>;
  toggleIndicator: (key: IndicatorToggleKey) => void;
  volumeIndicators: VolumeIndicatorPreferences;
  toggleVolumeIndicator: (key: 'vmom' | 'rvol' | 'betterVolume') => void;
  /** Paper trading (REAL snapshot). */
  paper: {
    equityUSD: number;
    startingBalanceUSD: number;
    realizedPnlUSD: number;
    openPositionCount: number;
    /** Master switch for NEW paper entries. Exits and management stay live. */
    entriesEnabled: boolean;
    /** Automatic per-entry risk, as a percent of current equity. */
    riskPercent: number;
    /** Recorded fills, so the CSV export can be enabled only when there is something to export. */
    tradeCount: number;
  };
  selectedSymbol: string;
  onFlattenAll: () => void;
  onFlattenSymbol: () => void;
  /** Flip the paper entries master switch (blocks new orders; keeps positions and history). */
  onTogglePaperEntries: () => void;
  /** Set the paper starting balance. Confirmed by the UI once the account has activity. */
  onSetStartingBalance: (value: number) => void;
  /** Set the automatic per-entry risk percentage. */
  onSetRiskPercent: (value: number) => void;
  /** Download the recorded paper fills as CSV. */
  onExportPaperCsv: () => void;
  /** Application. */
  isFullscreen: boolean;
  toggleFullscreen: () => void;
  onResetLayout: () => void;
  /** Diagnostic version string. */
  version: string;
}

const money = (value: number) => `$${value.toFixed(2)}`;

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="settings-section">
    <h3 className="settings-section-title">{title}</h3>
    {children}
  </section>
);

const Row: React.FC<{ label: string; value: React.ReactNode; hint?: string }> = ({ label, value, hint }) => (
  <div className="settings-row" title={hint}>
    <span className="settings-row-label">{label}</span>
    <span className="settings-row-value">{value}</span>
  </div>
);

const Toggle: React.FC<{
  label: string;
  checked: boolean;
  onChange: () => void;
  hint?: string;
}> = ({ label, checked, onChange, hint }) => (
  <label className="settings-toggle" title={hint}>
    <input type="checkbox" checked={checked} onChange={onChange} />
    <span>{label}</span>
  </label>
);

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  onClose,
  supply,
  marketOpen,
  nowMs,
  indicatorsEnabled,
  toggleIndicator,
  volumeIndicators,
  toggleVolumeIndicator,
  paper,
  selectedSymbol,
  onFlattenAll,
  onFlattenSymbol,
  onTogglePaperEntries,
  onSetStartingBalance,
  onSetRiskPercent,
  onExportPaperCsv,
  isFullscreen,
  toggleFullscreen,
  onResetLayout,
  version,
}) => {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest('.settings-panel') && !e.target.closest('.ws-settings-toggle')) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [onClose]);

  const status = marketDataStatus({ supply, marketOpen, nowMs });
  const autoRisk = autoRiskBudgetForEquity(paper.equityUSD, paper.riskPercent);

  // Beta 0.1.9: opt-in live-market diagnostics. The state is local so the Settings panel can
  // show it immediately; the recorder itself owns the OFF-by-default behaviour.
  const [diagnosticsEnabled, setDiagnosticsEnabled] = useState(() => liveDiagnosticsEnabled());
  useEffect(() => {
    setLiveDiagnosticsEnabled(diagnosticsEnabled);
  }, [diagnosticsEnabled]);
  const diagnosticsSummary = diagnosticsEnabled
    ? liveDiagnosticsSummary() ?? 'Recording is on; no samples yet.'
    : 'Diagnostics are off. Nothing is measured until you switch them on.';

  // ── Paper Trading edits (Phase 4) ─────────────────────────────────────────
  // Drafts are LOCAL: a half-typed number is never written to the engine. A change that
  // would alter existing paper state (an open position, history, or a non-zero realized
  // P&L) is held in `pendingBalance` until the trader confirms it.
  const [balanceDraft, setBalanceDraft] = useState(() => String(paper.startingBalanceUSD));
  const [riskDraft, setRiskDraft] = useState(() => String(paper.riskPercent));
  const [pendingBalance, setPendingBalance] = useState<number | null>(null);
  const [paperNote, setPaperNote] = useState<string | null>(null);

  const balanceAffectsState = needsStartingBalanceConfirmation(
    paper.realizedPnlUSD,
    paper.openPositionCount,
    paper.tradeCount
  );

  const submitBalance = () => {
    const parsed = parseMoneyInput(balanceDraft);
    if (parsed === null) {
      setPaperNote('Starting balance must be a positive amount.');
      return;
    }
    if (balanceAffectsState) {
      setPendingBalance(parsed);
      setPaperNote(null);
      return;
    }
    onSetStartingBalance(parsed);
    setBalanceDraft(String(parsed));
    setPaperNote(`Starting balance set to ${money(parsed)}.`);
  };

  const confirmBalance = () => {
    if (pendingBalance === null) return;
    onSetStartingBalance(pendingBalance);
    setBalanceDraft(String(pendingBalance));
    setPaperNote(
      `Starting balance set to ${money(pendingBalance)}. Open positions, stops and history are unchanged.`
    );
    setPendingBalance(null);
  };

  const submitRisk = () => {
    const parsed = parsePercentInput(riskDraft);
    if (parsed === null) {
      setPaperNote('Risk must be greater than 0% and at most 100%.');
      return;
    }
    onSetRiskPercent(clampRiskPercent(parsed));
    setRiskDraft(String(parsed));
    setPaperNote(`Automatic risk set to ${parsed}% of equity for future entries.`);
  };

  return (
    <div className="settings-panel" ref={ref} role="dialog" aria-label="Settings">
      <div className="settings-header">
        <span className="settings-title">SETTINGS</span>
        <button className="settings-close" onClick={onClose} title="CLOSE (Esc)" aria-label="Close settings">
          ×
        </button>
      </div>

      <div className="settings-body">
        <Section title="MARKET DATA">
          <Row label="STATUS" value={<span className={`settings-status settings-status-${status.level}`}>{status.label}</span>} hint={status.detail} />
          <Row label="PROVIDER" value={status.supplier ?? '—'} />
          <Row label="LAST UPDATE" value={status.ageMs === null ? '—' : `${formatAge(status.ageMs)} ago`} />
          <Row label="FRESHNESS" value={status.ageMs === null ? 'no data' : status.ageMs <= 20_000 ? 'fresh' : 'held'} />
          <div className="settings-detail">{status.detail}</div>
          {status.capabilities.length > 0 && (
            <div className="settings-diag">
              {status.capabilities.map((c) => (
                <div key={c.capability} className="settings-diag-row">
                  <span>{c.capability}</span>
                  <span className={`settings-status settings-status-${c.level}`}>{c.level}</span>
                  <span>{c.supplier ?? '—'}</span>
                  <span>{c.ageMs === null ? '—' : formatAge(c.ageMs)}</span>
                </div>
              ))}
            </div>
          )}
        </Section>

        <Section title="PAPER TRADING">
          <Toggle
            label="Paper entries enabled"
            checked={paper.entriesEnabled}
            onChange={onTogglePaperEntries}
            hint="Master switch for NEW paper entries. Turning it off blocks new orders immediately but never closes a position, cancels a stop, or deletes history."
          />
          <Row label="EQUITY" value={money(paper.equityUSD)} hint="Starting balance + realized P&L + open position P&L." />
          <Row
            label="STARTING BALANCE"
            value={
              <span className="settings-inline-edit">
                <input
                  className="settings-input"
                  type="number"
                  min={1}
                  step={0.01}
                  value={balanceDraft}
                  onChange={(e) => setBalanceDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submitBalance(); }}
                  aria-label="Starting balance"
                />
                <button className="settings-action" onClick={submitBalance} title="Apply the new starting balance">SET</button>
              </span>
            }
            hint="The explicit paper starting balance. Changing it changes equity and the auto-risk for future entries; it never touches open positions or history."
          />
          <Row
            label="AUTO RISK"
            value={
              <span className="settings-inline-edit">
                <input
                  className="settings-input"
                  type="number"
                  min={0.01}
                  max={100}
                  step={0.1}
                  value={riskDraft}
                  onChange={(e) => setRiskDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submitRisk(); }}
                  aria-label="Automatic risk percent"
                />
                <span className="settings-unit">% of equity</span>
                <button className="settings-action" onClick={submitRisk} title="Apply the new automatic risk percentage">SET</button>
              </span>
            }
            hint="Each NEW paper entry risks this percentage of current equity. An already-open position is never resized."
          />
          <Row label="RISK PER NEW ENTRY" value={money(autoRisk)} hint="This percentage of current equity, rounded to the cent." />
          <Row label="REALIZED P&L" value={money(paper.realizedPnlUSD)} />
          <Row label="OPEN POSITIONS" value={String(paper.openPositionCount)} />
          <Row label="RECORDED FILLS" value={String(paper.tradeCount)} />

          {pendingBalance !== null && (
            <div className="settings-note settings-note-warn">
              <div>
                Change the starting balance to <strong>{money(pendingBalance)}</strong>? This changes equity and the
                auto-risk of <em>future</em> entries. Open positions, stop legs and recorded history are
                <strong> not</strong> altered.
              </div>
              <div className="settings-actions">
                <button className="settings-action" onClick={confirmBalance} title="Confirm the starting-balance change">CONFIRM</button>
                <button className="settings-action" onClick={() => setPendingBalance(null)} title="Keep the current starting balance">CANCEL</button>
              </div>
            </div>
          )}

          {paperNote && <div className="settings-detail">{paperNote}</div>}

          <div className="settings-actions">
            <button
              className="settings-action"
              disabled={paper.tradeCount === 0}
              onClick={onExportPaperCsv}
              title={paper.tradeCount === 0
                ? 'No paper fills recorded yet.'
                : 'Download the recorded paper fills as a CSV file (fees are not modelled by this engine).'}
            >
              EXPORT TRADES (CSV)
            </button>
            <button
              className="settings-action danger"
              disabled={paper.openPositionCount === 0}
              onClick={onFlattenAll}
              title="Flatten every open paper position. Paper only — no broker call."
            >
              FLATTEN ALL PAPER
            </button>
            <button
              className="settings-action"
              disabled={!selectedSymbol}
              onClick={onFlattenSymbol}
              title={selectedSymbol ? `Flatten the paper position for ${selectedSymbol}. Paper only.` : 'No symbol selected'}
            >
              FLATTEN {selectedSymbol || '—'}
            </button>
          </div>
        </Section>

        <Section title="CHARTS & INDICATORS">
          <Toggle label="VWAP" checked={indicatorsEnabled.vwap} onChange={() => toggleIndicator('vwap')} hint="Show the session VWAP line on the charts." />
          <Toggle label="ATR" checked={indicatorsEnabled.atr} onChange={() => toggleIndicator('atr')} hint="Show the ATR(14) readout." />
          <Toggle label="Better Volume" checked={volumeIndicators.betterVolume} onChange={() => toggleVolumeIndicator('betterVolume')} hint="Highlight unusually heavy 1-minute volume bars." />
          <Toggle label="Volume trend" checked={volumeIndicators.vmom} onChange={() => toggleVolumeIndicator('vmom')} hint="Show the participation trend (INCREASING / FLAT / DECREASING)." />
          <Toggle label="RVOL" checked={volumeIndicators.rvol} onChange={() => toggleVolumeIndicator('rvol')} hint="Show the conventional time-of-day relative volume line." />
        </Section>

        <Section title="ADVANCED DIAGNOSTICS">
          <Toggle
            label="Live-market diagnostics"
            checked={diagnosticsEnabled}
            onChange={() => setDiagnosticsEnabled((v) => !v)}
            hint="Opt-in recorders for market-data ages, chart repaints and drag gestures. Off by default; nothing is measured until you switch them on."
          />
          <div className="settings-detail">{diagnosticsSummary}</div>
          <div className="settings-diag">
            <div className="settings-actions">
              <button className="settings-action" onClick={() => {
                const report = buildDiagnosticsReport({ version, selectedSymbol });
                navigator.clipboard?.writeText(JSON.stringify(report, null, 2)).catch(() => {});
              }} title="Copy a bounded diagnostic snapshot (no credentials, no quotes)">COPY REPORT</button>
              <button className="settings-action" onClick={() => {
                setLiveDiagnosticsEnabled(false); setDragDiagnosticsEnabled(false); setTsAuditEnabled(false); setAuditEnabled(false);
                setDiagnosticsEnabled(false);
              }} title="Reset all diagnostic counters to zero and switch recording off">RESET COUNTERS</button>
            </div>
          </div>
        </Section>

        <Section title="APPLICATION">
          <Row label="FULLSCREEN" value={isFullscreen ? 'ON' : 'OFF'} />
          <div className="settings-actions">
            <button className="settings-action" onClick={toggleFullscreen} title="Toggle fullscreen (F11).">
              {isFullscreen ? 'EXIT FULLSCREEN' : 'ENTER FULLSCREEN'}
            </button>
            <button className="settings-action" onClick={onResetLayout} title="Restore the default workspace layout.">
              RESET LAYOUT
            </button>
          </div>
          <div className="settings-detail">
            <div><kbd>F11</kbd> toggle fullscreen · <kbd>Esc</kbd> exit fullscreen</div>
            <div><kbd>Ctrl+K</kbd> ticker entry · double-click a chart to reset the view</div>
          </div>
          <Row label="VERSION" value={version} />
        </Section>
      </div>
    </div>
  );
};
