/**
 * `volumeFixtures` — the deterministic QA gallery for the 1-minute volume indicators.
 *
 * WHY A GALLERY RATHER THAN A UNIT TEST
 *
 * These two indicators can pass every numeric assertion and still be unusable, because "usable"
 * is a visual property: the highlight has to be findable at a glance without swamping the price,
 * the RVOL line has to read as a line rather than as a second histogram, and the provisional
 * extension has to be legible as "not real yet". None of that is observable from a number.
 *
 * So every case below is rendered by the REAL `CandleChart`, from the REAL pure calculation
 * modules, with fixed inputs. A screenshot of this page is evidence about production rendering
 * rather than about a test-only approximation of it.
 *
 * Dev-only, reached via `?vol-fixtures=1` (the caller also checks `import.meta.env.DEV`).
 *
 * THE CASES
 *
 *   A  quiet volume                nothing highlighted anywhere
 *   B  one expansion event         a single CLIMAX bar, muted everywhere else
 *   C  interesting, positive candle
 *   D  interesting, negative candle     <- the direction-independence proof, side by side with C
 *   E  rejection candle            swept low, closed back up, heavy volume
 *   F  RVOL rising                a genuine time-of-day series climbing
 *   G  RVOL falling               the mirror image
 *   H  insufficient RVOL history  the NAMED fallback, labelled as such
 *   P  REAL SPY session         390 unedited provider bars, the only non-synthetic case
 *
 * C and D are deliberately the SAME volume and range with open/close swapped, so the two panels
 * look different only where price differs. If the histogram ever encoded direction, C and D
 * would diverge in colour and the pair would give it away immediately.
 */

import React from 'react';
import type { CandleBar, MarketDataTrade, Timeframe } from '../../types/marketData';
import { etWallToMs } from '../../indicators/session';
import { CandleChart } from './CandleChart';
import {
  buildVolume1mOverlay,
  shouldRenderVolumeIndicators,
  type Volume1mOverlay,
} from './volume1mOverlay';
import { confirmationSettings } from './volumeConfirmation';
import { stackedPanes, volumeBarHeightPx, volumePaneHeights } from './chartMath';
import { rvolSettings } from './rvol';
import { MINUTE_MS, MANAGER_PRINT_BUFFER_CAPACITY } from './volumeProjection';

// ---------------------------------------------------------------------------
// Flag
// ---------------------------------------------------------------------------

/** Dev-only. Read from the query string so it needs no store wiring. */
export function volumeFixturesRequested(param: 'vol-fixtures' = 'vol-fixtures'): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get(param) === '1';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/**
 * A fixed clock anchor in ET.
 *
 * Hard-coded rather than `Date.now()`-derived, unlike the Level 2 gallery. These cases are
 * about the RELATIVE shape of a session — rising RVOL, a climax at a particular slot — and a
 * session that slides across real days would move 09:35 into different relative positions as
 * the calendar moves. The dates are a Monday-to-Tuesday week so the RVOL baseline always has
 * real prior sessions behind it and the weekend is never mistaken for a session.
 */
const et = (day: number, hour: number, minute: number): number =>
  etWallToMs(2026, 3, day, hour, minute, 'America/New_York');

const bar = (timestamp: number, shape: { open: number; high: number; low: number; close: number; volume: number }): CandleBar => ({
  symbol: 'TEST',
  timeframe: '1m',
  timestamp,
  open: shape.open,
  high: shape.high,
  low: shape.low,
  close: shape.close,
  volume: shape.volume,
});

const run = (
  startMs: number,
  count: number,
  build: (index: number) => { open: number; high: number; low: number; close: number; volume: number }
): CandleBar[] => Array.from({ length: count }, (_, index) => bar(startMs + index * MINUTE_MS, build(index)));

/** Quiet bars with a small, believable range — the "ordinary" neighbourhood. */
const QUIET = { open: 100, high: 100.5, low: 99.5, close: 100, volume: 1_000 };

/** Six prior sessions of five bars each: enough for a genuine time-of-day median. */
const HISTORY = [2, 3, 4, 5, 6, 9].flatMap((day) =>
  run(et(day, 9, 35), 5, () => QUIET)
);

/** One session of eight bars, the first of which is replaced per case. */
function session(first: { open: number; high: number; low: number; close: number; volume: number }): CandleBar[] {
  return run(et(10, 9, 35), 8, (index) => (index === 0 ? first : QUIET));
}

// ---------------------------------------------------------------------------
// Data verification — NOT a styling case
// ---------------------------------------------------------------------------

/**
 * The volumes the requirements name explicitly, in one visible window: 100k, 200k, 500k, 1M.
 *
 * These are real share counts of the kind a liquid one-minute bar actually carries, not toy
 * numbers. Each gets its own bar, in ascending order, spaced far enough apart to be measured
 * individually, and surrounded by ordinary bars so the shared scale has context.
 *
 * The purpose is to separate two failures that look identical in a screenshot: a volume pane
 * that is merely SMALL, and a volume pane that is WRONG. A pane can be cramped and still be
 * perfectly proportional; it can also fill the pane beautifully while quietly showing something
 * other than traded volume. Only the numbers distinguish those.
 */
const LADDER_VOLUMES = [100_000, 200_000, 500_000, 1_000_000];
const LADDER_BACKGROUND = 40_000;

const LADDER_BARS: CandleBar[] = run(et(10, 9, 35), 24, (index) => {
  const offset = index - 10;
  const volume = LADDER_VOLUMES.includes(LADDER_VOLUMES[offset]) ? LADDER_VOLUMES[offset] : LADDER_BACKGROUND;
  return { open: 100, high: 100.6, low: 99.4, close: 100.2, volume };
});

// ---------------------------------------------------------------------------
// The overlay, built by the real calculation layer
// ---------------------------------------------------------------------------

interface FixtureSpec {
  id: string;
  title: string;
  /** What the reader is meant to be able to see. Printed under the chart. */
  expect: string;
  bars: CandleBar[];
  prints?: MarketDataTrade[];
  nowMs?: number;
  /**
   * When set, the REAL forming bar is injected after `bars` with this much volume, so the
   * solid-versus-faint split and the projected/confirmed distinction can be inspected rather
   * than described.
   */
  forming?: { volume: number; elapsedMs: number; high: number; low: number; close: number };
  /**
   * Which timeframe this case is rendered as.
   *
   * Defaults to `'1m'`. The `DAILY` / `10m` cases exist to make "unchanged" inspectable: the
   * gallery refuses the indicators on them through the same gate the real wiring uses, so the
   * legacy strip can be compared against a 1-minute pane on the same page.
   */
  timeframe?: Timeframe;
}

/**
 * Resolve a spec into the bars to DRAW and the overlay to draw it with.
 *
 * Both are returned together on purpose. The chart and the overlay are joined by bar INDEX, so
 * they must be built from the same array — resolving the forming candle here rather than
 * inside each case is what guarantees the last bar in the histogram is the same bar the
 * projection is describing.
 */
interface ResolvedFixture {
  bars: CandleBar[];
  overlay: Volume1mOverlay | null;
}

function resolve(spec: FixtureSpec): ResolvedFixture {
  const last = spec.bars[spec.bars.length - 1];
  const prints = spec.prints ?? [];
  let bars = spec.bars;
  let nowMs = spec.nowMs ?? 0;

  if (spec.forming) {
    // Append a real forming candle whose own volume is the manager's accumulation of the
    // prints, then run the clock forward inside that minute so the projection is live.
    const formingStart = FORMING_START;
    bars = [
      ...spec.bars,
      bar(formingStart, {
        open: last.close,
        high: spec.forming.high,
        low: spec.forming.low,
        close: spec.forming.close,
        volume: spec.forming.volume,
      }),
    ];
    nowMs = formingStart + spec.forming.elapsedMs;
  }

  const overlay = buildVolume1mOverlay(bars, {
    // A short window keeps the fixtures compact while leaving real warm-up visible.
    confirmation: { ...confirmationSettings('1m'), window: 5 },
    rvol: rvolSettings(),
    live: { prints, nowMs, printBufferCapacity: MANAGER_PRINT_BUFFER_CAPACITY },
  });
  return { bars, overlay };
}

// ---------------------------------------------------------------------------
// Cases A - H
// ---------------------------------------------------------------------------

const FORMING_START = et(10, 9, 43);

const HEAVY_PRINTS: MarketDataTrade[] = [
  { symbol: 'TEST', source: 'TEST', price: 100.2, size: 9_000, timestamp: FORMING_START + 4_000 },
  { symbol: 'TEST', source: 'TEST', price: 100.4, size: 7_000, timestamp: FORMING_START + 11_000 },
];

export const VOLUME_FIXTURES: FixtureSpec[] = [
  {
    id: 'A',
    title: 'A — quiet volume',
    expect: 'Nothing is highlighted. Every bar is the muted normal fill, including the last.',
    bars: [...HISTORY, ...session(QUIET)],
  },
  {
    id: 'B',
    title: 'B — one expansion event',
    expect: 'Exactly one bar is highlighted: heavy volume that also travelled a long way (climax).',
    bars: [...HISTORY, ...session({ open: 100, high: 104, low: 100, close: 103.9, volume: 9_000 })],
  },
  {
    id: 'C',
    title: 'C — interesting on a positive candle',
    expect: 'The highlight appears on a candle that closed above its open. No directional colour is implied.',
    bars: [...HISTORY, ...session({ open: 100, high: 104, low: 100, close: 103.9, volume: 9_000 })],
  },
  {
    id: 'D',
    title: 'D — interesting on a negative candle',
    expect:
      'Identical volume and range to case C, with open and close swapped. The highlight is the SAME colour: ' +
      'direction is carried by the candle body, never by the histogram.',
    bars: [
      ...HISTORY,
      ...session({ open: 103.9, high: 104, low: 100, close: 100, volume: 9_000 }),
    ],
  },
  {
    id: 'E',
    title: 'E — rejection candle with interesting volume',
    expect: 'A long lower wick swept and closed back up on heavy volume: highlighted, like every other event.',
    bars: [
      ...HISTORY,
      ...session({ open: 100, high: 100.3, low: 95.5, close: 100.2, volume: 11_000 }),
    ],
  },
  {
    id: 'F',
    title: 'F — RVOL rising',
    expect: 'A genuine time-of-day series above its 1.0 hairline and still climbing. The readout shows RVOL x.x.',
    bars: [
      ...HISTORY,
      ...run(et(10, 9, 35), 8, (index) => ({
        open: 100,
        high: 100.5,
        low: 99.5,
        close: 100,
        volume: index < 2 ? 900 : 1_000 + index * 1_400,
      })),
    ],
  },
  {
    id: 'G',
    title: 'G — RVOL falling',
    expect: 'The mirror of F: participation contracting, line falling back toward the 1.0 hairline.',
    bars: [
      ...HISTORY,
      ...run(et(10, 9, 35), 8, (index) => ({
        open: 100,
        high: 100.5,
        low: 99.5,
        close: 100,
        volume: index < 2 ? 4_200 : 4_200 - (index - 2) * 500,
      })),
    ],
  },
  {
    id: 'H',
    title: 'H — insufficient RVOL history',
    expect:
      'A single session, so there is no time-of-day baseline. The line still reads as a LOCAL trend, and the ' +
      'overlay reports the limitation rather than pretending to be a true RVOL.',
    bars: session(QUIET),
  },
];

// ---------------------------------------------------------------------------
// The live/projection cases
// ---------------------------------------------------------------------------

const LIVE_SPECS: FixtureSpec[] = [
  {
    id: 'I',
    title: 'I — forming bar, projected interesting (PROVISIONAL)',
    expect:
      'The solid part is real traded volume. The faint extension above it is the projection, dashed because it ' +
      'is provisional. This signal is allowed to vanish as the minute develops.',
    bars: [...HISTORY, ...session(QUIET)],
    prints: HEAVY_PRINTS,
    forming: { volume: 16_000, elapsedMs: 22_000, high: 100.9, low: 99.8, close: 100.7 },
  },
  {
    id: 'J',
    title: 'J — forming bar, too early to project',
    expect:
      'At four seconds the projection is refused outright, so no extension is drawn at all — a single early print ' +
      'cannot be scaled into an absurd forecast.',
    bars: [...HISTORY, ...session(QUIET)],
    prints: [HEAVY_PRINTS[0]],
    forming: { volume: 9_000, elapsedMs: 4_000, high: 100.3, low: 99.8, close: 100.1 },
  },
  {
    id: 'K',
    title: 'K — forming bar, no prints yet',
    expect: 'Nothing has traded in this minute. No projection, and no invented volume either.',
    bars: [...HISTORY, ...session(QUIET)],
    prints: [],
    forming: { volume: 0, elapsedMs: 30_000, high: 100, low: 100, close: 100 },
  },
];

/** The two closed-bar states, rendered for comparison with case I. */
const CLOSED_SPECS: FixtureSpec[] = [
  {
    id: 'L',
    title: 'L — closed bar, CONFIRMED interesting',
    expect:
      'The same bar after its minute closed: the projection is gone, the full real volume is solid, and the state ' +
      'is locked as confirmed. A later minute can never rewrite it.',
    bars: [...HISTORY, ...session({ open: 100, high: 104, low: 100, close: 103.9, volume: 9_000 })],
  },
];

/**
 * The data-proof case. Rendered through the real chart like every other case, but its caption
 * prints the EXPECTED pixel heights for the four named volumes so the rendered result can be
 * compared against a number rather than against an impression.
 */
const LADDER_CASE: FixtureSpec = {
  id: 'M',
  title: 'M — RAW VOLUME SCALE PROOF (100k / 200k / 500k / 1M, one shared scale)',
  expect:
    'Four real volumes in one visible window on ONE shared scale. Heights must be proportional: 200k is twice ' +
    '100k, 500k is five times, 1M fills the strip. This case verifies DATA, not styling — if these heights are ' +
    'not proportional the volume pipeline is wrong and nothing else about the pane matters.',
  bars: LADDER_BARS,
};

/**
 * THE UNCHANGED PANES, rendered through the same component on the same page.
 *
 * "Daily and 10-minute are unchanged" is a claim that is easy to assert and impossible to
 * believe without a side-by-side. These cases feed the gallery's own bars into a `DAILY` and a
 * `10m` pane: the gate refuses the indicators, so what renders is the legacy fixed-height
 * green/red strip, and the printed geometry line above it should read `UNCHANGED` with a legacy
 * 18px strip and no RVOL pane at all.
 *
 * If a future edit ever lets the 1-minute pane structure leak across the gate, this is the case
 * that catches it.
 */
const LEGACY_CASES: FixtureSpec[] = [
  {
    id: 'N',
    title: 'N — DAILY, unchanged (no panes, no RVOL, legacy 18px strip)',
    expect:
      'The same component and the same bars, rendered as DAILY. The gate refuses the indicators, so what ' +
      'renders is the legacy fixed-height green/red strip: no stacked panes, no RVOL strip, no separators. ' +
      'Nothing about the 1-minute pane structure may reach this timeframe.',
    bars: LADDER_BARS,
    timeframe: 'D',
  },
  {
    id: 'O',
    title: 'O — 10 MINUTE, unchanged (no panes, no RVOL, legacy 18px strip)',
    expect:
      'Identical to case N at the 10-minute timeframe. Both unchanged panes are here so they can be compared ' +
      'against the 1-minute stack above on the same page rather than from memory.',
    bars: LADDER_BARS,
    timeframe: '10m',
  },
];

// ---------------------------------------------------------------------------
// REAL PROVIDER DATA — one real regular session, unedited
// ---------------------------------------------------------------------------

/**
 * 390 REAL SPY one-minute bars, 09:30 to 15:59 ET on 2026-10-02, exactly as OpenD returned them.
 *
 * WHY THIS CASE EXISTS, AND WHY IT IS EMBEDDED RATHER THAN RE-FETCHED
 *
 * Every other case in this gallery is synthetic, which means every other case is only as
 * realistic as whoever wrote it. This one is the tape. It was pulled through the SAME raw MFTP
 * path production uses (`history_kl_1m` from OpenD on 127.0.0.1:11111) and transcribed here
 * field for field as `[ts, open, high, low, close, volume]`. Nothing rounded, smoothed,
 * resampled or invented.
 *
 * It is here because of what it contains, and because of what it honestly does NOT contain.
 *
 * WHAT IS IN IT, MEASURED ON THESE 390 BARS
 *
 *     median    65,913      p90  176,467      p95  240,106
 *     p98      312,311      max 1,427,028
 *
 * WHAT THE CEILING DOES TO THAT WINDOW, at a 90px volume pane
 *
 *     strict max (1,427,028)      p98 (312,311)
 *       median bar    4.16px          18.99px      4.57x taller
 *       p90 bar      11.13px          50.85px
 *       p95 bar      15.14px          69.19px
 *       on 1px floor      0 bars            0 bars
 *       clipped            0 bars            8 bars (2.05%)
 *
 * Read that honestly: in THIS window a strict max does not crush the median onto the floor. The
 * median still gets 4px and nothing needs clipping. What a strict max wastes is the pane. Four
 * fifths of it is empty air above bars that almost nobody is looking at, paid for by the ordinary
 * minutes that are. The p98 ceiling hands those ordinary minutes 4.57x the height and buys it
 * with 8 clipped bars, which are drawn full height AND MARKED — a capped bar that looks merely
 * tall is a lie about the data.
 *
 * The floor collapse is real too, but it is NOT this window's problem: it needs the sub-1,000-share
 * after-hours minutes, which a 1,128-bar visible window picks up and a 390-bar regular session
 * does not. This case has none — every one of these 390 minutes is above 1,000 shares. That is
 * why the case exists as well as why it does not: it is the control. If the histogram looks
 * like this and the wider window does not, the difference is the after-hours minutes, and that is
 * a fact about the feed, not about the scale.
 *
 * Those thin after-hours minutes are real and they are drawn as reported. In the wider window
 * they run to single-share bars with a high exactly equal to the low, and a trailing median in
 * the low hundreds — which is precisely the arithmetic that used to flag them INTERESTING at a
 * ratio of 40. The thin-baseline gate exists so a ratio against a 167-share median is not allowed
 * to say anything.
 *
 * These numbers are asserted, not decorative: `__tests__/volumeRealSession.test.ts` re-derives
 * every one of them from the rows below and fails if this comment and the code disagree.
 */
const SPY_REAL_ROWS: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [1790947800000, 770.72, 770.85, 770.52, 770.67, 23176],
  [1790947860000, 770.58, 770.84, 770.15, 770.285, 640117],
  [1790947920000, 770.27, 770.43, 769.52, 769.54, 223379],
  [1790947980000, 769.525, 770.2399, 769.49, 770.16, 224803],
  [1790948040000, 770.17, 770.34, 769.78, 769.88, 164320],
  [1790948100000, 769.88, 770.72, 769.8501, 770.7, 149064],
  [1790948160000, 770.69, 770.89, 770.44, 770.72, 250431],
  [1790948220000, 770.705, 770.8, 770.4605, 770.79, 118171],
  [1790948280000, 770.8, 771.12, 770.67, 771.005, 198310],
  [1790948340000, 771, 771.02, 770.49, 770.8, 141834],
  [1790948400000, 770.78, 770.81, 770.41, 770.79, 147636],
  [1790948460000, 770.81, 770.81, 770.405, 770.455, 81754],
  [1790948520000, 770.455, 770.64, 770.252, 770.64, 121178],
  [1790948580000, 770.66, 771.15, 770.58, 771.01, 108447],
  [1790948640000, 771.02, 771.65, 771.0101, 771.28, 199980],
  [1790948700000, 771.3, 771.645, 771.085, 771.625, 82558],
  [1790948760000, 771.64, 772.09, 771.61, 771.81, 192250],
  [1790948820000, 771.79, 772.075, 771.75, 771.9, 145516],
  [1790948880000, 771.91, 772.005, 771.72, 771.92, 131895],
  [1790948940000, 771.91, 771.915, 771.17, 771.62, 223915],
  [1790949000000, 771.57, 771.7, 771.23, 771.35, 118005],
  [1790949060000, 771.37, 771.75, 771.28, 771.59, 87631],
  [1790949120000, 771.56, 771.655, 771.13, 771.31, 103878],
  [1790949180000, 771.35, 771.3895, 771.06, 771.17, 97367],
  [1790949240000, 771.16, 771.16, 770.65, 770.72, 111688],
  [1790949300000, 770.74, 770.94, 770.16, 770.21, 110485],
  [1790949360000, 770.19, 770.245, 769.535, 769.62, 174634],
  [1790949420000, 769.62, 769.72, 769.22, 769.445, 175766],
  [1790949480000, 769.43, 770.13, 769.07, 769.87, 420949],
  [1790949540000, 769.87, 770.59, 769.87, 770.585, 247441],
  [1790949600000, 770.56, 770.67, 770.11, 770.55, 75666],
  [1790949660000, 770.56, 770.56, 769.88, 770.38, 126063],
  [1790949720000, 770.37, 771.01, 770.3039, 770.85, 128426],
  [1790949780000, 770.8798, 771.3, 770.77, 771.205, 104637],
  [1790949840000, 771.21, 771.44, 771.07, 771.4199, 89041],
  [1790949900000, 771.4301, 771.66, 771.24, 771.63, 1427028],
  [1790949960000, 771.62, 771.8, 771.46, 771.57, 136462],
  [1790950020000, 771.57, 771.67, 771.38, 771.41, 87934],
  [1790950080000, 771.42, 771.54, 771.22, 771.235, 85716],
  [1790950140000, 771.235, 771.53, 771.05, 771.4, 128347],
  [1790950200000, 771.41, 771.47, 771.14, 771.14, 75699],
  [1790950260000, 771.16, 771.6793, 771.06, 771.555, 90811],
  [1790950320000, 771.56, 771.56, 770.7, 770.755, 165780],
  [1790950380000, 770.755, 771.37, 770.7, 771.37, 108397],
  [1790950440000, 771.38, 771.58, 771.32, 771.44, 90844],
  [1790950500000, 771.44, 771.68, 771.34, 771.47, 158657],
  [1790950560000, 771.475, 771.69, 771.305, 771.32, 110704],
  [1790950620000, 771.31, 771.56, 771.18, 771.48, 80945],
  [1790950680000, 771.475, 771.82, 771.425, 771.805, 99572],
  [1790950740000, 771.815, 772.07, 771.73, 771.87, 126647],
  [1790950800000, 771.87, 772, 771.81, 771.98, 120637],
  [1790950860000, 771.98, 772.28, 771.95, 772.1, 123076],
  [1790950920000, 772.11, 772.18, 771.925, 771.955, 148200],
  [1790950980000, 771.95, 772.025, 771.76, 771.95, 121699],
  [1790951040000, 771.99, 772.09, 771.68, 771.76, 131073],
  [1790951100000, 771.77, 772.35, 771.72, 772.35, 63394],
  [1790951160000, 772.34, 772.38, 772.13, 772.16, 60662],
  [1790951220000, 772.16, 772.46, 772.0767, 772.42, 84866],
  [1790951280000, 772.42, 772.49, 772.15, 772.19, 83616],
  [1790951340000, 772.18, 772.345, 772.1772, 772.34, 76207],
  [1790951400000, 772.33, 772.36, 772.02, 772.08, 114374],
  [1790951460000, 772.08, 772.13, 771.6, 771.701, 138975],
  [1790951520000, 771.7, 771.76, 771.48, 771.7, 95276],
  [1790951580000, 771.72, 771.8, 771.41, 771.43, 78270],
  [1790951640000, 771.42, 771.61, 771.305, 771.605, 98650],
  [1790951700000, 771.61, 771.81, 771.4, 771.765, 93389],
  [1790951760000, 771.77, 771.97, 771.69, 771.95, 131824],
  [1790951820000, 771.94, 772.02, 771.66, 771.99, 102841],
  [1790951880000, 771.99, 772.07, 771.73, 771.75, 99196],
  [1790951940000, 771.76, 772.18, 771.735, 772.16, 54090],
  [1790952000000, 772.18, 772.19, 771.915, 772.06, 57915],
  [1790952060000, 772.08, 772.22, 772.07, 772.17, 73096],
  [1790952120000, 772.21, 772.45, 772.09, 772.425, 83687],
  [1790952180000, 772.43, 772.65, 772.29, 772.33, 138634],
  [1790952240000, 772.33, 772.33, 771.9101, 772.06, 83089],
  [1790952300000, 772.055, 772.18, 771.87, 772.13, 46588],
  [1790952360000, 772.135, 772.14, 771.79, 771.84, 80255],
  [1790952420000, 771.85, 772.11, 771.83, 772.08, 51104],
  [1790952480000, 772.08, 772.235, 771.93, 772.155, 142057],
  [1790952540000, 772.16, 772.4425, 772.16, 772.39, 78126],
  [1790952600000, 772.39, 772.41, 772.06, 772.075, 58398],
  [1790952660000, 772.08, 772.095, 771.561, 771.71, 112360],
  [1790952720000, 771.72, 771.895, 771.63, 771.81, 135673],
  [1790952780000, 771.81, 771.82, 771.145, 771.2087, 100021],
  [1790952840000, 771.21, 771.36, 771.06, 771.22, 170260],
  [1790952900000, 771.225, 771.32, 770.82, 770.94, 110614],
  [1790952960000, 770.97, 771.43, 770.84, 771.43, 117007],
  [1790953020000, 771.48, 771.505, 771.26, 771.47, 69751],
  [1790953080000, 771.46, 771.59, 771.35, 771.465, 118183],
  [1790953140000, 771.47, 771.63, 770.9, 771, 71158],
  [1790953200000, 770.995, 771.0566, 770.75, 770.97, 64279],
  [1790953260000, 770.99, 771.12, 770.8, 770.91, 58950],
  [1790953320000, 770.905, 771.09, 770.82, 771.04, 54923],
  [1790953380000, 771.04, 771.04, 770.45, 770.47, 143715],
  [1790953440000, 770.49, 770.5, 769.97, 770.15, 197466],
  [1790953500000, 770.14, 770.23, 769.91, 769.97, 166448],
  [1790953560000, 769.97, 770.04, 769.665, 769.665, 115584],
  [1790953620000, 769.66, 769.8, 769.51, 769.7335, 177776],
  [1790953680000, 769.75, 769.815, 769.49, 769.5001, 95233],
  [1790953740000, 769.5, 769.64, 769.27, 769.6, 194310],
  [1790953800000, 769.59, 769.71, 768.939, 769.03, 142869],
  [1790953860000, 769.02, 769.26, 768.56, 768.8, 220789],
  [1790953920000, 768.79, 768.88, 768.37, 768.88, 129886],
  [1790953980000, 768.89, 768.97, 768.17, 768.21, 182251],
  [1790954040000, 768.23, 768.69, 768.22, 768.69, 130196],
  [1790954100000, 768.69, 768.82, 768.54, 768.67, 126118],
  [1790954160000, 768.66, 769.07, 768.49, 768.61, 147145],
  [1790954220000, 768.61, 768.63, 768.23, 768.32, 84023],
  [1790954280000, 768.33, 768.41, 767.93, 768.105, 125108],
  [1790954340000, 768.0903, 768.47, 768.03, 768.335, 76361],
  [1790954400000, 768.33, 768.53, 768.105, 768.1605, 89929],
  [1790954460000, 768.16, 768.16, 767.755, 767.8, 154004],
  [1790954520000, 767.81, 768.31, 767.785, 768.27, 182738],
  [1790954580000, 768.245, 768.51, 768.22, 768.355, 110909],
  [1790954640000, 768.35, 768.47, 768.215, 768.42, 61483],
  [1790954700000, 768.43, 768.465, 767.355, 767.355, 143040],
  [1790954760000, 767.355, 767.7, 767.145, 767.66, 316580],
  [1790954820000, 767.66, 768.09, 767.59, 768.02, 208578],
  [1790954880000, 768.02, 768.44, 767.9895, 768.275, 130637],
  [1790954940000, 768.29, 768.6232, 768.2015, 768.53, 64661],
  [1790955000000, 768.5, 768.86, 768.44, 768.79, 84816],
  [1790955060000, 768.8, 768.81, 768.14, 768.34, 147252],
  [1790955120000, 768.39, 768.65, 768.39, 768.59, 76596],
  [1790955180000, 768.6, 768.92, 768.6, 768.9, 207086],
  [1790955240000, 768.9, 769.18, 768.795, 769.15, 99174],
  [1790955300000, 769.1401, 769.24, 769.05, 769.19, 63425],
  [1790955360000, 769.17, 769.23, 768.97, 769.08, 77548],
  [1790955420000, 769.1, 769.2999, 768.95, 769.04, 108525],
  [1790955480000, 769.04, 769.245, 768.86, 768.95, 72861],
  [1790955540000, 768.95, 769.38, 768.82, 769.37, 60704],
  [1790955600000, 769.37, 769.47, 769.205, 769.29, 78318],
  [1790955660000, 769.29, 769.51, 769, 769.05, 67596],
  [1790955720000, 769.07, 769.08, 768.74, 768.97, 89553],
  [1790955780000, 768.97, 769.41, 768.91, 769.41, 82431],
  [1790955840000, 769.37, 769.4, 769.01, 769.12, 44033],
  [1790955900000, 769.13, 769.21, 769.01, 769.04, 46576],
  [1790955960000, 769.03, 769.1603, 768.85, 769.02, 118721],
  [1790956020000, 769, 769.3, 768.89, 769.1399, 66804],
  [1790956080000, 769.135, 769.23, 769.03, 769.1, 46671],
  [1790956140000, 769.0954, 769.32, 769.01, 769.08, 114465],
  [1790956200000, 769.08, 769.27, 768.88, 768.94, 124358],
  [1790956260000, 768.94, 769.15, 768.78, 768.91, 61380],
  [1790956320000, 768.93, 769.25, 768.92, 769.16, 114183],
  [1790956380000, 769.1199, 769.29, 768.84, 769.005, 67547],
  [1790956440000, 769.06, 769.08, 768.71, 768.71, 59915],
  [1790956500000, 768.73, 769, 768.51, 768.67, 146959],
  [1790956560000, 768.65, 769.04, 768.52, 768.99, 91097],
  [1790956620000, 768.97, 769.09, 768.7, 768.86, 57554],
  [1790956680000, 768.854, 769.04, 768.72, 769.03, 53768],
  [1790956740000, 769.01, 769.12, 768.925, 769.02, 56543],
  [1790956800000, 769, 769.28, 768.91, 769.23, 41842],
  [1790956860000, 769.26, 769.48, 769.17, 769.47, 68538],
  [1790956920000, 769.47, 769.86, 769.39, 769.71, 65262],
  [1790956980000, 769.72, 769.82, 769.35, 769.69, 119213],
  [1790957040000, 769.665, 769.74, 769.285, 769.339, 79609],
  [1790957100000, 769.31, 769.54, 769.09, 769.5, 57720],
  [1790957160000, 769.52, 769.61, 769.28, 769.36, 34915],
  [1790957220000, 769.36, 769.73, 769.33, 769.68, 39804],
  [1790957280000, 769.665, 769.825, 769.59, 769.59, 35053],
  [1790957340000, 769.58, 769.79, 769.45, 769.7701, 46020],
  [1790957400000, 769.79, 769.86, 769.6101, 769.781, 30999],
  [1790957460000, 769.79, 769.91, 769.68, 769.78, 60654],
  [1790957520000, 769.77, 769.78, 769.49, 769.49, 33084],
  [1790957580000, 769.48, 769.595, 769.325, 769.34, 49023],
  [1790957640000, 769.35, 769.84, 769.28, 769.7, 36739],
  [1790957700000, 769.71, 769.73, 769.55, 769.56, 41021],
  [1790957760000, 769.54, 769.63, 769.37, 769.6, 56842],
  [1790957820000, 769.595, 769.69, 769.365, 769.62, 45030],
  [1790957880000, 769.64, 769.75, 769.525, 769.61, 43982],
  [1790957940000, 769.59, 769.76, 769.525, 769.68, 26784],
  [1790958000000, 769.63, 769.8, 769.63, 769.68, 23877],
  [1790958060000, 769.69, 769.73, 769.56, 769.595, 27765],
  [1790958120000, 769.6, 769.7, 769.4972, 769.545, 21958],
  [1790958180000, 769.55, 769.58, 769.13, 769.51, 72639],
  [1790958240000, 769.52, 769.53, 769.28, 769.365, 27742],
  [1790958300000, 769.35, 769.525, 769.03, 769.11, 64500],
  [1790958360000, 769.12, 769.425, 769.06, 769.24, 78508],
  [1790958420000, 769.24, 769.3, 768.94, 768.95, 71743],
  [1790958480000, 768.95, 769.17, 768.81, 769.15, 44900],
  [1790958540000, 769.17, 769.245, 769.02, 769.15, 34370],
  [1790958600000, 769.14, 769.265, 768.91, 768.96, 44428],
  [1790958660000, 768.97, 769.27, 768.965, 769.26, 49225],
  [1790958720000, 769.26, 769.42, 769.22, 769.27, 36593],
  [1790958780000, 769.27, 769.36, 769.04, 769.325, 55309],
  [1790958840000, 769.34, 769.4, 769.2101, 769.23, 29466],
  [1790958900000, 769.24, 769.445, 769.22, 769.24, 29455],
  [1790958960000, 769.23, 769.54, 769.17, 769.225, 79651],
  [1790959020000, 769.22, 769.45, 769.1, 769.45, 21675],
  [1790959080000, 769.43, 769.47, 769.32, 769.35, 22218],
  [1790959140000, 769.38, 769.71, 769.37, 769.69, 50314],
  [1790959200000, 769.71, 769.85, 769.7, 769.73, 55334],
  [1790959260000, 769.758, 769.7699, 769.3, 769.33, 52029],
  [1790959320000, 769.34, 769.365, 768.95, 768.95, 61422],
  [1790959380000, 768.955, 769.03, 768.71, 768.98, 65806],
  [1790959440000, 768.99, 769.04, 768.89, 768.93, 28265],
  [1790959500000, 768.92, 769.11, 768.9, 769.02, 172547],
  [1790959560000, 769.02, 769.23, 769.015, 769.1925, 39201],
  [1790959620000, 769.19, 769.33, 769.11, 769.17, 44777],
  [1790959680000, 769.18, 769.25, 768.97, 768.97, 27080],
  [1790959740000, 768.975, 769.0899, 768.86, 769.0899, 51451],
  [1790959800000, 769.05, 769.07, 768.94, 769, 27545],
  [1790959860000, 768.95, 769.08, 768.83, 769, 38455],
  [1790959920000, 769, 769.18, 768.96, 769.13, 41438],
  [1790959980000, 769.12, 769.4, 769.12, 769.27, 42938],
  [1790960040000, 769.27, 769.51, 769.225, 769.48, 24786],
  [1790960100000, 769.5199, 769.605, 769.44, 769.49, 76916],
  [1790960160000, 769.49, 769.61, 769.46, 769.52, 31243],
  [1790960220000, 769.53, 769.54, 769.37, 769.44, 54529],
  [1790960280000, 769.44, 769.55, 769.42, 769.43, 19537],
  [1790960340000, 769.455, 769.55, 769.325, 769.34, 20562],
  [1790960400000, 769.31, 769.34, 769.19, 769.3125, 22168],
  [1790960460000, 769.33, 769.795, 769.315, 769.78, 48385],
  [1790960520000, 769.81, 770.05, 769.76, 769.99, 53720],
  [1790960580000, 769.98, 770.02, 769.89, 769.915, 36848],
  [1790960640000, 769.91, 769.92, 769.8, 769.835, 55062],
  [1790960700000, 769.82, 769.84, 769.66, 769.75, 40545],
  [1790960760000, 769.767, 769.86, 769.75, 769.815, 65495],
  [1790960820000, 769.82, 769.8553, 769.43, 769.43, 39057],
  [1790960880000, 769.43, 769.505, 769.2, 769.29, 32279],
  [1790960940000, 769.29, 769.51, 769.28, 769.37, 37656],
  [1790961000000, 769.36, 769.55, 769.36, 769.5, 41855],
  [1790961060000, 769.51, 769.66, 769.43, 769.645, 24417],
  [1790961120000, 769.6105, 769.6105, 769.44, 769.44, 34266],
  [1790961180000, 769.42, 769.5, 769.36, 769.465, 29468],
  [1790961240000, 769.45, 769.54, 769.42, 769.51, 20677],
  [1790961300000, 769.54, 769.6, 769.0238, 769.305, 72762],
  [1790961360000, 769.29, 769.33, 769.168, 769.168, 26453],
  [1790961420000, 769.2, 769.5301, 769.155, 769.51, 42028],
  [1790961480000, 769.495, 769.66, 769.455, 769.54, 41257],
  [1790961540000, 769.54, 769.62, 769.39, 769.59, 35441],
  [1790961600000, 769.58, 769.65, 769.51, 769.53, 27496],
  [1790961660000, 769.53, 769.58, 769.32, 769.44, 31896],
  [1790961720000, 769.47, 769.49, 768.98, 769.07, 47968],
  [1790961780000, 769.1, 769.19, 768.96, 769.109, 41432],
  [1790961840000, 769.1, 769.165, 768.81, 768.84, 54810],
  [1790961900000, 768.84, 768.89, 768.64, 768.78, 86702],
  [1790961960000, 768.78, 768.895, 768.68, 768.83, 311107],
  [1790962020000, 768.84, 768.88, 768.41, 768.47, 54504],
  [1790962080000, 768.48, 768.55, 768.37, 768.4, 66019],
  [1790962140000, 768.42, 768.61, 768.32, 768.59, 103923],
  [1790962200000, 768.59, 768.64, 768.36, 768.54, 42480],
  [1790962260000, 768.48, 768.7, 768.42, 768.445, 60013],
  [1790962320000, 768.46, 768.86, 768.45, 768.85, 55520],
  [1790962380000, 768.85, 768.99, 768.69, 768.97, 188094],
  [1790962440000, 768.96, 769.12, 768.93, 769.07, 60508],
  [1790962500000, 769.07, 769.3, 769.02, 769.09, 53605],
  [1790962560000, 769.1, 769.11, 768.89, 768.97, 21763],
  [1790962620000, 768.98, 769.045, 768.67, 768.77, 33085],
  [1790962680000, 768.77, 769.02, 768.77, 768.875, 35053],
  [1790962740000, 768.86, 768.93, 768.81, 768.91, 27343],
  [1790962800000, 768.91, 768.96, 768.84, 768.87, 19622],
  [1790962860000, 768.87, 768.89, 768.69, 768.7195, 29636],
  [1790962920000, 768.73, 768.78, 768.61, 768.7, 50239],
  [1790962980000, 768.67, 768.71, 768.565, 768.59, 37179],
  [1790963040000, 768.58, 768.73, 768.58, 768.72, 27025],
  [1790963100000, 768.71, 769.06, 768.65, 768.97, 41488],
  [1790963160000, 768.95, 769.16, 768.938, 768.97, 49405],
  [1790963220000, 768.96, 769.11, 768.865, 769.085, 25520],
  [1790963280000, 769.1, 769.18, 769.01, 769.03, 24013],
  [1790963340000, 769.01, 769.13, 768.93, 769.07, 41202],
  [1790963400000, 769.05, 769.21, 769.03, 769.2, 27633],
  [1790963460000, 769.185, 769.3299, 768.66, 769.19, 83436],
  [1790963520000, 769.19, 769.46, 769.19, 769.295, 43313],
  [1790963580000, 769.29, 769.47, 769.27, 769.4406, 156128],
  [1790963640000, 769.44, 769.46, 769.36, 769.4599, 32409],
  [1790963700000, 769.45, 769.46, 769.3, 769.4, 27161],
  [1790963760000, 769.4006, 769.42, 769.2, 769.27, 30419],
  [1790963820000, 769.26, 769.29, 769.21, 769.25, 37971],
  [1790963880000, 769.255, 769.255, 768.935, 768.935, 38901],
  [1790963940000, 768.95, 769.11, 768.83, 769.1, 37667],
  [1790964000000, 769.09, 769.22, 769.09, 769.17, 21176],
  [1790964060000, 769.18, 769.37, 769.11, 769.2661, 32163],
  [1790964120000, 769.2662, 769.31, 769.18, 769.255, 147812],
  [1790964180000, 769.24, 769.26, 768.95, 768.99, 71021],
  [1790964240000, 768.98, 769.18, 768.93, 769.065, 37949],
  [1790964300000, 769.065, 769.26, 769.04, 769.26, 30078],
  [1790964360000, 769.17, 769.24, 769.12, 769.16, 29709],
  [1790964420000, 769.165, 769.19, 768.885, 769.03, 28863],
  [1790964480000, 769.03, 769.13, 769.03, 769.09, 34434],
  [1790964540000, 769.09, 769.16, 769.07, 769.09, 231142],
  [1790964600000, 769.04, 769.1699, 769, 769.13, 77300],
  [1790964660000, 769.14, 769.168, 769.04, 769.1196, 288979],
  [1790964720000, 769.125, 769.16, 768.96, 768.99, 44467],
  [1790964780000, 768.99, 769.09, 768.97, 769.08, 30755],
  [1790964840000, 769.07, 769.21, 769.07, 769.105, 29255],
  [1790964900000, 769.105, 769.35, 769.1, 769.25, 55101],
  [1790964960000, 769.25, 769.26, 769.07, 769.19, 48354],
  [1790965020000, 769.17, 769.19, 768.91, 768.96, 41257],
  [1790965080000, 768.97, 769.05, 768.84, 768.845, 54595],
  [1790965140000, 768.845, 768.94, 768.74, 768.87, 75165],
  [1790965200000, 768.85, 768.88, 768.79, 768.88, 31820],
  [1790965260000, 768.87, 768.94, 768.78, 768.795, 34103],
  [1790965320000, 768.796, 768.88, 768.75, 768.81, 43952],
  [1790965380000, 768.78, 768.79, 768.62, 768.69, 42420],
  [1790965440000, 768.68, 768.77, 768.51, 768.55, 73694],
  [1790965500000, 768.54, 768.65, 768.51, 768.6, 93874],
  [1790965560000, 768.612, 768.81, 768.59, 768.76, 39828],
  [1790965620000, 768.755, 768.85, 768.73, 768.76, 26495],
  [1790965680000, 768.77, 768.815, 768.5, 768.6, 35029],
  [1790965740000, 768.64, 769.02, 768.63, 768.92, 45253],
  [1790965800000, 768.945, 768.98, 768.9, 768.97, 49322],
  [1790965860000, 768.95, 769.06, 768.9, 768.97, 71932],
  [1790965920000, 768.98, 768.99, 768.75, 768.75, 42413],
  [1790965980000, 768.765, 769.19, 768.75, 769.175, 32052],
  [1790966040000, 769.18, 769.23, 768.95, 768.9801, 35597],
  [1790966100000, 768.99, 769.1, 768.96, 768.99, 22650],
  [1790966160000, 768.99, 769.08, 768.855, 768.99, 39302],
  [1790966220000, 768.98, 769.1264, 768.9775, 769.115, 24087],
  [1790966280000, 769.115, 769.15, 769.035, 769.06, 47559],
  [1790966340000, 769.06, 769.0699, 768.85, 768.945, 33519],
  [1790966400000, 768.97, 768.97, 768.77, 768.84, 154842],
  [1790966460000, 768.83, 769, 768.76, 768.995, 23814],
  [1790966520000, 769.01, 769.15, 768.98, 769.12, 63558],
  [1790966580000, 769.12, 769.18, 769.08, 769.18, 44414],
  [1790966640000, 769.18, 769.29, 769.135, 769.14, 176321],
  [1790966700000, 769.145, 769.3, 769.13, 769.22, 63568],
  [1790966760000, 769.225, 769.3, 769.19, 769.2, 294184],
  [1790966820000, 769.2, 769.31, 769.14, 769.3, 29484],
  [1790966880000, 769.31, 769.3256, 769.16, 769.205, 33745],
  [1790966940000, 769.21, 769.279, 769.11, 769.22, 54229],
  [1790967000000, 769.23, 769.28, 769.17, 769.18, 33891],
  [1790967060000, 769.185, 769.26, 769.1, 769.21, 41200],
  [1790967120000, 769.22, 769.27, 769.19, 769.19, 44196],
  [1790967180000, 769.2, 769.31, 769.2, 769.205, 48914],
  [1790967240000, 769.2, 769.29, 769.2, 769.255, 38783],
  [1790967300000, 769.24, 769.34, 769.1589, 769.34, 25479],
  [1790967360000, 769.34, 769.34, 769.18, 769.28, 23928],
  [1790967420000, 769.3, 769.315, 769.15, 769.18, 42622],
  [1790967480000, 769.16, 769.26, 769.14, 769.15, 37888],
  [1790967540000, 769.16, 769.27, 769.16, 769.255, 29485],
  [1790967600000, 769.265, 769.39, 769.26, 769.29, 56473],
  [1790967660000, 769.3, 769.43, 769.24, 769.33, 56408],
  [1790967720000, 769.34, 769.42, 769.33, 769.36, 49299],
  [1790967780000, 769.36, 769.38, 769.25, 769.27, 45369],
  [1790967840000, 769.28, 769.29, 769.14, 769.28, 47332],
  [1790967900000, 769.28, 769.35, 769.24, 769.29, 39099],
  [1790967960000, 769.31, 769.32, 769.17, 769.22, 79671],
  [1790968020000, 769.2, 769.25, 769.12, 769.12, 71882],
  [1790968080000, 769.11, 769.18, 769.02, 769.09, 76840],
  [1790968140000, 769.08, 769.085, 768.96, 769.05, 83100],
  [1790968200000, 769.07, 769.09, 768.98, 769.03, 49147],
  [1790968260000, 769.02, 769.09, 768.99, 769.02, 69971],
  [1790968320000, 769.01, 769.11, 768.98, 769.02, 40543],
  [1790968380000, 769.025, 769.14, 769.015, 769.07, 47506],
  [1790968440000, 769.065, 769.19, 769.03, 769.19, 46791],
  [1790968500000, 769.19, 769.21, 769.09, 769.15, 43806],
  [1790968560000, 769.17, 769.24, 769.11, 769.18, 69090],
  [1790968620000, 769.18, 769.23, 769.03, 769.13, 39701],
  [1790968680000, 769.18, 769.38, 769.17, 769.26, 59913],
  [1790968740000, 769.28, 769.52, 769.18, 769.49, 210155],
  [1790968800000, 769.485, 769.49, 769.33, 769.335, 66941],
  [1790968860000, 769.34, 769.4453, 769.28, 769.3, 53356],
  [1790968920000, 769.31, 769.33, 769.24, 769.27, 45586],
  [1790968980000, 769.25, 769.31, 769.18, 769.21, 66585],
  [1790969040000, 769.21, 769.27, 769.14, 769.235, 46849],
  [1790969100000, 769.25, 769.42, 769.24, 769.4, 47407],
  [1790969160000, 769.4, 769.6, 769.38, 769.53, 103125],
  [1790969220000, 769.52, 769.57, 769.31, 769.31, 56695],
  [1790969280000, 769.3, 769.39, 769.28, 769.33, 63275],
  [1790969340000, 769.325, 769.39, 769.3, 769.34, 59513],
  [1790969400000, 769.34, 769.37, 769.16, 769.35, 61836],
  [1790969460000, 769.34, 769.51, 769.33, 769.42, 80620],
  [1790969520000, 769.43, 769.61, 769.415, 769.485, 89255],
  [1790969580000, 769.49, 769.6, 769.41, 769.47, 123688],
  [1790969640000, 769.46, 769.47, 769.3, 769.4188, 299261],
  [1790969700000, 769.435, 769.76, 769.435, 769.73, 118749],
  [1790969760000, 769.72, 769.81, 769.645, 769.77, 277247],
  [1790969820000, 769.775, 769.89, 769.72, 769.72, 348704],
  [1790969880000, 769.72, 769.84, 769.68, 769.84, 123362],
  [1790969940000, 769.85, 770.05, 769.83, 769.91, 122549],
  [1790970000000, 769.92, 769.94, 769.79, 769.8, 117064],
  [1790970060000, 769.8006, 769.875, 769.64, 769.7, 114683],
  [1790970120000, 769.7, 769.775, 769.66, 769.71, 122870],
  [1790970180000, 769.715, 769.72, 769.54, 769.55, 87623],
  [1790970240000, 769.54, 769.58, 769.52, 769.57, 96835],
  [1790970300000, 769.56, 769.72, 769.54, 769.63, 270903],
  [1790970360000, 769.64, 770.0768, 769.6199, 769.72, 196137],
  [1790970420000, 769.72, 769.95, 769.715, 769.86, 148603],
  [1790970480000, 769.87, 770.0169, 769.87, 769.915, 143166],
  [1790970540000, 769.92, 769.925, 769.56, 769.66, 597885],
  [1790970600000, 769.66, 769.79, 769.41, 769.555, 327238],
  [1790970660000, 769.57, 769.86, 769.475, 769.76, 294062],
  [1790970720000, 769.76, 769.83, 769.68, 769.725, 144699],
  [1790970780000, 769.73, 769.84, 769.68, 769.81, 143533],
  [1790970840000, 769.82, 769.97, 769.7, 769.92, 166392],
  [1790970900000, 769.95, 769.97, 769.47, 769.53, 247626],
  [1790970960000, 769.54, 769.72, 769.26, 769.39, 274613],
  [1790971020000, 769.38, 769.605, 769.31, 769.425, 216579],
  [1790971080000, 769.42, 769.7, 769.4, 769.675, 302641],
  [1790971140000, 769.675, 769.73, 769.51, 769.55, 428609],
];

export const SPY_REAL_BARS: CandleBar[] = SPY_REAL_ROWS.map(([timestamp, open, high, low, close, volume]) => ({
  symbol: 'SPY',
  timeframe: '1m' as Timeframe,
  timestamp,
  open,
  high,
  low,
  close,
  volume,
}));

const REAL_CASE: FixtureSpec = {
  id: 'P',
  title: 'P — REAL SPY 1-MINUTE SESSION (390 unedited provider bars)',
  expect:
    'One real regular session, 09:30–15:59 ET on 2026-10-02, straight from OpenD through the ' +
    'production history route. Median minute 65,913 shares against a 1,427,028-share maximum in ' +
    'the same viewport, so the median bar must have real comparable height rather than being ' +
    'compressed into the bottom fifth of the pane by two or three enormous minutes. Only the 8 ' +
    'bars above the p98 ceiling may be drawn full height — and they must carry the cap mark, ' +
    'because a capped bar that looks merely tall is a lie. Proportionality below the ceiling is ' +
    'not negotiable: 2x the volume must be 2x the height.',
  bars: SPY_REAL_BARS,
};

// ---------------------------------------------------------------------------
// Gallery
// ---------------------------------------------------------------------------

const PANEL_H = 300;
/** Enough for the price plot plus the histogram and the RVOL strip. */
const PANEL_W = 560;

/**
 * THE PANE GEOMETRY LINE.
 *
 * Printed above every single case, for two reasons.
 *
 * First, it makes each screenshot self-evidencing: the numbers the layout function produced sit
 * on the page next to the picture they produced, so nobody has to trust that what they are
 * looking at was built from the maths they were shown.
 *
 * Second, and more importantly, it exposes FAILURE LOUDLY. If a pane's height, a boundary or the
 * axis position ever stops adding up, the line below the chart is visibly wrong, instead of
 * being a subtle rendering regression that only a pixel counter would catch.
 *
 * The values come from `stackedPanes` — the very function the chart calls — so this caption and
 * the DOM cannot disagree about the maths. Only the render could betray them, and measuring the
 * DOM is what settles that.
 */
function paneGeometryLine(indicators: boolean): string {
  const p = stackedPanes(PANEL_H, PANEL_W - 4, indicators);
  // Rounded to 2dp: the caption is read by eye, and an unrounded share prints as
  // "9.333333333333334%", which reads as a bug even though the geometry is exact.
  const pct = (n: number) => `${n}px(${((100 * n) / PANEL_H).toFixed(2)}%)`;
  const parts = [
    `price ${p.price.y}..${p.price.y + p.price.height} ${pct(p.price.height)}`,
    `${p.rvol ? 'VOL' : 'legacyVol'} ${p.volume.y}..${p.volume.y + p.volume.height} ${pct(p.volume.height)}`,
    p.rvol ? `RVOL ${p.rvol.y}..${p.rvol.y + p.rvol.height} ${pct(p.rvol.height)}` : 'RVOL none',
    `seps[${p.separators.join(',')}]`,
    `axisY=${p.axisY}`,
  ];
  return `${indicators ? '1-MIN STACKED' : 'UNCHANGED'} | ${parts.join(' | ')}`;
}

const Case: React.FC<{ spec: FixtureSpec; extra?: string }> = ({ spec, extra }) => {
  const { bars, overlay } = resolve(spec);
  // The 1-minute gate is re-asserted here for the same reason it is in the real wiring: the
  // gallery must not be able to render these indicators on a pane that would refuse them.
  const indicators = shouldRenderVolumeIndicators(spec.timeframe ?? '1m');
  return (
    <section style={{ marginBottom: 18 }}>
      <h3 style={{ font: '600 11px var(--font-mono)', color: 'var(--color-cyan)', margin: '0 0 4px' }}>
        {spec.title}
      </h3>
      <p style={{ font: '10px var(--font-mono)', color: 'var(--text-muted)', margin: '0 0 6px', maxWidth: PANEL_W }}>
        {spec.expect}
      </p>
      {/* The live verdict, read straight out of the payload the chart is drawing. Printing it
          beside the chart means the screenshot is self-evidencing: what the caption claims and
          what the DOM says can be compared without a second tool. */}
      <p style={{ font: '9px var(--font-mono)', color: 'var(--text-dim)', margin: '0 0 6px', maxWidth: PANEL_W }}>
        {describe(overlay)}
      </p>
      {extra && (
        <p
          style={{
            font: '9px var(--font-mono)',
            color: 'var(--color-amber, #ffb300)',
            margin: '0 0 6px',
            maxWidth: PANEL_W,
          }}
        >
          {extra}
        </p>
      )}
      <p
        data-fixture-pane-geometry={spec.id}
        style={{ font: '9px var(--font-mono)', color: 'var(--color-cyan)', margin: '0 0 4px', maxWidth: PANEL_W }}
      >
        {paneGeometryLine(indicators)}
      </p>
      <div style={{ width: PANEL_W, height: PANEL_H, border: '1px solid var(--border-dim)' }}>
        <CandleChart
          bars={bars}
          label={spec.timeframe === 'D' ? 'DAILY' : (spec.timeframe ?? '1 MINUTE')}
          maxCandles={bars.length}
          volumeOverlay={indicators ? overlay : null}
        />
      </div>
    </section>
  );
};

/** A one-line, direction-free summary of what the chart is actually rendering. */
function describe(overlay: Volume1mOverlay | null): string {
  if (!overlay) return 'no overlay';
  const states = overlay.bars.reduce<Record<string, number>>((acc, b) => {
    acc[b.state] = (acc[b.state] ?? 0) + 1;
    return acc;
  }, {});
  const parts = Object.entries(states).map(([k, v]) => `${k}=${v}`).join(' ');
  const basis = overlay.rvol.isTimeOfDay ? 'time-of-day' : 'FALLBACK local';
  const projection = overlay.projection
    ? `projection=${overlay.projection.quality} x${overlay.projection.projectionMultiple.toFixed(1)}`
    : 'projection=none';
  return `${parts} | rvol=${overlay.rvol.currentValue?.toFixed(2)} basis=${basis} sessions=${overlay.rvol.priorSessions} | ${projection}`;
}

/**
 * The data-proof caption for case M.
 *
 * Computed with `volumePaneHeights` — the very function the chart uses — so the expected heights
 * printed here and the heights the chart draws come from one source. If the render ever
 * disagreed with this line, the disagreement would be in the bar geometry, not in the maths.
 */
function ladderExpectation(): string {
  const layout = volumePaneHeights(PANEL_H, true);
  const scaleMax = LADDER_VOLUMES[LADDER_VOLUMES.length - 1];
  const rows = LADDER_VOLUMES.map(
    (v) => `${v.toLocaleString('en-US')} -> ${volumeBarHeightPx(v, scaleMax, layout.volume).toFixed(1)}px`
  ).join('   ');
  return (
    `pane=${PANEL_H}px  volume=${layout.volume}px (${((layout.volume / PANEL_H) * 100).toFixed(0)}%)  ` +
    `rvol=${layout.rvol}px (${((layout.rvol / PANEL_H) * 100).toFixed(0)}%)  plot=${layout.plot}px  ` +
    `scaleMax=${scaleMax.toLocaleString('en-US')}   ${rows}`
  );
}

export const VolumeFixtureGallery: React.FC = () => (
  <div className="dvp-panel" style={{ padding: 14, overflow: 'auto', height: '100%' }}>
    <h2 style={{ font: '600 13px var(--font-mono)', color: 'var(--text-primary)', margin: '0 0 4px' }}>
      1-MINUTE VOLUME INDICATORS — FIXTURES
    </h2>
    <p style={{ font: '10px var(--font-mono)', color: 'var(--text-muted)', margin: '0 0 16px', maxWidth: PANEL_W }}>
      Real <code>CandleChart</code>, real calculation layer, fixed inputs. Price must stay dominant in every
      case. Bars C and D are the same volume with open/close swapped: if their histogram colours ever differ,
      candle direction has leaked into the highlight.
    </p>
    {[LADDER_CASE, REAL_CASE, ...VOLUME_FIXTURES, ...LIVE_SPECS, ...CLOSED_SPECS, ...LEGACY_CASES].map((spec) => (
      <Case key={spec.id} spec={spec} extra={spec.id === 'M' ? ladderExpectation() : undefined} />
    ))}
  </div>
);