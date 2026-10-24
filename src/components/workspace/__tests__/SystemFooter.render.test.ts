/**
 * System footer — RENDERING regression cover.
 *
 * The arithmetic is covered exhaustively in `footerStatus.test.ts`. What is pinned here
 * is the shape of the rendered line, because the footer's one hard requirement is that it
 * be COMPACT and never steal meaningful chart space:
 *
 *  - one horizontal row, never wrapping;
 *  - session, countdown, overall DATA health, and the ET clock (right-aligned);
 *  - the DATA state is driven by the real supply array, so a broken feed is visible.
 *
 * CLEANUP PASS: the permanent L1 / L2 / T&S / BARS chips are GONE from the footer — they
 * duplicate the capability chips in the top DATA control. The per-capability breakdown is
 * still present in the DATA cell's tooltip, and is asserted below.
 *
 * Rendering uses `react-dom/server` (the project has no jsdom), so the once-a-second
 * clock interval does not run; the initial `Date.now()` sample is what is asserted.
 */

import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SystemFooter } from '../SystemFooter';
import type { CapabilitySupply } from '../../../types/marketData';

function supply(partial: Partial<CapabilitySupply> = {}): CapabilitySupply {
  return {
    capability: 'quotes',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

const render = (items: CapabilitySupply[]) =>
  renderToStaticMarkup(React.createElement(SystemFooter, { supply: items }));

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const LIVE_EVERYTHING: CapabilitySupply[] = [
  supply({ capability: 'quotes' }),
  supply({ capability: 'depth' }),
  supply({ capability: 'trades' }),
  supply({ capability: 'historicalBars' }),
];

describe('SystemFooter rendering', () => {
  it('renders a single footer row with the ET clock, the session and DATA health', () => {
    const html = render(LIVE_EVERYTHING);
    expect((html.match(/<footer/g) ?? [])).toHaveLength(1);
    expect(html).toContain('sys-footer');
    expect(text(html)).toMatch(/\d{2}:\d{2}:\d{2} ET/);
    expect(text(html)).toMatch(/(PREMARKET|RTH|AFTER HOURS|CLOSED)/);
    expect(text(html)).toContain('DATA LIVE');
  });

  it('is one non-wrapping line of cells, not a stack of blocks', () => {
    const html = render(LIVE_EVERYTHING);
    // Cells are spans inside the single footer, so nothing can force a line break.
    expect(html).toMatch(/^<footer[^>]*>(<span[\s\S]*)<\/footer>$/);
    expect(html).not.toMatch(/<div|<br|<table/);
  });

  it('does NOT repeat the four capability indicators (they live in the top DATA control)', () => {
    const html = render([
      supply({ capability: 'quotes' }),
      supply({ capability: 'depth', supplier: null }),
      supply({ capability: 'trades', quality: 'DELAYED' }),
      supply({ capability: 'historicalBars' }),
    ]);
    const body = text(html).replace(/&amp;/g, '&');
    const raw = html.replace(/&amp;/g, '&');

    // One aggregate cell, not a row of capability chips.
    expect(body).toContain('DATA DELAYED');
    expect(html).not.toContain('sys-footer-caps');
    expect(html).not.toContain('sys-footer-cap ');
    expect(body).not.toContain('L1');
    expect(body).not.toContain('BARS');

    // ...but the breakdown is preserved in the DATA tooltip, so nothing was lost.
    expect(raw).toContain('L1: LIVE');
    expect(raw).toContain('L2: UNAVAILABLE');
    expect(raw).toContain('T&S: DELAYED');
  });

  it('puts the ET clock last, so the footer reads session → data → time', () => {
    const html = render(LIVE_EVERYTHING);
    const clockAt = html.indexOf('sys-footer-clock');
    const dataAt = html.indexOf('sys-footer-data');
    expect(clockAt).toBeGreaterThan(dataAt);
    expect(html).toContain('ET');
  });

  it('surfaces a data STALE rather than reporting the app as healthy', () => {
    const html = render([...LIVE_EVERYTHING.slice(1), supply({ capability: 'quotes', errorMessage: 'rpc_timeout' })]);
    expect(text(html)).toContain('DATA STALE');
    expect(text(html)).not.toContain('DATA LIVE');
    expect(html.replace(/&amp;/g, '&')).toContain('L1: ERROR');
  });

  it('reports DISCONNECTED — never a green dot — when nothing is connected', () => {
    const html = render([]);
    expect(text(html)).toContain('DATA DISCONNECTED');
    expect(html).not.toContain('tone-live');
  });

  it('counts down to a session event, and says so plainly when it can', () => {
    const html = render(LIVE_EVERYTHING);
    expect(html).toMatch(/(OPEN IN|CLOSE IN|OPENS IN|NO UPCOMING SESSION)/);
    // A countdown is a live duration, never a date the user has to interpret.
    if (!html.includes('NO UPCOMING SESSION')) {
      expect(text(html)).toMatch(/(OPEN IN|CLOSE IN|OPENS IN) \d{1,2}:\d{2}(:\d{2})?/);
    }
  });

  it('is labelled for assistive technology', () => {
    expect(render(LIVE_EVERYTHING)).toContain('aria-label="System status"');
  });
});