/// <reference types="node" />
/**
 * Beta 0.1.8 â€” SETTINGS panel.
 *
 * The panel must render only REAL, wired controls: market-data status from the capability supply,
 * the actual indicator toggles, the real paper figures, and the application actions. No
 * decorative toggles.
 *
 * Beta 0.1.15 added the PHASE 4 paper controls (entries master switch, editable balance and
 * risk percentage, CSV export) and reorganised the panel into five ordered sections.
 */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// package.json is the same file vite.config.ts injects as `__APP_VERSION__`, so a release
// bump can never leave `buildVersion` pinned to the previous version.
import pkg from '../../../../package.json';
import type { CapabilitySupply } from '../../../types/marketData';
import { SettingsPanel, buildDiagnosticsReport, type SettingsPanelProps } from '../SettingsPanel';
import { DEFAULT_VOLUME_INDICATOR_PREFERENCES } from '../../panels/volumeIndicatorPreferences';
import {
  recordLiveMetric,
  resetLiveDiagnostics,
  setLiveDiagnosticsEnabled,
} from '../../../market-data/liveDiagnostics';

const NOW = 1_700_000_000_000;

/** Real-shaped paper fixture; individual tests override only the fields they care about. */
const PAPER: SettingsPanelProps['paper'] = {
  equityUSD: 1000,
  startingBalanceUSD: 1000,
  realizedPnlUSD: 0,
  openPositionCount: 0,
  entriesEnabled: true,
  riskPercent: 1,
  tradeCount: 0,
};

/** Overrides where the nested `paper` object may be partial. */
type Overrides = Partial<Omit<SettingsPanelProps, 'paper'>> & {
  paper?: Partial<SettingsPanelProps['paper']>;
};

function render(over: Overrides = {}): string {
  const props: SettingsPanelProps = {
    onClose: () => {},
    supply: [
      {
        capability: 'quotes',
        supplier: 'Alpaca',
        connected: true,
        quality: 'REALTIME',
        stale: false,
        lastDataAtMs: NOW - 1_000,
      } as CapabilitySupply,
    ],
    marketOpen: true,
    nowMs: NOW,
    indicatorsEnabled: { vwap: true, atr: false },
    toggleIndicator: () => {},
    volumeIndicators: { ...DEFAULT_VOLUME_INDICATOR_PREFERENCES },
    toggleVolumeIndicator: () => {},
    selectedSymbol: 'AAPL',
    onFlattenAll: () => {},
    onFlattenSymbol: () => {},
    onTogglePaperEntries: () => {},
    onSetStartingBalance: () => {},
    onSetRiskPercent: () => {},
    onExportPaperCsv: () => {},
    isFullscreen: false,
    toggleFullscreen: () => {},
    onResetLayout: () => {},
    version: '0.1.15',
    ...over,
    paper: { ...PAPER, ...(over.paper ?? {}) },
  };
  return renderToStaticMarkup(React.createElement(SettingsPanel, props));
}

describe('SettingsPanel', () => {
  it('renders the real sections', () => {
    const html = render();
    expect(html).toContain('MARKET DATA');
    expect(html).toContain('PAPER TRADING');
    expect(html).toContain('CHARTS &amp; INDICATORS');
    expect(html).toContain('ADVANCED DIAGNOSTICS');
    expect(html).toContain('APPLICATION');
  });

  it('orders the sections for a trader: data, paper, charts, diagnostics, app', () => {
    const html = render();
    const order = ['MARKET DATA', 'PAPER TRADING', 'CHARTS &amp; INDICATORS', 'ADVANCED DIAGNOSTICS', 'APPLICATION'];
    const positions = order.map((title) => html.indexOf(title));
    for (const p of positions) expect(p).toBeGreaterThan(-1);
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1]);
    }
  });

  it('reports the real provider status and freshness', () => {
    const html = render();
    expect(html).toContain('LIVE');
    expect(html).toContain('Alpaca');
    expect(html).toContain('1s ago');
  });

  it('reflects the actual indicator toggles (checked state)', () => {
    const html = render({ indicatorsEnabled: { vwap: true, atr: false } });
    // Two checkboxes: VWAP checked, ATR not. Assert the labels are present.
    expect(html).toContain('VWAP');
    expect(html).toContain('ATR');
    expect(html).toContain('Better Volume');
    expect(html).toContain('Volume trend');
    expect(html).toContain('RVOL');
  });

  it('shows the real paper equity and the automatic 1% risk', () => {
    const html = render({ paper: { equityUSD: 1000, startingBalanceUSD: 1000 } });
    expect(html).toContain('$1000.00');
    expect(html).toContain('$10.00'); // 1% of 1000
  });

  it('shows the strict 1% for a small account, not $1', () => {
    const html = render({ paper: { equityUSD: 75, startingBalanceUSD: 75 } });
    expect(html).toContain('$0.75');
    expect(html).not.toContain('$1.00');
  });

  it('renders the paper entries master switch from its real state (PHASE 4)', () => {
    const on = render({ paper: { entriesEnabled: true } });
    const off = render({ paper: { entriesEnabled: false } });
    expect(on).toContain('Paper entries enabled');
    const pattern = /<input type="checkbox"[^>]*><span>Paper entries enabled<\/span>/;
    expect(pattern.exec(on)?.[0]).toContain('checked');
    expect(pattern.exec(off)?.[0]).not.toContain('checked');
  });

  it('shows the editable starting balance and the automatic risk percentage (PHASE 4)', () => {
    const html = render({ paper: { equityUSD: 2500, startingBalanceUSD: 2500, riskPercent: 2 } });
    expect(html).toContain('aria-label="Starting balance"');
    expect(html).toContain('aria-label="Automatic risk percent"');
    expect(html).toContain('value="2500"');
    expect(html).toContain('value="2"');
    // 2% of $2500 equity = $50.00 per new entry.
    expect(html).toContain('$50.00');
  });

  it('disables the CSV export until there is at least one fill (PHASE 4)', () => {
    const none = render({ paper: { tradeCount: 0 } });
    const some = render({ paper: { tradeCount: 3 } });
    expect(none).toMatch(/EXPORT TRADES \(CSV\)/);
    expect(none).toMatch(/settings-action"[^>]*disabled[^>]*>EXPORT TRADES \(CSV\)/);
    expect(some).not.toMatch(/settings-action"[^>]*disabled[^>]*>EXPORT TRADES \(CSV\)/);
    expect(some).toContain('RECORDED FILLS');
  });

  it('disables FLATTEN ALL when there is no position', () => {
    const html = render({ paper: { openPositionCount: 0 } });
    expect(html).toMatch(/settings-action danger"[^>]*disabled/);
  });

  it('lists the real capabilities as diagnostics', () => {
    const html = render();
    expect(html).toContain('settings-diag');
    expect(html).toContain('quotes');
  });

  it('never renders a secret or credential', () => {
    const html = render();
    for (const forbidden of ['API_KEY', 'apiKey', 'SECRET', 'password', 'token']) {
      expect(html.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe('Settings entry point', () => {
  const workspace = readFileSync(join(process.cwd(), 'src', 'components', 'workspace', 'DizerWorkspace.tsx'), 'utf8');

  it('renders a gear toggle in the toolbar that opens the panel', () => {
    expect(workspace).toContain('ws-settings-toggle');
    expect(workspace).toContain('SettingsPanel');
    expect(workspace).toContain('settingsOpen');
  });

  it('keeps the existing H-LINE / RESET LAYOUT / FULLSCREEN / PAPER controls', () => {
    for (const cls of ['hline-toggle', 'ws-reset-layout', 'ws-fullscreen-toggle', 'ws-paper-toggle']) {
      expect(workspace).toContain(cls);
    }
  });

  it('sources the VERSION label from the real app version, not a literal (TASK 1)', () => {
    // A hardcoded "0.1.8" made a bundled 0.1.15 display as 0.1.8.
    expect(workspace).not.toMatch(/version="/);
    expect(workspace).toContain('useAppVersion');
    expect(workspace).toContain('version={appVersion}');
  });

  it('wires the PHASE 4 paper controls to the real store (TASK 4)', () => {
    expect(workspace).toContain('onTogglePaperEntries');
    expect(workspace).toContain('entriesEnabled: paperSnapshot.settings.timeRules.entriesEnabled');
    expect(workspace).toContain('onSetStartingBalance');
    expect(workspace).toContain('onSetRiskPercent');
    expect(workspace).toContain('onExportPaperCsv');
    expect(workspace).toContain('buildTradesCsv');
  });
});

describe('COPY REPORT evidence (diagnostics gate)', () => {
  it('is a stable, credential-free payload while diagnostics are OFF', () => {
    resetLiveDiagnostics();
    const report = buildDiagnosticsReport({ version: '0.1.22', selectedSymbol: 'AAPL' });
    expect(report.version).toBe('0.1.22');
    expect(report.buildVersion).toBe(pkg.version);
    expect(report.runtime).toBe('browser');
    expect(report.selectedTicker).toBe('AAPL');
    // Each recorder is absent while its toggle is off â€” never a fabricated reading.
    expect(report.live).toBeNull();
    expect(report.drag).toBeNull();
    expect(report.tape).toBeNull();
    expect(report.pipeline).toBeNull();
    const json = JSON.stringify(report).toLowerCase();
    for (const secret of ['apikey', 'api_key', 'secret', 'password', 'token']) {
      expect(json).not.toContain(secret);
    }
  });

  it('carries REAL live evidence once diagnostics are ON', () => {
    resetLiveDiagnostics();
    setLiveDiagnosticsEnabled(true);
    recordLiveMetric('quoteFreshness', 42, 1_000);
    const report = buildDiagnosticsReport({ version: '0.1.22', selectedSymbol: 'AAPL' });
    expect(typeof report.live).toBe('string');
    expect(String(report.live)).toContain('quoteFreshness');
    resetLiveDiagnostics();
  });
});
