/// <reference types="node" />
/**
 * REGRESSION COVER — the EMPTY WORKSPACE.
 *
 * The native acceptance failure started here: with no ticker ever chosen, every chart
 * showed `WAITING FOR SYMBOL`, and typing did nothing because the keyboard listener lived
 * inside `CandleChart` — which is NOT mounted in that state. Two things must hold:
 *
 *   1. the empty chart must point at the ticker entry that actually exists (type on a
 *      chart, or Ctrl+K), not at a top-bar input that was removed;
 *   2. the ticker controller must be mounted at the WORKSPACE level, independent of any
 *      chart, so it is listening even while every chart is empty.
 *
 * (2) is checked at the source level because the real proof is a live DOM + WebView2
 * keyboard event, which a server-render test cannot exercise; the source assertion guards
 * against the listener being moved back inside a chart.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TfChartPane } from '../../charts/TfChartPane';
import { SymbolEntryOverlay } from '../../charts/SymbolEntryOverlay';

const ROOT = join(__dirname, '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const emptyPane = () =>
  renderToStaticMarkup(
    <TfChartPane title="1 MINUTE" symbol="" loading={false} bars={[]} supplyItem={null} />
  );

describe('empty workspace — the chart points at the ticker entry that exists', () => {
  it('renders WAITING FOR SYMBOL with a Ctrl+K hint and no top-bar instruction', () => {
    const html = emptyPane();
    expect(html).toContain('WAITING FOR SYMBOL');
    expect(html).toContain('Ctrl+K');
    expect(html.toLowerCase()).not.toContain('top bar');
  });
});

describe('empty workspace — the ticker controller is workspace-level', () => {
  it('DizerWorkspace mounts SymbolEntryController (not a chart)', () => {
    const src = read('src/components/workspace/DizerWorkspace.tsx');
    expect(src).toContain('SymbolEntryController');
    expect(src).toContain('<SymbolEntryController');
  });

  it('CandleChart no longer owns the symbol-entry listener or overlay', () => {
    const src = read('src/components/charts/CandleChart.tsx');
    expect(src).not.toContain('symbolEntryActive');
    expect(src).not.toContain('SymbolEntryOverlay');
  });

  it('TfChartPane no longer mentions the removed top bar', () => {
    const src = read('src/components/charts/TfChartPane.tsx');
    expect(src.toLowerCase()).not.toContain('top bar');
  });
});

describe('key-level editor — one workspace-level selection', () => {
  it('DizerWorkspace owns a single selectedLevelId + owner and clears on symbol change', () => {
    const src = read('src/components/workspace/DizerWorkspace.tsx');
    expect(src).toContain('useState<KeyLevelId | null>(null)');
    expect(src).toContain('selectedLevelOwner');
    expect(src).toContain('onSelectLevel');
    // Clears the selection when the symbol changes (levels are per-symbol).
    expect(src).toMatch(/\[view\.symbol\]/);
  });

  it('CandleChart owns NO local selection state (controlled by the workspace)', () => {
    const src = read('src/components/charts/CandleChart.tsx');
    expect(src).not.toContain('setSelectedLevelId');
    expect(src).not.toContain('useState<KeyLevelId | null>');
    expect(src).toContain('chartOwnsLevelEditor');
  });

  it('the panel context exposes the single selection to every chart', () => {
    const src = read('src/components/workspace/dockview/WorkspacePanelContext.tsx');
    expect(src).toContain('selectedLevelId');
    expect(src).toContain('selectedLevelOwner');
    expect(src).toContain('onSelectLevel');
  });
});

describe('symbol entry overlay renders what is typed', () => {
  it('shows the typed text and stays hidden when closed', () => {
    const open = renderToStaticMarkup(
      <SymbolEntryOverlay input="NVDA" position={{ x: 100, y: 100 }} />
    );
    expect(open).toContain('NVDA');
    expect(open).toContain('symbol-entry-overlay');

    const closed = renderToStaticMarkup(<SymbolEntryOverlay input="NVDA" position={null} />);
    expect(closed).toBe('');
  });
});
