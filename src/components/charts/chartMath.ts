/**
 * Paper Party — Pure chart geometry + price helpers (M7)
 *
 * Deterministic, React/DOM-free arithmetic shared by the CandleChart renderer and the
 * horizontal-line tool. Kept separate from the component so the price<->pixel mapping
 * and display-precision snapping are directly unit-testable.
 */

import type { CandleBar } from '../../types/marketData';

/* ------------------------------------------------------------------ *
 * TIME WINDOW (viewport)
 *
 * The default viewport is PINNED to the newest bar. That makes one question
 * decide whether the pre-market is visible: can the window reach back far enough
 * to include 04:00 ET of the current day, whatever session is active?
 *
 * A US equity extended session is 04:00-20:00 ET = 960 one-minute bars =
 * 96 ten-minute bars. `panels.tsx` therefore allocates more slots than that, so a
 * stray bar or a bar-duration mismatch can never clip the pre-market open off the
 * left edge. These functions are pure so that guarantee is unit-tested rather than
 * eyeballed — see `__tests__/chartMath.test.ts`.
 * ------------------------------------------------------------------ */

/** A user zoom/pan state. `start === null` means "pinned to the newest bar". */
export interface View {
  count: number;
  start: number | null;
}

/** The resolved, renderable time window. */
export interface ViewportConfig {
  effCount: number;
  start: number;
  maxStart: number;
  /** True when the window is pinned to the newest bar (i.e. the user has not panned). */
  pinned: boolean;
  window: Array<CandleBar | null>;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Fresh trailing gap, as a fraction of the visible slot count, at least one slot. */
export const rightPaddingFor = (count: number): number =>
  Math.max(1, Math.ceil(count * 0.06));

/**
 * Trailing gap applied to the DEFAULT (pinned) window. A short series is shown in
 * full with no gap; longer ones get a small gap so the newest candle is not glued
 * to the right-hand price scale.
 */
export const defaultPaddingFor = (barCount: number, slotCount: number): number =>
  barCount < 20 ? 0 : Math.min(rightPaddingFor(slotCount), Math.ceil(barCount * 0.08));

/**
 * Resolve the bars to draw.
 *
 * Pinned (`view.start === null`) shows the newest `count` bars plus a little
 * trailing gap. Panned shows exactly the requested slice, clamped to the series.
 * Out-of-range indices become `null` rather than being dropped, so slot positions
 * — and therefore the x-axis and the session bands — never shift.
 *
 * Returns `null` for an empty series; the caller renders its own empty state.
 */
export function resolveViewport<T extends CandleBar>(
  bars: readonly T[],
  view: View
): ViewportConfig | null {
  const len = bars.length;
  if (len === 0) return null;

  const defaultPadding = view.start === null ? defaultPaddingFor(len, view.count) : 0;
  const effCount = Math.max(1, Math.min(view.count, len + defaultPadding));
  const maxStart = Math.max(0, len - 1);
  const defaultStart = defaultPadding > 0 ? Math.max(0, len - effCount + defaultPadding) : 0;
  const start = view.start === null ? Math.min(maxStart, defaultStart) : clamp(view.start, 0, maxStart);

  return {
    effCount,
    start,
    maxStart,
    pinned: view.start === null,
    window: Array.from({ length: effCount }, (_, index) => bars[start + index] ?? null),
  };
}

/** Top inset of the price plot area (matches CandleChart's CHART_TOP). */
export const CHART_TOP = 4;

/** Chart pixel-space x is always `LEFT_PAD + t * plotW`; keep the inset here too. */
export const LEFT_PAD = 4;
export const RIGHT_LABEL_W = 52;

// ---------------------------------------------------------------------------
// Volume pane sizing
//
// WHY THIS IS PROPORTIONAL RATHER THAN A FIXED PIXEL COUNT
//
// A fixed `VOLUME_HEIGHT = 18` is unreadable at two opposite extremes. In a tall maximized
// pane it collapses to a couple of percent and the bars become a hairline fringe that is
// impossible to compare. In a short pane 18px is a large slice of what little room exists.
// Neither failure is visible in a mid-sized screenshot, which is exactly why it survived
// review: the requirement is that a 1m volume bar can be READ, and that is a relationship
// between the strip and the pane it lives in.
//
// So the strip is sized as a SHARE of the pane, with a floor and a ceiling:
//
//   - the floor stops the strip becoming useless when the pane is short;
//   - the ceiling stops a very tall pane from handing the indicators 400px, which would be
//     a second chart rather than a volume pane;
//   - between those bounds the pane gets the share it was asked for.
//
// The bounds are the part worth arguing about, and they are deliberately not hidden in the
// component: `volumePaneHeights` is pure and unit-tested, so the shares are inspectable
// numbers rather than something you have to resize a window to discover.
// ---------------------------------------------------------------------------

/** Height of the time axis. Shared by every pane. */
export const AXIS_H = 15;

/** Volume histogram height when the 1-minute indicators are NOT shown (daily / 10-minute). */
export const LEGACY_VOLUME_HEIGHT = 18;

/**
 * Target share of the pane height for the 1-minute volume pane.
 *
 * Measured on the real app at its normal workspace size (618px stack): 20% spent 124px on a
 * histogram whose ordinary bars were 1px tall, so most of the pane was empty. 14% keeps the
 * pane genuinely compact while leaving the price plot clearly dominant. It is a DEFAULT, not a
 * constant of nature — the user drags it and the choice is remembered.
 */
export const VOLUME_PANE_SHARE = 0.14;
export const VOLUME_PANE_MIN = 38;
export const VOLUME_PANE_MAX = 170;

/**
 * Target share of the pane height for the 1-minute RVOL pane.
 *
 * 10% is enough for a line plus its 1.0 reference once the pane is not competing with a 124px
 * histogram for the same vertical space.
 */
export const RVOL_PANE_SHARE = 0.1;
export const RVOL_PANE_MIN = 26;
export const RVOL_PANE_MAX = 96;

/** The share the price plot keeps by default, when nothing has been dragged. */
export const DEFAULT_PRICE_SHARE = 1 - VOLUME_PANE_SHARE - RVOL_PANE_SHARE;

/**
 * The share of the drawable budget that price is guaranteed, whatever the panes ask for.
 *
 * Price is the reason the chart exists; the indicator panes exist to serve it. In a cramped pane
 * the two panes are scaled down together rather than allowed to squeeze the plot into a strip.
 */
export const MIN_PRICE_SHARE = 0.45;

/**
 * Absolute limits below which a pane stops being a pane.
 *
 * These are deliberately well under `VOLUME_PANE_MIN` / `RVOL_PANE_MIN`: the mins are what a
 * pane should get when there is room, and these are where shrinking must stop.
 */
export const VOLUME_PANE_HARD_MIN = 18;
export const RVOL_PANE_HARD_MIN = 12;

/**
 * Vertical space between two stacked panes.
 *
 * It is ONE pixel, and that pixel is where the pane separator is drawn. A larger gutter would
 * look like an empty band the user has to interpret; at 1px the separator reads as an edge
 * rather than as space, which is the whole point of making the panes unmistakable.
 *
 * Note what this preserves: `price.y + price.height + PANE_GAP + volume + PANE_GAP + rvol + 1`
 * is exactly the `axisY` this chart computed before the panes existed, so adding real pane
 * structure cost the time axis nothing.
 */
export const PANE_GAP = 1;

/**
 * Space between the price plot and the legacy volume strip (daily / 10-minute).
 *
 * Kept separate from `PANE_GAP` because the daily and 10-minute panes have no separator and no
 * RVOL pane: their geometry is held byte-identical to what it was before any of this existed.
 */
export const LEGACY_VOLUME_GAP = 2;

const clampInt = (value: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.round(value)));

/**
 * The user's chosen indicator-pane sizes, as fractions of the drawable budget.
 *
 * These are SHARES, not pixels, so a chart that is resized re-applies the same proportion and the
 * choice made at one window size still means the same thing at the next. Price is whatever is
 * left over, which is what makes "price is dominant" a structural property rather than a hope.
 */
export interface PaneShares {
  volume: number;
  rvol: number;
}

/** The out-of-the-box split: the `VOLUME_PANE_SHARE` / `RVOL_PANE_SHARE` defaults. */
export const DEFAULT_PANE_SHARES: Readonly<PaneShares> = Object.freeze({
  volume: VOLUME_PANE_SHARE,
  rvol: RVOL_PANE_SHARE,
});

/**
 * The vertical space a pane can actually be divided up: the chart height less its fixed chrome.
 *
 * THE CHROME, NAMED ONCE
 *
 * `CHART_TOP` above the price plot, `AXIS_H` for the time axis below everything, and 4px of
 * breathing room. This number appears in three places that MUST agree — the pane sizing, the drag
 * maths, and the share recovery — and this pass already shipped one bug from writing it out three
 * times by hand (a pixel minimum applied to a fractional share, which made an ordinary 300px pane
 * render a 30% volume share instead of the declared 14%). So it is computed once, here, and every
 * caller reads it. If the chrome ever changes, one edit fixes all three.
 */
export function paneBudget(totalHeight: number): number {
  return Math.max(0, (Number.isFinite(totalHeight) ? totalHeight : 0) - CHART_TOP - AXIS_H - 4);
}

/**
 * Force any candidate share pair into the range this chart can actually render.
 *
 * A persisted value, a drag past the end of the track, and a total of 0.9 all arrive here, so
 * the bounds live in ONE place and no caller can invent a layout where price is a sliver or an
 * indicator pane does not exist.
 *
 * Price keeps at least `MIN_PRICE_SHARE` of the budget no matter what.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: enforce the pixel floors (`VOLUME_PANE_HARD_MIN` and
 * friends). Those are PIXELS and these are FRACTIONS, and mixing them is not a rounding detail —
 * clamping a share to "at least 18" means "at least 1800%", which then had to be scaled back down
 * by the price guarantee and produced an ordinary 300px pane a volume share of 0.30. The pixel
 * floors belong to `volumePaneHeights`, which is the one function that knows the height. Here they
 * would be a guess at it, and a wrong guess is exactly what the audit exists to prevent.
 *
 * That leaves a share of 0 legal here — and correct. It means "as little as the height allows",
 * and `volumePaneHeights` resolves that against `VOLUME_PANE_MIN` / `VOLUME_PANE_HARD_MIN`.
 */
export function normalizePaneShares(candidate: unknown): PaneShares {
  const read = (value: unknown, fallback: number): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.max(0, value);
  };
  let volume = read((candidate as PaneShares | undefined)?.volume, VOLUME_PANE_SHARE);
  let rvol = read((candidate as PaneShares | undefined)?.rvol, RVOL_PANE_SHARE);

  // Absolute caps first: a pane may be large, but not the whole chart.
  volume = Math.min(volume, 0.5);
  rvol = Math.min(rvol, 0.35);

  // Price's guarantee is a share of the budget, so the two panes may claim at most the rest.
  const indicatorBudget = 1 - MIN_PRICE_SHARE;
  if (volume + rvol > indicatorBudget && volume + rvol > 0) {
    const scale = indicatorBudget / (volume + rvol);
    volume *= scale;
    rvol *= scale;
  }
  return { volume, rvol };
}

export interface VolumePaneLayout {
  /** Height of the volume histogram strip. */
  volume: number;
  /** Height of the RVOL strip. Zero when the indicators are not shown. */
  rvol: number;
  /** Total vertical space reserved below the price plot. */
  reserved: number;
  /** Height available to the price plot. Always at least 1px. */
  plot: number;
}

/**
 * Split a pane's height into price / volume / RVOL.
 *
 * `indicators` is false for the daily and 10-minute panes, which keep the legacy fixed
 * 18px volume strip and no RVOL strip at all — that is what makes them unchanged rather than
 * merely similar.
 *
 * `shares` is the user's chosen split. When it is omitted the built-in defaults are used, so
 * the common path has no extra input to get wrong. When it IS supplied the same three rules
 * still apply, which is what makes a dragged pane impossible to drag into uselessness:
 *
 *   1. Each pane asks for its share of the drawable budget, bounded by a readability floor and a
 *      sanity ceiling.
 *   2. Price is guaranteed `MIN_PRICE_SHARE` of what is left after the chrome. If honouring both
 *      panes' floors would break that guarantee, the two panes shrink TOGETHER, in proportion,
 *      because they are the same size of object and one of them does not deserve more room than
 *      the other at this scale.
 *   3. Shrinking stops at `VOLUME_PANE_HARD_MIN` / `RVOL_PANE_HARD_MIN`. Those are not
 *      preferences: below them a pane stops being a pane at all. If even that cannot satisfy the
 *      price guarantee, price loses and the report says so rather than pretending otherwise.
 *
 * The old behaviour — hard floors, no price guarantee — handed a 120px pane 76px of indicator
 * and 21px of price. That is arithmetically consistent and practically useless: it made a cramped
 * pane look like a chart with two footnotes stapled underneath it.
 */
export function volumePaneHeights(
  totalHeight: number,
  indicators: boolean,
  shares: PaneShares = DEFAULT_PANE_SHARES
): VolumePaneLayout {
  const h = Number.isFinite(totalHeight) && totalHeight > 0 ? totalHeight : 0;
  if (!indicators) {
    const volume = LEGACY_VOLUME_HEIGHT;
    const plot = Math.max(1, h - CHART_TOP - volume - AXIS_H - 4);
    return { volume, rvol: 0, reserved: volume, plot };
  }

  const safe = normalizePaneShares(shares);
  // Shares are fractions of the drawable BUDGET, so the chrome cannot silently eat into them and
  // `volumePaneHeights` and `dragPaneSeparator` cannot disagree about what 14% means. `paneBudget`
  // is the single definition of "budget", shared with the drag and the share recovery.
  const budget = paneBudget(h);
  let volume = clampInt(budget * safe.volume, VOLUME_PANE_MIN, VOLUME_PANE_MAX);
  let rvol = clampInt(budget * safe.rvol, RVOL_PANE_MIN, RVOL_PANE_MAX);

  if (budget > 0) {
    const priceGuaranteed = budget * MIN_PRICE_SHARE;
    const wanted = volume + rvol;
    if (budget - wanted < priceGuaranteed && wanted > 0) {
      const allowed = Math.max(0, budget - priceGuaranteed);
      const scale = Math.min(1, allowed / wanted);
      volume = Math.max(clampInt(volume * scale, 0, VOLUME_PANE_MAX), VOLUME_PANE_HARD_MIN);
      rvol = Math.max(clampInt(rvol * scale, 0, RVOL_PANE_MAX), RVOL_PANE_HARD_MIN);
    }
  }

  const reserved = volume + rvol;
  const plot = Math.max(1, h - CHART_TOP - reserved - AXIS_H - 4);
  return { volume, rvol, reserved, plot };
}

// ---------------------------------------------------------------------------
// Stacked pane rectangles
//
// WHY RECTANGLES AND NOT JUST Y OFFSETS
//
// The complaint this replaces was that price, volume and RVOL still read as slices of one
// continuous chart. Offsets alone cannot fix that, because a slice and a pane look identical
// when there is nothing else to tell them apart: the only cue was a dashed 1.0 hairline, which
// is a piece of DATA being mistaken for a piece of STRUCTURE.
//
// A pane is a rectangle with its own top, its own height, its own clip and its own Y mapping.
// Returning those explicitly is what lets the chart give each one a boundary the reader cannot
// confuse with a plotted value, and it makes "does anything cross a pane edge?" a question the
// tests can answer with numbers instead of with a screenshot.
// ---------------------------------------------------------------------------

/** A rectangle in chart pixel space. One per pane. */
export interface PaneRect {
  /** Left edge. */
  x: number;
  /** Top edge — the pane's own Y origin. */
  y: number;
  /** Width. */
  width: number;
  /** Height. */
  height: number;
}

export interface StackedPaneLayout {
  /** Price pane. Always present. */
  price: PaneRect;
  /** Volume pane. Present for every timeframe; the daily / 10-minute one is the legacy strip. */
  volume: PaneRect;
  /** RVOL pane. `null` for daily and 10-minute, which have no RVOL at all. */
  rvol: PaneRect | null;
  /**
   * Y coordinates of the structural boundary lines, top-down.
   *
   * Empty for daily / 10-minute: adding a separator there would change panes that are required
   * to stay unchanged.
   */
  separators: number[];
  /** Y where the time axis begins. Unchanged from before the panes existed. */
  axisY: number;
}

/**
 * Build the three stacked pane rectangles for a chart of the given height.
 *
 * `indicators` is false for daily and 10-minute, which keep the legacy fixed 18px strip, the
 * legacy 2px gap, no RVOL pane and no separators.
 *
 * `shares` is the user's chosen split; omitted means "the defaults", so nothing about the
 * common path changes when a dragged layout is not in play.
 */
export function stackedPanes(
  totalHeight: number,
  plotWidth: number,
  indicators: boolean,
  shares: PaneShares = DEFAULT_PANE_SHARES
): StackedPaneLayout {
  const sizes = volumePaneHeights(totalHeight, indicators, shares);
  const width = Number.isFinite(plotWidth) && plotWidth > 0 ? plotWidth : 0;
  const price: PaneRect = { x: LEFT_PAD, y: CHART_TOP, width, height: sizes.plot };

  if (!indicators) {
    const volume: PaneRect = {
      x: LEFT_PAD,
      y: price.y + price.height + LEGACY_VOLUME_GAP,
      width,
      height: sizes.volume,
    };
    // `+ 1` reproduces the exact axis Y this chart used before panes existed.
    return { price, volume, rvol: null, separators: [], axisY: volume.y + volume.height + 1 };
  }

  const volume: PaneRect = {
    x: LEFT_PAD,
    y: price.y + price.height + PANE_GAP,
    width,
    height: sizes.volume,
  };
  const rvol: PaneRect = {
    x: LEFT_PAD,
    y: volume.y + volume.height + PANE_GAP,
    width,
    height: sizes.rvol,
  };
  return {
    price,
    volume,
    rvol,
    // The top edge of each lower pane IS its boundary: content is clipped to start strictly
    // below these lines, so a separator can never be drawn across a bar or through the RVOL line.
    separators: [volume.y, rvol.y],
    axisY: rvol.y + rvol.height + 1,
  };
}

/** Which of the two draggable boundaries a pointer gesture is moving. */
export type PaneDragTarget = 'PRICE_VOLUME' | 'VOLUME_RVOL';

/**
 * How tall the grab area around a separator is.
 *
 * A 1px line is not a mouse target. This is the invisible band centred on the separator that
 * accepts the gesture — wide enough to hit without aiming, thin enough that it never covers the
 * bars a reader is trying to look at, and drawn with a transparent fill rather than a thick
 * visible bar so the pane boundary stays restrained.
 */
export const PANE_SEPARATOR_HIT_PX = 7;

/**
 * Move one indicator pane's share by a drag, in PIXELS of pointer movement.
 *
 * Pure and unit-tested, because "drag the separator" is otherwise untestable: the pointer maths
 * lives here, not in a React event handler, so a bounds bug is a failing assertion rather than
 * something noticed in a screenshot.
 *
 * Dragging the PRICE/VOLUME separator grows or shrinks the volume pane. Dragging the
 * VOLUME/RVOL separator grows or shrinks the RVOL pane. Price absorbs the difference, so the
 * total never changes and the axis never moves.
 *
 * Downwards drag (positive `deltaY`) shrinks the indicator pane, because moving a boundary down
 * takes space away from the pane below it — the same direction the pixels move.
 *
 * WHY THE DRAG STOPS AT THE PIXEL FLOOR, HERE, WHERE THE HEIGHT IS KNOWN
 *
 * The bounds are expressed in PIXELS because that is what the pointer speaks in, and a share
 * derived from a pixel bound at a particular window height is only meaningful at that height. So
 * the dragged share is clamped to `[floorPx / budget, ceilingPx / budget]` for THIS height. That
 * gives three things at once: the pane stops visibly growing when it has run out of room, a
 * held drag cannot keep accumulating past the end, and — because the clamp happens before
 * `normalizePaneShares` — the value written to storage is one the renderer will actually honour,
 * rather than a 0 that the renderer would silently floor back up to the minimum on the next frame.
 *
 * The lower bound is `VOLUME_PANE_MIN` / `RVOL_PANE_MIN` (the READABILITY floor), NOT
 * `VOLUME_PANE_HARD_MIN` / `RVOL_PANE_HARD_MIN`. `volumePaneHeights` applies the readability floor
 * FIRST and only falls through to the hard minimum when the chart is too cramped for both, so a
 * drag that reached the hard minimum would be raised straight back to the readability minimum on
 * the next render: the pane would appear to have stopped moving while the user kept dragging.
 * Stopping where the render actually stops is the only version of this that is not a lie.
 *
 * The height-dependence is intentional and is not a persistence problem: shares are normalised
 * against the budget on every render, so a share chosen at 618px still means "the same fraction"
 * at any other size.
 */
export function dragPaneSeparator(
  shares: PaneShares,
  totalHeight: number,
  target: PaneDragTarget,
  deltaY: number
): PaneShares {
  const safe = normalizePaneShares(shares);
  const h = Number.isFinite(totalHeight) && totalHeight > 0 ? totalHeight : 0;
  // A share is a fraction of the drawable BUDGET, not of the raw chart height — so a 14% volume
  // pane really does take 14% of the space that is available to be divided up, and the chrome does
  // not silently eat into it. `paneBudget` is the single definition, shared with the sizing below.
  const budget = paneBudget(h);
  if (budget <= 0 || !Number.isFinite(deltaY) || deltaY === 0) return safe;
  const deltaShare = -deltaY / budget;
  // The achievable band, in shares, for this height.
  const clampToFloor = (value: number, floorPx: number, maxPx: number): number =>
    Math.min(Math.max(value, floorPx / budget), Math.min(1, maxPx / budget));
  if (target === 'PRICE_VOLUME') {
    return normalizePaneShares({
      volume: clampToFloor(safe.volume + deltaShare, VOLUME_PANE_MIN, VOLUME_PANE_MAX),
      rvol: safe.rvol,
    });
  }
  return normalizePaneShares({
    volume: safe.volume,
    rvol: clampToFloor(safe.rvol + deltaShare, RVOL_PANE_MIN, RVOL_PANE_MAX),
  });
}

/**
 * The shares a layout actually rendered, recovered from its rectangles.
 *
 * Recovered against the drawable BUDGET, because that is the basis `volumePaneHeights` uses:
 * `volume = round(paneBudget(height) * share)`. Recovering against the raw chart height instead
 * would come back ~4% low, which is small enough to look like rounding and large enough to make a
 * restored drag visibly jump on the first frame after a restart.
 *
 * The total is reconstructed from the axis: `stackedPanes` puts `axisY` at
 * `total - AXIS_H - 1`, so the height that produced this layout is `axisY + AXIS_H + 1`. When the
 * layout has no RVOL pane there is nothing user-chosen to recover, and the defaults are returned
 * rather than a guess at a legacy strip's "share".
 */
export function paneSharesFromLayout(layout: StackedPaneLayout): PaneShares {
  const budget = paneBudget(layout.axisY + AXIS_H + 1);
  if (!(budget > 0) || !layout.rvol) return { ...DEFAULT_PANE_SHARES };
  return normalizePaneShares({
    volume: layout.volume.height / budget,
    rvol: layout.rvol.height / budget,
  });
}

/**
 * How far from a pane's top/bottom the 1.0 reference is allowed to sit, as a fraction of the
 * pane height.
 *
 * Without a floor like this, a window whose RVOL sits entirely above normal would put the 1.0
 * baseline flush against the pane's top edge — where it would read as a pane separator rather
 * than as a measurement. The separator and the baseline are different kinds of thing and must
 * never be confusable, so the reference is kept clear of both edges.
 */
export const RVOL_REFERENCE_MARGIN = 0.12;

/**
 * Fit an RVOL pane's Y domain to the values the user can currently SEE.
 *
 * This is presentation only — `rvol.ts` still computes the values, and nothing here changes a
 * single RVOL number. What changes is which range the pane maps onto.
 *
 * Three rules, in order:
 *
 *   1. Fit the VISIBLE window, not the whole retained overlay. A pane must use the range the
 *      reader is looking at, or panning to a quiet stretch still shows a line pinned to an edge.
 *   2. Pad by 12% so the extreme bar never touches an edge.
 *   3. Guarantee the reference is on screen, with `RVOL_REFERENCE_MARGIN` clearance, so "above
 *      or below normal" is always legible.
 *
 * An empty or perfectly flat window still gets a readable band around the reference rather than
 * a zero-height one.
 */
export function rvolPaneDomain(
  referenceValue: number,
  visibleValues: readonly number[],
  paneHeight: number
): { lo: number; hi: number } {
  const ref = Number.isFinite(referenceValue) && referenceValue > 0 ? referenceValue : 1;
  // A pane with no height cannot show a range at all. Returning the reference band keeps the
  // caller's Y mapping finite instead of dividing by a zero-height pane.
  if (!(Number.isFinite(paneHeight) && paneHeight > 0)) return { lo: ref - 0.3, hi: ref + 0.3 };
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const value of visibleValues) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }

  let span = hi - lo;
  if (!(span > 0)) {
    // Flat or empty: a band around "normal" so the line lands mid-pane instead of on an edge.
    lo = ref - 0.3;
    hi = ref + 0.3;
  } else {
    const pad = span * 0.12;
    lo -= pad;
    hi += pad;
  }
  span = hi - lo;
  if (!(span > 0)) {
    lo = ref - 0.3;
    hi = ref + 0.3;
    span = hi - lo;
  }

  // Position of the reference within the pane, where 0 is the top edge and 1 the bottom edge.
  const fraction = (hi - ref) / span;
  if (fraction > 1 - RVOL_REFERENCE_MARGIN) {
    // Too close to the bottom: widen downwards by lowering `lo`, keeping the data's ceiling.
    lo = hi - (hi - ref) / (1 - RVOL_REFERENCE_MARGIN);
  } else if (fraction < RVOL_REFERENCE_MARGIN) {
    // Too close to the top: widen upwards by raising `hi`, keeping the data's floor.
    hi = (ref - RVOL_REFERENCE_MARGIN * lo) / (1 - RVOL_REFERENCE_MARGIN);
  }

  return { lo, hi };
}

/**
 * Fit the VMOM pane's Y domain to the visible values, keeping the 0 reference on screen.
 *
 * VMOM is ln(fast/slow), so it is centred on 0 and can be negative. The rules mirror
 * `rvolPaneDomain`: fit the VISIBLE window, pad 12%, and guarantee the reference (0) is
 * visible with margin so "building vs fading" is always legible. An empty/flat window gets a
 * symmetric band around 0 rather than a zero-height one. Presentation only — no VMOM value is
 * changed here.
 */
export const VMOM_REFERENCE_MARGIN = 0.12;

export function vmomPaneDomain(visibleValues: readonly number[], paneHeight: number): { lo: number; hi: number } {
  if (!(Number.isFinite(paneHeight) && paneHeight > 0)) return { lo: -0.5, hi: 0.5 };
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const value of visibleValues) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }
  if (!(hi - lo > 0)) {
    lo = -0.5;
    hi = 0.5;
  } else {
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;
  }
  let span = hi - lo;
  if (!(span > 0)) {
    lo = -0.5;
    hi = 0.5;
    span = hi - lo;
  }
  const ref = 0;
  const fraction = (hi - ref) / span;
  if (fraction > 1 - VMOM_REFERENCE_MARGIN) {
    lo = hi - (hi - ref) / (1 - VMOM_REFERENCE_MARGIN);
  } else if (fraction < VMOM_REFERENCE_MARGIN) {
    hi = (ref - VMOM_REFERENCE_MARGIN * lo) / (1 - VMOM_REFERENCE_MARGIN);
  }
  return { lo, hi };
}

/**
 * Minimum rendered height, in pixels, for a bar with REAL volume above zero.
 *
 * WHY THIS EXISTS, AND WHAT IT IS NOT
 *
 * Real intraday volume has an enormous dynamic range. Measured on the production 1-minute chart
 * for SPY, one visible window contained an 8.4M-share opening auction alongside one-minute bars
 * of 2,327 shares and even a 1-share bar. That is a genuine ~8,000,000x spread inside a single
 * viewport, and on a strictly linear scale the ordinary bars are 0.0003px tall. They are not
 * "small" — they are mathematically invisible, and the pane then reports a quiet tape when the
 * tape was merely out of the opening auction's shadow.
 *
 * The floor is a RENDERING floor, not a claim about the data. It is applied only to bars whose
 * real volume is greater than zero; a genuinely empty minute still renders as 0px. Above the
 * floor the scale is exactly proportional, so magnitude comparison — the entire point of the
 * pane — is untouched. It exists so that "there was volume here" is distinguishable from "there
 * was none here", which is the difference between a readable pane and a blank strip.
 *
 * 1px is the smallest height a filled rect can actually be seen at, so no smaller value would
 * buy anything.
 */
export const VOLUME_MIN_VISIBLE_PX = 1;

// ---------------------------------------------------------------------------
// The display ceiling
//
// WHY A CEILING EXISTS AT ALL — MEASURED, NOT ASSUMED
//
// On the production 1-minute SPY chart the visible window held 1,128 real bars whose volumes ran
// from 1 share to 2,433,585: a 2.4-million-fold spread inside one viewport. Scaled linearly to
// fill the pane, that puts the MEDIAN bar at 0.12px and leaves 61% of all bars sitting on the 1px
// visibility floor — identical-looking, and identical to a 1-share bar. The pane did not report a
// quiet tape; it reported the opening auction and nothing else. That is a real, reproducible
// measurement, and it is what this section exists to fix.
//
// THE CHOICE, AND WHY NOT THE ALTERNATIVES
//
//   - Strict visible-window max: provably useless here (the measurement above).
//   - Log or sqrt scaling: fixes the crowding, but breaks the ONE property the pane exists for.
//     On a log axis a bar twice as heavy is not twice as tall, so "compare these two bars" stops
//     being a thing the eye can do, and the axis cannot be labelled honestly without ticks. A
//     display that has to be re-explained is not a display.
//   - Robust percentile ceiling: keeps the scale EXACTLY linear for everything under the ceiling,
//     so proportionality survives untouched, and confines the damage done by outliers to the small
//     minority of bars that actually are outliers.
//
// The ceiling is therefore a percentile of the VISIBLE window. Bars above it are drawn at full
// height and MARKED, so a clipped bar can never be mistaken for a bar that merely traded at the
// ceiling. The raw number is never altered anywhere: the classifier reads raw volume, RVOL reads
// raw volume, the tooltip reads raw volume, and a strategy will read raw volume.
// ---------------------------------------------------------------------------

/**
 * Percentile of the visible window used as the display ceiling.
 *
 * 98 was chosen from the measurements, not by taste. On the real 1,128-bar window p98 = 253,586
 * clipped 23 bars (2.0%), and it lifted the ordinary bars from a 1px floor to a readable spread:
 * p50 1.1px -> 25.2px and p90 5.8px -> 55.9px within a regular-session window, with 0% of bars
 * left on the floor. p95 clipped 5% of bars and p99 still left the median of a mixed
 * extended-hours window unreadable at 1.0px.
 */
export const VOLUME_DISPLAY_PERCENTILE = 0.98;

/** Linear-interpolated percentile of an unsorted sample. Sorts a copy. */
export function percentileOf(values: readonly number[], percentile: number): number {
  const usable = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (usable.length === 0) return 0;
  const sorted = [...usable].sort((a, b) => a - b);
  const q = Math.min(1, Math.max(0, percentile));
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export interface VolumeDisplayScale {
  /** The value that maps to the full pane height. A robust percentile of the visible window. */
  ceiling: number;
  /** The heaviest raw volume actually visible, reported for honesty. May exceed `ceiling`. */
  visibleMax: number;
  /** How many visible bars sit above the ceiling and are therefore drawn capped. */
  clippedCount: number;
  /** The percentile the ceiling came from, so a reader of the diagnostic knows the rule. */
  percentile: number;
  /** False when there was nothing to scale, and `ceiling` is 0. */
  usable: boolean;
}

/**
 * Decide the display ceiling for a pane, from the volumes actually on screen.
 *
 * Deterministic and order-independent: the same multiset of volumes always produces the same
 * ceiling, whatever order the viewport happens to hand them over in.
 *
 * `values` are RAW volumes. This function reads them and returns numbers; it never rewrites the
 * array it was given and never returns a replacement for a bar's volume.
 */
export function volumeDisplayScale(
  values: readonly number[],
  percentile: number = VOLUME_DISPLAY_PERCENTILE
): VolumeDisplayScale {
  const usable = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (usable.length === 0) {
    return { ceiling: 0, visibleMax: 0, clippedCount: 0, percentile, usable: false };
  }
  const visibleMax = usable.reduce((max, value) => (value > max ? value : max), 0);
  // A ceiling of 0 would make every bar either invisible or full-height, so a window whose
  // percentile is 0 (all-but-one bar empty) falls back to the maximum rather than dividing by it.
  let ceiling = percentileOf(usable, percentile);
  if (!(ceiling > 0)) ceiling = visibleMax;
  const clippedCount = usable.reduce(
    (count, value) => (value > ceiling ? count + 1 : count),
    0
  );
  return { ceiling, visibleMax, clippedCount, percentile, usable: true };
}

/**
 * Pixel height for one volume bar on a shared scale.
 *
 * ONE scale for every visible bar, which is the entire point: `scaleMax` is the display ceiling
 * for the VISIBLE window, so `volume / scaleMax` is the bar's share of the strip and a bar twice
 * as heavy is exactly twice as tall — for every bar under the ceiling. Nothing here looks at the
 * bar's own neighbours, so a bar can never be normalised against itself, and nothing here reads a
 * series-wide maximum.
 *
 * `minVisible` is `0` for an exact proportional read (used by the tests that prove
 * proportionality) and `VOLUME_MIN_VISIBLE_PX` for the live render.
 *
 * The result is CLAMPED to the strip. A bar whose raw volume exceeds the ceiling is drawn full
 * height and flagged as clipped by the caller; without the clamp its rect would be taller than
 * the pane and would escape into the RVOL pane, which is precisely the boundary violation the
 * pane rectangles exist to prevent.
 *
 * A non-finite or negative volume renders as 0px rather than NaN, and a non-positive scale
 * falls back to filling the strip — a zero-height strip would make every bar invisible and
 * report "everything is quiet" for a bar that is merely the first one measured.
 */
export function volumeBarHeightPx(
  volume: number,
  scaleMax: number,
  stripHeight: number,
  minVisible: number = 0
): number {
  const strip = Number.isFinite(stripHeight) && stripHeight > 0 ? stripHeight : 0;
  if (strip === 0) return 0;
  if (!Number.isFinite(volume) || volume <= 0) return 0;
  const max = Number.isFinite(scaleMax) && scaleMax > 0 ? scaleMax : 0;
  if (max === 0) return strip;
  const proportional = strip * (volume / max);
  // The floor is clamped to the strip it lives in. A 1px minimum on a 0.5px strip would draw
  // outside the pane, which is a worse artefact than the invisible bar it was meant to fix.
  const requested = Number.isFinite(minVisible) && minVisible > 0 ? minVisible : 0;
  const floor = Math.min(requested, strip);
  const sized = proportional > floor ? proportional : floor;
  return sized > strip ? strip : sized;
}

/** True when a bar's RAW volume is above the pane's display ceiling, i.e. drawn capped. */
export function volumeExceedsCeiling(volume: number, ceiling: number): boolean {
  return (
    Number.isFinite(volume) &&
    Number.isFinite(ceiling) &&
    ceiling > 0 &&
    volume > ceiling
  );
}

/** Independent Y-axis transform; it never modifies a CandleChart time-window/view. */
export interface PriceScaleState {
  /** <1 compresses the visible range (zoom in), >1 expands it (zoom out). */
  zoom: number;
  /** Vertical center offset in multiples of the automatic price range. */
  centerOffset: number;
}

export const AUTO_PRICE_SCALE: PriceScaleState = { zoom: 1, centerOffset: 0 };

export function changePriceScaleZoom(
  state: PriceScaleState,
  direction: 'in' | 'out'
): PriceScaleState {
  const step = direction === 'in' ? 0.8 : 1.25;
  return { ...state, zoom: Math.max(0.1, Math.min(10, state.zoom * step)) };
}

export function panPriceScale(state: PriceScaleState, deltaY: number, plotHeight: number): PriceScaleState {
  if (!Number.isFinite(deltaY) || plotHeight <= 0) return state;
  return { ...state, centerOffset: state.centerOffset - (deltaY * state.zoom) / plotHeight };
}

/** Apply only the Y-axis transform to an automatically-computed visible price range. */
export function priceRangeFromAuto(
  autoLo: number,
  autoHi: number,
  state: PriceScaleState
): { lo: number; hi: number } {
  if (!(autoHi > autoLo)) return { lo: autoLo, hi: autoHi };
  const autoSpan = autoHi - autoLo;
  const center = (autoLo + autoHi) / 2 + state.centerOffset * autoSpan;
  const halfSpan = (autoSpan * state.zoom) / 2;
  return { lo: center - halfSpan, hi: center + halfSpan };
}

/** Price (axis space) -> pixel y inside the plot, given a [lo, hi] price window. */
export function priceToY(
  price: number,
  lo: number,
  hi: number,
  plotH: number,
  chartTop: number = CHART_TOP
): number {
  if (!Number.isFinite(price) || !(hi > lo) || plotH <= 0) return chartTop;
  return chartTop + ((hi - price) / (hi - lo)) * plotH;
}

/** Pixel y inside the plot -> price (axis space), inverse of `priceToY`. */
export function yToPrice(
  y: number,
  lo: number,
  hi: number,
  plotH: number,
  chartTop: number = CHART_TOP
): number {
  if (!(hi > lo) || plotH <= 0) return lo;
  return hi - ((y - chartTop) / plotH) * (hi - lo);
}

/**
 * Round a price to the display precision used by the axis/level labels:
 *  - 0.01 for prices below $100
 *  - 0.1  for $100..$999.99
 *  - 1    for $1000+
 */
export function snapPrice(price: number): number {
  if (!Number.isFinite(price)) return price;
  if (price >= 1000) return Math.round(price);
  if (price >= 100) return Math.round(price * 10) / 10;
  return Math.round(price * 100) / 100;
}

export function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '--';
  if (price >= 1000) return price.toFixed(0);
  if (price >= 100) return price.toFixed(1);
  return price.toFixed(2);
}
