/**
 * RADAR proximity QA FIXTURES — the fixtures themselves are asserted.
 *
 * A fixture gallery is only worth anything if it really produces one row per band. This
 * test renders the gallery and checks that each intended band appears, that the two-armed
 * level row reports both levels, and — most importantly — that the gallery is clearly
 * labelled as fixed data so a screenshot taken of it can never be mistaken for live data.
 *
 * It also pins the fact that the gallery and the live table share `LevelProximity`, so the
 * cell under review is the production cell.
 */

import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RadarProximityGallery, LevelProximity } from '../RadarProximityGallery';
import { summarizeKeyLevels } from '../../../universe/keyLevels';

const html = renderToStaticMarkup(React.createElement(RadarProximityGallery));
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('proximity fixture gallery', () => {
  it('is labelled as fixture data, not live data', () => {
    expect(html).toContain('QA FIXTURES');
    expect(html).toContain('FIXED NUMBERS, NOT LIVE DATA');
    // The disclaimer states the thing a reader must not get wrong.
    expect(html).toContain('not a signal');
  });

  it('renders one row per intended proximity case', () => {
    for (const symbol of ['AAPL', 'MSFT', 'NVDA', 'XYZ', 'TQQQ', 'AMD', 'TSLA', 'META']) {
      expect(html).toContain(`class="mon-sym font-mono">${symbol}`);
    }
    expect(html.match(/radar-row-fixture/g) ?? []).toHaveLength(8);
  });

  it('demonstrates every proximity band the live cell can paint', () => {
    // FAR, APPROACHING, NEAR, VERY_NEAR and AT_LEVEL all appear, so the screenshot proves
    // the five states are visually distinguishable.
    for (const band of ['FAR', 'APPROACHING', 'NEAR', 'VERY_NEAR', 'AT_LEVEL']) {
      expect(html).toContain(`data-band="${band}"`);
    }
  });

  it('shows a symbol with TWO armed levels without discarding either', () => {
    const tqqq = html.split('TQQQ')[1] ?? '';
    expect(tqqq).toContain('radar-level-count');
    // Nearest is 512.00; the second armed level is still surfaced in the tooltip.
    expect(html).toContain('Level: 512.00');
    expect(html).toContain('Armed levels: 2');
    expect(html).toContain('second armed level');
  });

  it('includes the honest no-ATR and no-key-levels rows', () => {
    expect(html).toContain('unavailable (no reliable ATR');
    // "No levels exist" and "levels exist and the user chose not to arm them" are
    // DIFFERENT situations, so the fixtures prove both are distinguished rather than
    // collapsed into one "no level" answer.
    expect(html).toContain('NO LEVELS');
    expect(html).toContain('NONE ARMED');
    expect(html).toContain('No armed key level');
  });

  it('prints the canonical arming summary, never a bare ticker-level ARMED', () => {
    // Every row states its arming as counted from its own KEY LEVELS.
    expect(html).toContain('1 ARMED');
    expect(html).toContain('2 ARMED');
    // Ticker state is TRACKED only; there is no ARMED state for a ticker anywhere.
    expect(html).toContain('TRACKED');
    const visible = flat(html.replace(/<[^>]+>/g, ' '));
    expect(visible).not.toContain('WATCHED');
    expect(visible).not.toContain('TRACK / ARM');
  });

  it('prints no strategy state anywhere', () => {
    const visible = flat(html.replace(/<[^>]+>/g, ' '));
    for (const forbidden of ['SETUP', 'IN TRADE', 'IN_POSITION', 'ENTRY', 'MANAGING', 'EXITED']) {
      expect(visible).not.toContain(forbidden);
    }
  });

  it('exposes LevelProximity so the live table and the gallery cannot diverge', () => {
    expect(typeof LevelProximity).toBe('function');
    const unavailable = {
      ok: false as const,
      reason: 'NO_ARMED_LEVEL' as const,
      proximity: {
        status: 'NO_LEVEL' as const, symbol: 'X', levelId: null, direction: null, levelPrice: null,
        currentPrice: null, absoluteDistance: null, percentageDistance: null, distanceInATR: null,
        atr: null, atrMissing: false, basis: 'NONE' as const, band: 'NONE' as const,
        phase: 'DISARMED' as const,
        unavailableReason: 'No armed key level for this symbol.',
      },
    };
    // Rendered with NO summary, the cell falls back to the same honest wording the live
    // table uses: an armed level simply does not exist here.
    const bare = renderToStaticMarkup(React.createElement(LevelProximity, { nearest: unavailable }));
    expect(bare).toContain('NONE ARMED');
    expect(bare).toContain('radar-prox-dot-none');
    // Given the derived summary it says exactly what the domain said: NO LEVELS.
    const withSummary = renderToStaticMarkup(
      React.createElement(LevelProximity, { nearest: unavailable, summary: summarizeKeyLevels([]) })
    );
    expect(withSummary).toContain('NO LEVELS');
    expect(withSummary).toContain('radar-prox-dot-none');
  });
});