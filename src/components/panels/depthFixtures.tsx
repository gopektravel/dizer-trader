/**
 * Paper Party — displayed-depth QA FIXTURES (deterministic, not live data)
 *
 * WHY THESE EXIST. The claims this pass has to prove are VISUAL: "bids are green and asks
 * are red", "I can tell an unusual amount of displayed liquidity instantly", "the tiny
 * levels stay subtle and the exceptional one dominates", "I can see a green or a red run on
 * the tape instantly", and "the tape is materially narrower than the book". None of those can
 * be evidenced from a live feed in this environment — every provider reports `backend
 * unreachable`, so the book and the tape have nothing in them to look at. A screenshot of an
 * empty panel proves nothing about a full one, and internet speed must not be able to change
 * the verdict.
 *
 * SO THESE RENDER THE PRODUCTION COMPONENTS. Not a copy of their markup: the fixtures call
 * `<Level2DepthPanel depth={...} />` and `<TimeAndSalesPanel trades={...} quote={...} />`
 * directly, so the rows, the side hues, the liquidity blocks, the grid placement, the
 * `--l2-w` / `--tns-w` inline numbers and the side classes on screen are the ones the app
 * draws in production. If the panel were refactored these fixtures would follow it and the
 * screenshots would keep meaning something; a duplicated mock would have silently diverged
 * and become worthless.
 *
 * WHAT EACH CAPTURE IS FOR (the captions are fixture chrome, never panel data):
 *
 *   L2   QUIET BOOK       a book of small levels only. Proves tiny liquidity stays subtle
 *                         and that nothing looks like an event when nothing is one.
 *   L2   LADDER           100 -> 250 -> 600 -> 1,500 -> 5,000 -> 20,000 on the bid and
 *                         80 -> 200 -> 500 -> 1,200 -> 4,000 -> 12,000 on the ask. Proves
 *                         the whole heatmap at once: green bids, red asks, and a smooth
 *                         subtle -> visible -> strong -> dominant progression.
 *   L2   HUGE BID         one dominant bid among ordinary levels, so the ordinary ones must
 *                         stay readable rather than being flattened.
 *   L2   HUGE ASK         the same on the ask side.
 *   BOTH PROPORTIONS      the book and the tape at the real 45 / 18 lower-row shares.
 *
 *   T&S  NORMAL MIXED     ordinary prints at the ask, at the bid and inside the spread.
 *   T&S  ASK-SIDE BURST   a long run of prints at the ask.
 *   T&S  BID-SIDE BURST   a long run at the bid.
 *   T&S  EXCEPTIONAL      one print far larger than anything else on the tape, placed
 *                         inside the spread so its neutrality is visible too.
 *
 * Reachable only in dev via `?l2-fixtures=1` and `?tape-fixtures=1`; see `panels.tsx`.
 */

import React from 'react';
import type { CapabilitySupply, Level1Quote, Level2Depth, MarketDataTrade } from '../../types/marketData';
import { Level2DepthPanel } from './Level2DepthPanel';
import { TimeAndSalesPanel } from './TimeAndSalesPanel';
import { LOWER_ROW_SHARES } from '../workspace/dockview/bottomRowShares';

/**
 * Is a named fixture gallery requested?
 *
 * Dev-only — the caller also checks `import.meta.env.DEV`. Read from the query string so it
 * needs no store wiring and cannot be reached by an ordinary reload of the saved workspace.
 * Returns false when there is no `window` (tests, SSR), and false rather than throwing on
 * a hostile query string.
 */
export function depthFixturesRequested(param: 'l2-fixtures' | 'tape-fixtures'): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get(param) === '1';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Deterministic inputs
// ---------------------------------------------------------------------------

/**
 * Clock anchor for every fixture timestamp.
 *
 * The NUMBERS are fixed — prices, sizes, sides, sequence, all of it — but the clock anchor
 * tracks the current minute rather than a hard-coded epoch. A hard-coded epoch (this used to
 * be 2026-01-06) makes every capture render `updated 6442h ago` as the calendar moves on,
 * which reads as a broken panel rather than as a fixture, and would have had a reviewer
 * chasing a presentation bug that does not exist. The freshness age is computed against the
 * wall clock anyway, so a fixed epoch was never actually deterministic in that cell; this
 * just makes the non-determinism land on a sensible value.
 *
 * Rounded DOWN to the minute so every timestamp in one page load is derived from a single
 * stable value and the panels do not disagree with each other mid-render.
 */
const T0 = Math.floor(Date.now() / 60_000) * 60_000;

/** A healthy-looking supply item. It carries no data; it only stops the panels saying so. */
const SUPPLY: CapabilitySupply = {
  capability: 'depth',
  supplier: 'QA FIXTURE',
  connected: true,
  quality: 'REALTIME',
  stale: false,
};

const TRADE_SUPPLY: CapabilitySupply = { ...SUPPLY, capability: 'trades' };

/**
 * A QUIET book: small levels only. Nothing here should look like an event, which is what
 * makes it the control case for "tiny liquidity stays subtle".
 */
const QUIET_BIDS = [60, 90, 120, 180, 240, 300];
const QUIET_ASKS = [50, 80, 140, 200, 260, 320];

/**
 * THE LADDER. Tiny -> medium -> large -> exceptional on each side, with DIFFERENT numbers
 * per side so the fixture cannot be mistaken for a symmetric mock. Every band from 0 to 3
 * is reachable and the top levels are the dominant objects on their side.
 */
const LADDER_BIDS = [100, 250, 600, 1_500, 5_000, 20_000];
const LADDER_ASKS = [80, 200, 500, 1_200, 4_000, 12_000];

/**
 * A book with a DIFFERENT size list per side.
 *
 * Prices walk one cent DOWN for bids and one cent UP for asks, so every level is distinct
 * and the rank pairing is exact. The two size lists are deliberately separate: the fixture
 * must be able to put a different amount of liquidity on each side.
 */
function twoSided(bidSizes: number[], askSizes: number[]): Level2Depth {
  return {
    symbol: 'SPY',
    bids: bidSizes.map((size, i) => ({ price: 765.57 - i * 0.01, size })),
    asks: askSizes.map((size, i) => ({ price: 765.65 + i * 0.01, size })),
    timestamp: T0,
    source: 'QA FIXTURE',
  };
}

/**
 * A tape over a fixed quote window.
 *
 * `bid` / `ask` are the quote the panel classifies against, and `price` is where each print
 * actually printed — so `AT ASK`, `AT BID` and the neutral interior are all reachable from
 * these fixtures, with no provider involved.
 */
function quote(bid: number, ask: number): Level1Quote {
  return {
    symbol: 'SPY',
    bid,
    ask,
    bidSize: 1,
    askSize: 1,
    last: ask,
    lastSize: 1,
    spread: ask - bid,
    volumeToday: 1,
    dayHigh: ask,
    dayLow: bid,
    dayOpen: bid,
    previousClose: bid,
    changeAmount: 0,
    changePercent: 0,
    timestamp: T0,
    source: 'QA FIXTURE',
  };
}

/**
 * Spacing between synthetic prints, and it is NOT arbitrary.
 *
 * `classifyPrintSide` refuses to classify a print against a quote more than
 * `DEFAULT_MAX_CONTEMPORANEOUS_MS` (2,000ms) away, and reports INDETERMINATE instead — which
 * is the honest behaviour, because a quote from two seconds ago is not evidence about where
 * this print landed. The fixtures hold ONE fixed quote, so every print in a capture has to
 * sit inside that window or the run silently degrades into half-neutral rows and the capture
 * stops proving the thing it exists to prove. 12 prints at 120ms span 1,320ms, comfortably
 * inside it. This coupling is invisible from the fixture alone, which is why it is written
 * down: shortening the window or lengthening the run without changing this constant would
 * quietly break the burst captures.
 */
const STEP_MS = 120;
function prints(sizes: number[], prices: number[], startMs = 0): MarketDataTrade[] {
  return sizes.map((size, i) => ({
    symbol: 'SPY',
    source: 'QA FIXTURE',
    price: prices[i],
    size,
    timestamp: T0 + startMs + i * STEP_MS,
    exchange: i % 3 === 0 ? 'ARCA' : i % 3 === 1 ? 'BATS' : 'EDGX',
  }));
}

interface Capture<P> {
  id: string;
  /** What this capture is here to prove. Fixture chrome, never panel data. */
  caption: string;
  props: P;
}

// --- L2 captures ------------------------------------------------------------

const L2_CAPTURES: Array<Capture<React.ComponentProps<typeof Level2DepthPanel>>> = [
  {
    id: 'quiet',
    caption:
      'QUIET BOOK - small levels only, 50 through 320. Green bids on the left, red asks on the right, and every block restrained: nothing here is an event, so nothing should look like one.',
    props: {
      symbol: 'SPY',
      loading: false,
      depth: twoSided(QUIET_BIDS, QUIET_ASKS),
      supplyItem: SUPPLY,
    },
  },
  {
    id: 'ladder',
    caption:
      'THE LADDER - bid 100 / 250 / 600 / 1,500 / 5,000 / 20,000 against ask 80 / 200 / 500 / 1,200 / 4,000 / 12,000. The whole heatmap in one frame: green means bid, red means ask, and the field grows from a subtle sliver to a dominant block. No rainbow: every bid is the same green and every ask the same red, whatever the price.',
    props: {
      symbol: 'SPY',
      loading: false,
      depth: twoSided(LADDER_BIDS, LADDER_ASKS),
      supplyItem: SUPPLY,
    },
  },
  {
    id: 'huge-bid',
    caption:
      'HUGE BID - one 20,000-share bid among ordinary ones. Its field fills essentially the whole bid half, and the ordinary bids above and below it stay readable: one outlier must not flatten the ladder.',
    props: {
      symbol: 'SPY',
      loading: false,
      depth: twoSided([20_000, 100, 150, 200, 250, 300], QUIET_ASKS),
      supplyItem: SUPPLY,
    },
  },
  {
    id: 'huge-ask',
    caption:
      'HUGE ASK - the same 20,000-share level on the ask side, to prove the right half resolves the same way. Same magnitude, same geometry, the other side colour.',
    props: {
      symbol: 'SPY',
      loading: false,
      depth: twoSided(QUIET_BIDS, [20_000, 80, 140, 200, 260, 320]),
      supplyItem: SUPPLY,
    },
  },
];

// --- T&S captures -----------------------------------------------------------

/** Ask 100.06 / bid 100.00. Inside the spread is anything strictly between. */
const Q = quote(100.0, 100.06);
const AT_ASK = 100.06;
const AT_BID = 100.0;
const INSIDE = [100.02, 100.03];

const TAPE_CAPTURES: Array<Capture<React.ComponentProps<typeof TimeAndSalesPanel>>> = [
  {
    id: 'normal',
    caption:
      'NORMAL MIXED TAPE - ordinary prints at the ask, at the bid and inside the spread. Green, red and neutral rows side by side, no print large enough to shout, and nothing on screen but a price, a size and a colour.',
    props: {
      symbol: 'SPY',
      loading: false,
      quote: Q,
      supplyItem: TRADE_SUPPLY,
      trades: prints(
        [100, 50, 150, 80, 200, 40, 120, 60, 250, 90],
        [AT_ASK, AT_BID, INSIDE[0], INSIDE[1], AT_ASK, AT_BID, INSIDE[0], INSIDE[1], AT_ASK, AT_BID]
      ),
    },
  },
  {
    id: 'ask-burst',
    caption:
      'GREEN ASK-SIDE BURST - 12 consecutive prints at the ask. The run has to be visible as a stripe before a single digit is read; sizes climb through the tiers so the block widens as it goes.',
    props: {
      symbol: 'SPY',
      loading: false,
      quote: Q,
      supplyItem: TRADE_SUPPLY,
      trades: prints(
        [200, 400, 600, 1_000, 2_000, 3_000, 150, 500, 800, 1_200, 250, 700],
        new Array<number>(12).fill(AT_ASK)
      ),
    },
  },
  {
    id: 'bid-burst',
    caption:
      'RED BID-SIDE BURST - 12 consecutive prints at the bid, mirroring the green run exactly. Same geometry in red, so the two are provably symmetric and neither borrows the other\'s colour.',
    props: {
      symbol: 'SPY',
      loading: false,
      quote: Q,
      supplyItem: TRADE_SUPPLY,
      trades: prints(
        [3_000, 2_000, 1_000, 600, 400, 200, 150, 500, 800, 1_200, 250, 700],
        new Array<number>(12).fill(AT_BID)
      ),
    },
  },
  {
    id: 'exceptional',
    caption:
      'EXCEPTIONAL PRINT - one 20,000-share print inside the spread, on an otherwise ordinary tape. The block fills the row and the strongest tier applies, but the row stays NEUTRAL: nothing in the data establishes a direction, so none is drawn.',
    props: {
      symbol: 'SPY',
      loading: false,
      quote: Q,
      supplyItem: TRADE_SUPPLY,
      trades: prints(
        [150, 100, 20_000, 80, 250, 60, 400, 90, 300, 120],
        [AT_ASK, INSIDE[0], INSIDE[1], AT_BID, INSIDE[0], AT_BID, AT_ASK, INSIDE[0], AT_ASK, AT_BID]
      ),
    },
  },
];

// ---------------------------------------------------------------------------
// The galleries
// ---------------------------------------------------------------------------

/** Shared frame: a caption bar above the production panel, and a bounded viewport below. */
const Gallery: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="l2-fixtures">
    <div className="l2-fixtures-note">
      QA FIXTURES - FIXED NUMBERS, NOT LIVE DATA. The panels below are the REAL
      <code> Level2DepthPanel </code>and<code> TimeAndSalesPanel </code>rendered from fixed inputs.
      In the book, COLOUR means WHICH SIDE (green bid, red ask) and GEOMETRY means HOW MUCH
      displayed liquidity is sitting at that level. On the tape, GREEN means the print was at
      or above the ask and RED means at or below the bid, with nothing at all inside the spread.
      Displayed size is liquidity that happened to be posted: it is not support, not resistance,
      and it implies nothing about intent.
    </div>
    {children}
  </div>
);

const Capture: React.FC<{ caption: string; children: React.ReactNode }> = ({ caption, children }) => (
  <section className="l2-fixture">
    <h3 className="l2-fixture-cap">{caption}</h3>
    <div className="l2-fixture-frame">{children}</div>
  </section>
);

/**
 * THE PROPORTIONS CAPTURE — the one that settles "is the tape materially narrower than the
 * book?" rather than asserting it in a caption.
 *
 * Both panels are rendered side by side at the SAME widths `defaultLayout.ts` actually
 * applies to the lower row (45 / 18), inside one shared frame, so the width difference is
 * visible in a single screenshot with no window, no Dockview and no manual dragging in the
 * way. The shares are imported, not retyped: if the layout constants ever change, this
 * capture changes with them and stops being evidence for a layout that no longer exists.
 */
const PROPORTION_FRAME_WIDTH = 900;

const ProportionsCapture: React.FC = () => {
  // Selected by ID, not by index: an index silently points at the wrong capture the moment
  // someone reorders or removes one, and this frame's whole job is to be evidence.
  const depth = L2_CAPTURES.find((c) => c.id === 'ladder')!.props;
  const tape = TAPE_CAPTURES.find((c) => c.id === 'exceptional')!.props;
  return (
    <section className="l2-fixture">
      <h3 className="l2-fixture-cap">
        PROPORTIONS - the real lower row, at the real shares. LEVEL 2 takes {Math.round(
          LOWER_ROW_SHARES.depth * 100
        )}
        % and TIME &amp; SALES {Math.round(LOWER_ROW_SHARES.tape * 100)}%, rendered side by side
        at the widths Dockview is given. The tape is a companion strip, not a second book.
      </h3>
      <div className="l2-fixture-frame l2-fixture-proportions" style={{ width: PROPORTION_FRAME_WIDTH }}>
        <div className="l2-proportion-cell" style={{ flexBasis: `${LOWER_ROW_SHARES.depth * 100}%` }}>
          <Level2DepthPanel {...depth} />
        </div>
        <div className="l2-proportion-cell" style={{ flexBasis: `${LOWER_ROW_SHARES.tape * 100}%` }}>
          <TimeAndSalesPanel {...tape} />
        </div>
        <div className="l2-proportion-cell l2-proportion-radar" style={{ flexBasis: `${LOWER_ROW_SHARES.watchlist * 100}%` }}>
          <div className="l2-proportion-placeholder">RADAR {Math.round(LOWER_ROW_SHARES.watchlist * 100)}%</div>
        </div>
      </div>
    </section>
  );
};

/**
 * The LEVEL 2 gallery: the book captures plus the side-by-side proportions capture.
 *
 * The frames are sized to a realistic panel, because the whole point of the layout is how
 * much of a real pane the book fills - a 600px-tall screenshot would show more levels than
 * the user ever sees at once.
 */
export const Level2FixtureGallery: React.FC = () => (
  <Gallery>
    {L2_CAPTURES.map((capture) => (
      <Capture key={capture.id} caption={capture.caption}>
        <Level2DepthPanel {...capture.props} />
      </Capture>
    ))}
    <ProportionsCapture />
  </Gallery>
);

/** The TIME & SALES gallery: four tape captures, plus the same proportions capture. */
export const TapeFixtureGallery: React.FC = () => (
  <Gallery>
    {TAPE_CAPTURES.map((capture) => (
      <Capture key={capture.id} caption={capture.caption}>
        <TimeAndSalesPanel {...capture.props} />
      </Capture>
    ))}
    <ProportionsCapture />
  </Gallery>
);