/**
 * L2 / TIME & SALES regression cover — displayed-depth presentation pass.
 *
 * Both panels render only what a real feed delivered, into the same six-panel cockpit, and
 * this file pins the properties that must survive the visual rebuild:
 *
 *  1. HONESTY ABOUT ABSENCE. With no symbol they say so; with a symbol but no delivery they
 *     distinguish UNAVAILABLE / ERROR / NO DATA / WAITING instead of hanging on LOADING or
 *     inventing a book or a print.
 *  2. HONESTY ABOUT CONTENT. The book is the real snapshot sorted best-first and never
 *     derived from L1; the tape is the real prints in order, classified ONLY by their
 *     factual position relative to the quote we hold, and never labelled BUYER/SELLER.
 *  3. THE VISUAL LADDER. Displayed size is a BLOCK whose span follows a deterministic
 *     log-ladder over the visible book, so an exceptional order is findable without
 *     reading digits AND one huge order does not flatten every ordinary row. The raw
 *     `price` / `size` numbers are printed unaltered underneath all of it.
 *  4. NO CHROME. All three bottom panels lost their title strip entirely: no title, no
 *     close control, no reserved empty row.
 *
 * Rendering uses `react-dom/server` (no jsdom in this project).
 */

import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CapabilitySupply,
  Level1Quote,
  Level2Depth,
  MarketDataTrade,
} from '../../../types/marketData';
import { Level2DepthPanel, VISIBLE_DEPTH_LEVELS } from '../Level2DepthPanel';
import { TimeAndSalesPanel } from '../TimeAndSalesPanel';
import { LOWER_ROW_SHARES } from '../../workspace/dockview/bottomRowShares';

/**
 * The stylesheets, read from disk.
 *
 * Vitest replaces a `.css` import with an empty module, so a test cannot inspect the
 * cascade through the bundler. Reading the source is the only way to pin a CSS CONTRACT —
 * "this class must not set a hue", "these two rules must agree" — which is exactly the kind
 * of property that rots silently and that no rendered-markup assertion can see. Three `..`
 * segments from `src/components/panels/__tests__/` reach `src/`.
 */
const TERMINAL_CSS = readFileSync(
  join(__dirname, '..', '..', '..', 'styles', 'terminal.css'),
  'utf8'
);
const POLISH_CSS = readFileSync(
  join(__dirname, '..', '..', '..', 'styles', 'polish.css'),
  'utf8'
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function supply(partial: Partial<CapabilitySupply> = {}): CapabilitySupply {
  return {
    capability: 'depth',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

function depth(partial: Partial<Level2Depth> = {}): Level2Depth {
  return {
    symbol: 'SPY',
    bids: [{ price: 765.57, size: 126 }],
    asks: [{ price: 765.65, size: 500 }],
    timestamp: Date.now(),
    source: 'Moomoo/OpenD',
    ...partial,
  };
}

function trade(partial: Partial<MarketDataTrade> = {}): MarketDataTrade {
  return {
    symbol: 'SPY',
    source: 'Webull',
    price: 765.63,
    size: 100,
    timestamp: 1_700_000_000_000,
    ...partial,
  };
}

const l2 = (props: Partial<React.ComponentProps<typeof Level2DepthPanel>>) =>
  renderToStaticMarkup(
    React.createElement(Level2DepthPanel, { symbol: '', loading: false, depth: null, supplyItem: null, ...props })
  );

const tns = (props: Partial<React.ComponentProps<typeof TimeAndSalesPanel>>) =>
  renderToStaticMarkup(
    React.createElement(TimeAndSalesPanel, {
      symbol: '',
      loading: false,
      trades: [],
      supplyItem: null,
      quote: null,
      ...props,
    })
  );

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// L2 — absence states
// ---------------------------------------------------------------------------

describe('Level2DepthPanel absence honesty', () => {
  it('stays quiet and draws no book when no symbol is selected', () => {
    const html = l2({});
    // The panel NAME is printed once, by the Dockview tab above — not repeated here.
    expect(html).not.toContain('panel-title-main');
    expect(text(html)).toContain('NO SYMBOL');
    expect(html).not.toContain('l2-book');
    // The instruction to type a ticker lives in the top bar, once — not in every panel.
    expect(text(html)).not.toContain('ENTER SYMBOL');
  });

  it('reports UNAVAILABLE when no provider supplies depth at all', () => {
    const html = l2({ symbol: 'SPY', supplyItem: supply({ supplier: null, quality: 'UNAVAILABLE', connected: false }) });
    expect(text(html)).toContain('UNAVAILABLE');
    expect(html).not.toContain('l2-book');
  });

  it('distinguishes a failed depth request (ERROR) from a missing feed', () => {
    const html = l2({ symbol: 'SPY', supplyItem: supply({ errorMessage: 'depth subscribe failed' }) });
    expect(text(html)).toContain('ERROR');
    expect(html).toContain('depth subscribe failed');
  });

  it('says BOOK EMPTY rather than showing a zeroed book when the snapshot has no levels', () => {
    const html = l2({ symbol: 'SPY', depth: depth({ bids: [], asks: [] }), supplyItem: supply() });
    expect(text(html)).toContain('BOOK EMPTY');
    expect(html).not.toContain('l2-book');
  });

  it('waits honestly (not ERROR) while a connected feed has simply not delivered yet', () => {
    const html = l2({ symbol: 'SPY', supplyItem: supply() });
    expect(text(html)).toContain('WAITING FOR BOOK');
  });
});

// ---------------------------------------------------------------------------
// L2 — content honesty
// ---------------------------------------------------------------------------

describe('Level2DepthPanel book honesty', () => {
  it('sorts both sides best-first regardless of provider ordering', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 764.0, size: 10 },
          { price: 765.57, size: 126 },
          { price: 765.0, size: 20 },
        ],
        asks: [
          { price: 766.0, size: 30 },
          { price: 765.65, size: 500 },
          { price: 765.7, size: 40 },
        ],
      }),
      supplyItem: supply(),
    });
    const bidPrices = [...html.matchAll(/class="l2-price bid-side[^"]*"[^>]*>([\d.]+)</g)].map((m) => m[1]);
    const askPrices = [...html.matchAll(/class="l2-price ask-side[^"]*"[^>]*>([\d.]+)</g)].map((m) => m[1]);
    expect(bidPrices).toEqual(['765.57', '765.00', '764.00']);
    expect(askPrices).toEqual(['765.65', '765.70', '766.00']);
  });

  it('never fabricates a book from the L1 tape, and keeps the supplier in the tooltip', () => {
    const html = l2({ symbol: 'SPY', depth: depth(), supplyItem: null });
    // No supply item -> the panel falls back to the snapshot's own source. The supplier is
    // NOT printed permanently any more; it lives in the freshness/health tooltip.
    expect(html).toContain('l2-book');
    expect(text(html)).not.toContain('Moomoo/OpenD');
    expect(html).toContain('Supplier: Moomoo/OpenD');
  });

  it('classifies each row visually: bid half, ask half, and the inside market', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 126 },
          { price: 765.56, size: 80 },
          { price: 765.55, size: 40 },
        ],
        asks: [
          { price: 765.65, size: 500 },
          { price: 765.66, size: 90 },
          { price: 765.67, size: 30 },
        ],
      }),
      supplyItem: supply(),
    });
    // Each level cell is explicitly on one side, so the green/red treatment is derived
    // from the side, never from the price direction.
    expect([...html.matchAll(/class="l2-price bid-side/g)]).toHaveLength(3);
    expect([...html.matchAll(/class="l2-price ask-side/g)]).toHaveLength(3);
    expect([...html.matchAll(/class="l2-size bid-side/g)]).toHaveLength(3);
    expect([...html.matchAll(/class="l2-size ask-side/g)]).toHaveLength(3);
    // The FIRST row (the inside market) is marked, and only the first.
    expect(html).toContain('l2-row best');
    expect([...html.matchAll(/l2-row[^"]*\bbest\b/g)]).toHaveLength(1);
    expect([...html.matchAll(/l2-price-best/g)]).toHaveLength(2); // best bid + best ask
    // Tabular numerals keep the columns aligned.
    expect(html).toContain('l2-book');
  });

  it('derives MID and SPREAD only when both sides of the book are real', () => {
    const both = l2({ symbol: 'SPY', depth: depth(), supplyItem: supply() });
    expect(text(both)).toContain('MID 765.61');
    expect(text(both)).toContain('SPREAD 0.080');

    const oneSided = l2({
      symbol: 'SPY',
      depth: depth({ asks: [] }),
      supplyItem: supply(),
    });
    expect(text(oneSided)).toContain('MID --');
    // A one-sided book has no spread; inventing one from the L1 tape would be a lie.
    expect(text(oneSided)).not.toContain('SPREAD');
  });

  it('shows the ORD column only when the feed genuinely supplied order counts', () => {
    const withOrders = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 1, size: 1, orderCount: 4 }], asks: [{ price: 2, size: 1, orderCount: 7 }] }),
      supplyItem: supply(),
    });
    expect(text(withOrders)).toContain('ORD');
    expect(withOrders).toMatch(/<span class="l2-orders"[^>]*>7<\/span>/);

    const withoutOrders = l2({ symbol: 'SPY', depth: depth(), supplyItem: supply() });
    expect(text(withoutOrders)).not.toContain('ORD');
  });

  it('pairs a one-sided book by rank and leaves the missing cells empty', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 765.57, size: 1 }, { price: 765.5, size: 2 }], asks: [] }),
      supplyItem: supply(),
    });
    const rows = [...html.matchAll(/<div class="l2-row[\s\S]*?<\/div>/g)].map((m) => m[0]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('765.57');
    // The ask cells exist but are EMPTY — a blank, never a carried-over bid price.
    expect(rows[0]).toMatch(/<span class="l2-price ask-side[^"]*"><\/span>/);
    expect(rows[0]).toMatch(/<span class="l2-size ask-side[^"]*"><\/span>/);
  });

  it('caps the visible book at fourteen levels per side without altering the numbers', () => {
    const bids = Array.from({ length: 40 }, (_, i) => ({ price: 765.57 - i * 0.01, size: i + 1 }));
    const asks = Array.from({ length: 40 }, (_, i) => ({ price: 765.65 + i * 0.01, size: i + 1 }));
    const html = l2({ symbol: 'SPY', depth: depth({ bids, asks }), supplyItem: supply() });
    const rows = [...html.matchAll(/<div class="l2-row[\s\S]*?<\/div>/g)].map((m) => m[0]);
    expect(rows).toHaveLength(VISIBLE_DEPTH_LEVELS);
    expect(VISIBLE_DEPTH_LEVELS).toBe(14);
    expect(rows[0]).toContain('765.57');
  });
});

// ---------------------------------------------------------------------------
// T&S — absence + content honesty
// ---------------------------------------------------------------------------

describe('TimeAndSalesPanel absence honesty', () => {
  it('stays quiet and draws no tape when no symbol is selected', () => {
    const html = tns({ trades: [trade()] });
    // The panel NAME is printed once, by the Dockview tab above — not repeated here.
    expect(html).not.toContain('panel-title-main');
    expect(text(html)).toContain('NO SYMBOL');
    expect(html).not.toContain('tns-table');
    // One instruction, in the top bar — not repeated by every panel.
    expect(text(html)).not.toContain('ENTER SYMBOL');
  });

  it('reports UNAVAILABLE when no provider supplies prints', () => {
    const html = tns({ symbol: 'SPY', supplyItem: supply({ capability: 'trades', supplier: null, quality: 'UNAVAILABLE', connected: false }) });
    expect(text(html)).toContain('UNAVAILABLE');
  });

  it('waits honestly while a connected feed has not printed yet', () => {
    const html = tns({ symbol: 'SPY', supplyItem: supply({ capability: 'trades' }) });
    expect(text(html)).toContain('WAITING FOR PRINTS');
  });

  it('never shows a print count for an empty tape', () => {
    expect(text(tns({ symbol: 'SPY', trades: [] }))).not.toMatch(/\b0\b/);
  });
});

describe('TimeAndSalesPanel print honesty', () => {
  it('renders only real prints, in the order the buffer holds them', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 1 }), trade({ price: 2 }), trade({ price: 3 })],
      supplyItem: supply({ capability: 'trades' }),
    });
    const prices = [...html.matchAll(/class="tns-price[^"]*">([\d.]+)</g)].map((m) => m[1]);
    expect(prices).toEqual(['1.000', '2.000', '3.000']);
  });

  it('never tints the price by tick direction, so two facts cannot fight over one colour', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 100 }), trade({ price: 101 }), trade({ price: 101 }), trade({ price: 99 })],
      supplyItem: supply({ capability: 'trades' }),
    });
    // Every price cell is the plain class. `.tns-price.up` / `.tns-price.down` are gone: the
    // green/red channels belong to the QUOTE-RELATIVE side, and reusing them for the tick
    // produced rows that were both red and green at once.
    const classes = [...html.matchAll(/class="tns-price([^"]*)"/g)].map((m) => m[1]);
    expect(classes).toEqual(['', '', '', '']);
    expect(html).not.toMatch(/tns-price (up|down)/);
    // The tick is still a real fact, so it is still shown — in the row tooltip.
    expect(html).toContain('Above the previous print by');
    expect(html).toContain('Below the previous print by');
    expect(html).toContain('Same price as the previous print.');
  });

  it('never converts provider direction metadata into a BUYER/SELLER claim', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ direction: 1, condition: 'Regular Sale' })],
      supplyItem: supply({ capability: 'trades' }),
    });
    const body = text(html);
    expect(body).not.toContain('BUYER');
    expect(body).not.toContain('SELLER');
    expect(body).not.toContain('AGGRESSIVE');
    // The raw metadata is still available, verbatim, in the row tooltip.
    expect(html).toContain('Condition: Regular Sale');
    expect(html).toContain('Dir: 1');
  });

  it('stays silent about the venue when the feed supplied none, instead of guessing one', () => {
    const html = tns({ symbol: 'SPY', trades: [trade()], supplyItem: supply({ capability: 'trades' }) });
    // Pass 8 removed the venue column from the tape, so there is no cell left to print a
    // placeholder in. The honest presentation of "the feed told us nothing" is silence,
    // and asserting it keeps anyone from later re-adding a bare `--` with no meaning.
    expect(text(html)).not.toContain('--');
    expect(html).not.toContain('Venue:');
  });

  it('keeps the real supplier in the tooltip and shows the visible print count', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade(), trade(), trade()],
      supplyItem: supply({ capability: 'trades', supplier: 'Webull' }),
    });
    // The supplier is no longer permanent chrome: it lives in the health tooltip.
    expect(text(html)).not.toContain('Webull');
    expect(html).toContain('Supplier: Webull');
    expect(html).toContain('title="Newest 3 of the manager&#x27;s 400-print buffer per symbol"');
    expect(html).toContain('<span class="tns-cnt"');
  });

  it('caps the visible window at 300 prints, keeping the newest', () => {
    const trades = Array.from({ length: 400 }, (_, i) => trade({ price: 1000 + i, timestamp: 1_700_000_000_000 + i }));
    const html = tns({ symbol: 'SPY', trades, supplyItem: supply({ capability: 'trades' }) });
    const prices = [...html.matchAll(/class="tns-price[^"]*">([\d.]+)</g)].map((m) => Number(m[1]));
    expect(prices).toHaveLength(300);
    // The window slides, so the OLDEST print is the one that left the screen.
    expect(prices[0]).toBe(1100);
    expect(prices[299]).toBe(1399);
  });
});

// ---------------------------------------------------------------------------
// T&S — quote-relative colouring + large-print emphasis (interface polish)
// ---------------------------------------------------------------------------

/** A real-shaped quote; only the fields the tape reads are set here. */
function quote(partial: Partial<Level1Quote>): Level1Quote {
  return {
    symbol: 'SPY',
    bid: 100,
    ask: 100.05,
    bidSize: 1,
    askSize: 1,
    last: 100.05,
    lastSize: 1,
    spread: 0.05,
    volumeToday: 1,
    dayHigh: 100.05,
    dayLow: 100,
    dayOpen: 100,
    previousClose: 100,
    changeAmount: 0,
    changePercent: 0,
    timestamp: 1_700_000_000_000,
    ...partial,
  };
}

/**
 * The quote-relative side of each tape row, in order.
 *
 * Read from `data-side` on the ROW, not from a visible label. Pass 8 removed the `AT`
 * column from the primary view — the side is now carried by the row's colour — so the
 * machine-readable attribute is the only place it is written, and it is the right thing to
 * assert on: a test that reached for the visible label would have kept passing while the
 * presentation quietly changed, which is exactly the coupling these tests exist to avoid.
 */
const sideLabels = (html: string) =>
  [...html.matchAll(/<div class="tns-row[^"]*"[^>]*data-side="([A-Z_]+)"/g)].map((m) => m[1]);

/**
 * The SIGNIFICANCE TONE on each row — the thing that drives colour now. Quote side is still
 * computed and exposed via `data-side`, but it no longer colours the row; only a
 * SIGNIFICANT/BURST row gets a tone, and ordinary prints are NEUTRAL.
 */
const toneClasses = (html: string) =>
  [...html.matchAll(/<div class="tns-row[^"]*"[^>]*data-tone="([A-Z_]+)"/g)].map((m) => m[1]);

describe('TimeAndSalesPanel quote-relative colouring', () => {
  const tape = (trades: MarketDataTrade[], q: Level1Quote | null) =>
    tns({ symbol: 'SPY', trades, quote: q, supplyItem: supply({ capability: 'trades' }) });

  it('classifies a print at the ask AT_ASK and a print at the bid AT_BID', () => {
    const html = tape(
      [trade({ price: 100.05 }), trade({ price: 100.0 })],
      quote({ timestamp: 1_700_000_000_000 })
    );
    expect(sideLabels(html)).toEqual(['AT_ASK', 'AT_BID']);
    // Ordinary prints are NEUTRAL: quote side is computed but no longer painted.
    expect(toneClasses(html)).toEqual(['NEUTRAL', 'NEUTRAL']);
  });

  it('classifies an interior print BETWEEN rather than forcing it onto a side', () => {
    const html = tape([trade({ price: 100.025 })], quote({ timestamp: 1_700_000_000_000 }));
    expect(sideLabels(html)).toEqual(['BETWEEN']);
    expect(toneClasses(html)).toEqual(['NEUTRAL']);
  });

  it('abandons the classification when there is no quote at all', () => {
    const html = tape([trade({ price: 100.05 })], null);
    expect(sideLabels(html)).toEqual(['INDETERMINATE']);
    // No classification and no significance -> strictly neutral (no green, no red).
    expect(html).not.toContain('tone-buy');
    expect(html).not.toContain('tone-sell');
    expect(html).not.toContain('at_ask');
  });

  it('abandons the classification when the quote is too old to describe the print', () => {
    const html = tape(
      [trade({ price: 100.05, timestamp: 1_700_000_000_000 })],
      quote({ timestamp: 1_700_000_000_000 - 60_000 })
    );
    expect(sideLabels(html)).toEqual(['INDETERMINATE']);
    // The row explains WHY, in terms of the data, so an unclassified print is never a
    // mystery — and it says so in the tooltip now that the label column is gone.
    expect(html).toContain('too far to say where it printed');
  });

  it('abandons the classification on a one-sided or crossed quote', () => {
    for (const q of [quote({ bid: 0, ask: 100.05 }), quote({ bid: 100.05, ask: 100.0 })]) {
      expect(sideLabels(tape([trade({ price: 100.05 })], q))).toEqual(['INDETERMINATE']);
    }
  });

  it('still renders the whole tape when classification is unavailable', () => {
    const html = tape([trade({ price: 100.05 }), trade({ price: 100.0 })], null);
    expect(sideLabels(html)).toHaveLength(2);
    expect(html).toContain('tns-price');
  });

  it('uses a side vocabulary that never asserts who traded', () => {
    const html = tape([trade({ price: 100.05 })], quote({ timestamp: 1_700_000_000_000 }));
    const body = text(html);
    for (const forbidden of ['BUYER', 'SELLER', 'AGGRESSIVE', 'BID ASK']) {
      expect(body.toUpperCase()).not.toContain(forbidden);
    }
  });
});

describe('TimeAndSalesPanel large-print emphasis', () => {
  it('scales emphasis across the tiers rather than one on/off switch', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [
        trade({ price: 100, size: 10 }),
        trade({ price: 100, size: 1_000 }),
        trade({ price: 100, size: 5_000 }),
        trade({ price: 100, size: 20_000 }),
      ],
      supplyItem: supply({ capability: 'trades' }),
    });
    const tiers = [...html.matchAll(/class="tns-row tier-(\d)[^"]*"/g)].map((m) => m[1]);
    expect(tiers).toEqual(['0', '1', '2', '3']);
  });

  it('always shows the real share size, whatever the tier', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 100, size: 25_000 })],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(text(html)).toContain('25,000');
    // Magnitude is carried by width/weight/tint, NOT by a permanent word in the row.
    expect(text(html)).not.toContain('BLOCK');
    expect(html).toContain('tns-size-tier3');
    // The tier's meaning is still reachable in the row tooltip.
    expect(html).toContain('top display threshold');
  });

  it('labels the emphasis as a display threshold with no trading meaning', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 100, size: 20_000 })],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).toContain('Display emphasis only; no trading meaning is implied');
  });

  it('leaves an ordinary tape unmarked so the emphasis stays meaningful', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 100, size: 10 }), trade({ price: 100, size: 20 })],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect([...html.matchAll(/class="tns-row tier-(\d)[^"]*"/g)].map((m) => m[1])).toEqual(['0', '0']);
    expect(text(html)).not.toContain('LARGE');
  });
});

describe('TimeAndSalesPanel pace, timestamp and venue readability', () => {
  it('reports tape speed from real print timestamps only', () => {
    const t0 = 1_700_000_000_000;
    const trades = Array.from({ length: 5 }, () => trade({ timestamp: t0 }));
    const html = tns({ symbol: 'SPY', trades, supplyItem: supply({ capability: 'trades' }) });
    // 5 prints in the trailing 10s window = 0.5/s.
    expect(text(html)).toContain('0.5/s');
    expect(html).toContain('real print(s) in the last 10s');
  });

  it('keeps the millisecond timestamp in the row tooltip', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ timestamp: Date.UTC(2026, 0, 6, 14, 30, 5, 250) })],
      supplyItem: supply({ capability: 'trades' }),
    });
    // Pass 8 moved the clock off the visible tape to make room for a narrow strip. It was
    // never discarded, so it has to still be there — to the millisecond, because the
    // millisecond is what makes a burst legible after the fact.
    expect(html).toMatch(/\d{2}:\d{2}:\d{2}\.\d{3}/);
  });

  it('keeps the real venue in the row tooltip, and never invents one', () => {
    const withEx = tns({
      symbol: 'SPY',
      trades: [trade({ exchange: 'ARCA' })],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(withEx).toContain('Venue: ARCA');

    // With no venue supplied there is nothing to say, and the honest result is silence
    // rather than a `--` that a reader might scan as a venue called "--".
    const withoutEx = tns({
      symbol: 'SPY',
      trades: [trade()],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(withoutEx).not.toContain('Venue:');
  });
});

// ---------------------------------------------------------------------------
// T&S — the narrow tape: PRICE, SIZE and COLOUR only
// ---------------------------------------------------------------------------

describe('TimeAndSalesPanel primary view is only PRICE, SIZE and colour', () => {
  it('renders exactly two column labels, in priority order', () => {
    const html = tns({ symbol: 'SPY', trades: [trade()], supplyItem: supply({ capability: 'trades' }) });
    const header = /<div class="tns-cols">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    const labels = [...header.matchAll(/>([A-Z&;]+)</g)].map((m) => m[1]);
    expect(labels).toEqual(['PRICE', 'SIZE']);
  });

  it('renders PRICE before SIZE in every row, so the header cannot lie', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 765.63, size: 100, exchange: 'ARCA' })],
      supplyItem: supply({ capability: 'trades' }),
    });
    const row = /<div class="tns-row[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    const priceAt = row.indexOf('tns-price');
    const sizeAt = row.indexOf('tns-size');
    expect(priceAt).toBeGreaterThan(-1);
    expect(sizeAt).toBeGreaterThan(priceAt);
  });

  it('no longer renders the AT label, the clock or the venue as visible fields', () => {
    // These are the exact things §7 asked to remove from the primary tape. Asserting their
    // ABSENCE is the only way the removal can be proven — a test that merely stopped
    // checking would pass just as happily if they came back.
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 765.63, size: 100, exchange: 'ARCA' })],
      supplyItem: supply({ capability: 'trades' }),
    });
    const row = /<div class="tns-row[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    expect(row).not.toContain('tns-side');
    expect(row).not.toContain('tns-time');
    expect(row).not.toContain('tns-ex');
    // And the venue string itself must not be visible, only reachable on hover.
    expect(text(html)).not.toContain('ARCA');
  });
});

// ---------------------------------------------------------------------------
// L2 — displayed size as a visual BLOCK (§4, §6, §8)
// ---------------------------------------------------------------------------

/**
 * The rendered half-row fields of an L2 book, in DOM order, as
 * `{ side, band, width }`.
 *
 * `side` is which half (and therefore which hue: bid = green, ask = red), `band` is the
 * `band-N` size class (HOW MUCH, from `depthIntensity.ts`) and `width` is the unitless
 * `--l2-w` the component wrote — the exact number CSS multiplies into a percentage of the
 * field's own grid area.
 *
 * There is deliberately no `level`/hue here any more: the hue is fixed per SIDE, so the
 * only per-row variables left are the two magnitude numbers.
 */
function l2Fields(html: string): Array<{ side: string; band: string; width: number }> {
  return [...html.matchAll(
    /class="l2-fill l2-fill-(bid|ask)(?: band-(\d))?"[^>]*style="--l2-w:([\d.]+)"/g
  )].map((m) => ({ side: m[1], band: m[2] ?? '0', width: Number(m[3]) }));
}

/** Every `l2-fill` opening tag, in DOM order, whether or not it carries a level. */
const l2FillTags = (html: string): string[] =>
  [...html.matchAll(/<span class="l2-fill[^>]*>/g)].map((m) => m[0]);

/** The class attribute of every `l2-fill`, in DOM order. */
const l2FillClasses = (html: string): string[] =>
  l2FillTags(html).map((tag) => /class="([^"]*)"/.exec(tag)?.[1] ?? '');

/** The requested size ladder for the deterministic fixtures, cheapest fixtures included. */
const LADDER_SIZES = [20, 50, 80, 100, 150, 250, 600, 1_000, 3_000, 10_000];

describe('Level2DepthPanel displayed size as a block', () => {
  it('writes a depth field for BOTH halves of every row, so the split is structural', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 126 },
          { price: 765.56, size: 80 },
        ],
        asks: [
          { price: 765.65, size: 500 },
          { price: 765.66, size: 90 },
        ],
      }),
      supplyItem: supply(),
    });
    const fields = l2Fields(html);
    expect(fields).toHaveLength(4);
    expect(fields.filter((f) => f.side === 'bid')).toHaveLength(2);
    expect(fields.filter((f) => f.side === 'ask')).toHaveLength(2);
  });

  it('grows the block monotonically with size, so the ladder is readable by shape alone', () => {
    const bids = LADDER_SIZES.map((size, i) => ({ price: 765.57 - i * 0.01, size }));
    const asks = LADDER_SIZES.map((_, i) => ({ price: 765.65 + i * 0.01, size: 100 - i * 8 }));
    const html = l2({ symbol: 'SPY', depth: depth({ bids, asks }), supplyItem: supply() });

    const bidWidths = l2Fields(html)
      .filter((f) => f.side === 'bid')
      .map((f) => f.width);
    expect(bidWidths).toHaveLength(LADDER_SIZES.length);
    for (let i = 1; i < bidWidths.length; i += 1) {
      expect(bidWidths[i]).toBeGreaterThan(bidWidths[i - 1]);
    }
    // The asks descend in size, so their widths descend too: the ladder is a function of
    // size, never of row position.
    const askWidths = l2Fields(html)
      .filter((f) => f.side === 'ask')
      .map((f) => f.width);
    for (let i = 1; i < askWidths.length; i += 1) {
      expect(askWidths[i]).toBeLessThan(askWidths[i - 1]);
    }
  });

  it('keeps the ordinary levels distinguishable when one 10,000-share order is present', () => {
    // THE FAILURE MODE THIS EXISTS FOR. A linear fraction of the maximum renders 20 / 50 /
    // 80 / 150 / 250 as 0.2% - 2.5% of the half: five hairlines, all identical on screen.
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 10_000 },
          { price: 765.56, size: 20 },
          { price: 765.55, size: 50 },
          { price: 765.54, size: 80 },
          { price: 765.53, size: 150 },
          { price: 765.52, size: 250 },
        ],
        asks: [{ price: 765.65, size: 100 }],
      }),
      supplyItem: supply(),
    });
    const ordinary = l2Fields(html)
      .filter((f) => f.side === 'bid')
      .slice(1)
      .map((f) => f.width);
    // Monotone, and spread out over a usable part of the half rather than bunched at the floor.
    for (let i = 1; i < ordinary.length; i += 1) {
      expect(ordinary[i]).toBeGreaterThan(ordinary[i - 1]);
    }
    expect(ordinary[ordinary.length - 1] - ordinary[0]).toBeGreaterThan(0.15);
  });

  it('gives the exceptional order the STRONGEST band and nothing else does', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 100 },
          { price: 765.56, size: 80 },
          { price: 765.55, size: 50 },
          { price: 765.54, size: 20 },
          { price: 765.53, size: 10_000 },
        ],
        asks: [{ price: 765.65, size: 100 }],
      }),
      supplyItem: supply(),
    });
    const exceptional = l2Fields(html).filter((f) => f.band === '3');
    expect(exceptional).toHaveLength(1);
    expect(exceptional[0].side).toBe('bid');
    // Its block occupies essentially the whole half of its own side.
    expect(exceptional[0].width).toBeGreaterThan(0.95);
  });

  it('marks the block with a data-band hook so the ladder is assertable, not guessed', () => {
    const html = l2({ symbol: 'SPY', depth: depth(), supplyItem: supply() });
    expect(html).toContain('data-side="bid"');
    expect(html).toContain('data-side="ask"');
    expect([...html.matchAll(/data-band="(\d)"/g)].length).toBeGreaterThan(0);
  });

  it('marks the best bid and best ask on the first row only, on the correct side', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 100 },
          { price: 765.56, size: 80 },
        ],
        asks: [
          { price: 765.65, size: 500 },
          { price: 765.66, size: 90 },
        ],
      }),
      supplyItem: supply(),
    });
    // Exactly one bid price and one ask price are marked, and they are the top of each side.
    const best = [...html.matchAll(/class="l2-price (bid|ask)-side l2-price-best"[^>]*data-best="\w+"/g)];
    expect(best).toHaveLength(2);
    const bestBid = /class="l2-price bid-side l2-price-best"[^>]*>765\.57</.exec(html);
    const bestAsk = /class="l2-price ask-side l2-price-best"[^>]*>765\.65</.exec(html);
    expect(bestBid).not.toBeNull();
    expect(bestAsk).not.toBeNull();
    // 765.56 / 765.66 are NOT the best, so they carry no best marker.
    expect(html).not.toContain('l2-price-best">765.56');
    expect(html).not.toContain('l2-price-best">765.66');
  });

  it('explains an emphasised level as displayed liquidity, with no intent language', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 100, size: 9_000 }],
        asks: [{ price: 100.05, size: 100 }],
      }),
      supplyItem: supply(),
    });
    const tooltip = /<span class="l2-size bid-side[^"]*"[^>]*title="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(tooltip).toContain('can be cancelled at any time');
    for (const forbidden of ['SUPPORT', 'RESISTANCE', 'BUYING', 'SELLING']) {
      expect(tooltip.toUpperCase()).not.toContain(forbidden);
    }
  });

  it('preserves the RAW price and size exactly, whatever the visual band is', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 765.53, size: 10_000, orderCount: 6 }],
        // No ask-side count, so the row's ORD cell reports the BID's, and says so.
        asks: [{ price: 765.65, size: 3 }],
      }),
      supplyItem: supply(),
    });
    const body = text(html);
    for (const raw of ['10,000', '765.53', '3', '765.65']) {
      expect(body).toContain(raw);
    }
    // Order counts are shown verbatim, and the row names which side supplied the number.
    expect(html).toMatch(/<span class="l2-orders"[^>]*>6<\/span>/);
    expect(html).toContain('Order count from the bid side of this row');
    expect(html).toContain('6 order(s)');
  });

  it('never invents an order count the feed did not supply', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 100, size: 50 }], asks: [{ price: 100.05, size: 50 }] }),
      supplyItem: supply(),
    });
    expect(html).not.toContain('l2-orders');
    expect(html).not.toContain('ORD');
  });

  it('never writes a band into the text layer: the number is not restyled to carry size', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 100, size: 10_000 }], asks: [{ price: 100.05, size: 10 }] }),
      supplyItem: supply(),
    });
    // The fill is `aria-hidden` decoration; it must never be announced or read as data.
    expect(html).toMatch(/class="l2-fill[^"]*"[^>]*aria-hidden="true"/);
    // No CSS class whose NAME asserts a magnitude judgement exists on the size cell.
    expect(html).not.toMatch(/l2-size-(large|xlarge|huge|block)/);
    expect(text(html)).not.toMatch(/\b(SUPPORT|RESISTANCE|WALL|ICEBERG)\b/);
  });

  it('shows an ORD column only when the feed actually supplied order counts', () => {
    const withOrders = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 1, size: 1, orderCount: 7 }], asks: [] }),
      supplyItem: supply(),
    });
    expect(withOrders).toContain('ORD');
    expect(withOrders).toContain('>7<');
    expect(l2({ symbol: 'SPY', depth: depth(), supplyItem: supply() })).not.toContain('ORD');
  });

  it('keeps the health and freshness cluster in the column row, not in a reserved strip', () => {
    const html = l2({ symbol: 'SPY', depth: depth(), supplyItem: supply() });
    // §13: removing the title strip must not remove failure visibility.
    expect(html).toContain('l2-cols-status');
    expect(html).toContain('l2-age');
    expect(html).toContain('updated');
    // And nothing else stands between the top of the pane and the first row.
    expect(html.indexOf('l2-cols')).toBeLessThan(html.indexOf('l2-rows'));
  });
});

// ---------------------------------------------------------------------------
// T&S — large prints as blocks (§10, §11)
// ---------------------------------------------------------------------------

/** The rendered block of each tape row, in order, as `{ band, width }`. */
function tapeBlocks(html: string): Array<{ band: string; width: number }> {
  return [...html.matchAll(/class="tns-block band-(\d)" style="--tns-w:([\d.]+)"/g)].map((m) => ({
    band: m[1],
    width: Number(m[2]),
  }));
}

describe('TimeAndSalesPanel large prints as blocks', () => {
  const tape = (sizes: number[]) =>
    tns({
      symbol: 'SPY',
      trades: sizes.map((size, i) => trade({ price: 100, size, timestamp: 1_700_000_000_000 + i })),
      supplyItem: supply({ capability: 'trades' }),
    });

  it('writes a block on EVERY row and grows it with size', () => {
    const blocks = tapeBlocks(tape([10, 100, 1_000, 10_000]));
    expect(blocks).toHaveLength(4);
    for (let i = 1; i < blocks.length; i += 1) {
      expect(blocks[i].width).toBeGreaterThan(blocks[i - 1].width);
    }
    expect(blocks[3].width).toBeGreaterThan(0.95);
  });

  it('makes a large print materially more prominent, not merely bolder', () => {
    const blocks = tapeBlocks(tape([50, 20_000]));
    // An exceptional print's block must be many times the width of an ordinary one: the
    // requirement is a LARGE VISUAL BLOCK, not a tint step.
    expect(blocks[1].width / blocks[0].width).toBeGreaterThan(2);
  });

  it('never dresses a NEUTRAL print in a direction it does not have', () => {
    // A baseline of ordinary prints so the large print clears the size z-score. ONE large
    // BETWEEN print: it is SIGNIFICANT in size, but has no direction to claim.
    const baseline = Array.from({ length: 12 }, (_, i) =>
      trade({ price: 100, size: 100, timestamp: 1_700_000_000_000 + i * 1000 })
    );
    const html = tns({
      symbol: 'SPY',
      trades: [...baseline, trade({ price: 100.025, size: 100_000, timestamp: 1_700_000_012_000 })],
      quote: quote({ timestamp: 1_700_000_012_000 }),
      supplyItem: supply({ capability: 'trades' }),
    });
    const rows = [...html.matchAll(/<div class="tns-row[^"]*"[^>]*>/g)].map((m) => m[0]);
    const neutral = rows[rows.length - 1];
    expect(neutral).toContain('tone-neutral');
    expect(neutral).not.toContain('tone-buy');
    expect(neutral).not.toContain('tone-sell');
    expect(neutral).toContain('data-significance="SIGNIFICANT"');
    expect(neutral).toContain('tier-3');
  });

  it('gives a large print WITH a classified side a directional tone', () => {
    const baseline = Array.from({ length: 12 }, (_, i) =>
      trade({ price: 100, size: 100, timestamp: 1_700_000_000_000 + i * 1000 })
    );
    const html = tns({
      symbol: 'SPY',
      trades: [...baseline, trade({ price: 100.05, size: 100_000, timestamp: 1_700_000_012_000 })],
      quote: quote({ timestamp: 1_700_000_012_000 }),
      supplyItem: supply({ capability: 'trades' }),
    });
    const rows = [...html.matchAll(/<div class="tns-row[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(rows[rows.length - 1]).toContain('tone-buy');
  });

  it('leaves an indeterminate print neutral even when it is the largest print on the tape', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade({ price: 100.05, size: 99_000 })],
      quote: null,
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).toContain('data-side="INDETERMINATE"');
    expect(html).toContain('tone-neutral');
    expect(html).not.toContain('tone-buy');
    expect(html).not.toContain('tone-sell');
  });

  it('preserves the raw size whatever the tier, and keeps the absolute tier steps', () => {
    const html = tape([10, 1_000, 5_000, 20_000]);
    const body = text(html);
    for (const raw of ['10', '1,000', '5,000', '20,000']) {
      expect(body).toContain(raw);
    }
    const tiers = [...html.matchAll(/class="tns-row tier-(\d)[^"]*"/g)].map((m) => m[1]);
    expect(tiers).toEqual(['0', '1', '2', '3']);
  });

  it('keeps quote-relative classification byte-identical whatever the visual pass does', () => {
    // The same prints against the same quote must classify exactly as before the rebuild:
    // AT_ASK at the ask, AT_BID at the bid, BETWEEN between them, and INDETERMINATE when
    // nothing can be said. Pass 8 changed how the side is DRAWN, never how it is COMPUTED.
    const q = quote({ timestamp: 1_700_000_000_000 });
    const labels = (prices: number[], quoteArg: Level1Quote | null) =>
      sideLabels(
        tns({
          symbol: 'SPY',
          trades: prices.map((price, i) => trade({ price, timestamp: 1_700_000_000_000 + i })),
          quote: quoteArg,
          supplyItem: supply({ capability: 'trades' }),
        })
      );
    expect(labels([100.05, 100.0, 100.025], q)).toEqual(['AT_ASK', 'AT_BID', 'BETWEEN']);
    expect(labels([100.05], null)).toEqual(['INDETERMINATE']);
  });

  it('keeps the count, the pace and the health dot inside the column row', () => {
    const html = tns({ symbol: 'SPY', trades: [trade(), trade(), trade()], supplyItem: supply({ capability: 'trades' }) });
    expect(html).toContain('tns-cols-status');
    expect(html).toContain('tns-cnt');
    expect(html).toContain('tns-pace');
    expect(html.indexOf('tns-cols')).toBeLessThan(html.indexOf('tns-row'));
  });
});

describe('TimeAndSalesPanel significance presentation', () => {
  it('renders an ordinary tape entirely NEUTRAL — no red/green noise', () => {
    const html = tns({
      symbol: 'SPY',
      trades: Array.from({ length: 40 }, (_, i) =>
        trade({ price: 100, size: 100, timestamp: 1_700_000_000_000 + i * 400 })
      ),
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).not.toContain('tone-buy');
    expect(html).not.toContain('tone-sell');
    expect((html.match(/sig-normal/g) ?? []).length).toBeGreaterThan(30);
  });

  it('renders a fast same-side run as a BURST with a directional tone', () => {
    const T0 = 1_700_000_000_000;
    const baseline = Array.from({ length: 80 }, (_, i) =>
      trade({ price: 100, size: 100, timestamp: T0 + i * 400 })
    );
    const tb = T0 + 80 * 400 + 1000;
    const burst = Array.from({ length: 8 }, (_, i) =>
      trade({ price: 100, size: 8_000, timestamp: tb + i * 50 })
    );
    const html = tns({
      symbol: 'SPY',
      trades: [...baseline, ...burst],
      quote: quote({ timestamp: tb + 200 }),
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).toContain('data-significance="BURST"');
    expect(html).toContain('sig-burst');
    expect(html).toContain('tone-sell');
  });

  it('exposes the ALL / SIG mode, LOW / NORMAL / HIGH sensitivity and a pause control', () => {
    const html = tns({
      symbol: 'SPY',
      trades: [trade()],
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).toContain('tns-mode-btn');
    expect(html).toContain('tns-sens-btn');
    expect(html).toContain('tns-pause-btn');
    expect(text(html)).toContain('ALL');
  });

  it('renders a MIXED burst as a NEUTRAL burst (never red/green)', () => {
    const T0 = 1_700_000_000_000;
    const baseline = Array.from({ length: 80 }, (_, i) =>
      trade({ price: 100, size: 100, timestamp: T0 + i * 400 })
    );
    const tb = T0 + 80 * 400 + 2000;
    const mixed = Array.from({ length: 8 }, (_, i) =>
      trade({ price: i % 2 === 0 ? 100.05 : 100, size: 8_000, timestamp: tb + i * 50 })
    );
    const html = tns({
      symbol: 'SPY',
      trades: [...baseline, ...mixed],
      quote: quote({ timestamp: tb + 200 }),
      supplyItem: supply({ capability: 'trades' }),
    });
    expect(html).toContain('data-burst="MIXED"');
    // The MIXED row itself must be neutral — no fabricated direction.
    const mixedRow = [...html.matchAll(/<div class="tns-row[^"]*"[^>]*>/g)]
      .map((m) => m[0])
      .find((row) => row.includes('data-burst="MIXED"'));
    expect(mixedRow).toBeDefined();
    expect(mixedRow).toContain('tone-neutral');
    expect(mixedRow).not.toContain('tone-buy');
    expect(mixedRow).not.toContain('tone-sell');
  });
});


// ---------------------------------------------------------------------------
// L2 — LIQUIDITY HEATMAP: GREEN BID / RED ASK, MAGNITUDE BY GEOMETRY (§1-§6)
//
// The final L2 model. HUE answers "which side" and is FIXED: green for the bid half, red for
// the ask half, at every price and every size. MAGNITUDE answers "how much displayed
// liquidity" and is carried by the block's width and opacity. The failure this block exists
// to catch is a regression back to per-price hues, which would make the ladder colourful and
// the liquidity harder to see.
// ---------------------------------------------------------------------------

describe('Level2DepthPanel liquidity heatmap', () => {
  it('paints the bid half and the ask half with fixed side classes', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 100 },
          { price: 765.56, size: 250 },
        ],
        asks: [
          { price: 765.65, size: 80 },
          { price: 765.66, size: 200 },
        ],
      }),
      supplyItem: supply(),
    });
    const classes = l2FillClasses(html);
    expect(classes.filter((c) => c.includes('l2-fill-bid'))).toHaveLength(2);
    expect(classes.filter((c) => c.includes('l2-fill-ask'))).toHaveLength(2);
  });

  it('never assigns a hue per price: every fill on a side carries the SAME side class', () => {
    // The core correction. Four different bid prices and four different ask prices must
    // produce exactly ONE bid class and ONE ask class (ignoring the magnitude `band-N`). A
    // rainbow would show up here as distinct classes.
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [0, 1, 2, 3].map((i) => ({ price: 765.57 - i * 0.01, size: 100 + i * 50 })),
        asks: [0, 1, 2, 3].map((i) => ({ price: 765.65 + i * 0.01, size: 100 + i * 50 })),
      }),
      supplyItem: supply(),
    });
    const sideClasses = l2FillClasses(html).map((c) => c.replace(/\s*band-\d/g, '').trim());
    expect([...new Set(sideClasses.filter((c) => c.includes('bid')))]).toEqual([
      'l2-fill l2-fill-bid',
    ]);
    expect([...new Set(sideClasses.filter((c) => c.includes('ask')))]).toEqual([
      'l2-fill l2-fill-ask',
    ]);
    // And the old per-price vocabulary must be gone entirely.
    expect(html).not.toMatch(/lvl-\d/);
  });

  it('renders NO field for an empty half, rather than borrowing the other side colour', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({ bids: [{ price: 765.57, size: 100 }], asks: [] }),
      supplyItem: supply(),
    });
    const tags = l2FillTags(html);
    // Two fills exist structurally (one per half) but only the bid carries a level band.
    expect(tags.filter((t) => t.includes('data-band')).length).toBe(1);
    expect(tags.find((t) => t.includes('l2-fill-bid'))).toContain('data-band');
    expect(tags.find((t) => t.includes('l2-fill-ask'))).not.toContain('data-band');
  });

  it('keeps the side class invariant under BOTH size changes and price changes', () => {
    // The colour is a function of the SIDE only. Mutating sizes (which moves the magnitude)
    // and mutating prices (which used to move the rainbow) must leave every fill's side
    // class untouched.
    const sideClasses = (html: string) =>
      l2FillClasses(html).map((c) => c.replace(/\s*band-\d/g, '').trim());
    const flat = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [765.57, 765.56, 765.55, 765.54].map((price) => ({ price, size: 100 })),
        asks: [765.65, 765.66, 765.67, 765.68].map((price) => ({ price, size: 100 })),
      }),
      supplyItem: supply(),
    });
    const wild = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [765.57, 765.56, 765.55, 765.54].map((price, i) => ({
          price,
          size: i === 1 ? 50_000 : 100,
        })),
        asks: [765.65, 765.66, 765.67, 765.68].map((price, i) => ({
          price,
          size: i === 2 ? 90_000 : 100,
        })),
      }),
      supplyItem: supply(),
    });
    expect(sideClasses(wild)).toEqual(sideClasses(flat));
  });

  it('preserves the raw price and size on the level, untouched by any band', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 765.57, size: 1_234 }],
        asks: [{ price: 765.65, size: 4_321 }],
      }),
      supplyItem: supply(),
    });
    const body = text(html);
    expect(body).toContain('765.57');
    expect(body).toContain('765.65');
    expect(body).toContain('1,234');
    expect(body).toContain('4,321');
  });

  it('keeps the raw order count reachable even though it is not the primary reading', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 765.57, size: 1_234, orderCount: 7 }],
        asks: [{ price: 765.65, size: 500 }],
      }),
      supplyItem: supply(),
    });
    expect(html).toContain('7 order(s)');
  });

  it('never emits a random or per-row colour: two identical books render identically', () => {
    const spec = {
      symbol: 'SPY',
      depth: depth({
        bids: [
          { price: 765.57, size: 10 },
          { price: 765.56, size: 20 },
        ],
        asks: [
          { price: 765.65, size: 30 },
          { price: 765.66, size: 40 },
        ],
      }),
      supplyItem: supply(),
    };
    expect(l2(spec)).toBe(l2(spec));
  });

  it('grows the block with size while the SIDE class stays fixed (§3)', () => {
    // Orthogonality, asserted directly: same price and same side, very different size ->
    // identical side class, materially different `--l2-w`.
    //
    // The surrounding book matters. The ladder is relative to the VISIBLE book, so a book
    // that contains only one size gives every level the same width — comparing a 20-share
    // ask against a 20,000-share ask in otherwise-identical books would compare the max of
    // each against itself. A fixed backdrop of ordinary levels keeps the scale honest.
    const backdrop = [40, 80, 120, 160].map((size, i) => ({ price: 765.57 - i * 0.01, size }));
    const small = l2({
      symbol: 'SPY',
      depth: depth({ bids: backdrop, asks: [{ price: 765.65, size: 20 }] }),
      supplyItem: supply(),
    });
    const large = l2({
      symbol: 'SPY',
      depth: depth({ bids: backdrop, asks: [{ price: 765.65, size: 20_000 }] }),
      supplyItem: supply(),
    });
    const askClass = (html: string) =>
      l2FillClasses(html).find((c) => c.includes('ask'))!.replace(/\s*band-\d/g, '');
    // Same side class — the colour did not move.
    expect(askClass(large)).toBe(askClass(small));
    // Same price, much bigger block — geometry did move.
    const smallAsk = l2Fields(small).find((f) => f.side === 'ask')!;
    const largeAsk = l2Fields(large).find((f) => f.side === 'ask')!;
    expect(largeAsk.width).toBeGreaterThan(smallAsk.width);
  });

  it('steps the size band monotonically with displayed magnitude', () => {
    const sizes = [50, 300, 2_000, 20_000];
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: sizes.map((size, i) => ({ price: 765.57 - i * 0.01, size })),
        asks: sizes.map((size, i) => ({ price: 765.65 + i * 0.01, size })),
      }),
      supplyItem: supply(),
    });
    const bidBands = l2Fields(html).filter((f) => f.side === 'bid').map((f) => Number(f.band));
    for (let i = 1; i < bidBands.length; i += 1) {
      expect(bidBands[i]).toBeGreaterThanOrEqual(bidBands[i - 1]);
    }
    expect(bidBands[bidBands.length - 1]).toBe(3);
  });

  it('gives an exceptional level the strongest band and the widest block', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [50, 100, 200, 400, 20_000].map((size, i) => ({ price: 765.57 - i * 0.01, size })),
        asks: [{ price: 765.65, size: 50 }],
      }),
      supplyItem: supply(),
    });
    const bids = l2Fields(html).filter((f) => f.side === 'bid');
    const exceptional = bids.find((f) => f.band === '3');
    expect(exceptional).toBeDefined();
    expect(exceptional!.width).toBeGreaterThanOrEqual(Math.max(...bids.map((f) => f.width)));
  });

  it('marks the best bid and best ask without borrowing the magnitude channel', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 765.57, size: 100 }],
        asks: [{ price: 765.65, size: 100 }],
      }),
      supplyItem: supply(),
    });
    expect(html).toContain('l2-row best');
    expect(html).toContain('l2-price-best');
    // Both inside prices are emphasised, and the emphasis is text + hairline, not a wash.
    expect([...html.matchAll(/data-best="(bid|ask)"/g)].map((m) => m[1])).toEqual(['bid', 'ask']);
  });

  it('introduces no buyer / seller / intent language', () => {
    const html = l2({
      symbol: 'SPY',
      depth: depth({
        bids: [{ price: 765.57, size: 5_000 }],
        asks: [{ price: 765.65, size: 100 }],
      }),
      supplyItem: supply(),
    });
    const body = text(html).toUpperCase();
    for (const forbidden of [
      'BUYER',
      'SELLER',
      'AGGRESSIVE',
      'SUPPORT',
      'RESISTANCE',
      'BULL',
      'BEAR',
    ]) {
      expect(body).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// T&S — the CSS colour contract (§8, §9, §15)
//
// The markup tests above prove the CLASS is right. These prove the class actually MEANS
// something — that the stylesheet maps it to the hue the design promises. A row could
// carry `side-at_ask` forever while the CSS painted it grey, and every markup test would
// still pass.
// ---------------------------------------------------------------------------

/** Every body of every rule whose selector starts with `selector`. */
function cssRules(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `(?=[\s,{])` requires the selector to END there — the next character must be
  // whitespace, a comma (a selector list) or the opening brace. Without it, asking for
  // `.l2-fill` would also match `.l2-fill-bid` and `.l2-fill-ask`.
  const re = new RegExp(escaped + '(?=[\\s,{])[^{}]*\\{([^}]*)\\}', 'g');
  return [...css.matchAll(re)].map((m) => m[1]);
}

/**
 * The body of the FIRST rule for `selector`.
 *
 * The end-of-selector guard in `cssRules` is load-bearing: without it, asking for
 * `.l2-fill` would match `.l2-fill-bid` first and the test would silently assert about the
 * wrong rule.
 */
function cssRule(css: string, selector: string): string {
  const found = cssRules(css, selector);
  if (found.length === 0) throw new Error(`no rule for ${selector}`);
  return found[0];
}

/**
 * Every rule body whose selector list contains EXACTLY `selector` as one of its items.
 *
 * `cssRules` matches a selector PREFIX and needs the selector to end at whitespace, a comma
 * or the brace. That is the right behaviour for `.l2-fill` (it must not swallow
 * `.l2-fill-bid`) and the wrong behaviour for an attribute-gated rule like
 * `.l2-fill[data-band]`, which the guard excludes entirely. This compares whole compound
 * selectors instead, so both shapes are addressable. Comments are stripped first, because
 * the preceding block comment would otherwise be glued onto the front of the selector.
 */
function cssRulesExact(css: string, selector: string): string[] {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...bare.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
    .map((m) => m[2]);
}

describe('TimeAndSalesPanel colour contract in the stylesheet', () => {
  it('resolves green for BUY tones, red for SELL tones, and grey for NEUTRAL (no false direction)', () => {
    const buy = cssRule(TERMINAL_CSS, '.tns-row.sig-burst.tone-buy');
    const sell = cssRule(TERMINAL_CSS, '.tns-row.sig-burst.tone-sell');
    const neutral = cssRule(TERMINAL_CSS, '.tns-row.sig-burst.tone-neutral');
    expect(buy).toContain('--tns-hue: 0 200 83');
    expect(sell).toContain('--tns-hue: 255 59 48');
    // A neutral highlight must contain no channel pattern that reads as green or red.
    expect(neutral).not.toContain('0 200 83');
    expect(neutral).not.toContain('255 59 48');
  });

  it('keeps the hue channels SPACE-separated, because comma syntax silently kills the wash', () => {
    // The bug this guards against is not hypothetical — it was live. `--tns-hue: 0, 200, 83`
    // used inside `rgb(var(--tns-hue) / var(--tns-wash))` expands to
    // `rgb(0, 200, 83 / 0.1)`, which is INVALID CSS (legacy commas cannot carry a slash
    // alpha). The declaration is dropped, every row computes to `rgba(0, 0, 0, 0)`, and the
    // burst feature is completely invisible — with no error anywhere. A rendered-markup test
    // cannot see this and a type checker cannot see this. Only a syntax assertion can.
    const declarations = [...TERMINAL_CSS.matchAll(/--tns-(?:hue|on):\s*([^;]+);/g)].map((m) => m[1]);
    expect(declarations.length).toBeGreaterThan(0);
    for (const value of declarations) {
      expect(value, `"${value}" must use space-separated channels`).not.toContain(',');
    }
    // ...and the same for every fallback inside an `rgb(var(--tns-...))` usage. The
    // fallback's own leading comma is required CSS syntax, so it is stripped before the
    // check — what must not appear is a comma BETWEEN channels.
    for (const m of TERMINAL_CSS.matchAll(/var\(--tns-(?:hue|on)([^)]*)\)/g)) {
      const fallback = m[1].replace(/^\s*,/, '');
      expect(fallback, `fallback "${fallback}" must be space-separated`).not.toContain(',');
    }
  });

  it('reserves green and red EXCLUSIVELY for the directional tone classes', () => {
    // One channel, one fact. A neutral highlight must never acquire the tape's green or red,
    // which would assert a direction the print does not have.
    for (const neutral of ['.tns-row.sig-significant.tone-neutral', '.tns-row.sig-burst.tone-neutral']) {
      expect(cssRule(TERMINAL_CSS, neutral)).not.toMatch(/--tns-hue:\s*(0 200 83|255 59 48)/);
    }
  });

  it('gives a BURST a stronger wash than a SIGNIFICANT print, and ordinary prints none', () => {
    const significant = Number(/--tns-wash:\s*([\d.]+)/.exec(cssRule(TERMINAL_CSS, '.tns-row.sig-significant.tone-buy'))?.[1]);
    const burst = Number(/--tns-wash:\s*([\d.]+)/.exec(cssRule(TERMINAL_CSS, '.tns-row.sig-burst.tone-buy'))?.[1]);
    expect(burst).toBeGreaterThan(significant);
    expect(significant).toBeGreaterThan(0);
    // Ordinary rows carry no wash at all (the base `.tns-row` variables set wash 0).
    expect(cssRules(TERMINAL_CSS, '.tns-row').some((b) => b.includes('--tns-wash: 0'))).toBe(true);
  });

  it('carries the highlight hue on the digits of a highlighted row', () => {
    const digits = cssRule(TERMINAL_CSS, '.tns-row.sig-burst .tns-price');
    expect(digits).toContain('rgb(var(--tns-on))');
  });

  it('leaves ordinary (sig-normal) digits neutral — never green, never red', () => {
    const price = cssRule(TERMINAL_CSS, '.tns-row.sig-normal .tns-price');
    expect(price).toContain('var(--text-primary)');
    const size = cssRule(TERMINAL_CSS, '.tns-row.sig-normal .tns-size');
    expect(size).toContain('var(--text-secondary)');
  });

  it('uses the ONE side hue for the block, so block and wash cannot disagree', () => {
    for (let tier = 0; tier <= 3; tier += 1) {
      const body = cssRule(TERMINAL_CSS, `.tns-block.band-${tier}`);
      expect(body).toContain('var(--tns-hue');
    }
  });

  it('never reintroduces a tick-direction class on the price', () => {
    // `.tns-price.up` / `.tns-price.down` were the pass-7 defect: they borrowed the side
    // colours for a DIFFERENT fact. Asserting their absence keeps a future "nice touch"
    // from quietly bringing them back. Comments are stripped first — the stylesheet
    // legitimately explains the removal by name, and that is not a live rule.
    for (const css of [TERMINAL_CSS, POLISH_CSS]) {
      const liveRules = css.replace(/\/\*[\s\S]*?\*\//g, '');
      expect(liveRules).not.toMatch(/\.tns-price\.(up|down)/);
    }
  });

  it('does not bring back the removed AT / TIME / EX columns in either stylesheet', () => {
    for (const css of [TERMINAL_CSS, POLISH_CSS]) {
      // The only surviving mentions are in comments explaining their removal.
      const liveRules = css.replace(/\/\*[\s\S]*?\*\//g, '');
      expect(liveRules).not.toMatch(/\.tns-side\b/);
      expect(liveRules).not.toMatch(/\.tns-time\b/);
      expect(liveRules).not.toMatch(/\.tns-ex\b/);
      expect(liveRules).not.toMatch(/\.tns-col-side\b/);
    }
  });

  it('resolves the L2 field to GREEN for the bid half and RED for the ask half', () => {
    // The final colour model, pinned at the stylesheet level: the hue is a property of the
    // SIDE class and nothing else. Green and red here mean exactly what they mean on the
    // tape, so the two panels cannot contradict each other.
    //
    // Joined across every rule for the class, because a class legitimately carries a grid
    // placement rule and the heat field rule separately.
    const bid = cssRulesExact(TERMINAL_CSS, '.l2-fill-bid').join('\n');
    const ask = cssRulesExact(TERMINAL_CSS, '.l2-fill-ask').join('\n');
    expect(bid).toContain('--l2-hue: 0 200 83');
    expect(ask).toContain('--l2-hue: 255 59 48');
    // Neither half may ever carry the other's hue, in any of its rules.
    expect(bid).not.toContain('--l2-hue: 255 59 48');
    expect(ask).not.toContain('--l2-hue: 0 200 83');
    // Space-separated channels, so `rgb(var(--l2-hue) / <alpha>)` is valid CSS.
    expect(bid).not.toMatch(/--l2-hue:[^;]*,/);
    expect(ask).not.toMatch(/--l2-hue:[^;]*,/);
  });

  it('has NO per-price hue rules left anywhere in the stylesheet', () => {
    // The regression guard for the whole correction. A returning rainbow would show up as a
    // `.lvl-N` class, a `PRICE_LEVEL_PALETTE` reference, or an `--l2-lr/lg/lb` triple.
    const live = TERMINAL_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(live).not.toMatch(/\.lvl-/);
    expect(live).not.toMatch(/--l2-l[rsgb]/);
    expect(live).not.toContain('PRICE_LEVEL_PALETTE');
  });

  it('lets only the SIZE band set the field strength, never the side', () => {
    // `.band-N` may set opacity, and the width comes from `--l2-w`. Neither may set a hue —
    // if it did, one channel would answer both "which side" and "how much".
    for (let band = 0; band <= 3; band += 1) {
      const body = cssRulesExact(TERMINAL_CSS, `.l2-fill.band-${band}`).join('\n');
      expect(body).toMatch(/--l2-alpha:/);
      expect(body).toMatch(/--l2-wash:/);
      expect(body).not.toMatch(/--l2-hue|background-color|background-image/);
    }
  });

  it('steps the size ladder monotonically, and keeps the wash below the block', () => {
    // Two numbers step together from band 0 to band 3. The wash must stay well below the
    // block alpha at EVERY tier, or the row background would out-shout the block and the
    // magnitude would be carried by the wrong layer.
    const read = (band: number) => {
      const body = cssRulesExact(TERMINAL_CSS, `.l2-fill.band-${band}`).join('\n');
      return {
        alpha: Number(/--l2-alpha:\s*([\d.]+)/.exec(body)?.[1]),
        wash: Number(/--l2-wash:\s*([\d.]+)/.exec(body)?.[1]),
      };
    };
    let prev = { alpha: -1, wash: -1 };
    for (let band = 0; band <= 3; band += 1) {
      const cur = read(band);
      expect(cur.alpha).toBeGreaterThan(prev.alpha);
      expect(cur.wash).toBeGreaterThan(prev.wash);
      expect(cur.wash).toBeLessThan(cur.alpha);
      prev = cur;
    }
    // A tiny level must be genuinely restrained, and the top tier genuinely dominant.
    expect(read(0).alpha).toBeLessThan(0.4);
    expect(read(3).alpha).toBeGreaterThan(0.85);
  });

  it('keeps the wash and the block on the SAME element so they cannot desync', () => {
    // Both halves of the two-layer field must live on the same element, or the wash and the
    // block would be positioned independently and the band could drift from its own block.
    const fill = cssRulesExact(TERMINAL_CSS, '.l2-fill[data-band]').join('\n');
    expect(fill).toContain('background-color');
    expect(fill).toContain('--l2-wash');
    expect(fill).toContain('background-image');
    expect(fill).toContain('--l2-alpha');
    // ...and both must take the hue from the SIDE variable rather than a literal, so the
    // side class is the single place that decides green vs red.
    expect(fill).toContain('var(--l2-hue)');
    expect(fill).not.toMatch(/rgb\(\s*\d/);
    // And the rule is gated on the presence of a level, so an empty half paints nothing.
    expect(cssRulesExact(TERMINAL_CSS, '.l2-fill[data-band]')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// BOTTOM-ROW PROPORTIONS (§11, §15)
//
// The requirement is a stated ratio, so it is worth testing as arithmetic. A layout
// assertion is unusually cheap here and unusually valuable: the previous proportions
// (roughly 31 / 24 / 45) were an emergent product of two constants, and nothing would have
// failed if a later edit drifted them back.
// ---------------------------------------------------------------------------

describe('bottom-row proportions', () => {
  it('sums to exactly one row', () => {
    const { depth, tape, watchlist } = LOWER_ROW_SHARES;
    expect(depth + tape + watchlist).toBeCloseTo(1, 10);
  });

  it('gives LEVEL 2 a COMPACT 28-34% of the lower row', () => {
    expect(LOWER_ROW_SHARES.depth).toBeGreaterThanOrEqual(0.28);
    expect(LOWER_ROW_SHARES.depth).toBeLessThanOrEqual(0.34);
  });

  it('gives TIME & SALES a compact 12-17% of the lower row', () => {
    expect(LOWER_ROW_SHARES.tape).toBeGreaterThanOrEqual(0.12);
    expect(LOWER_ROW_SHARES.tape).toBeLessThanOrEqual(0.17);
  });

  it('gives RADAR the remainder, which is now the WIDEST panel', () => {
    expect(LOWER_ROW_SHARES.watchlist).toBeGreaterThanOrEqual(0.5);
  });

  it('makes the tape MATERIALLY narrower than the book, not merely smaller', () => {
    // "Materially" needs a number. The tape is a companion strip; the book is the reading
    // surface. Anything under a 2x ratio is a tape that still competes for the eye.
    expect(LOWER_ROW_SHARES.depth / LOWER_ROW_SHARES.tape).toBeGreaterThanOrEqual(2);
  });

  it('keeps the tape the narrowest of the three', () => {
    expect(LOWER_ROW_SHARES.tape).toBeLessThan(LOWER_ROW_SHARES.depth);
    expect(LOWER_ROW_SHARES.tape).toBeLessThan(LOWER_ROW_SHARES.watchlist);
  });

  it('gives the tape its own much smaller minimum width, so the split is not clamped away', () => {
    // Dockview refuses `setSize` below a panel's minimum. A shared 200px floor would have
    // silently imposed a 200px tape — around a quarter of the row — and defeated the split.
    const source = readFileSync(
      join(__dirname, '..', '..', 'workspace', 'dockview', 'defaultLayout.ts'),
      'utf8'
    );
    const tapeMin = Number(/const TAPE_MIN_WIDTH = (\d+)/.exec(source)?.[1]);
    const sharedMin = Number(/const MIN_WIDTH = (\d+)/.exec(source)?.[1]);
    expect(tapeMin).toBeGreaterThan(0);
    expect(tapeMin).toBeLessThan(sharedMin);
  });

  it('assigns all three widths from the shares in one pass', () => {
    const source = readFileSync(
      join(__dirname, '..', '..', 'workspace', 'dockview', 'defaultLayout.ts'),
      'utf8'
    );
    // The previous implementation multiplied two constants together, which is why the
    // rendered ratio did not match the documented one. The fix is only a fix if the code
    // reads the three shares directly.
    expect(source).toContain('LOWER_ROW_SHARES');
    expect(source).toContain('lowerWidth * depth');
    expect(source).toContain('lowerWidth * tape');
  });
});

// ---------------------------------------------------------------------------
// RADAR IS UNTOUCHED (§15)
// ---------------------------------------------------------------------------

describe('RadarPanel architecture is unchanged by the L2 / tape rework', () => {
  it('imports none of the L2 or tape presentation modules', () => {
    const source = readFileSync(join(__dirname, '..', 'RadarPanel.tsx'), 'utf8');
    for (const module of ['depthIntensity', 'printMetrics']) {
      expect(source).not.toContain(`from './${module}'`);
    }
  });

  it('keeps its own class vocabulary, so the rework cannot have leaked into it', () => {
    const source = readFileSync(join(__dirname, '..', 'RadarPanel.tsx'), 'utf8');
    // Radar's own hooks must still be there...
    expect(source).toContain('radar-row');
    expect(source).toContain('RadarTableHeader');
    // ...and none of the L2 / tape vocabulary may have appeared in it.
    expect(source).not.toMatch(/l2-fill|lvl-\d|tns-row|tns-block/);
  });

  it('is not reachable from the L2 or tape modules, so the dependency runs one way', () => {
    for (const panel of ['Level2DepthPanel.tsx', 'TimeAndSalesPanel.tsx']) {
      const source = readFileSync(join(__dirname, '..', panel), 'utf8');
      expect(source).not.toContain('RadarPanel');
    }
  });

  it('leaves the canonical TRACKED / ARMED key-level architecture alone', () => {
    // This pass is presentation-only. The L2 and tape panels must not reach into the
    // universe store, the key-level store, or anything resembling arming/strategy — the
    // canonical `TickerEntry`/`KeyLevel` model is defined elsewhere and is not touched here.
    for (const panel of ['Level2DepthPanel.tsx', 'TimeAndSalesPanel.tsx']) {
      const source = readFileSync(join(__dirname, '..', panel), 'utf8');
      for (const forbidden of ['KeyLevelStore', 'TickerUniverseStore', 'armed', 'TRACKED', 'radarDay']) {
        expect(source, `${panel} must not reference ${forbidden}`).not.toContain(forbidden);
      }
    }
  });
});