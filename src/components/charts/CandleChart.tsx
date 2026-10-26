/**
 * Paper Party — Candle Chart (memoized SVG with professional navigation)
 *
 * Dense candlestick + volume renderer with real pixel layout (ResizeObserver-measured,
 * no viewBox distortion). Receives ONLY already-normalized real CandleBars from the
 * workspace data hook; it never fetches or synthesizes anything.
 *
 * Navigation (per instance, so DAILY / 10 MINUTE / 1 MINUTE stay independent):
 *  - Mouse wheel          -> zoom in/out around the cursor (nearest candle stays put).
 *  - Click+drag horizontal -> pan backward/forward through the loaded bars.
 *  - Double-click or FIT  -> return to the latest/default (pinned live) view. While the
 *    H-LINE tool is active, double-click does NOT reset the view (it should not fight a
 *    level-creation click).
 *  - Crosshair follows the mouse, snapped to the candle under it (time + price axis).
 *  - While pinned (latest view), live bars follow normally. Once the user pans/zooms
 *    away, incoming live bars NEVER shift the inspected window; FIT / double-click /
 *    selecting a new symbol (remount) returns to live.
 *
 * KEY LEVELS (M7): the component is a thin RENDERER — levels come from the non-React
 * `KeyLevelStore` via props and are NOT stored here. Interactions:
 *  - H-LINE tool active: click an empty plot area at a price -> creates a level (price
 *    snapped to display precision) via `onCreateLevel`. Clicking a spot near an existing
 *    line never creates a duplicate.
 *  - Press+drag a line vertically -> live price update (snapped) via `onUpdateLevelPrice`.
 *  - Click a line -> selects it; floating inspector (HTML, above the SVG) edits the
 *    price EXACTLY as typed (validated-parse, no silent shifting), edits/clears the
 *    label, toggles enabled, or deletes.
 *  - Pan/zoom never create levels: clicking with the tool OFF is always pan; clicks with
 *    the tool ON only create when the pointer moved < CLICK_MAX_PX, and a double-click
 *    (DBL_CLICK_MS guard) creates a single level instead of two.
 */

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CandleBar } from '../../types/marketData';
import { rtLog } from '../../market-data/rtLog';
import { recordDragPointerdown, recordDragStart, recordDragCommit, recordDragCancel, recordDragPress, recordDragEvent, bumpChartMount, dragDiagnosticsEnabled } from './dragDiagnostics';
import { countDataRateBoundary } from '../../market-data/dataRateProbe';
import { formatExtendedHistorySummary } from '../../market-data/historicalBars';
import type { KeyLevel, KeyLevelId } from '../../universe/keyLevels';
import type { KeyLevelSetupId } from '../../universe/keyLevelSetupPermission';
import { setupStateColor, setupStateLabel } from '../setupStateColor';
import type { VwapPoint } from '../../indicators/calculations';
import { etDayKey, etWall, ET_TIME_ZONE } from '../../indicators/session';
import type { Volume1mOverlay } from './volume1mOverlay';
import { shouldRenderVolumeIndicators } from './volume1mOverlay';
import { chartOwnsLevelEditor } from './levelEditorOwnership';
import {
  CLICK_MAX_PX as KEY_LEVEL_CLICK_MAX_PX,
  gestureBecameDrag,
  pendingShiftClick,
  pendingCtrlClick,
  pendingHlineClick,
  resolveShiftClick,
  resolveCtrlClick,
  resolveHlineClick,
  type ShiftClickPending,
  type CtrlClickPending,
  type HlineClickPending,
} from './keyLevelGesture';
import { completeHlineCreation } from '../../universe/keyLevelChartWorkflow';
import {
  AUTO_PRICE_SCALE,
  AXIS_H,
  CHART_TOP,
  DEFAULT_PANE_SHARES,
  LEGACY_VOLUME_HEIGHT,
  changePriceScaleZoom,
  dragPaneSeparator,
  LEFT_PAD,
  PANE_SEPARATOR_HIT_PX,
  panPriceScale,
  priceRangeFromAuto,
  RIGHT_LABEL_W,
  formatPrice,
  priceToY,
  rvolPaneDomain,
  vmomPaneDomain,
  snapPrice,
  stackedPanes,
  VOLUME_DISPLAY_PERCENTILE,
  VOLUME_MIN_VISIBLE_PX,
  volumeBarHeightPx,
  volumeDisplayScale,
  volumeExceedsCeiling,
  volumePaneHeights,
  yToPrice,
  resolveViewport,
  rightPaddingFor,
  defaultPaddingFor,
  type PaneDragTarget,
  type PaneShares,
  type PriceScaleState,
  type View as ViewState,
  type ViewportConfig,
} from './chartMath';
import {
  changeTimeZoom,
  scrollStepBars,
  scrollViewBySteps,
} from './chartNavigation';
import { registerChartTarget, setActiveChart } from './activeChartRegistry';
import { resolvePaneShares, savePaneShares } from './panePreferences';

interface CandleChartProps {
  bars: CandleBar[];
  /** Symbol owning these bars (used for identity/logging; nav resets on symbol change). */
  symbol?: string;
  /** Default visible candle count (also the reset zoom). */
  maxCandles?: number;
  /** Chart identity for the boundary-9 render log (e.g. 'DAILY', '10 MINUTE'). */
  label?: string;
  /** Key levels for THIS symbol (already filtered by the store). Rendered lines only. */
  keyLevels?: KeyLevel[];
  /** Indicator settings/value payload is owned by the non-React indicator store. */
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
    /** Show the VMOM momentum line (default true on the 1m pane). */
    showVmom?: boolean;
    /** Show the conventional RVOL line (default false; optional separate indicator). */
    showRvol?: boolean;
    onToggleVmom?: () => void;
    onToggleRvol?: () => void;
  };
  /**
   * 1-MINUTE-ONLY volume indicators: the Volume Confirmation histogram and the RVOL line.
   *
   * Present on the 1-minute pane only. When this prop is absent the chart renders exactly
   * what it rendered before these indicators existed — including its original green/red
   * volume bars — because the daily and 10-minute panes are required to stay unchanged. The
   * conditional layout below is therefore driven by this prop, not by the timeframe alone.
   *
   * The payload is plain numbers produced by the pure calculation layer; this component
   * decides colour and geometry, and nothing here feeds back into a calculation.
   */
  volumeOverlay?: Volume1mOverlay | null;
  /** Shade real premarket bars (ET) without inserting candles or gaps. */
  shadePremarket?: boolean;
  /** H-LINE tool engaged: click-in-empty-area creates a level; panning is suspended. */
  hlineActive?: boolean;
  onCreateLevel?: (price: number) => KeyLevelId | null | void;
  onUpdateLevelPrice?: (levelId: KeyLevelId, price: number) => void;
  onSetLevelEnabled?: (levelId: KeyLevelId, enabled: boolean) => void;
  onSetLevelLabel?: (levelId: KeyLevelId, label: string) => void;
  onDeleteLevel?: (levelId: KeyLevelId) => void;
  setHlineActive?: (active: boolean) => void;
  onSetArmed?: (levelId: KeyLevelId, armed: boolean) => void;
  onSetSetupPermission?: (levelId: KeyLevelId, setups: readonly KeyLevelSetupId[]) => void;
  /**
   * Workspace-level single selection. The ID is shared by all charts (so the line
   * highlights everywhere), but the EDITOR renders only on the chart named by
   * `selectedLevelOwner`. This component is controlled by the workspace; it owns no
   * selection state of its own.
   */
  selectedLevelId?: KeyLevelId | null;
  selectedLevelOwner?: string | null;
  onSelectLevel?: (levelId: KeyLevelId | null, owner: string) => void;
  /** Active paper stop legs for chart rendering + drag editing. */
  paperStopLegs?: ReadonlyArray<{ legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number }>;
  onUpdatePaperStop?: (updates: ReadonlyArray<{ legId: string; stopPrice: number }>) => { ok: boolean; error?: string };
}

interface Size {
  width: number;
  height: number;
}

function useElementSize<T extends HTMLElement>(): [React.RefObject<T | null>, Size] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () =>
      setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

interface Plot {
  index: number;
  x: number;
  candleW: number;
  openY: number;
  closeY: number;
  highY: number;
  lowY: number;
  up: boolean;
  volume: number;
}

// `View`, `ViewportConfig`, and the viewport arithmetic live in `chartMath.ts` as
// pure functions, so the pre-market visibility guarantee is unit-tested rather than
// only observable by eye.
type View = ViewState;
type Config = ViewportConfig;

const VOLUME_HEIGHT = LEGACY_VOLUME_HEIGHT;
const MIN_COUNT = 10;

// ---------------------------------------------------------------------------
// Volume indicator presentation vocabulary
//
// §THE ONE HIGHLIGHT FAMILY. A bar carrying the Volume Confirmation verdict is drawn in ONE
// restrained cyan. There is deliberately no second highlight colour and no direction-based
// variant: candle direction is already carried by the candle body itself, and adding it to
// the volume histogram would turn a volume measurement into a disguised momentum signal.
//
// The two fills below are the ONLY fills the volume histogram can take when `volumeOverlay`
// is present. They differ in opacity only, never in hue, and the provisional state differs
// from the confirmed one by a dashed stroke rather than by a colour.
// ---------------------------------------------------------------------------

/**
 * NORMAL: muted, but NOT so faint that magnitude becomes unreadable.
 *
 * This alpha was raised from 0.30. At 0.30 the ordinary bars sat barely above the panel
 * background, and the histogram's actual job — letting you see that one bar is twice as heavy
 * as its neighbour — became impossible. Muted means "does not demand attention", not "cannot
 * be seen"; a volume pane you have to squint at is not doing its job.
 */
const VOLUME_FILL_NORMAL = 'rgba(148, 163, 184, 0.62)';
/** INTERESTING: the single highlight family. Used for confirmed AND projected alike. */
const VOLUME_FILL_INTERESTING = 'rgba(56, 189, 248, 0.85)';
/** The faint extension of a forming bar: estimate, drawn as estimate. */
const VOLUME_FILL_PROJECTION = 'rgba(56, 189, 248, 0.26)';
/** The RVOL line. Same hue family as the highlight, one weight, no gradient. */
const RVOL_LINE = 'rgba(56, 189, 248, 0.92)';
/**
 * The VMOM line. Same restrained cyan family as the volume highlight, ONE weight, and no
 * red/green for slope — a rising or falling line is read from its shape against the 0
 * reference, not from a colour that would imply a trade signal.
 */
const VMOM_LINE = 'rgba(125, 211, 252, 0.95)';
/**
 * VMOM V2 state colours. Restrained and direction-legible without red/green: BUILDING is the
 * bright cyan the line already uses, STABLE is muted, FADING is the amber "paper" tone. These
 * are momentum states, not buy/sell signals, and the words are always present so colour is
 * never the only carrier.
 */
/**
 * Participation-trend state colours. Restrained and direction-legible without red/green:
 * INCREASING is the bright cyan the line already uses, FLAT is muted, DECREASING is the amber
 * "paper" tone. These are participation states, not buy/sell signals, and the words + arrows are
 * always present so colour is never the only carrier.
 */
const VMOM_STATE_COLOR: Record<string, string> = {
  INCREASING: 'rgba(125, 211, 252, 0.98)',
  FLAT: 'rgba(148, 163, 184, 0.85)',
  DECREASING: 'rgba(245, 158, 11, 0.95)',
  INSUFFICIENT: 'rgba(148, 163, 184, 0.55)',
};
/**
 * The 1.0 reference hairline — an INFORMATIONAL line inside the RVOL pane.
 *
 * It is dashed and deliberately dim. It is not, and must never be read as, the pane separator:
 * a separator says "a different pane starts here", a baseline says "1.0 is here". Keeping the two
 * visually distinct is the reason the separators below are solid while this stays dashed, and why
 * neither shares the other's colour.
 */
const RVOL_REFERENCE = 'rgba(125, 138, 165, 0.34)';

// ---------------------------------------------------------------------------
// Pane STRUCTURE vocabulary — 1-minute only.
//
// A separator is a structural boundary between two stacked panes; a reference line is a value
// inside one. They are different kinds of object and are kept apart on purpose:
//
//   - SOLID and slightly brighter than any hairline, because it must be unmistakable at a
//     glance. But it is a single 1px rule across the plot width — not a box, not a border, not a
//     title bar — so it reads as an edge rather than as a frame.
//   - The pane fills below are barely-there tints. Their only job is to make the three regions
//     perceptible even where no content is drawn; at these alphas you would not call them
//     "backgrounds", you would simply find it hard to imagine them as one continuous surface.
// ---------------------------------------------------------------------------

/** Structural boundary between two stacked panes. Solid, 1px, restrained. */
const PANE_SEPARATOR = 'rgba(148, 163, 184, 0.26)';
/** Barely-there fill marking each indicator pane's own rectangular region. */
const PANE_FILL = 'rgba(148, 163, 184, 0.035)';
/** Tiny pane labels. Deliberately sized to annotate, never to head a section. */
const PANE_LABEL = 'rgba(148, 163, 184, 0.55)';

/**
 * The 1px cap drawn on a volume bar whose RAW volume is above the pane's display ceiling.
 *
 * Neutral on purpose. It is not a third visual state, it is not a colour judgement, and it must
 * never be mistaken for the amber "interesting" highlight: a capped bar is still either ordinary
 * or interesting, and says which by its fill. Brighter than `PANE_SEPARATOR` only so it survives
 * being 1px and sitting on top of a filled rect.
 */
const VOLUME_CAP_MARKER = 'rgba(226, 232, 240, 0.55)';

/**
 * The separator while it is being dragged.
 *
 * A touch brighter than the resting rule and nothing more: no glow, no colour change, no arrow.
 * The cursor already says "this is being resized", and the panes visibly moving is the entire
 * feedback. A dragged separator that changed the whole chart's palette would be the loudest thing
 * on the screen at the moment the user is trying to read a bar.
 */
const PANE_SEPARATOR_ACTIVE = 'rgba(148, 163, 184, 0.55)';

/** Amber — matches the paper/level accent (also used by the axis level tags). */
/** Pointer distance (px) around an existing line that counts as "grabbing it". */
const LEVEL_PICK_PX = 6;
/**
 * Beta 0.1.27 — KEY-LEVEL CONTRAST CASING.
 *
 * A rendered key level is a 1px rule in the setup-state colour. Against the chart's own
 * furniture — the VWAP / participation-trend rules, volume bars and candle bodies — a 1px
 * rule of a similar weight simply blends in, and a yellow no-setup level in particular
 * disappears into a bright indicator crossing it. The level was already painted ON TOP of
 * the indicators (it renders after them), so the defect was never z-order; it was a lack of
 * separation from whatever sits directly beneath the line.
 *
 * Each level now paints a slightly WIDER stroke of the CHART BACKGROUND colour in the SAME
 * dash directly under its coloured rule. That casing "cuts out" the backdrop along the
 * line, so the setup colour reads clearly over an indicator or a candle without changing the
 * palette, the armed/disarmed dash, or the level's geometry. The colour and dash are still
 * the ONLY things that carry meaning; the casing is a presentation separator.
 */
const LEVEL_CASING = '#0b0c11';
const LEVEL_CASING_PX = 3;
/**
 * Max pointer travel (px) for a press to still count as a "click" that creates, and the
 * double-click window that makes one click create one level. The gesture DECISION lives in
 * `keyLevelGesture.ts` (pure, unit-tested); these re-exports keep the existing constants'
 * names resolvable inside this file.
 */
const CLICK_MAX_PX = KEY_LEVEL_CLICK_MAX_PX;

const GREEN = '#22C55E';
const RED = '#EF4444';
const GRID = 'rgba(59, 68, 94, 0.35)';
const GRID_V = 'rgba(59, 68, 94, 0.18)';
const CROSS = 'rgba(125, 165, 220, 0.7)';

// ---------------------------------------------------------------------------
// KEY-LEVEL RENDERING
// ---------------------------------------------------------------------------

// The level colour is the SETUP-STATE colour (see `../setupStateColor`), and it does NOT
// depend on armed/disarmed: a disarmed level keeps the colour its setups assign. Armed vs
// disarmed is communicated SEPARATELY by the line's stroke dash, so the two never conflict.
function getLevelColor(level: { armed?: boolean; setupPermission?: readonly string[] }): string {
  return setupStateColor(level.setupPermission ?? []);
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const plotWidth = (w: number) => w - LEFT_PAD - RIGHT_LABEL_W;

/**
 * Share volume, grouped.
 *
 * Share counts span five orders of magnitude on a 1-minute ETF chart, so an ungrouped number
 * cannot be read at a glance — and a readout is exactly where an ungrouped number is least
 * defensible, because it is the one place the user is explicitly asking what actually traded.
 */
function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

function formatTime(ts: number, label?: string): string {
  const wall = etWall(ts, ET_TIME_ZONE);
  const p2 = (n: number) => String(n).padStart(2, '0');
  if (label?.toUpperCase().includes('DAILY')) {
    return `${p2(wall.month)}/${p2(wall.day)}`;
  }
  return `${p2(wall.hour)}:${p2(wall.minute)}`;
}

/** Nearest level whose line is within LEVEL_PICK_PX of pixel y (and on the visible plot).
 *
 *  Beta 0.1.27 — SELECTION PRIORITY. When two levels overlap (or a level sits within a
 *  pixel of another), the level the user currently has SELECTED wins a near-tie, so the
 *  line they are working on stays re-grabbable even when a neighbour is a hair closer. The
 *  preference is capped at 1px: a genuinely nearer level still wins, so this cannot make a
 *  distant selected level hijack a press that is clearly on a different one.
 */
function findNearLevel(
  levels: KeyLevel[],
  y: number,
  sc: { lo: number; hi: number },
  plotH: number,
  preferId?: KeyLevelId | null
): KeyLevel | null {
  let best: KeyLevel | null = null;
  let bestDist = Infinity;
  for (const level of levels) {
    const ly = priceToY(level.price, sc.lo, sc.hi, plotH);
    if (ly < CHART_TOP - 2 || ly > CHART_TOP + plotH + 2) continue;
    const d = Math.abs(ly - y);
    if (d > LEVEL_PICK_PX) continue;
    const rank = preferId != null && level.id === preferId ? d - 1 : d;
    if (rank < bestDist) {
      best = level;
      bestDist = rank;
    }
  }
  return best;
}

/**
 * Nearest paper stop whose line is within a small tolerance of pixel y.
 *
 * Module-scope and pure (it reads only its arguments) so BOTH the chart's own pointer
 * handler and the pane-separator handler can share ONE definition of "the press is on a
 * stop" — the separator uses it to defer to user content that lies on a pane boundary.
 */
function findNearPaperStop(
  stops: ReadonlyArray<{ legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number }>,
  y: number,
  scale: { lo: number; hi: number },
  plotH: number
): { legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number } | null {
  if (!scale || scale.hi <= scale.lo) return null;
  const tolerance = 6; // px
  let best: { legId: string; stopPrice: number; direction: 'LONG' | 'SHORT'; quantity: number } | null = null;
  let bestDist = Infinity;
  for (const stop of stops) {
    const sy = priceToY(stop.stopPrice, scale.lo, scale.hi, plotH);
    if (sy < CHART_TOP - 2 || sy > CHART_TOP + plotH + 2) continue;
    const d = Math.abs(sy - y);
    if (d <= tolerance && d < bestDist) {
      best = stop;
      bestDist = d;
    }
  }
  return best;
}

/** Human-readable target for the bounded event log. */
function describeTarget(el: Element | EventTarget | null): string {
  if (!(el instanceof Element)) return 'unknown';
  const cls = el.getAttribute('class');
  return `${el.tagName.toLowerCase()}${cls ? '.' + cls.split(' ').filter(Boolean).slice(0, 2).join('.') : ''}`;
}

export const CandleChart: React.FC<CandleChartProps> = React.memo(
  ({
    bars,
    symbol,
    maxCandles = 130,
    label,
    keyLevels,
    indicatorOverlay,
    volumeOverlay,
    shadePremarket,
    hlineActive,
    setHlineActive,
    onCreateLevel,
    onUpdateLevelPrice,
    onSetLevelLabel,
    onDeleteLevel,
    onSetArmed,
    onSetSetupPermission,
    selectedLevelId = null,
    selectedLevelOwner = null,
    onSelectLevel,
    paperStopLegs,
    onUpdatePaperStop,
  }) => {
    if (label === '1 MINUTE' && symbol) countDataRateBoundary('chart.render', symbol);
    const [ref, { width, height }] = useElementSize<HTMLDivElement>();
    const clipId = useId();
    /**
     * One clipping boundary per pane.
     *
     * A single clip spanning the whole stack cannot enforce anything: it would happily let a
     * volume bar reach up into price, or the RVOL line drop through the axis. Three clips is
     * what makes "content is constrained completely inside its own pane" a property of the
     * render rather than a hope about the arithmetic — a bar is not merely drawn short, it is
     * CLIPPED at the pane edge.
     */
    const priceClipId = `${clipId}-price`;
    /**
     * Clip for key levels: full-width horizontally (so right-side price labels are not cut
     * off) but bounded vertically to the price pane, so a level whose price falls outside the
     * visible scale can never bleed into the volume / RVOL panes.
     */
    const priceBandClipId = `${clipId}-price-band`;
    const volumeClipId = `${clipId}-volume`;
    const rvolClipId = `${clipId}-rvol`;
    /**
     * The pre-existing whole-stack clip, kept ONLY for the daily / 10-minute legacy volume path.
     *
     * Those panes have no pane structure, so they keep the exact clip rectangle they had before
     * panes existed. That is what makes "daily and 10-minute unchanged" a fact about the render
     * rather than an intention.
     */
    const stackClipId = `${clipId}-stack`;
    const [view, setView] = useState<View>(() => ({ count: maxCandles, start: null }));
    const [priceScale, setPriceScale] = useState<PriceScaleState>(AUTO_PRICE_SCALE);
    const crosshairRef = useRef<{ x: number; y: number } | null>(null);
    // requestAnimationFrame-driven crosshair: updates SVG positions imperatively
    // without triggering React re-renders on every pointermove.
    const crosshairGRef = useRef<SVGGElement | null>(null);
    // Beta 0.1.13 — DRAG PREVIEW OVERLAY. A separate <g> that React never reconciles
    // during drag. The original .kl-hitband/.kl-hitline have React-owned y1/y2/y attrs
    // that React resets to the stale store price on every re-render (e.g. 1m provider tick).
    // WebView2 can capture the compositor frame between React's reset and useLayoutEffect
    // re-application, painting the stale frame. The overlay is positioned via imperative
    // transform — no React-owned position attributes to reset.
    const dragOverlayRef = useRef<SVGGElement | null>(null);
    const rafRef = useRef<number | null>(null);
    const pendingCrosshairRef = useRef<{ x: number; y: number } | null>(null);
    // Refs for plotW/plotH so the imperative callback can read current values
    // without being declared after them.
    const plotWRef = useRef(0);
    const plotHRef = useRef(0);
    // Minimal React state: only changes when crosshair moves to a different candle,
    // so time/price labels update without re-rendering on every pixel.
    const [crosshairCandleIdx, setCrosshairCandleIdx] = useState<number | null>(null);
    const [resizingPanes, setResizingPanes] = useState(false);
    const [indicatorMenu, setIndicatorMenu] = useState<{ x: number; y: number } | null>(null);
    const dragRef = useRef<{ active: boolean; pressX: number; startAtPress: number; pointerId: number; moved: boolean } | null>(null);
    const priceScaleDragRef = useRef<{ pressY: number; startScale: PriceScaleState } | null>(null);
    const paperStopDragRef = useRef<{ legId: string; pressY: number; moved: boolean } | null>(null);
    // -----------------------------------------------------------------------
    // rAF-COALESCED DRAG COMMITS.
    //
    // A key-level or paper-stop drag used to call the store update on EVERY pointermove.
    // A 1000 Hz mouse then issued up to a thousand store mutations per second, each of which
    // notified every subscriber and re-rendered the whole workspace. The fix is to coalesce
    // moves into ONE commit per animation frame and skip the commit entirely when the snapped
    // price has not changed — which is most moves, because the price axis is quantised.
    // -----------------------------------------------------------------------
    // -----------------------------------------------------------------------
    // Beta 0.1.10 — KEY-LEVEL DRAG STATE MACHINE.
    //
    // Beta 0.1.9 previewed with an SVG `transform` on the level's <g>. Native testing found three
    // defects, and each had a distinct cause:
    //
    //  * "DRAGGING DOES NOT FOLLOW THE MOUSE" — the level's <line>/<rect>/<text> are all
    //    `pointerEvents="none"`, so the only hit target is the container div, which routes
    //    moves through the POINTER-CAPTURE set. But the container's own pan branch also fires on
    //    a captured move and called `setView`, sliding the viewport under a stationary cursor;
    //    the level's geometry was then recomputed from the NEW scale, so the preview offset
    //    pointed at the wrong price. A `translate()` on a <g> also does NOT move its children's
    //    hit areas, so the pickbox fell behind the cursor.
    //
    //  * "RELEASE DOES NOT SAVE THE INTENDED PRICE" — the final price came from the last
    //    `pointermove`. A drag that ends as `pointerup` WITHOUT a trailing move (a fast flick, or
    //    a release outside the chart) committed the last HANDLED tick, not the pointer's real
    //    position at release.
    //
    //  * "ESCAPE DOES NOT RESTORE" — Escape dropped the transform, but the browser can still
    //    deliver a `pointerup` afterwards, so a cancelled drag could commit anyway.
    //
    // The machine is explicit: IDLE -> DRAGGING -> COMMITTING | CANCELLED. Movement writes ONLY
    // refs and paints invisible hit geometry; the commit happens once, on pointer-up, and reads
    // the pointerup event's OWN coordinates. A cancelled drag is guarded by state, so a late
    // pointerup can never commit it.
    // -----------------------------------------------------------------------
    const dragCommitRafRef = useRef<number | null>(null);
    const pendingStopCommitRef = useRef<{ legId: string; stopPrice: number } | null>(null);
    const lastStopPriceRef = useRef<number | null>(null);
    const onUpdatePaperStopRef = useRef(onUpdatePaperStop);
    onUpdatePaperStopRef.current = onUpdatePaperStop;
    /** Key-level groups / labels, for imperative preview painting. */
    const levelGroupRefs = useRef<Map<string, SVGGElement>>(new Map());
    const levelLabelRefs = useRef<Map<string, SVGTextElement>>(new Map());

    type LevelDragState = 'IDLE' | 'DRAGGING' | 'COMMITTING' | 'CANCELLED';
    /** The single source of truth for the drag gesture. */
    const levelDrag = useRef<{
      state: LevelDragState;
      levelId: KeyLevelId | null;
      /** The level's price when the gesture began — what Escape restores. */
      originalPrice: number | null;
      /** The pointer's plot-Y when the gesture began, for the click-vs-drag threshold. */
      originalPointY: number;
      pointerId: number;
      /** True once vertical motion exceeded the click threshold (a press alone is a select). */
      moved: boolean;
      /** Latest snapped price from a pointermove. DISPLAY only; never the commit source. */
      previewPrice: number | null;
    }>({
      state: 'IDLE',
      levelId: null,
      originalPrice: null,
      originalPointY: 0,
      pointerId: -1,
      moved: false,
      previewPrice: null,
    });
    const widthRef = useRef(0);
    const heightRef = useRef(0);
    const lenRef = useRef(0);
    const cfgRef = useRef<Config | null>(null);
    const scaleRef = useRef<{ lo: number; hi: number } | null>(null);
    const vwapDiagnosticRef = useRef('');
    const volumeDiagnosticRef = useRef('');

    /**
     * Selection is CONTROLLED by the workspace (see `CandleChartProps.selectedLevelId`).
     * This chart reports every selection change with its own identity (`chartOwner`), and
     * renders the editor only when the workspace says this chart owns it.
     */
    const chartOwner = label ?? 'chart';
    const selectLevel = useCallback(
      (levelId: KeyLevelId | null) => onSelectLevel?.(levelId, chartOwner),
      [onSelectLevel, chartOwner]
    );

    /**
     * Beta 0.1.18 — MOUNT / UNMOUNT BOOKKEEPING.
     *
     * `PaneBody` returns a StateOverlay instead of `CandleChart` while a chart has
     * no symbol / no bars / `loading`, and `CandleChart` is keyed by symbol. Both
     * paths destroy the chart INSTANCE, which resets every drag ref and drops
     * pointer capture. The user cannot see that happen, so it is counted: a
     * `chart-unmount` inside a gesture explains a drag that simply stopped.
     */
    React.useEffect(() => {
      if (dragDiagnosticsEnabled()) {
        recordDragEvent('chart-mount', `box=${chartOwner} symbol=${symbol ?? ''}`);
      }
      // The counter itself is unconditional (see `bumpChartMount`), so turning
      // diagnostics ON later still reports the instances that already existed.
      bumpChartMount(1, true);
      return () => {
        bumpChartMount(-1, true);
        if (dragDiagnosticsEnabled()) {
          recordDragEvent('chart-unmount', `box=${chartOwner} symbol=${symbol ?? ''}`);
        }
      };
      // Instance lifetime only — deliberately not keyed on renders.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // (levelDragRef is declared above with the imperative-preview group — see Beta 0.1.9 note.)
    /**
     * H-LINE pending creation: press position + the snapped price under it, cleared on
     * drag, double-click window, or a completed/failed pointer-up. Mirrors Shift/Ctrl so
     * all three creation paths share one contract (see `keyLevelGesture.ts`).
     */
    const createRef = useRef<HlineClickPending | null>(null);
    const lastCreateRef = useRef(0);
    /** Shift+Click pending creation: stores press position. Cleared on drag or double-click window. */
    const shiftCreateRef = useRef<ShiftClickPending | null>(null);
    /** Ctrl+Click pending creation: stores press position. Cleared on drag or double-click window. */
    const ctrlCreateRef = useRef<CtrlClickPending | null>(null);
    const [draft, setDraft] = useState<{ price: string; label: string; enabled: boolean }>({
      price: '',
      label: '',
      enabled: true,
    });

    const len = bars.length;
    widthRef.current = width;
    heightRef.current = height;
    lenRef.current = len;

    /**
     * The single gate for these indicators.
     *
     * A payload is honoured only when it is present AND the bars it describes are genuinely
     * 1-minute. The timeframe is read from the overlay's own contract, not from the pane, so
     * a caller cannot accidentally attach a 1-minute indicator payload to a daily chart and
     * have it believed. When this is 0, every layout number below is identical to what it was
     * before these indicators existed.
     */
    const volumePanelEnabled =
      volumeOverlay != null && volumeOverlay.enabled && shouldRenderVolumeIndicators(volumeOverlay.timeframe);
    /**
     * Timestamps of the overlay's bars, for the join described at the draw site.
     *
     * Built as a map rather than by index because `config.window` is a viewport slice: panning
     * and zooming change which bars occupy each slot, and an index join would then paint one
     * candle's volume verdict onto a different candle.
     */
    const volumeBarByTs = useMemo(() => {
      if (!volumePanelEnabled || !volumeOverlay) return null;
      return new Map(volumeOverlay.bars.map((bar) => [bar.timestamp, bar]));
    }, [volumePanelEnabled, volumeOverlay]);
    /** Same timestamp join as `volumeBarByTs`, for the RVOL line and the candle inspector. */
    const volumeRvolByTs = useMemo(() => {
      if (!volumePanelEnabled || !volumeOverlay) return null;
      return new Map(volumeOverlay.rvol.points.map((point) => [point.timestamp, point]));
    }, [volumePanelEnabled, volumeOverlay]);
    /**
     * THE USER'S PANE SPLIT.
     *
     * Read once per symbol from localStorage on mount, then owned by this component so a drag is
     * immediate rather than a round-trip through the store. Persisted on every committed change,
     * which is the whole reason the choice survives a restart.
     *
     * State is deliberately per-SYMBOL rather than global: a user who sizes the 1-minute panes for
     * a liquid ETF has not asked for that layout on a quiet name. `key={symbol}` on the chart in
     * `panels.tsx` re-runs this initializer when the symbol changes.
     */
    const [paneShares, setPaneShares] = useState<PaneShares>(() => resolvePaneShares());

    /**
     * THE STACKED PANES.
     *
     * One call produces three rectangles — price, volume, RVOL — each with its own top, height
     * and width, plus the Y of each structural boundary and the axis position. Every part of the
     * chart that draws below the price plot reads its geometry from here rather than adding its
     * own offsets, which is what stops an indicator from drifting a pixel into its neighbour.
     *
     * `volumePanelEnabled` is false for daily and 10-minute, and that single boolean is what
     * keeps those two panes byte-identical to before: legacy 18px strip, legacy 2px gap, no
     * RVOL pane, no separators.
     *
     * Declared BEFORE the drag handlers because they consult `panes.rvol` to decide whether the
     * lower separator exists at all. It depends only on `heightRef`, `width` and `paneShares`.
     */
    const panes = useMemo(
      () => stackedPanes(heightRef.current, plotWidth(width), volumePanelEnabled, paneShares),
      [height, width, volumePanelEnabled, paneShares]
    );

    const commitPaneShares = useCallback((next: PaneShares) => {
      setPaneShares(next);
      // Written, never awaited, never surfaced: a preference that cannot be persisted must not
      // interrupt a drag, and the pane sizes are still correct for this session either way.
      savePaneShares(next);
    }, []);

    /**
     * Live separator drag.
     *
     * The pointer maths itself lives in `dragPaneSeparator` (pure, unit-tested); this handler only
     * owns the gesture lifecycle, which is the part that cannot be unit-tested: which events to
     * listen to, what to capture, and how to guarantee nothing else reacts while dragging.
     *
     * POINTER CAPTURE is the important detail. Without it the chart's own pan/zoom handlers keep
     * receiving moves, the viewport slides under the cursor, and the pane fights the pan. With it
     * every subsequent move goes to this element until release, wherever the pointer goes — even
     * outside the window.
     *
     * `user-select: none` is applied on the drag itself rather than permanently on the chart, so
     * the only text the user can accidentally select by dragging a separator is text they did not
     * start the drag on.
     */
    const dragStateRef = useRef<{
      target: PaneDragTarget;
      startY: number;
      startShares: PaneShares;
      pointerId: number;
    } | null>(null);
    const [dragging, setDragging] = useState(false);

    const onSeparatorPointerDown = useCallback(
      (event: React.PointerEvent<SVGRectElement>, target: PaneDragTarget) => {
        // A 1m pane with no RVOL strip has nothing to drag between.
        if (!volumePanelEnabled) return;
        if (target === 'VOLUME_RVOL' && !panes.rvol) return;
        // Primary button / single touch only. A right-click drag must not resize panes.
        if (event.button !== 0) return;
        // -----------------------------------------------------------------------
        // Beta 0.1.27 — USER CONTENT WINS OVER THE BOUNDARY FURNITURE.
        //
        // The separator hit bands are rendered LAST in the SVG so they are the topmost
        // target on their 10px strip (a deliberate guarantee so a pane drag is never
        // interrupted). That same guarantee made a key level — or a paper stop — that
        // happens to lie ON the price/volume boundary UNGRABBABLE: this handler claimed
        // the press, captured the pointer and started a pane resize, while the level's
        // own hit band underneath never saw a bubble-phase pointerdown.
        //
        // A level the user placed is CONTENT; the boundary is presentation. If the press
        // is within pick distance of a level or a stop, do NOT claim the gesture — return
        // without capturing or stopping propagation, so the event bubbles to the chart's
        // own pointer handler, whose hit test (paper-stop first, then level) starts the
        // drag the user aimed at. Everywhere else along the boundary the resize still
        // works exactly as before.
        // -----------------------------------------------------------------------
        const rect = ref.current?.getBoundingClientRect();
        const localY = rect ? event.clientY - rect.top : null;
        const sc = scaleRef.current;
        if (localY !== null && sc) {
          const nearStop = findNearPaperStop(paperStopLegs ?? [], localY, sc, plotHAt());
          const nearLevel = nearStop ? null : findNearLevel(keyLevels ?? [], localY, sc, plotHAt(), selectedLevelId);
          if (nearStop || nearLevel) return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragStateRef.current = {
          target,
          startY: event.clientY,
          startShares: paneShares,
          pointerId: event.pointerId,
        };
        setResizingPanes(true);
      },
      [volumePanelEnabled, panes.rvol, paneShares, paperStopLegs, keyLevels, selectedLevelId]
    );

    const onSeparatorPointerMove = useCallback(
      (event: React.PointerEvent<SVGRectElement>) => {
        const drag = dragStateRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        const deltaY = event.clientY - drag.startY;
        if (deltaY === 0) return;
        commitPaneShares(dragPaneSeparator(drag.startShares, heightRef.current, drag.target, deltaY));
      },
      [commitPaneShares]
    );

    const endSeparatorDrag = useCallback(
      (event: React.PointerEvent<SVGRectElement>) => {
        const drag = dragStateRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        dragStateRef.current = null;
        setResizingPanes(false);
      },
      []
    );

    /**
     * Double-click resets the split to the shipped defaults.
     *
     * A drag has no natural inverse — there is no "undo", and a user who has pushed volume down
     * to the hard minimum has no way back except by finding the exact pixel again. Double-click
     * on the boundary is the convention every resizable panel already uses, costs one handler,
     * and is discoverable from the cursor change.
     */
    const onSeparatorDoubleClick = useCallback(
      (event: React.MouseEvent<SVGRectElement>) => {
        if (!volumePanelEnabled) return;
        event.preventDefault();
        event.stopPropagation();
        commitPaneShares({ ...DEFAULT_PANE_SHARES });
      },
      [volumePanelEnabled, commitPaneShares]
    );

    const config = useMemo<Config | null>(
      () => resolveViewport(bars, view),
      [bars, len, view]
    );
    cfgRef.current = config;

    const stats = useMemo(() => {
      if (!config || config.window.length === 0) return null;
      let min = Infinity;
      let max = -Infinity;
      let maxVolume = 0;
      for (const b of config.window) {
        if (!b) continue;
        if (b.low < min) min = b.low;
        if (b.high > max) max = b.high;
        if (b.volume > maxVolume) maxVolume = b.volume;
      }
      // The forming bar's PROJECTED peak has to fit the scale, or the faint extension would be
      // clipped and a bar that finishes heavier would appear to shrink.
      //
      // ONLY BARS IN THE VIEWPORT MAY RAISE THE SCALE. `volumeOverlay.maxVolume` is the maximum
      // across the WHOLE retained series — every loaded day, including sessions scrolled off to
      // the left. Using it here silently violated "auto-scale from the visible range": on a real
      // pane it inflated the scale by the heaviest off-screen auction bar, compressing every
      // visible bar to a fraction of its true share. In the production app it made 2.4M shares
      // render at 11.6px of a 40px strip and a 2,327-share bar render at 0.0px.
      if (volumePanelEnabled && volumeBarByTs) {
        for (const b of config.window) {
          if (!b) continue;
          const projected = volumeBarByTs.get(b.timestamp)?.projectedVolume ?? 0;
          if (projected > maxVolume) maxVolume = projected;
        }
      }
      // VWAP IS DELIBERATELY NOT INCLUDED IN THE AUTO PRICE RANGE (Stage 4 audit).
      //
      // Session VWAP is cumulative from 04:00 ET and often sits well outside the visible
      // tail's high/low; folding it into the range let one distant reading dominate the
      // vertical scale and squash the candles the trader is actually reading. The VWAP LINE
      // is still drawn (and clipped to the price pane when it leaves the candle range); the
      // readout still lives in the indicator menu. The price scale is now candle-only.
      return { min, max, maxVolume };
    }, [config, volumePanelEnabled, volumeBarByTs]);

    /**
     * THE DISPLAY CEILING FOR THIS FRAME.
     *
     * Built from the REAL volumes of the bars actually on screen — never from the retained series,
     * never from a projection, never from a scaled or normalised copy. The percentile helper sorts
     * a copy of the numbers it is given, so nothing here rewrites anything upstream; it produces
     * one number, and that number only ever affects PIXELS.
     *
     * Deliberately NOT `stats.maxVolume`. That value is the strict visible-window maximum and is
     * still what the legacy daily/10-minute strip uses, because those panes must not change. On
     * the production 1-minute window it is the wrong number: 2,433,585 against a median of 2,307,
     * which put the median bar at 0.12px and left 61% of every bar sitting on the 1px floor.
     */
    const volumeScale = useMemo(() => {
      if (!volumePanelEnabled || !volumeBarByTs || !config) return null;
      const values: number[] = [];
      for (const b of config.window) {
        if (!b) continue;
        const overlayBar = volumeBarByTs.get(b.timestamp);
        if (!overlayBar) continue;
        values.push(overlayBar.actualVolume);
      }
      return volumeDisplayScale(values, VOLUME_DISPLAY_PERCENTILE);
    }, [volumePanelEnabled, volumeBarByTs, config]);

    /**
     * How many volume bars this render will actually EMIT, and how tall they are.
     *
     * Answering "is the histogram painting?" from a screenshot is unreliable — a strip can be
     * correctly sized, correctly scaled and still emit nothing, and that looks identical to a
     * strip that is merely dark. So the count and the height range are computed here, from the
     * same values the JSX will use, and reported in the diagnostic below.
     *
     * Declared after `volumeScale` on purpose: it reads the ceiling, and a hook above it would
     * capture the previous frame's scale.
     */
    const volumeRenderPlan = useMemo(() => {
      if (!volumePanelEnabled || !volumeBarByTs || !config || !volumeScale) return null;
      const scaleMax = volumeScale.ceiling;
      let count = 0;
      let atFloor = 0;
      let clipped = 0;
      let min = Number.POSITIVE_INFINITY;
      let max = 0;
      for (const b of config.window) {
        if (!b) continue;
        const overlayBar = volumeBarByTs.get(b.timestamp);
        if (!overlayBar || scaleMax <= 0) continue;
        const h = volumeBarHeightPx(overlayBar.actualVolume, scaleMax, panes.volume.height, VOLUME_MIN_VISIBLE_PX);
        count += 1;
        if (volumeExceedsCeiling(overlayBar.actualVolume, scaleMax)) clipped += 1;
        if (Math.abs(h - VOLUME_MIN_VISIBLE_PX) < 1e-9) atFloor += 1;
        if (h < min) min = h;
        if (h > max) max = h;
      }
      return { count, scaleMax, min: count > 0 ? min : 0, max, atFloor, clipped };
    }, [volumePanelEnabled, volumeBarByTs, config, volumeScale, panes.volume.height]);

    const scale = useMemo<{ lo: number; hi: number } | null>(() => {
      if (!stats || !Number.isFinite(stats.min)) return null;
      const span = stats.max - stats.min;
      const pad = span > 0 ? span * 0.07 : 1;
      return priceRangeFromAuto(stats.min - pad, stats.max + pad, priceScale);
    }, [stats, priceScale]);
    scaleRef.current = scale;

    /**
     * FIT TIME — set the viewport to the recent window for this timeframe.
     *
     * A recent window (see `chartReset.ts`), NOT the whole loaded session: RESET used to
     * frame hundreds of bars at once and shrink recent action. `start: null` pins to the
     * newest bar with the standard right-hand breathing room.
     */
    const fitTime = useCallback(() => {
      setView({ count: maxCandles, start: null });
    }, [maxCandles]);

    /** FIT PRICE — return the price scale to AUTO (no zoom, no vertical pan). */
    const fitPrice = useCallback(() => {
      setPriceScale(AUTO_PRICE_SCALE);
    }, []);

    /** RESET VIEW — the coherent combined reset: recent time window AND auto price scale. */
    const resetView = useCallback(() => {
      fitTime();
      fitPrice();
    }, [fitTime, fitPrice]);

    /**
     * Toolbar consolidation (Beta 0.1.29): ONE primary RESET plus a compact FIT menu.
     *
     * The three old buttons were NOT redundant — RESET was the union of the other two — so
     * nothing was deleted. What changed is only how much space each one costs: RESET stays a
     * single click because it is what a trader reaches for after scrolling or zooming, while
     * FIT TIME and FIT PRICE move into a menu because each is an occasional, deliberate,
     * axis-specific action. Double-click the chart is left exactly as it was.
     */
    const [fitMenuOpen, setFitMenuOpen] = useState(false);
    const fitMenuRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
      if (!fitMenuOpen) return;
      const onOutsidePointerDown = (event: PointerEvent) => {
        const node = fitMenuRef.current;
        if (node && event.target instanceof Node && !node.contains(event.target)) {
          setFitMenuOpen(false);
        }
      };
      // Capture phase, so a pointer-down that the chart itself stops from bubbling can still
      // dismiss the menu instead of leaving it stuck open over the candles.
      document.addEventListener('pointerdown', onOutsidePointerDown, true);
      return () => document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    }, [fitMenuOpen]);

    /** Runs one axis-specific fit and always closes the menu, so it cannot be left open. */
    const runFit = useCallback(
      (which: 'time' | 'price') => {
        if (which === 'time') fitTime();
        else fitPrice();
        setFitMenuOpen(false);
      },
      [fitTime, fitPrice]
    );

    /**
     * Beta 0.1.19 — DAILY DIAGNOSTICS, SPLIT INTO THE THREE THINGS THEY MUST
     * DISTINGUISH.
     *
     * "The Daily candle does not update" has three entirely different causes, and a
     * single log line could never tell them apart:
     *
     *  1. the provider never delivered new data for this timeframe  -> NO `daily-bar`
     *  2. data arrived but the series was never mutated              -> `daily-bar`
     *     lines with a STABLE lastTs/lastClose while the quote panel moves
     *  3. data arrived and the series changed, but the chart never
     *     repainted                                                           -> `daily-bar`
     *     lines with a CHANGING lastClose and a MISSING/unchanged `chart-render`
     *
     * Case 1 vs 2 is decided by the presence of the line at all (and the 1m line for
     * the same session is the control). Case 2 vs 3 is decided by whether `chart-render`
     * tracks each `daily-bar`.
     *
     * Keyed on the BARS ARRAY IDENTITY only: a tick that replaces the array with a new
     * one produces a line even when the window/config is unchanged, which is exactly
     * what the provider tick does and what case 2 hides.
     */
    const lastBarsIdentityRef = useRef<string>('');
    React.useEffect(() => {
      if (!dragDiagnosticsEnabled()) return;
      if (!bars || bars.length === 0) return;
      const first = bars[0];
      const last = bars[bars.length - 1];
      const identity = `${bars.length}|${first ? first.timestamp : ''}|${last ? last.timestamp : ''}|${last ? last.close : ''}`;
      if (identity === lastBarsIdentityRef.current) return;
      lastBarsIdentityRef.current = identity;
      recordDragEvent(
        'daily-bar',
        `${label ?? 'chart'} bars=${bars.length} firstTs=${first ? first.timestamp : 'none'} lastTs=${last ? last.timestamp : 'none'} lastClose=${last ? last.close : 'none'}`
      );
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bars, label]);

    React.useEffect(() => {
      if (config && config.window.length > 0) {
        if (dragDiagnosticsEnabled()) {
          // Did the chart actually PAINT for this window? Without this line a `daily-bar`
          // above proves data reached React but never reached the SVG.
          recordDragEvent(
            'chart-render',
            `${label ?? 'chart'} visible=${config.effCount} start=${config.start} pinned=${config.pinned}`
          );
        }
        rtLog(
          'boundary-9.render',
          `${label ?? 'chart'} sym=${symbol ?? ''} sources=${[...new Set(bars.map((bar) => bar.source ?? 'unknown'))].join(',')} ` +
            `raw=${bars.length} series(${formatExtendedHistorySummary(bars)}) ` +
            `visible=${config.effCount} start=${config.start} pinned=${config.pinned} ` +
            `visibleSeries(${formatExtendedHistorySummary(config.window.filter((bar): bar is CandleBar => bar !== null))})`
        );
      }
    }, [config, bars, label, symbol]);

    const zoomAt = useCallback((px: number, deltaY: number) => {
      const cfg = cfgRef.current;
      const w = widthRef.current;
      const n = lenRef.current;
      if (!cfg || !w || n < 1) return;
      const pw = plotWidth(w);
      if (pw <= 0) return;
      const frac = clamp((px - LEFT_PAD) / pw, 0, 1);
      const abs = cfg.start + frac * cfg.effCount;
      const factor = deltaY > 0 ? 1.15 : 0.87;
      const newCount = clamp(Math.round(cfg.effCount * factor), MIN_COUNT, Math.max(MIN_COUNT, n + rightPaddingFor(n)));
      if (newCount === cfg.effCount) return;
      const maxStart = Math.max(0, n - 1);
      const nextStart = clamp(Math.round(abs - frac * newCount), 0, maxStart);
      const defaultPadding = defaultPaddingFor(n, newCount);
      const defaultStart = defaultPadding > 0
        ? Math.min(maxStart, Math.max(0, n - newCount + defaultPadding))
        : 0;
      const start = cfg.pinned && nextStart >= defaultStart ? null : nextStart;
      setView({ count: newCount, start });
    }, []);

    useLayoutEffect(() => {
      const el = ref.current;
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        // Never zoom while the pointer is interacting with the level inspector.
        if (e.target instanceof HTMLElement && e.target.closest('.kl-inspector, .chart-indicator-menu, .chart-indicator-readouts')) return;
        e.preventDefault();
        // A wheel zoom must NEVER start or continue a pan: end any in-flight pan gesture here,
        // so the zoom is the only thing that changes the view.
        dragRef.current = null;
        const rect = el.getBoundingClientRect();
        zoomAt(e.clientX - rect.left, e.deltaY);
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, [ref, zoomAt]);

    // -----------------------------------------------------------------------
    // Beta 0.1.9 — KEYBOARD TIME NAVIGATION.
    //
    // Ctrl+Plus/Minus zoom the TIME axis; arrows scroll. Both are anchored on the CURRENT
    // window, never on a rebuilt bar array: `view` is a slice, so the candles themselves are
    // untouched and only `count`/`start` change. The handlers are registered with the workspace's
    // active-chart registry, so exactly one document keydown listener routes to whichever chart
    // the user last touched.
    // -----------------------------------------------------------------------
    const navigationZoom = useCallback((direction: 'in' | 'out') => {
      const cfg = cfgRef.current;
      const n = lenRef.current;
      if (!cfg || n < 1) return;
      const maxCount = Math.max(1, n + rightPaddingFor(n));
      const newCount = changeTimeZoom({ count: cfg.effCount }, direction, maxCount);
      if (newCount === cfg.effCount) return;
      // Anchor on the centre of the window so the region under inspection stays put.
      const frac = 0.5;
      const abs = cfg.start + frac * cfg.effCount;
      const maxStart = Math.max(0, n - 1);
      const nextStart = clamp(Math.round(abs - frac * newCount), 0, maxStart);
      const defaultPadding = defaultPaddingFor(n, newCount);
      const defaultStart = defaultPadding > 0
        ? Math.min(maxStart, Math.max(0, n - newCount + defaultPadding))
        : 0;
      const start = cfg.pinned && nextStart >= defaultStart ? null : nextStart;
      setView({ count: newCount, start });
    }, []);

    const navigationScroll = useCallback((steps: number) => {
      const cfg = cfgRef.current;
      const n = lenRef.current;
      if (!cfg || n < 1) return;
      const maxStart = Math.max(0, n - 1);
      setView((prev) => scrollViewBySteps(prev, steps, maxStart));
    }, []);

    const navigationScrollByFraction = useCallback((fraction: number) => {
      const cfg = cfgRef.current;
      if (!cfg) return;
      navigationScroll(Math.round(fraction * scrollStepBars(cfg.effCount)));
    }, [navigationScroll]);

    const navigationScrollFast = useCallback((fraction: number) => {
      const cfg = cfgRef.current;
      if (!cfg) return;
      // The fast step is a whole window, so Shift + arrow moves a page rather than a half-page.
      navigationScroll(Math.round(fraction * cfg.effCount));
    }, [navigationScroll]);

    useEffect(
      () =>
        registerChartTarget({
          id: chartOwner,
          zoom: navigationZoom,
          scroll: navigationScrollByFraction,
          scrollFast: navigationScrollFast,
        }),
      [chartOwner, navigationZoom, navigationScrollByFraction, navigationScrollFast]
    );

    const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled, paneShares).plot;

    const localPoint = (e: { clientX: number; clientY: number }) => {
      const rect = ref.current?.getBoundingClientRect();
      return rect ? { x: e.clientX - rect.left, y: e.clientY - rect.top } : null;
    };

    /**
     * Beta 0.1.15 — CAPTURE-PHASE PRESS LOG (diagnostics only, OFF by default).
     *
     * Records EVERY press that reaches this container BEFORE any child overlay can
     * `stopPropagation` it. The bubble-phase `onPointerDown` below is what bumps
     * `drag.pointerdownCount`; a capture press with NO matching bump means an overlay
     * swallowed the gesture. The prime suspect is `.kl-inspector` (the level editor):
     * it renders at the plot's top-left as soon as a level is selected — which the
     * first drag does — and its own `onPointerDown` stops propagation, so levels (and
     * paper stops) under it can never start a later drag.
     */
    const handlePointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragDiagnosticsEnabled()) return;
      const el = e.target instanceof Element ? e.target : null;
      const insideOverlay = el
        ? el.closest('.kl-inspector')
          ? 'kl-inspector'
          : el.closest('.chart-candle-inspect')
            ? 'candle-inspect'
            : el.closest('.chart-indicator-menu')
              ? 'indicator-menu'
              : el.closest('.chart-indicator-readouts')
                ? 'indicator-readouts'
                : null
        : null;
      const rect = ref.current?.getBoundingClientRect();
      recordDragPress({
        targetTag: el ? el.tagName.toLowerCase() : 'unknown',
        targetClass: el ? el.getAttribute('class') ?? '' : '',
        insideOverlay,
        pointerId: e.pointerId,
        x: rect ? Math.round(e.clientX - rect.left) : -1,
        y: rect ? Math.round(e.clientY - rect.top) : -1,
      });
    };

    /**
     * Does this pointer event belong to one of the chart's floating HTML controls?
     *
     * Both pointer-down and pointer-up need the same answer, for two different reasons:
     *  - DOWN: the chart must not `setPointerCapture` (capture retargets the following
     *    `click` to the chart, so the control's own onClick never fires — Beta 0.1.18).
     *  - UP: the chart's empty-space branch must not deselect the level. The inspector is a
     *    child of `.chart-svg-wrap`, so its release bubbles here; without this guard the
     *    selection is cleared and the inspector unmounts BEFORE its `click` is dispatched,
     *    which made PRICE / STRATEGY / ARM impossible to operate by mouse (D2).
     */
    const isFloatingControlTarget = (target: EventTarget | null) =>
      target instanceof Element &&
      !!target.closest('.kl-inspector, .chart-indicator-menu, .chart-candle-inspect');

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      // A press that belongs to a floating control still marks this chart as the
      // active one (the inspector controls live here), it just must not CLAIM
      // the gesture — see the note below.
      setActiveChart(chartOwner);
      // -----------------------------------------------------------------------
      // BETA 0.1.18 — A PRESS THAT BELONGS TO A FLOATING CONTROL MUST NOT CLAIM
      // THE GESTURE.
      //
      // The level inspector (and the indicator menu) are HTML children of THIS
      // container, so their presses bubble here. Calling `setPointerCapture`
      // below then retargets every later pointer event for that pointer —
      // including the `click` — to this container, so the control's own
      // `onClick` NEVER FIRES. That is the reported "cannot delete a key level"
      // (and the same defect would have killed ARM / DISARM / CLOSE / the price
      // and label inputs): the store's `remove` was never reached at all.
      //
      // `pointerEvents: none` on the inspector background means a press that is
      // NOT on a control still lands on the chart here and drags normally.
      // -----------------------------------------------------------------------
      const onFloatingControl = isFloatingControlTarget(e.target);
      if (onFloatingControl) {
        // Bounded evidence for "the control does nothing": the press belonged to
        // a floating control, so the gesture was deliberately NOT claimed.
        if (dragDiagnosticsEnabled()) {
          recordDragEvent('pointerdown-ignored-overlay', `target=${describeTarget(e.target)}`);
        }
        return;
      }

      setIndicatorMenu(null);
      // Beta 0.1.9: this chart is the navigation target from now on. Called before any capture or
      // state update so routing never depends on a render.
      const cfg = cfgRef.current;
      if (!cfg) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus({ preventScroll: true });
      const pt = localPoint(e);
      // Paper stop hit-test BEFORE key-level: stop lines take priority when both are nearby
      const paperStop = pt
        ? findNearPaperStop(paperStopLegs ?? [], pt.y, scaleRef.current ?? { lo: 0, hi: 1 }, plotHAt())
        : null;
      if (paperStop && onUpdatePaperStop) {
        paperStopDragRef.current = { legId: paperStop.legId, pressY: pt!.y, moved: false };
        // Seed the no-op guard with the CURRENT stop price so a press that never moves
        // writes nothing.
        lastStopPriceRef.current = paperStop.stopPrice;
        setDragging(true);
        return;
      }
      const level = pt ? findNearLevel(keyLevels ?? [], pt.y, scaleRef.current ?? { lo: 0, hi: 1 }, plotHAt(), selectedLevelId) : null;
      if (dragDiagnosticsEnabled()) {
        recordDragEvent('pointerdown', `x=${Math.round(pt?.x ?? -1)} y=${Math.round(pt?.y ?? -1)} hit=${level ? level.id : 'none'}`);
        recordDragEvent('capture-acquired', `pointerId=${e.pointerId} box=${label ?? 'chart'}`);
      }
      if (paperStop && dragDiagnosticsEnabled()) {
        recordDragEvent('drag-start', `paper-stop leg=${paperStop.legId} price=${paperStop.stopPrice}`);
      }
      if (level) {
        // Beta 0.1.10: an explicit drag begins. `originalPrice` is captured here so an Escape can
        // restore it without re-reading the store, and `pointerId` so a stray `pointerup` from a
        // different pointer cannot commit this gesture.
        levelDrag.current = {
          state: 'DRAGGING',
          levelId: level.id,
          originalPrice: level.price,
          originalPointY: pt!.y,
          pointerId: e.pointerId,
          moved: false,
          previewPrice: level.price,
        };
        if (dragDiagnosticsEnabled()) {
          recordDragPointerdown({
            hitLevelId: level.id,
            hitBand: true,
            bandY: pt ? pt.y : null,
            levelPriceY: pt ? priceToY(level.price, scaleRef.current?.lo ?? 0, scaleRef.current?.hi ?? 1, plotHAt()) : null,
            overlayVisible: dragOverlayRef.current ? dragOverlayRef.current.style.visibility === 'visible' : false,
          });
          recordDragStart();
          recordDragEvent('drag-start', `level=${level.id} price=${level.price} pressY=${Math.round(pt ? pt.y : -1)} owner=${label ?? 'chart'}`);
        }
        // Beta 0.1.15 — DO NOT select (and therefore open the floating editor) here.
        //
        // The first drag used to select the level, which rendered `.kl-inspector` at the plot's
        // top-left. That editor stops pointer-down propagation, so every LATER press inside its
        // box was swallowed and the drag silently did nothing — the reported "first drag works,
        // subsequent drags fail". Selection now happens in `onPointerUp`, and only when the
        // gesture was a click (never a drag), so dragging can no longer open the overlay that
        // blocks the next drag.
        setDragging(true);
        return;
      }
      if (e.shiftKey) {
        // SHIFT + LEFT CLICK: create horizontal key level (no drag creation). Exactly one level.
        // Record the press; the actual creation happens on pointer-up only if no drag occurred.
        if (!pt) return;
        const sc = scaleRef.current;
        if (pt && sc) {
          const pw = plotWidth(widthRef.current);
          if (pt.x >= LEFT_PAD && pt.x <= LEFT_PAD + pw) {
            const price = snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()));
            shiftCreateRef.current = pendingShiftClick({
              nowMs: Date.now(),
              lastCreateMs: lastCreateRef.current,
              pressX: pt.x,
              pressY: pt.y,
              price,
            });
          }
        }
        return;
      }
      if (e.ctrlKey) {
        // CTRL + LEFT CLICK: create horizontal key level (no drag creation). Exactly one level.
        // Record the press; the actual creation happens on pointer-up only if no drag occurred.
        if (!pt) return;
        const sc = scaleRef.current;
        if (pt && sc) {
          const pw = plotWidth(widthRef.current);
          if (pt.x >= LEFT_PAD && pt.x <= LEFT_PAD + pw) {
            const price = snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()));
            ctrlCreateRef.current = pendingCtrlClick({
              nowMs: Date.now(),
              lastCreateMs: lastCreateRef.current,
              pressX: pt.x,
              pressY: pt.y,
              price,
            });
          }
        }
        return;
      }
      if (hlineActive) {
        // Tool is on: an empty-area press is a create-click candidate; the pan is suspended
        // and the level is committed on pointer-up if the gesture stayed a click. The SNAPPED
        // PRICE is captured here (the clicked price) rather than re-derived on release, so the
        // level can never be placed at a default or a stale coordinate.
        if (!pt) return;
        const sc = scaleRef.current;
        if (!sc) return;
        const plotRight = LEFT_PAD + plotWidth(widthRef.current);
        createRef.current = pendingHlineClick({
          nowMs: Date.now(),
          lastCreateMs: lastCreateRef.current,
          pressX: pt.x,
          pressY: pt.y,
          price: snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt())),
          // Only a press inside the price plot can create. The axis / header / volume pane
          // must never place a level, and this is the "next valid plot click" contract.
          insidePlot: pt.x >= LEFT_PAD && pt.x <= plotRight,
        });
        return;
      }
      if (pt && pt.x >= LEFT_PAD + plotWidth(widthRef.current)) {
        priceScaleDragRef.current = { pressY: pt.y, startScale: priceScale };
        setDragging(true);
        return;
      }
      // Tool is off: plain pan (M5 behavior). Panning can NEVER create a level.
      setDragging(true);
      dragRef.current = {
        active: true,
        pressX: e.clientX,
        startAtPress: cfg.start,
        pointerId: e.pointerId,
        moved: false,
      };
    };

    // Imperative crosshair update: mutates SVG attributes directly, no React render.
    // Position (x,y) updates every frame; text content updates when candle changes.
    const updateCrosshairImperative = useCallback((x: number, y: number) => {
      const g = crosshairGRef.current;
      if (!g) return;
      const pw = plotWRef.current;
      const ph = plotHRef.current;
      const vLine = g.querySelector('.ch-vline') as SVGLineElement | null;
      const hLine = g.querySelector('.ch-hline') as SVGLineElement | null;
      const timeLabel = g.querySelector('.ch-time-label') as SVGRectElement | null;
      const timeText = g.querySelector('.ch-time-text') as SVGTextElement | null;
      const priceLabel = g.querySelector('.ch-price-label') as SVGRectElement | null;
      const priceText = g.querySelector('.ch-price-text') as SVGTextElement | null;
      if (vLine) { vLine.setAttribute('x1', String(x)); vLine.setAttribute('x2', String(x)); }
      if (hLine) { hLine.setAttribute('y1', String(y)); hLine.setAttribute('y2', String(y)); }
      if (timeLabel) timeLabel.setAttribute('x', String(clamp(x - 34, LEFT_PAD, LEFT_PAD + pw - 34)));
      if (timeText) timeText.setAttribute('x', String(clamp(x, LEFT_PAD + 34, LEFT_PAD + pw - 34)));
      if (priceLabel) priceLabel.setAttribute('y', String(y - 8));
      if (priceText) priceText.setAttribute('y', String(y + 3));
      // Update text content from the current crosshair position
      const ch = crosshairRef.current;
      if (ch && cfgRef.current && scaleRef.current) {
        const cfg = cfgRef.current;
        const sc = scaleRef.current;
        const frac = (ch.x - LEFT_PAD) / pw;
        if (frac >= 0 && frac <= 1) {
          const idx = clamp(Math.round(frac * (cfg.effCount - 1)), 0, cfg.effCount - 1);
          const candle = cfg.window[idx];
          if (candle) {
            const cy = clamp(ch.y, CHART_TOP, CHART_TOP + ph);
            const price = sc.hi - ((cy - CHART_TOP) / ph) * (sc.hi - sc.lo);
            if (timeText) timeText.textContent = formatTime(candle.timestamp, label);
            if (priceText) priceText.textContent = formatPrice(price);
          }
        }
      }
    }, [label]);

    // Schedule crosshair update via rAF — coalesces multiple pointermoves per frame.
    // Also detects candle index changes to update time/price label text content.
    const scheduleCrosshairUpdate = useCallback((x: number, y: number) => {
      pendingCrosshairRef.current = { x, y };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pos = pendingCrosshairRef.current;
        if (!pos) return;
        updateCrosshairImperative(pos.x, pos.y);
        // Detect candle index change for label text updates
        const cfg = cfgRef.current;
        const sc = scaleRef.current;
        const pw = plotWRef.current;
        if (cfg && sc && pw > 0) {
          const frac = (pos.x - LEFT_PAD) / pw;
          if (frac >= 0 && frac <= 1) {
            const idx = clamp(Math.round(frac * (cfg.effCount - 1)), 0, cfg.effCount - 1);
            setCrosshairCandleIdx((prev) => (prev === idx ? prev : idx));
          }
        }
      });
    }, [updateCrosshairImperative]);

    /**
     * Paints the dragged level's preview at an ABSOLUTE plot-Y.
     *
     * Beta 0.1.10: the preview is painted on the level's own hit geometry rather than an SVG
     * `transform`, for two concrete reasons found in native testing:
     *
     *  1. A `transform` on a <g> does not move its children's HIT AREAS, so the cursor left the
     *     line's own pickbox and the gesture broke as soon as the offset exceeded
     *     `LEVEL_PICK_PX`.
     *  2. The level's <line>/<rect>/<text> are all `pointerEvents="none"` — the ONLY thing that
     *     can be hit is the container div, which delivers moves through the POINTER-CAPTURE set.
     *     Painting the preview on the same <g> keeps preview, label readout and hit geometry in
     *     ONE coordinate space, so there is no conversion step where an offset can drift.
     *
     * `y` is an absolute plot-Y in exactly the space `priceToY` produces.
     */
    /**
     * Paints the dragged level's preview at an ABSOLUTE plot-Y.
     *
     * Beta 0.1.10: the level's own `<line>` (stretched to a wide translucent band) and its right
     * hand price label are REUSED as the preview surface, rather than adding a transform:
     *
     *  - The band IS the level's line, so the geometry the user sees is the geometry React also
     *    owns — there is no parallel "ghost" to reconcile and no transform to strip on commit.
     *  - `y` comes straight from `priceToY` in the chart's own coordinate space, so no offset
     *    arithmetic can drift when the price axis rescales mid-drag.
     *  - A <g> `transform` does not move its children's hit areas, which is what made the pickbox
     *    fall behind the cursor in 0.1.9.
     */
    const applyLevelDragPreview = useCallback((id: KeyLevelId, y: number, priceText: string) => {
      // Beta 0.1.13 — use the overlay, NOT the React-owned .kl-hitband/.kl-hitline.
      // The overlay is positioned via transform: translate(0, Y) — React never owns
      // its position, so re-renders (1m provider tick) cannot reset it.
      const overlay = dragOverlayRef.current;
      if (!overlay) return;
      overlay.setAttribute('transform', `translate(0, ${y})`);
      overlay.style.visibility = 'visible';
      const text = overlay.querySelector<SVGTextElement>('.kl-drag-overlay-text');
      if (text && text.textContent !== priceText) text.textContent = priceText;
      // Also update the original elements so that if the overlay fails (e.g. ref not yet set),
      // the old path still works. This is a safety net, not the primary mechanism.
      const g = levelGroupRefs.current.get(id);
      if (g) {
        const pw = plotWRef.current;
        const band = g.querySelector<SVGRectElement>('.kl-hitband');
        if (band) {
          band.setAttribute('x', String(LEFT_PAD));
          band.setAttribute('y', String(y - LEVEL_PICK_PX));
          band.setAttribute('width', String(pw));
        }
        const line = g.querySelector<SVGLineElement>('.kl-hitline');
        if (line) {
          line.setAttribute('x1', String(LEFT_PAD));
          line.setAttribute('y1', String(y));
          line.setAttribute('x2', String(LEFT_PAD + pw));
          line.setAttribute('y2', String(y));
        }
        const casing = g.querySelector<SVGLineElement>('.kl-hitline-casing');
        if (casing) {
          casing.setAttribute('x1', String(LEFT_PAD));
          casing.setAttribute('y1', String(y));
          casing.setAttribute('x2', String(LEFT_PAD + pw));
          casing.setAttribute('y2', String(y));
        }
        const box = g.querySelector<SVGRectElement>('.kl-hitbox');
        if (box) box.setAttribute('y', String(y - 6));
        const label = levelLabelRefs.current.get(id);
        if (label && label.textContent !== priceText) label.textContent = priceText;
      }
    }, []);

    /**
     * Restores a level's previewed geometry to its STOREED price.
     *
     * Used by Escape (and by a cancelled/pointercancel gesture) so the visual position and the
     * persisted value can never disagree. The price is passed in rather than read from the store
     * because a drag that was cancelled has not written the store yet.
     */
    const restoreLevelGeometry = useCallback((id: KeyLevelId, price: number) => {
      // Beta 0.1.13 — hide the overlay; React will re-render the original at the store price.
      if (dragOverlayRef.current) dragOverlayRef.current.style.visibility = 'hidden';
      const g = levelGroupRefs.current.get(id);
      if (!g) return;
      const sc = scaleRef.current;
      if (!sc) return;
      const pw = plotWRef.current;
      const y = priceToY(price, sc.lo, sc.hi, plotHAt());
      const band = g.querySelector<SVGRectElement>('.kl-hitband');
      if (band) {
        band.setAttribute('x', String(LEFT_PAD));
        band.setAttribute('y', String(y - LEVEL_PICK_PX));
        band.setAttribute('width', String(pw));
      }
      const line = g.querySelector<SVGLineElement>('.kl-hitline');
      if (line) {
        line.setAttribute('x1', String(LEFT_PAD));
        line.setAttribute('y1', String(y));
        line.setAttribute('x2', String(LEFT_PAD + pw));
        line.setAttribute('y2', String(y));
      }
      const casing = g.querySelector<SVGLineElement>('.kl-hitline-casing');
      if (casing) {
        casing.setAttribute('x1', String(LEFT_PAD));
        casing.setAttribute('y1', String(y));
        casing.setAttribute('x2', String(LEFT_PAD + pw));
        casing.setAttribute('y2', String(y));
      }
      const box = g.querySelector<SVGRectElement>('.kl-hitbox');
      if (box) box.setAttribute('y', String(y - 6));
      const label = levelLabelRefs.current.get(id);
      if (label) label.textContent = formatPrice(price);
    }, []);

    /** Clears any pending commit and the drag's transient fields. */
    const resetLevelDrag = useCallback(() => {
      levelDrag.current = {
        state: 'IDLE',
        levelId: null,
        originalPrice: null,
        originalPointY: 0,
        pointerId: -1,
        moved: false,
        previewPrice: null,
      };
      if (dragCommitRafRef.current !== null) {
        cancelAnimationFrame(dragCommitRafRef.current);
        dragCommitRafRef.current = null;
      }
    }, []);

    /**
     * Coalesce a PAPER-STOP drag into ONE store commit per frame.
     *
     * Key levels no longer use this path: they preview imperatively and commit once on
     * pointer-up (see `applyLevelDragPreview`). Paper stops keep the coalesced-per-frame commit
     * because their delta is a stop price the engine validates continuously.
     */
    const scheduleDragCommit = useCallback(() => {
      if (dragCommitRafRef.current !== null) return;
      dragCommitRafRef.current = requestAnimationFrame(() => {
        dragCommitRafRef.current = null;
        const stop = pendingStopCommitRef.current;
        if (stop && stop.stopPrice !== lastStopPriceRef.current) {
          lastStopPriceRef.current = stop.stopPrice;
          onUpdatePaperStopRef.current?.([{ legId: stop.legId, stopPrice: stop.stopPrice }]);
        }
      });
    }, []);

    // Cancel any queued drag commit on unmount so a torn-down chart never writes the store.
    React.useEffect(
      () => () => {
        if (dragCommitRafRef.current !== null) {
          cancelAnimationFrame(dragCommitRafRef.current);
          dragCommitRafRef.current = null;
        }
      },
      []
    );

    /**
     * Beta 0.1.11 — RE-APPLY A LIVE PREVIEW AFTER EVERY REACT COMMIT.
     *
     * THE 1-MINUTE-SPECIFIC ROOT CAUSE. The preview is painted imperatively on
     * `.kl-hitband`/`.kl-hitline` and on the price-label `<text>` — attributes React OWNS. On the
     * Daily/10m panes nothing re-renders during a drag, so the preview survives between moves.
     * On the 1m pane the chart re-renders on every provider tick (new `oneMinuteBars` identity,
     * the one-second `nowMs`, and the volume/indicator panes it alone renders), and React
     * reconciles the same level `<g>` subtree and restores `y1/y2/y` from `level.price` — the
     * UNMODIFIED store value. The preview snapped back to the original price while the pointer
     * moved, which is exactly the reported "does not follow the mouse".
     *
     * `useLayoutEffect` runs after every commit, before the browser paints, and repaints the
     * preview at the pointer's own plot-Y. The user therefore never sees the frame where React
     * restored the stale price, and the line follows the cursor on 1m exactly as it does on the
     * other two panes.
     */
    // Beta 0.1.13 — useLayoutEffect no longer re-applies the preview to React-owned
    // .kl-hitband/.kl-hitline (WebView2-safe overlay handles this). It only ensures
    // the overlay is hidden when no drag is active.
    useLayoutEffect(() => {
      const drag = levelDrag.current;
      if (drag.state !== 'DRAGGING' || drag.levelId === null) {
        if (dragOverlayRef.current) dragOverlayRef.current.style.visibility = 'hidden';
      }
    });

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const rect = ref.current?.getBoundingClientRect();
      const pt = localPoint(e);
      if (rect) {
        const visual = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        crosshairRef.current = visual;
        scheduleCrosshairUpdate(visual.x, visual.y);
      }

      // -------------------------------------------------------------------
      // Beta 0.1.10 — A KEY-LEVEL DRAG OWNS THE GESTURE.
      //
      // Pointer capture sends every move to this container, including the moves that the pan and
      // price-scale branches below would otherwise act on. In 0.1.9 they still ran, so a drag
      // slid the viewport under a stationary cursor: the price axis was then recomputed from a new
      // scale, and the preview offset — which was RELATIVE to the level's original y — pointed at
      // the wrong price. A level drag returns here before either branch can move the chart.
      // -------------------------------------------------------------------
      const lvl = levelDrag.current;
      if (lvl.state === 'DRAGGING' && lvl.levelId !== null) {
        // Any real vertical movement flips the press into a drag (a stationary press stays a
        // click that selects the level).
        if (pt && Math.abs(pt.y - lvl.originalPointY) > 2) {
          if (!lvl.moved && dragDiagnosticsEnabled()) {
            // First real move of the gesture: the press became a DRAG. Recording only
            // this transition keeps the log bounded through a full second of 1m ticks
            // while still proving the preview followed the pointer at all.
            recordDragEvent('pointermove', `level=${lvl.levelId} firstMoveY=${Math.round(pt.y)} fromY=${Math.round(lvl.originalPointY)}`);
            recordDragEvent('drag-preview', `level=${lvl.levelId} preview=${lvl.previewPrice} atY=${Math.round(pt.y)}`);
          }
          lvl.moved = true;
        }
        if (pt) {
          const sc = scaleRef.current;
          if (sc) {
            const price = snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()));
            if (Number.isFinite(price) && price > 0) {
              // The preview price is a REF: it drives only the label text and is never the
              // commit source. The visual position is the pointer's own plot-Y, so there is no
              // offset to drift.
              lvl.previewPrice = price;
              applyLevelDragPreview(lvl.levelId, pt.y, formatPrice(price));
            }
          }
        }
        return;
      }

      const scaleDrag = priceScaleDragRef.current;
      if (scaleDrag) {
        if (pt) setPriceScale(panPriceScale(scaleDrag.startScale, pt.y - scaleDrag.pressY, plotHAt()));
      }
      const drag = dragRef.current;
      const cfg = cfgRef.current;
      if (drag && drag.active && cfg && drag.pointerId === e.pointerId && (e.buttons & 1)) {
        if (Math.abs(e.clientX - drag.pressX) > CLICK_MAX_PX) {
          drag.moved = true;
        }
        if (drag.moved) {
          const step = plotWidth(widthRef.current) / cfg.effCount;
          const delta = Math.round((e.clientX - drag.pressX) / step);
          const nextStart = clamp(drag.startAtPress - delta, 0, cfg.maxStart);
          setView((prev) => ({ count: prev.count, start: nextStart }));
        }
      }
      const ps = paperStopDragRef.current;
      if (ps && pt) {
        if (Math.abs(pt.y - ps.pressY) > 2) {
          ps.moved = true;
        }
        if (ps.moved) {
          const sc = scaleRef.current;
          if (sc) {
            const price = snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()));
            if (Number.isFinite(price) && price > 0 && onUpdatePaperStop) {
              pendingStopCommitRef.current = { legId: ps.legId, stopPrice: price };
              scheduleDragCommit();
            }
          }
        }
      }
      const c = createRef.current;
      if (c && pt) {
        // Motion cancels the pending create (click intended to drag, not draw).
        if (Math.abs(pt.x - c.pressX) > CLICK_MAX_PX || Math.abs(pt.y - c.pressY) > CLICK_MAX_PX) {
          createRef.current = null;
        }
      }
      // Shift+Click: cancel if pointer moved beyond click threshold
      const s = shiftCreateRef.current;
      if (s && pt && gestureBecameDrag(s, pt.x, pt.y)) {
        shiftCreateRef.current = null;
      }
      // Ctrl+Click: cancel if pointer moved beyond click threshold
      const ct = ctrlCreateRef.current;
      if (ct && pt && gestureBecameDrag(ct, pt.x, pt.y)) {
        ctrlCreateRef.current = null;
      }
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      // -------------------------------------------------------------------
      // D2 FIX — A RELEASE THAT BELONGS TO A FLOATING CONTROL IS THE CONTROL'S CLICK.
      //
      // `.kl-inspector` is a child of this container, so a real mouse release on PRICE /
      // STRATEGY / ARM / DISARM / DELETE bubbles here. The empty-space branch below then
      // cleared the selection, which unmounted the inspector BEFORE the browser dispatched
      // `click` — so the control's handler never ran and the store was never touched.
      // Returning here leaves the selection alone; the control's own onClick (and the
      // input's native focus) then proceed normally.
      //
      // This cannot swallow a level drag or pan: those gestures take pointer capture on
      // pointer-down, so their release is retargeted to this container and never matches
      // a floating control.
      // -------------------------------------------------------------------
      if (isFloatingControlTarget(e.target)) {
        if (dragDiagnosticsEnabled()) {
          recordDragEvent('pointerup-ignored-overlay', `target=${describeTarget(e.target)}`);
        }
        return;
      }
      if (dragDiagnosticsEnabled()) {
        const lvl = levelDrag.current;
        const pt = localPoint(e);
        recordDragEvent(
          'pointerup',
          `state=${lvl.state} level=${lvl.levelId ?? 'none'} moved=${lvl.moved} pointerId=${e.pointerId} y=${pt ? Math.round(pt.y) : -1}`
        );
      }
      // -------------------------------------------------------------------
      // Beta 0.1.10 — COMMIT / CANCEL gate.
      //
      // A cancelled drag (Escape) must never commit, even though the browser may still deliver a
      // stray `pointerup`. The state machine is the gate: only a live DRAGGING gesture can move to
      // COMMITTING, and everything else is absorbed here.
      //
      // The final price is computed from THE POINTER-UP EVENT'S OWN COORDINATES, not from a ref
      // written by the last pointermove. A fast flick or a release outside the chart can arrive
      // without a trailing move, which is exactly how 0.1.9 committed a stale price.
      // -------------------------------------------------------------------
      const lvl = levelDrag.current;
      if (lvl.state === 'DRAGGING' && lvl.levelId !== null) {
        const levelId = lvl.levelId;
        const originalPrice = lvl.originalPrice ?? 0;
        const moved = lvl.moved;
        const pointerId = lvl.pointerId;

        let finalPrice = lvl.previewPrice;
        const pt = localPoint(e);
        if (pt) {
          const sc = scaleRef.current;
          if (sc) {
            const snapped = snapPrice(yToPrice(pt.y, sc.lo, sc.hi, plotHAt()));
            if (Number.isFinite(snapped) && snapped > 0) finalPrice = snapped;
          }
        }

        // Park the preview exactly where the pointer-up left it BEFORE the store write, so the
        // React render that follows reconciles the same geometry rather than jumping.
        if (pt && finalPrice !== null && moved) {
          applyLevelDragPreview(levelId, pt.y, formatPrice(finalPrice));
        }

        lvl.state = moved ? 'COMMITTING' : 'CANCELLED';
        resetLevelDrag();

        if (moved && finalPrice !== null && Number.isFinite(finalPrice) && finalPrice > 0 &&
            finalPrice !== originalPrice && e.pointerId === pointerId) {
        if (dragDiagnosticsEnabled()) {
          recordDragCommit(finalPrice);
          recordDragEvent('drag-commit', `level=${levelId} ${originalPrice} -> ${finalPrice} moved=${moved}`);
        }
        onUpdateLevelPrice?.(levelId, finalPrice);
      } else if (!moved) {
        // A press that never became a drag is a SELECT; make sure the line is where the store
        // says it is rather than where a stray preview left it, then open the editor.
        restoreLevelGeometry(levelId, originalPrice);
        selectLevel(levelId);
        if (dragDiagnosticsEnabled()) {
          recordDragEvent('select', `level=${levelId} owner=${label ?? 'chart'}`);
        }
      } else {
        if (dragDiagnosticsEnabled()) {
          recordDragEvent('pointerup-absorbed', `level=${levelId} (no price change / mismatched pointer)`);
        }
      }
        setDragging(false);
        return;
      }
      // A cancelled or committing gesture arriving as a second pointerup: absorb it.
      if (lvl.state !== 'IDLE') {
        resetLevelDrag();
        setDragging(false);
        return;
      }
      if (priceScaleDragRef.current) {
        priceScaleDragRef.current = null;
        setDragging(false);
        return;
      }
      const ps = paperStopDragRef.current;
      if (ps) {
        paperStopDragRef.current = null;
        setDragging(false);
        return;
      }
      // Shift+Click: create level on pointer-up if no drag occurred
      const s = shiftCreateRef.current;
      if (s) {
        shiftCreateRef.current = null;
        const decision = resolveShiftClick({ pending: s, shiftKeyOnUp: e.shiftKey });
        if (decision.create) {
          lastCreateRef.current = Date.now();
          const createdLevelId = onCreateLevel?.(decision.price);
          if (createdLevelId) {
            selectLevel(createdLevelId);
          }
        }
        return;
      }
      // Ctrl+Click: create level on pointer-up if no drag occurred
      const ct = ctrlCreateRef.current;
      if (ct) {
        ctrlCreateRef.current = null;
        const decision = resolveCtrlClick({ pending: ct, ctrlKeyOnUp: e.ctrlKey });
        if (decision.create) {
          lastCreateRef.current = Date.now();
          const createdLevelId = onCreateLevel?.(decision.price);
          if (createdLevelId) {
            selectLevel(createdLevelId);
          }
        }
        return;
      }
      // H-LINE tool: commit the candidate recorded on pointer-down. Exactly one level per
      // click, at the snapped price the user clicked. The tool is left engaged ONLY when
      // creation returned a real identity — a failed create must not silently disarm the
      // tool the user just switched on. `completeHlineCreation` owns select+deactivate.
      const hc = createRef.current;
      if (hc) {
        createRef.current = null;
        const decision = resolveHlineClick({ pending: hc, hlineActiveOnUp: !!hlineActive });
        if (decision.create) {
          lastCreateRef.current = Date.now();
          const createdLevelId = onCreateLevel?.(decision.price);
          completeHlineCreation(createdLevelId, selectLevel, () => setHlineActive?.(false));
        }
        return;
      }
      // If no shift/ctrl click and no drag, an ordinary CLICK on empty chart space
      // deselects the current level. A PAN — the pointer moved past the click
      // threshold — must NOT clear the selection, so the pan's own press position is
      // compared here. `levelDrag.current.levelId` is ALWAYS null at this point: a
      // press that hit a level was already handled above (select or commit) and
      // returned, so gating on it here made this block unreachable.
      const clickPt = localPoint(e);
      const panPress = dragRef.current;
      const panned = panPress?.moved ?? false;
      if (clickPt && !lvl.moved && !panned) {
        // Check if the click was on a level (keep selection) or on empty space (deselect).
        const nearLevel = findNearLevel(keyLevels ?? [], clickPt.y, scaleRef.current ?? { lo: 0, hi: 1 }, plotHAt());
        if (!nearLevel) {
          // Click was on empty space - deselect the current level.
          selectLevel(null);
        }
      }
      setDragging(false);
      // End the pan gesture for THIS pointer: a pan must never survive the release, or the
      // chart would keep following the mouse during hover (the reported uncontrolled movement).
      if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
        dragRef.current = null;
      } else if (dragRef.current && !dragRef.current.moved) {
        dragRef.current = null;
      }
    };

    const onPointerLeave = () => {
      crosshairRef.current = null;
      pendingCrosshairRef.current = null;
      if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
      // Do NOT clear a captured pan on pointerleave; capture can keep it active.
      // Hide crosshair SVG elements
      const g = crosshairGRef.current;
      if (g) {
        const vLine = g.querySelector('.ch-vline') as SVGLineElement | null;
        const hLine = g.querySelector('.ch-hline') as SVGLineElement | null;
        const timeLabel = g.querySelector('.ch-time-label') as SVGRectElement | null;
        const timeText = g.querySelector('.ch-time-text') as SVGTextElement | null;
        const priceLabel = g.querySelector('.ch-price-label') as SVGRectElement | null;
        const priceText = g.querySelector('.ch-price-text') as SVGTextElement | null;
        if (vLine) { vLine.setAttribute('x1', '-1'); vLine.setAttribute('x2', '-1'); }
        if (hLine) { hLine.setAttribute('y1', '-1'); hLine.setAttribute('y2', '-1'); }
        if (timeLabel) timeLabel.setAttribute('x', '-100');
        if (timeText) { timeText.setAttribute('x', '-100'); timeText.textContent = ''; }
        if (priceLabel) priceLabel.setAttribute('y', '-100');
        if (priceText) { priceText.setAttribute('y', '-100'); priceText.textContent = ''; }
      }
    };

    /**
     * Beta 0.1.10 — A CANCELLED OR LOST GESTURE MUST NOT COMMIT.
     *
     * `pointercancel` (the browser reclaiming the pointer) and `lostpointercapture` both end a
     * gesture without a pointerup. Neither is a commit: both restore the level to its stored price
     * and reset to IDLE, so nothing later can write a value the user never asked for.
     */
    const cancelLevelDrag = useCallback(
      (reason: 'escape' | 'pointercancel' | 'lostcapture') => {
        const lvl = levelDrag.current;
        if (lvl.state === 'IDLE') return;
        const levelId = lvl.levelId;
        const originalPrice = lvl.originalPrice ?? 0;
        resetLevelDrag();
        setDragging(false);
        // Diagnostics: a started drag that ended without a commit (Escape/pointercancel/lostcapture)
        // must be visible in the Copy Report, otherwise "start" and "start-then-cancel" look alike.
        if (dragDiagnosticsEnabled()) {
          recordDragCancel();
          recordDragEvent('drag-cancel', `reason=${reason} level=${levelId ?? 'none'} restored=${originalPrice > 0 ? 'yes' : 'no'}`);
        }
        if (reason !== 'escape' || !dragDiagnosticsEnabled()) {
          // capture loss is the interesting part: the browser reclaimed the pointer
        }
        if (reason === 'lostcapture' && dragDiagnosticsEnabled()) {
          recordDragEvent('capture-lost', `level=${levelId ?? 'none'} box=${label ?? 'chart'}`);
        }
        if (levelId !== null && originalPrice > 0) {
          restoreLevelGeometry(levelId, originalPrice);
        }
        if (reason !== 'escape') return;
        // Keep the level selected after an Escape so the user can retry or type an exact price.
        if (levelId !== null) selectLevel(levelId);
      },
      [resetLevelDrag, restoreLevelGeometry, selectLevel]
    );

    const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
      // `cancelLevelDrag` records the `drag-cancel` + `capture-lost` events; doing it
      // here as well would double-log every cancellation.
      if (levelDrag.current.state === 'DRAGGING' && levelDrag.current.pointerId === e.pointerId) {
        cancelLevelDrag('pointercancel');
      }
      if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
        dragRef.current = null;
        setDragging(false);
      }
    };

    const onLostPointerCapture = (e: React.PointerEvent<HTMLDivElement>) => {
      // Only end the gesture if it is THIS pointer that lost capture; a different pointer losing
      // capture must not cancel the drag in flight.
      if (levelDrag.current.state === 'DRAGGING' && levelDrag.current.pointerId === e.pointerId) {
        cancelLevelDrag('lostcapture');
      }
      if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
        dragRef.current = null;
      }
    };

    const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rect = ref.current?.getBoundingClientRect();
      if (!rect) return;
      setIndicatorMenu({
        x: clamp(e.clientX - rect.left, 4, Math.max(4, widthRef.current - 170)),
        y: clamp(e.clientY - rect.top, 4, Math.max(4, heightRef.current - 92)),
      });
    };

    React.useEffect(() => {
      if (!indicatorMenu) return;
      const onPointerDownOutside = (e: PointerEvent) => {
        if (e.target instanceof Element && !e.target.closest('.chart-indicator-menu')) {
          setIndicatorMenu(null);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setIndicatorMenu(null);
          // Cancel any active paper stop drag without committing
          if (paperStopDragRef.current) {
            paperStopDragRef.current = null;
            setDragging(false);
          }
        }
      };
      document.addEventListener('pointerdown', onPointerDownOutside);
      document.addEventListener('keydown', onKeyDown);
      return () => {
        document.removeEventListener('pointerdown', onPointerDownOutside);
        document.removeEventListener('keydown', onKeyDown);
      };
    }, [indicatorMenu]);

    /**
     * Beta 0.1.10 — ESCAPE CANCELS AN IN-FLIGHT DRAG AND RESTORES THE ORIGINAL PRICE.
     *
     * Registered for the chart's whole lifetime (a ref is not reactive, so guarding the effect on
     * the ref would never re-run). The cancel sets the state to CANCELLED and repaints the level at
     * its ORIGINAL price, so the line visibly returns exactly where it started — that restore is
     * what 0.1.9 got wrong. The store is never written, so there is nothing to undo.
     *
     * Because the gesture is left in CANCELLED, a browser may still deliver the `pointerup` it owes
     * the capture; `onPointerUp` absorbs it into the cancel branch rather than committing.
     *
     * `preventDefault` also makes the fullscreen handler treat Escape as consumed, so a drag in
     * flight owns the key rather than exiting fullscreen mid-drag.
     */
    React.useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return;
        if (e.target instanceof HTMLElement) {
          const tag = e.target.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
        }
        const dragActive = levelDrag.current.state === 'DRAGGING';
        const stopDrag = paperStopDragRef.current;
        if (!dragActive && !stopDrag) return;
        e.preventDefault();
        e.stopPropagation();
        // Keep the level selected after a cancel so the user can retry or type an exact price.
        const levelId = levelDrag.current.levelId;
        cancelLevelDrag('escape');
        if (levelId !== null) selectLevel(levelId);
        if (stopDrag) {
          paperStopDragRef.current = null;
          setDragging(false);
        }
      };
      document.addEventListener('keydown', onKeyDown, true);
      return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [cancelLevelDrag, selectLevel]);

    /**
     * Beta 0.1.11 — DOUBLE-CLICK ONLY RESETS FROM THE PRICE AXIS.
     *
     * A broad container-level double-click handler reset BOTH the time window and the price scale
     * for a double-click anywhere in the chart — including on a candle, a key-level line, the
     * volume panes and the time axis. The user wants one precise interaction:
     *
     *   double-click the right-hand PRICE AXIS  -> reset the vertical price scale only
     *   double-click anywhere else             -> nothing
     *
     * The axis is the strip to the RIGHT of the plot, exactly the region the price-scale drag
     * (`priceScaleDragRef`, in `onPointerDown`) already owns. That is the same hit region this
     * handler tests, so the two interactions stay consistent and the level-drag path is never
     * reachable from inside it.
     */
    const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (hlineActive) return;
      const pt = localPoint(e);
      if (!pt) return;
      // ONLY the price-axis strip resets the vertical price scale. Everything else — a candle,
      // a key-level line, the volume/RVOL panes and the time axis — is deliberately inert.
      if (pt.x < LEFT_PAD + plotWidth(widthRef.current)) return;
      fitPrice();
    };

    const onChartKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return; // Don't capture Ctrl/Alt/Meta
      if (e.target instanceof HTMLElement) {
        const tag = e.target.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
      }
      // Don't capture if modal/dialog/inspector active
      if (hlineActive || selectedLevelId || indicatorMenu) return;
      const key = e.key;
      const zoomIn = key === '+' || (key === '=' && e.shiftKey) || e.code === 'NumpadAdd';
      const zoomOut = key === '-' || e.code === 'NumpadSubtract';
      const resetPrice = key === '0' || e.code === 'Numpad0';
      if (!zoomIn && !zoomOut && !resetPrice) return;
      e.preventDefault();
      e.stopPropagation();
      if (resetPrice) setPriceScale(AUTO_PRICE_SCALE);
      else setPriceScale((current) => changePriceScaleZoom(current, zoomIn ? 'in' : 'out'));
    };

    const plotW = panes.price.width;
    const plotH = panes.price.height;
    plotWRef.current = plotW;
    plotHRef.current = plotH;
    const axisY = panes.axisY;
    /** The volume pane rectangle. Bars grow upward from ITS bottom edge. */
    const volumePane = panes.volume;
    const volTop = volumePane.y;
    const volumeStripH = volumePane.height;
    /** The RVOL pane rectangle, or null on daily / 10-minute where RVOL does not exist. */
    const rvolPane = panes.rvol;
    const rvolTop = rvolPane ? rvolPane.y : 0;
    /**
     * The Y every volume bar grows UP from: the BOTTOM edge of the volume pane.
     *
     * Naming it once means the origin cannot drift: a bar's top is always
     * `volumeBaseline - height`, so height 0 sits exactly on the pane floor and the tallest
     * possible bar reaches exactly the pane ceiling.
     */
    const volumeBaseline = volumePane.y + volumePane.height;

    const points = useMemo<Plot[]>(() => {
      if (!config || !scale || width <= 0 || height <= 0 || config.window.length === 0) {
        return [];
      }
      const { effCount, window } = config;
      const { lo: low, hi: high } = scale;
      const step = plotW / effCount;
      const candleW = Math.max(1.5, Math.min(9, step * 0.7));
      const y = (p: number) => CHART_TOP + ((high - p) / (high - low)) * plotH;
      const maxVol = stats?.maxVolume ?? 0;
      return window.flatMap((bar, idx) => bar ? [{
        index: idx,
        x: LEFT_PAD + step * (idx + 0.5),
        candleW,
        openY: y(bar.open),
        closeY: y(bar.close),
        highY: y(bar.high),
        lowY: y(bar.low),
        up: bar.close >= bar.open,
        volume: volumeBarHeightPx(bar.volume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX),
      }] : []);
    }, [config, scale, width, height, plotW, plotH, stats, volumeStripH]);

    const indicatorVwapSegments = useMemo(() => {
      if (!indicatorOverlay?.showVwap || !indicatorOverlay.vwapPoints?.length || !config || !scale) return [];
      const byTs = new Map(indicatorOverlay.vwapPoints.map((point) => [point.barTs, point.value]));
      const step = plotW / Math.max(1, config.effCount);
      const segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      let previous: { x: number; y: number } | null = null;
      let previousDayKey: string | null = null;
      config.window.forEach((bar, index) => {
        if (!bar) {
          previous = null;
          previousDayKey = null;
          return;
        }
        const dayKey = etDayKey(bar.timestamp, ET_TIME_ZONE);
        if (previousDayKey !== null && previousDayKey !== dayKey) previous = null;
        previousDayKey = dayKey;
        const value = byTs.get(bar.timestamp);
        if (value === undefined) {
          previous = null;
          return;
        }
        const current = {
          x: LEFT_PAD + step * (index + 0.5),
          y: CHART_TOP + ((scale.hi - value) / (scale.hi - scale.lo)) * plotH,
        };
        if (previous) segments.push({ x1: previous.x, y1: previous.y, x2: current.x, y2: current.y });
        previous = current;
      });
      return segments;
    }, [indicatorOverlay, config, scale, plotW, plotH]);

    /**
     * RVOL as a LINE in its OWN pane, not a histogram and not a filled area.
     *
     * Built from the same segment pattern as VWAP on purpose, because that pattern solves two
     * problems this feature specifically has: the polyline BREAKS on an ET-day change and on
     * any missing point, so the line never bridges the seam between two sessions or jumps
     * across a gap in the data. That is what keeps the historical→live transition from
     * producing a single straight diagonal line between two unrelated readings.
     *
     * THE Y SYSTEM BELONGS TO THE PANE. The mapping runs from the RVOL pane's own top and
     * height, with a 1px inset, so the line uses the full useful vertical range of the pane it
     * lives in and cannot be drawn a pixel outside it. The domain is fitted to the VISIBLE
     * window via `rvolPaneDomain`; no RVOL value itself is touched here.
     */
    const rvolGeometry = useMemo(() => {
      if (!volumePanelEnabled || !volumeOverlay || !config || !rvolPane) {
        return { segments: [], referenceY: 0, domain: { lo: 0, hi: 1 } as { lo: number; hi: number } };
      }
      const byTs = new Map(volumeOverlay.rvol.points.map((point) => [point.timestamp, point]));
      const step = plotW / Math.max(1, config.effCount);
      const reference = volumeOverlay.rvol.referenceValue;

      // Only the points the user can SEE set the range. Fitting the whole retained overlay made
      // the pane useless the moment you panned away from the extreme, because one quiet stretch
      // still had to accommodate the whole series' high.
      const visibleValues: number[] = [];
      for (const bar of config.window) {
        if (!bar) continue;
        const point = byTs.get(bar.timestamp);
        if (!point) continue;
        if (Number.isFinite(point.smoothedRvol)) visibleValues.push(point.smoothedRvol);
        if (typeof point.projectedRvol === 'number' && Number.isFinite(point.projectedRvol)) {
          visibleValues.push(point.projectedRvol);
        }
      }
      const { lo, hi } = rvolPaneDomain(reference, visibleValues, rvolPane.height);

      /** 1px inset so the stroke's own width never lands on a pane edge. */
      const inset = 1;
      const usable = Math.max(1, rvolPane.height - inset * 2);
      const y = (value: number) => rvolPane.y + inset + ((hi - value) / (hi - lo)) * usable;

      const segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      let previous: { x: number; y: number } | null = null;
      let previousDayKey: string | null = null;
      config.window.forEach((bar, index) => {
        if (!bar) {
          previous = null;
          previousDayKey = null;
          return;
        }
        const dayKey = etDayKey(bar.timestamp, ET_TIME_ZONE);
        if (previousDayKey !== null && previousDayKey !== dayKey) previous = null;
        previousDayKey = dayKey;
        const point = byTs.get(bar.timestamp);
        if (!point || !Number.isFinite(point.smoothedRvol)) {
          previous = null;
          return;
        }
        const current = { x: LEFT_PAD + step * (index + 0.5), y: y(point.smoothedRvol) };
        if (previous) segments.push({ x1: previous.x, y1: previous.y, x2: current.x, y2: current.y });
        previous = current;
      });

      return { segments, referenceY: y(reference), domain: { lo, hi }, paneTop: rvolPane.y, paneBottom: rvolPane.y + rvolPane.height };
    }, [volumePanelEnabled, volumeOverlay, config, plotW, rvolPane]);

    /**
     * PARTICIPATION TREND as a LINE in the momentum pane (the same pane RVOL uses).
     *
     * Beta 0.1.8: this REPLACES the old VMOM. It plots `smoothedRatio - 1` — the time-of-day
     * adjusted change in participation — symmetric around 0, where 0 is FLAT, positive is
     * INCREASING and negative is DECREASING. A 0 reference line is drawn.
     *
     * The confirmed line is built from COMPLETED bars only; the forming bar's projected reading
     * is a distinct dashed provisional segment, so a partial bar never commits a transition. The
     * polyline BREAKS on an ET-day change and on any missing reading, like VWAP/RVOL.
     */
    const vmomGeometry = useMemo(() => {
      const empty = {
        segments: [] as Array<{ x1: number; y1: number; x2: number; y2: number }>,
        provisional: null as { x1: number; y1: number; x2: number; y2: number } | null,
        referenceY: 0,
        domain: { lo: -0.5, hi: 0.5 } as { lo: number; hi: number },
        latest: null as number | null,
        state: 'INSUFFICIENT' as string,
        normalized: false,
      };
      if (!volumePanelEnabled || !volumeOverlay || !config || !rvolPane) return empty;
      const trend = volumeOverlay.participation;
      // Plot smoothedRatio - 1; INSUFFICIENT points carry no value.
      const byTs = new Map<number, number>();
      for (const p of trend.points) {
        if (p.state === 'INSUFFICIENT') continue;
        const value = Number.isFinite(p.smoothedRatio) ? p.smoothedRatio - 1 : 0;
        byTs.set(p.timestamp, value);
      }
      const step = plotW / Math.max(1, config.effCount);

      const visibleValues: number[] = [];
      for (const bar of config.window) {
        if (!bar) continue;
        const value = byTs.get(bar.timestamp);
        if (typeof value === 'number' && Number.isFinite(value)) visibleValues.push(value);
      }
      const { lo, hi } = vmomPaneDomain(visibleValues, rvolPane.height);
      const inset = 1;
      const usable = Math.max(1, rvolPane.height - inset * 2);
      const y = (value: number) => rvolPane.y + inset + ((hi - value) / (hi - lo)) * usable;

      const segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      // A holder object, so TypeScript does not narrow the "last point" to null after the
      // callback (a `let` assigned only inside a callback reverts to its declared type).
      const cursor: { last: { x: number; y: number } | null } = { last: null };
      let previousDayKey: string | null = null;
      config.window.forEach((bar, index) => {
        if (!bar) {
          cursor.last = null;
          previousDayKey = null;
          return;
        }
        const dayKey = etDayKey(bar.timestamp, ET_TIME_ZONE);
        if (previousDayKey !== null && previousDayKey !== dayKey) cursor.last = null;
        previousDayKey = dayKey;
        const value = byTs.get(bar.timestamp);
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          cursor.last = null;
          return;
        }
        const current = { x: LEFT_PAD + step * (index + 0.5), y: y(value) };
        if (cursor.last) segments.push({ x1: cursor.last.x, y1: cursor.last.y, x2: current.x, y2: current.y });
        cursor.last = current;
      });

      // Provisional endpoint: a dashed segment leaning in the forming bar's provisional
      // direction, one step out, so it reads as "leans this way" without a precise value.
      let provisional: { x1: number; y1: number; x2: number; y2: number } | null = null;
      const projectedState = trend.projectedState;
      if (cursor.last && projectedState && projectedState !== 'INSUFFICIENT') {
        const lean = projectedState === 'INCREASING' ? 0.2 : projectedState === 'DECREASING' ? -0.2 : 0;
        provisional = { x1: cursor.last.x, y1: cursor.last.y, x2: cursor.last.x + step, y2: y(lean) };
      }

      const lastRatio =
        trend.current && Number.isFinite(trend.current.smoothedRatio) ? trend.current.smoothedRatio : null;

      return {
        segments,
        provisional,
        referenceY: y(0),
        domain: { lo, hi },
        latest: lastRatio !== null ? lastRatio - 1 : null,
        state: trend.state,
        normalized: trend.normalized,
      };
    }, [volumePanelEnabled, volumeOverlay, config, plotW, rvolPane]);

    React.useEffect(() => {
      const enabled = Boolean(indicatorOverlay?.showVwap);
      const pointCount = indicatorOverlay?.vwapPoints?.length ?? 0;
      const key = `${symbol ?? ''}/${enabled}/${pointCount}/${indicatorVwapSegments.length}`;
      if (key === vwapDiagnosticRef.current) return;
      vwapDiagnosticRef.current = key;
      rtLog(
        'boundary-9.vwap_path',
        `${label ?? 'chart'} sym=${symbol ?? ''} enabled=${enabled} points=${pointCount} segments=${indicatorVwapSegments.length} rendered=${enabled && indicatorVwapSegments.length > 0}`
      );
    }, [indicatorOverlay?.showVwap, indicatorOverlay?.vwapPoints?.length, indicatorVwapSegments.length, label, symbol]);

    /**
     * VOLUME SCALE PROOF — the audit trail for "the bar you see is the bar that traded".
     *
     * The requirement is that rendered volume corresponds to raw `bar.volume`, not just that
     * something is drawn. This emits, for the VISIBLE window, the scale that was used plus a
     * spread of raw-volume → pixel-height pairs sampled straight off the bars being drawn. If
     * a bar's height does not equal `strip * volume / scaleMax`, the bug is visible in the log
     * rather than in a screenshot nobody can measure.
     *
     * Bounded and keyed: it re-emits only when the numbers that define the scale change, so a
     * live 1m chart produces one line per scale change, not one per render.
     */
    React.useEffect(() => {
      if (!volumePanelEnabled || !config || !volumeScale) return;
      const visible = config.window.filter((b): b is CandleBar => Boolean(b));
      if (visible.length === 0) return;
      const ceiling = volumeScale.ceiling;
      // A deterministic spread: the heaviest visible bar, the lightest, and the median. Sampling
      // by index rather than by volume keeps the sample stable while the tape moves.
      const sorted = [...visible].sort((a, b) => a.volume - b.volume);
      const picks = [
        sorted[sorted.length - 1],
        sorted[Math.floor(sorted.length / 2)],
        sorted[0],
      ].filter(Boolean);
      const plan = volumeRenderPlan;
      // The render plan is part of the key, not just the payload: if the emitted count or the
      // height range changes while the scale does not, that is exactly the change worth seeing.
      const key = `${symbol ?? ''}/${visible.length}/${ceiling}/${volumeStripH}/${plan?.count}/${picks
        .map((b) => `${b.timestamp}:${b.volume}`)
        .join(',')}`;
      if (key === volumeDiagnosticRef.current) return;
      volumeDiagnosticRef.current = key;
      const samples = picks
        .map(
          (b) =>
            `${b.volume}->${volumeBarHeightPx(b.volume, ceiling, volumeStripH).toFixed(2)}px` +
            `(rendered ${volumeBarHeightPx(b.volume, ceiling, volumeStripH, VOLUME_MIN_VISIBLE_PX).toFixed(2)}px` +
            `${volumeExceedsCeiling(b.volume, ceiling) ? ',CAPPED' : ''})`
        )
        .join(' ');
      rtLog(
        'boundary-9.volume_scale',
        `${label ?? 'chart'} sym=${symbol ?? ''} visible=${visible.length} ` +
          `ceiling=p${(volumeScale.percentile * 100).toFixed(0)}(${ceiling}) visibleMax=${volumeScale.visibleMax} ` +
          `rawMax=${stats?.maxVolume ?? 0} capped=${volumeScale.clippedCount} ` +
          `price=${panes.price.y}..${panes.price.y + panes.price.height} ` +
          `volume=${volTop}..${volTop + volumeStripH} rvol=${rvolTop}..${rvolTop + (rvolPane?.height ?? 0)} ` +
          `shares=v${paneShares.volume.toFixed(3)}/r${paneShares.rvol.toFixed(3)} ` +
          `seps=${panes.separators.join('|')} ` +
          `emitted=${plan?.count ?? 0} hRange=${plan?.min.toFixed(2)}..${plan?.max.toFixed(2)}px ` +
          `at1pxFloor=${plan?.atFloor ?? 0} clipped=${plan?.clipped ?? 0} ` +
          `samples[raw->proportional(rendered)]=${samples}`
      );
    }, [
      volumePanelEnabled, config, volumeScale, stats, symbol, label, panes, volTop, volumeStripH,
      rvolTop, rvolPane, paneShares,
    ]);

    const visibleVwapValue = useMemo(() => {
      if (!indicatorOverlay?.showVwap || !indicatorOverlay.vwapPoints?.length || !config) return null;
      const byTs = new Map(indicatorOverlay.vwapPoints.map((point) => [point.barTs, point.value]));
      let value: number | null = null;
      for (const bar of config.window) {
        if (!bar) continue;
        const pointValue = byTs.get(bar.timestamp);
        if (pointValue !== undefined) value = pointValue;
      }
      return value;
    }, [indicatorOverlay, config]);

    const sessionDecorations = useMemo(() => {
      if (!shadePremarket || !config) return {
        premarketBands: [] as Array<{ start: number; count: number }>,
        afterHoursBands: [] as Array<{ start: number; count: number }>,
        regularOpenIndexes: [] as number[],
      };
      const premarketBands: Array<{ start: number; count: number }> = [];
      const afterHoursBands: Array<{ start: number; count: number }> = [];
      const regularOpenIndexes: number[] = [];
      let preStart: number | null = null;
      let afterStart: number | null = null;
      config.window.forEach((bar, index) => {
        if (!bar) {
          if (preStart !== null) premarketBands.push({ start: preStart, count: index - preStart });
          if (afterStart !== null) afterHoursBands.push({ start: afterStart, count: index - afterStart });
          preStart = null;
          afterStart = null;
          return;
        }
        const wall = etWall(bar.timestamp, ET_TIME_ZONE);
        const minute = wall.hour * 60 + wall.minute;
        const isPremarket = minute >= 4 * 60 && minute < 9 * 60 + 30;
        const isAfterHours = minute >= 16 * 60 && minute < 20 * 60;
        if (isPremarket && preStart === null) preStart = index;
        if (!isPremarket && preStart !== null) {
          premarketBands.push({ start: preStart, count: index - preStart });
          preStart = null;
        }
        if (isAfterHours && afterStart === null) afterStart = index;
        if (!isAfterHours && afterStart !== null) {
          afterHoursBands.push({ start: afterStart, count: index - afterStart });
          afterStart = null;
        }
        if (minute === 9 * 60 + 30) regularOpenIndexes.push(index);
      });
      if (preStart !== null) premarketBands.push({ start: preStart, count: config.window.length - preStart });
      if (afterStart !== null) afterHoursBands.push({ start: afterStart, count: config.window.length - afterStart });
      return { premarketBands, afterHoursBands, regularOpenIndexes };
    }, [shadePremarket, config]);

    const cross = useMemo(() => {
      const ch = crosshairRef.current;
      if (!ch || !config || !scale || !stats || width <= 0 || points.length < 1) {
        return null;
      }
      const frac = (ch.x - LEFT_PAD) / plotW;
      if (frac < 0 || frac > 1) return null;
      const idx = clamp(Math.round(frac * (config.effCount - 1)), 0, config.effCount - 1);
      const x = LEFT_PAD + (plotW / config.effCount) * (idx + 0.5);
      const cy = clamp(ch.y, CHART_TOP, CHART_TOP + plotH);
      const price = scale.hi - ((cy - CHART_TOP) / plotH) * (scale.hi - scale.lo);
      return {
        cx: x,
        cy,
        candle: config.window[idx],
        price,
        inRange: ch.x >= LEFT_PAD && ch.x <= LEFT_PAD + plotW,
      };
    }, [crosshairCandleIdx, config, scale, stats, width, plotW, plotH, points]);

    const selectedLevel = useMemo(
      () => (selectedLevelId ? (keyLevels ?? []).find((l) => l.id === selectedLevelId) ?? null : null),
      [selectedLevelId, keyLevels]
    );

    /**
     * The editor renders on exactly ONE chart: the one the user last selected on. Every
     * chart still highlights the selected LINE (via `selectedLevel`), but only the owner
     * shows the editing surface — so one level can never open three editors at once.
     */
    const editorOwnsSelection =
      chartOwnsLevelEditor({ selectedLevelId, selectedLevelOwner, chartOwner }) && selectedLevel !== null;

    // Reset the inspector draft ONLY when the selection changes (not on every store
    // update while dragging, so a user's in-progress typing is never clobbered).
    React.useEffect(() => {
      setDraft(
        selectedLevel
          ? { price: String(selectedLevel.price), label: selectedLevel.label ?? '', enabled: selectedLevel.enabled }
          : { price: '', label: '', enabled: true }
      );
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedLevelId]);

    const commitPrice = () => {
      if (!selectedLevel) return;
      const price = Number.parseFloat(draft.price);
      if (Number.isFinite(price) && price > 0) {
        onUpdateLevelPrice?.(selectedLevel.id, price); // precise path: EXACT value, no snapping
      } else {
        setDraft((d) => ({ ...d, price: String(selectedLevel.price) })); // revert invalid
      }
    };

    const commitLabel = () => {
      if (!selectedLevel) return;
      onSetLevelLabel?.(selectedLevel.id, draft.label);
    };

    const deleteLevel = () => {
      if (!selectedLevel) return;
      if (dragDiagnosticsEnabled()) {
        // The decisive event for "cannot delete": if this is absent from the log
        // while the user pressed DELETE, the click never reached the handler.
        recordDragEvent('delete-click', `level=${selectedLevel.id} price=${selectedLevel.price} owner=${label ?? 'chart'}`);
      }
      onDeleteLevel?.(selectedLevel.id);
      selectLevel(null);
    };

    const hoverLevel = useMemo(() => {
      const ch = crosshairRef.current;
      if (!ch || !scale || !keyLevels || keyLevels.length === 0) return null;
      if (ch.x < LEFT_PAD || ch.x > LEFT_PAD + plotW) return null;
      return findNearLevel(keyLevels, ch.y, scale, plotH);
    }, [crosshairCandleIdx, scale, keyLevels, plotH]);

    const cursor = levelDrag.current.state === 'DRAGGING'
      ? 'ns-resize'
      : priceScaleDragRef.current
        ? 'ns-resize'
      : hlineActive
        ? 'crosshair'
        : dragging
          ? 'grabbing'
          : crosshairRef.current && crosshairRef.current.x >= LEFT_PAD + plotW
            ? 'ns-resize'
          : hoverLevel
            ? 'ns-resize'
            : 'grab';

    if (len === 0) {
      return (
        <div className="chart-svg-wrap">
          <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'var(--text-muted)', fontSize: '11px', fontFamily: 'var(--font-mono)' }}>
            NO DATA YET
          </div>
        </div>
      );
    }

    const gridStep = 5;
    const gridValues: number[] = [];
    for (let i = 0; i <= gridStep; i++) gridValues.push(i / gridStep);
    const vGrid = [0, 0.25, 0.5, 0.75, 1];

    const ch = crosshairRef.current;
    const ghostPrice =
      ch && scale && hlineActive && ch.x >= LEFT_PAD && ch.x <= LEFT_PAD + plotW
        ? snapPrice(yToPrice(ch.y, scale.lo, scale.hi, plotH))
        : null;
    const ghostY = ghostPrice !== null && scale ? priceToY(ghostPrice, scale.lo, scale.hi, plotH) : null;

    /**
     * THE 1-MINUTE CANDLE INSPECTOR.
     *
     * Every number a reader needs to check that a bar is telling the truth, and nothing else:
     * the time, the RAW volume, whether the bar was flagged, why, and the RVOL with its own
     * status. It is a floating readout anchored to the crosshair candle rather than a permanent
     * panel, so it costs the pane nothing when it is not being used and it cannot push the price
     * plot around.
     *
     * It deliberately reports RAW volume. The bar on screen may have been drawn capped at the
     * pane's display ceiling, and the one thing this readout must never do is let the reader
     * believe the capped height IS the volume.
     *
     * Built as a hook-free expression so it cannot fall out of step with the data it describes:
     * it reads the same maps the render reads, in the same frame.
     */
    const volumeInspect = (() => {
      if (!volumePanelEnabled || !cross || !cross.candle || !volumeBarByTs || !volumeRvolByTs) return null;
      const bar = volumeBarByTs.get(cross.candle.timestamp);
      if (!bar) return null;
      const rvolPoint = volumeRvolByTs.get(cross.candle.timestamp) ?? null;
      const rvol = volumeOverlay?.rvol ?? null;
      const flagged = bar.state !== 'NONE';
      const forming = bar.isForming;
      const rvolStatus = rvolPoint?.status ?? 'NO_DATA';
      const rvolOk = rvolPoint?.status === 'OK';
      return {
        cx: cross.cx,
        time: formatTime(cross.candle.timestamp, label),
        rawVolume: bar.actualVolume,
        projectedVolume: bar.projectedVolume,
        forming,
        flagged,
        // The WHY, in the classifier's own words plus the ratio that triggered it, so a reader can
        // disagree with the verdict rather than just accept it.
        reason: flagged
          ? `${bar.reasonLabel} · vol ${bar.volumeRatio.toFixed(1)}x · climax ${bar.climaxRatio.toFixed(1)} · churn ${bar.churnRatio.toFixed(1)}`
          : bar.status === 'THIN_BASELINE'
            ? 'NORMAL · tape too thin to judge'
            : 'NORMAL',
        capped: volumeExceedsCeiling(bar.actualVolume, volumeScale?.ceiling ?? 0),
        ceiling: volumeScale?.ceiling ?? 0,
        rvol: rvolPoint?.rvol ?? null,
        smoothedRvol: rvolPoint?.smoothedRvol ?? null,
        projectedRvol: rvolPoint?.projectedRvol ?? null,
        rvolMode: rvol?.isTimeOfDay ? 'time-of-day' : rvol ? 'fallback (local trend)' : '—',
        rvolStatus,
        rvolOk,
        baselineSamples: rvolPoint?.baselineSamples ?? 0,
      };
    })();

    // Beta 0.1.10: `pointercancel` and `lostpointercapture` are DISTINCT from pointerup. A
    // cancelled drag must not commit, so each routes to its own cancel handler instead of
    // reusing `onPointerUp` as 0.1.9 did.
    return (
      <div
        ref={ref}
        className="chart-svg-wrap"
        onPointerDownCapture={handlePointerDownCapture}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onLostPointerCapture}
        onPointerLeave={onPointerLeave}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
        onKeyDown={onChartKeyDown}
        tabIndex={0}
        style={{ width: '100%', height: '100%', touchAction: 'none', userSelect: 'none', cursor, outline: 'none' }}
      >
        {/*
          Beta 0.1.27 — THE SVG IS DECORATIVE; ONLY EXPLICIT SURFACES TAKE THE POINTER.

          Every indicator here (pane fills, premarket bands, the grid, candles, VWAP,
          volume bars, the participation-trend rule, RVOL) is read-only furniture. Before
          0.1.27 those `<line>`/`<rect>`/`<text>` nodes were, by SVG default, hit-testable,
          so an indicator crossing a key level was a candidate pointer target at exactly
          the pixels where the user was aiming. `pointerEvents="none"` on the root makes
          the whole drawing layer transparent to the pointer, so no decorative element can
          ever intercept a level's press. The chart's own gestures are unaffected: the
          wrapping `<div>` carries every handler and receives the events directly.

          The ONLY interactive SVG surfaces re-assert `pointerEvents="auto"` below:
            * each level's `.kl-hitband` drag band, and
            * each paper-stop's transparent hit line,
            * each pane separator's transparent hit strip.
        */}
        {width > 0 && height > 0 && (
          <svg width={width} height={height} pointerEvents="none" style={{ display: 'block' }}>
            <defs>
              {/* Price pane: its own rectangular region and its own clip. */}
              <clipPath id={priceClipId}>
                <rect x={panes.price.x} y={panes.price.y} width={panes.price.width} height={panes.price.height} />
              </clipPath>
              {/* Beta 0.1.27b — PRICE-BAND VERTICAL CLIP for key levels.
                  Like priceClipId but full-width so the right-side price labels (which sit at
                  `LEFT_PAD + plotW`, outside the price pane's x-range) are not cut off, while
                  the vertical extent is still bounded to the price pane. Without this, a key
                  level whose price falls outside the visible scale (e.g. after zoom/pan) maps
                  via `priceToY` to a y below `axisY` and draws its line, casing and label
                  across the volume / RVOL panes — exactly the reported yellow-level bleed. */}
              <clipPath id={priceBandClipId}>
                <rect x={0} y={CHART_TOP} width={width} height={plotH} />
              </clipPath>
              {/* Volume and RVOL panes, each clipped to ITSELF. */}
              <clipPath id={volumeClipId}>
                <rect x={volumePane.x} y={volumePane.y} width={volumePane.width} height={volumePane.height} />
              </clipPath>
              {rvolPane && (
                <clipPath id={rvolClipId}>
                  <rect x={rvolPane.x} y={rvolPane.y} width={rvolPane.width} height={rvolPane.height} />
                </clipPath>
              )}
              {/* Legacy whole-stack clip: daily / 10-minute only. */}
              <clipPath id={stackClipId}>
                <rect x={LEFT_PAD} y={CHART_TOP} width={plotW} height={axisY - CHART_TOP} />
              </clipPath>
            </defs>

            {/*
              PANE FILLS.

              Each indicator pane gets its own barely-visible rectangular region, so the three
              areas are perceptible as surfaces rather than as bands inside one surface. Drawn
              first, underneath everything, and only for the panes that exist — daily and
              10-minute get nothing here at all.
            */}
            {volumePanelEnabled && (
              <g data-pane-fills="1m">
                <rect
                  x={volumePane.x}
                  y={volumePane.y}
                  width={volumePane.width}
                  height={volumePane.height}
                  fill={PANE_FILL}
                />
                {rvolPane && (
                  <rect x={rvolPane.x} y={rvolPane.y} width={rvolPane.width} height={rvolPane.height} fill={PANE_FILL} />
                )}
              </g>
            )}

            {shadePremarket && config && (
              <g>
                {sessionDecorations.premarketBands.map((band, index) => {
                  const step = plotW / config.effCount;
                  return (
                    <g key={`pm-${index}`}>
                      <rect x={LEFT_PAD + step * band.start} y={CHART_TOP} width={step * band.count} height={axisY - CHART_TOP} fill="rgba(56,189,248,0.045)" />
                      <text x={LEFT_PAD + step * (band.start + 1)} y={CHART_TOP + 9} fill="rgba(125,211,252,0.68)" fontSize="7" fontFamily="var(--font-mono)">PRE</text>
                    </g>
                  );
                })}
                {sessionDecorations.afterHoursBands.map((band, index) => {
                  const step = plotW / config.effCount;
                  return (
                    <g key={`ath-${index}`}>
                      <rect x={LEFT_PAD + step * band.start} y={CHART_TOP} width={step * band.count} height={axisY - CHART_TOP} fill="rgba(167,139,250,0.045)" />
                      <text x={LEFT_PAD + step * (band.start + 1)} y={CHART_TOP + 9} fill="rgba(196,181,253,0.72)" fontSize="7" fontFamily="var(--font-mono)">ATH</text>
                    </g>
                  );
                })}
                {sessionDecorations.regularOpenIndexes.map((index, key) => {
                  const step = plotW / (config?.effCount ?? 1);
                  const x = LEFT_PAD + step * index;
                  return <line key={`rth-${key}`} x1={x} y1={CHART_TOP} x2={x} y2={axisY} stroke="rgba(125,211,252,0.32)" strokeWidth="1" strokeDasharray="3 3" />;
                })}
              </g>
            )}

            {gridValues.map((t) => {
              const y = CHART_TOP + t * plotH;
              const price = scale ? scale.hi - t * (scale.hi - scale.lo) : 0;
              return (
                <g key={t}>
                  <line x1={LEFT_PAD} y1={y} x2={LEFT_PAD + plotW} y2={y} stroke={GRID} strokeDasharray="3 3" />
                  <text x={LEFT_PAD + plotW + 4} y={y + 3} fill="var(--text-muted)" fontSize="8.5" fontFamily="var(--font-mono)">
                    {formatPrice(price)}
                  </text>
                </g>
              );
            })}

            {vGrid.map((t, i) => {
              const x = LEFT_PAD + t * plotW;
              const fracIdx = clamp(Math.round(t * ((config?.effCount ?? 1) - 1)), 0, (config?.effCount ?? 1) - 1);
              const ts = config?.window[fracIdx]?.timestamp;
              return (
                <g key={i}>
                  <line x1={x} y1={CHART_TOP} x2={x} y2={axisY} stroke={GRID_V} />
                  {ts !== undefined && (
                    <text x={x} y={height - 3} textAnchor="middle" fill="var(--text-muted)" fontSize="7.5" fontFamily="var(--font-mono)">
                      {formatTime(ts, label)}
                    </text>
                  )}
                </g>
              );
            })}

            {/*
              PRICE PANE.

              Candles and VWAP are clipped to the PRICE rectangle. Nothing that lives in the
              volume or RVOL panes is drawn in this group, so "price ends here" is enforced
              rather than merely implied by the coordinates being roughly right.
            */}
            <g clipPath={`url(#${priceClipId})`}>
              {points.map((c, idx) => (
                <g key={idx}>
                  <line x1={c.x} y1={c.highY} x2={c.x} y2={c.lowY} stroke={c.up ? GREEN : RED} strokeWidth="1" />
                  <rect
                    x={c.x - c.candleW / 2}
                    y={Math.min(c.openY, c.closeY)}
                    width={c.candleW}
                    height={Math.max(1, Math.abs(c.closeY - c.openY))}
                    fill={c.up ? GREEN : RED}
                  />
                </g>
              ))}
            </g>

            {indicatorVwapSegments.length > 0 && (
              <g clipPath={`url(#${priceClipId})`}>
                {indicatorVwapSegments.map((segment, index) => (
                  <line key={index} {...segment} stroke="#38bdf8" strokeWidth="1.6" opacity="0.95" />
                ))}
              </g>
            )}

            {/*
              VOLUME HISTOGRAM.

              Two branches, and the branch is chosen by whether the indicators are on — not by
              candle direction.

              - Indicators ON (1-minute only): NORMAL is muted grey, INTERESTING is the single
                cyan highlight family. A forming bar draws its REAL volume solid and, above
                it, a FAINT extension for the projected remainder. The two are separate rects
                so the boundary between "traded" and "estimated" is unambiguous.
              - Indicators OFF (daily / 10-minute): the original green/red fill, byte for byte.
                Those panes are required to stay unchanged, so this path is untouched.

              The provisional/confirmed distinction is carried by a DASHED STROKE, never by
              colour — that is what lets one highlight family serve both states.

              EVERY bar is measured from the BOTTOM of the volume pane
              (`volumePane.y + volumePane.height - height`), so a tall bar grows upward inside
              its own pane. Combined with the volume clip, that is what guarantees a bar can
              never enter the price pane above or the RVOL pane below: its height is bounded by
              the pane's own height and the clip is the pane's own rectangle.
            */}
            {volumePanelEnabled && volumeOverlay && volumeBarByTs ? (
              <g clipPath={`url(#${volumeClipId})`} data-volume-mode="confirm" data-pane="volume">
                {/* Pane label. Tiny, top-left, annotative — never a header. */}
                <text
                  x={volumePane.x + 3}
                  y={volumePane.y + 9}
                  fill={PANE_LABEL}
                  fontSize="8"
                  fontFamily="var(--font-mono)"
                  data-pane-label="VOL"
                >
                  VOL
                </text>
                {config?.window.map((bar, idx) => {
                  if (!bar) return null;
                  // Joined by TIMESTAMP, never by array index. `config.window` is a VIEWPORT
                  // SLICE: when the user pans or zooms, its first element is no longer
                  // `bars[0]`, so an index join would silently paint the verdicts of one set of
                  // candles onto a shifted set of candles. Timestamp is the same key the VWAP
                  // path already uses, which keeps the two indicators consistent.
                  const overlayBar = volumeBarByTs.get(bar.timestamp);
                  if (!overlayBar) return null;
                  const step = plotW / Math.max(1, config.effCount);
                  const x = LEFT_PAD + step * (idx + 0.5);
                  const candleW = Math.max(1.5, Math.min(9, step * 0.7));
                  const maxVol = volumeScale?.ceiling ?? 0;
                  if (maxVol <= 0 || !overlayBar) return null;

                  // ---------------------------------------------------------------------
                  // HEIGHT IS A FUNCTION OF REAL VOLUME AND NOTHING ELSE.
                  //
                  // `actualH` comes from `overlayBar.actualVolume`, which for a closed bar is
                  // that bar's own `bar.volume` passed straight through by the pure layer. The
                  // verdict (`interesting`) touches `fill` and nothing else, so a highlight can
                  // never make a bar look heavier than it traded — which is the specific way a
                  // "just colour it" requirement usually leaks into the geometry.
                  //
                  // `maxVol` is the ROBUST display ceiling, not the window maximum. Below the
                  // ceiling the mapping is still exactly `raw / ceiling * pane`, so a bar twice as
                  // heavy is exactly twice as tall. Above it, `volumeBarHeightPx` clamps to the
                  // pane — the bar can never escape into the RVOL pane — and the cap marker below
                  // says so, rather than letting a capped bar read as "the heaviest thing here".
                  //
                  // `projectedH` is drawn as a SEPARATE translucent rect above the solid one,
                  // so a forming bar reads as "this much traded, this much is still an estimate",
                  // and it is clamped by exactly the same ceiling as the solid part.
                  // ---------------------------------------------------------------------
                  const interesting = overlayBar.state !== 'NONE';
                  const provisional = overlayBar.state === 'PROJECTED_INTERESTING';
                  const actualH = volumeBarHeightPx(overlayBar.actualVolume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX);
                  const projectedH = volumeBarHeightPx(overlayBar.projectedVolume ?? 0, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX);
                  // Only the SOLID part carries the cap marker. A ghost segment that reaches the
                  // ceiling because the projection is a guess should not assert that the bar's
                  // ACTUAL volume exceeded anything.
                  const capped = volumeExceedsCeiling(overlayBar.actualVolume, maxVol);

                  return (
                    <g
                      key={`vc${idx}`}
                      data-volume-state={overlayBar.state}
                      data-volume-source={overlayBar.actualSource}
                      data-volume-capped={capped ? 'true' : undefined}
                    >
                      {/* FAINT first, so the solid real volume is drawn over its base. */}
                      {projectedH > actualH && (
                        <rect
                          x={x - candleW / 2}
                          y={volumeBaseline - projectedH}
                          width={candleW}
                          height={projectedH - actualH}
                          fill={VOLUME_FILL_PROJECTION}
                          stroke={interesting ? VOLUME_FILL_INTERESTING : 'none'}
                          strokeWidth={interesting ? '0.8' : 0}
                          strokeDasharray={provisional ? '2 2' : undefined}
                        />
                      )}
                      <rect
                        x={x - candleW / 2}
                        y={volumeBaseline - actualH}
                        width={candleW}
                        height={actualH}
                        fill={interesting ? VOLUME_FILL_INTERESTING : VOLUME_FILL_NORMAL}
                        stroke={provisional ? VOLUME_FILL_INTERESTING : 'none'}
                        strokeWidth={provisional ? '0.8' : 0}
                        strokeDasharray={provisional ? '2 2' : undefined}
                      />
                      {/* CAPPED CAP — a 1px line across the top of a bar whose RAW volume is
                          above the pane's display ceiling. Restrained on purpose: it must be
                          findable on inspection, not a second colour or a badge. */}
                      {capped && actualH > 1 && (
                        <line
                          x1={x - candleW / 2}
                          y1={volumeBaseline - actualH + 0.5}
                          x2={x + candleW / 2}
                          y2={volumeBaseline - actualH + 0.5}
                          stroke={VOLUME_CAP_MARKER}
                          strokeWidth="1"
                        />
                      )}
                    </g>
                  );
                })}
              </g>
            ) : (
              // Daily / 10-minute. The legacy fixed-height strip, on the legacy whole-stack clip,
              // with the original green/red fill. Deliberately untouched.
              <g clipPath={`url(#${stackClipId})`}>
                {points.map((c, idx) => (
                  <rect
                    key={`v${idx}`}
                    x={c.x - c.candleW / 2}
                    y={volTop + (VOLUME_HEIGHT - c.volume)}
                    width={c.candleW}
                    height={c.volume}
                    fill={c.up ? 'rgba(0,200,83,0.4)' : 'rgba(255,59,48,0.4)'}
                  />
                ))}
              </g>
            )}

            {/*
              RVOL PANE.

              Clipped to its own rectangle, with its own Y system: the mapping runs from
              `rvolPane.y + 1` to `rvolPane.y + height - 1`, so the line uses the full useful
              vertical range of the pane and can be neither clipped at the top nor run into the
              axis at the bottom.
            */}
            {/*
              PARTICIPATION TREND — the volume-trend line. SEPARATE from RVOL and the default.
              One thin neutral line with a 0 reference; a dashed provisional segment for the
              forming bar. No red/green for ordinary changes.
            */}
            {volumePanelEnabled && rvolPane && indicatorOverlay?.showVmom !== false && vmomGeometry.segments.length > 0 && (
              <g clipPath={`url(#${rvolClipId})`} data-pane="vmom" data-vmom-status={vmomGeometry.state}>
                <line
                  x1={rvolPane.x}
                  y1={vmomGeometry.referenceY}
                  x2={rvolPane.x + rvolPane.width}
                  y2={vmomGeometry.referenceY}
                  stroke={RVOL_REFERENCE}
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                {vmomGeometry.segments.map((segment, index) => (
                  <line key={`vm${index}`} {...segment} stroke={VMOM_LINE} strokeWidth="1.3" strokeLinejoin="round" />
                ))}
                {vmomGeometry.provisional && (
                  <line
                    x1={vmomGeometry.provisional.x1}
                    y1={vmomGeometry.provisional.y1}
                    x2={vmomGeometry.provisional.x2}
                    y2={vmomGeometry.provisional.y2}
                    stroke={VMOM_LINE}
                    strokeWidth="1.3"
                    strokeDasharray="3 3"
                    opacity={0.7}
                  />
                )}
                {/* The STATE WORD + arrow is the meaningful readout:
                    INCREASING ↗ / FLAT → / DECREASING ↘. */}
                <text
                  x={rvolPane.x + rvolPane.width - 3}
                  y={rvolPane.y + 9}
                  textAnchor="end"
                  fill={VMOM_STATE_COLOR[vmomGeometry.state] ?? VMOM_LINE}
                  fontSize="8.5"
                  fontFamily="var(--font-mono)"
                  fontWeight={700}
                >
                  {`VOL TREND ${vmomGeometry.state === 'INSUFFICIENT' ? '—' : vmomGeometry.state}${
                    vmomGeometry.state === 'INCREASING'
                      ? ' ↗'
                      : vmomGeometry.state === 'DECREASING'
                        ? ' ↘'
                        : vmomGeometry.state === 'FLAT'
                          ? ' →'
                          : ''
                  }`}
                </text>
              </g>
            )}

            {volumePanelEnabled && rvolPane && indicatorOverlay?.showRvol === true && rvolGeometry.segments.length > 0 && (
              <g
                clipPath={`url(#${rvolClipId})`}
                data-rvol-mode={volumeOverlay?.rvol.isTimeOfDay ? 'time-of-day' : 'fallback-local'}
                data-pane="rvol"
              >
                {/* The 1.0 hairline. An INFORMATIONAL line inside this pane — dashed, dim, and
                    never spanning the full plot width, so it cannot be mistaken for the pane
                    separator drawn between the panes. */}
                <line
                  x1={rvolPane.x}
                  y1={rvolGeometry.referenceY}
                  x2={rvolPane.x + rvolPane.width}
                  y2={rvolGeometry.referenceY}
                  stroke={RVOL_REFERENCE}
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                {rvolGeometry.segments.map((segment, index) => (
                  <line key={`rv${index}`} {...segment} stroke={RVOL_LINE} strokeWidth="1.4" strokeLinejoin="round" />
                ))}
                {/* Compact readout, right-aligned, no axis and no label box. An UNAVAILABLE
                    reading is shown as such — the calculation's forced 1.0 is never presented
                    as "normal participation". */}
                {volumeOverlay && (
                  <text
                    x={rvolPane.x + rvolPane.width - 3}
                    y={rvolPane.y + 9}
                    textAnchor="end"
                    fill={RVOL_LINE}
                    fontSize="8.5"
                    fontFamily="var(--font-mono)"
                  >
                    {volumeOverlay.rvol.currentAvailable && volumeOverlay.rvol.currentValue != null
                      ? `RVOL ${volumeOverlay.rvol.currentValue.toFixed(1)}`
                      : `RVOL ${volumeOverlay.rvol.currentStatus === 'WARMUP' ? 'WARMUP' : '—'}`}
                  </text>
                )}
              </g>
            )}

            {/* PANE SEPARATORS ARE RENDERED AT THE END OF THIS SVG — see the block just before `</svg>`.
                They have to be the LAST painted child, not merely late in this file, or a later
                sibling silently eats the click meant for a grab band. */}

            {scale && keyLevels && keyLevels.length > 0 && (
              <g clipPath={`url(#${priceBandClipId})`}>
                {keyLevels.map((level) => {
                  const y = priceToY(level.price, scale.lo, scale.hi, plotH);
                  const selected = level.id === selectedLevel?.id;
                  const opacity = level.enabled ? 1 : 0.45;
                  const isDragging =
                    levelDrag.current.levelId === level.id && levelDrag.current.state === 'DRAGGING';
                  return (
                    <g
                      key={level.id}
                      ref={(el) => {
                        if (el) levelGroupRefs.current.set(level.id, el);
                        else levelGroupRefs.current.delete(level.id);
                      }}
                      data-level-id={level.id}
                      data-level-price={level.price}
                      data-level-dragging={isDragging ? 'true' : undefined}
                    >
                      {/* Beta 0.1.10: the DRAG BAND is the level's own hit surface. In 0.1.9 the
                          line was pointerEvents="none" and the pickbox moved with a <g> transform
                          that does not move hit areas, so a drag past ~6px lost the line. The band
                          is re-pointed at the pointer during a drag, so preview and hit geometry
                          stay in one coordinate space. It renders regardless of where the price
                          currently sits, so dragging out of view never unmounts it - which is what
                          broke the 0.1.9 preview when the pointer left the plot. */}
                      <rect
                        className="kl-hitband"
                        x={LEFT_PAD}
                        y={y - LEVEL_PICK_PX}
                        width={plotW}
                        height={LEVEL_PICK_PX * 2}
                        fill={isDragging ? 'rgba(56, 189, 248, 0.10)' : 'transparent'}
                        pointerEvents="auto"
                      />
                      {/* Beta 0.1.27 — CONTRAST CASING. A background-coloured stroke of the
                          SAME dash, painted just under the setup-coloured rule, so the rule
                          reads clearly where it crosses VWAP / participation-trend / volume /
                          candles. Presentation only: the colour still comes from
                          `getLevelColor` and the dash still carries armed/disarmed, both
                          unchanged. Pointer-transparent — the drag band above is the sole hit
                          surface. */}
                      <line
                        className="kl-hitline-casing"
                        x1={LEFT_PAD}
                        y1={y}
                        x2={LEFT_PAD + plotW}
                        y2={y}
                        stroke={LEVEL_CASING}
                        strokeWidth={selected ? LEVEL_CASING_PX + 1 : LEVEL_CASING_PX}
                        strokeDasharray={level.armed ? (level.enabled ? (selected ? undefined : '8 3') : '3 3') : 'none'}
                        opacity={opacity}
                        pointerEvents="none"
                      />
                      <line
                        className="kl-hitline"
                        x1={LEFT_PAD}
                        y1={y}
                        x2={LEFT_PAD + plotW}
                        y2={y}
                        stroke={getLevelColor(level)}
                        strokeWidth={selected ? 1.4 : 1}
                        strokeDasharray={level.armed ? (level.enabled ? (selected ? undefined : '8 3') : '3 3') : 'none'}
                        opacity={opacity}
                        pointerEvents="none"
                      />
                      {/* Setup indicator — ONE dot carrying the level's setup-state colour.
                          The colour is independent of armed/disarmed (the line dash carries
                          that); Volcano + Hammer is BLUE (a single indicator), never two. */}
                      {(level.setupPermission ?? []).length > 0 && (
                        <g pointerEvents="none">
                          <circle
                            cx={LEFT_PAD + 8}
                            cy={y}
                            r={3}
                            fill={setupStateColor(level.setupPermission ?? [])}
                            opacity={opacity}
                          />
                        </g>
                      )}
                      {level.label ? (
                        <text x={LEFT_PAD + 4} y={y - 3} fill="var(--text-muted)" fontSize="7.5" fontFamily="var(--font-mono)" opacity={opacity} pointerEvents="none">
                          {level.label}
                        </text>
                      ) : null}
                      <g>
                        <rect
                          x={LEFT_PAD + plotW}
                          y={y - 7}
                          width={RIGHT_LABEL_W - 4}
                          height={12}
                          rx={2}
                          fill={selected ? '#0b0c11' : 'var(--bg-input, #0e1017)'}
                          stroke={selected ? getLevelColor(level) : 'rgba(255,179,0,0.45)'}
                          opacity={opacity}
                          pointerEvents="none"
                        />
                        <text
                          ref={(el) => {
                            if (el) levelLabelRefs.current.set(level.id, el);
                            else levelLabelRefs.current.delete(level.id);
                          }}
                          x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2}
                          y={y + 2}
                          textAnchor="middle"
                          fill={getLevelColor(level)}
                          fontSize="8.5"
                          fontFamily="var(--font-mono)"
                          fontWeight={700}
                          opacity={opacity}
                          pointerEvents="none"
                        >
                          {formatPrice(level.price)}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>
            )}

            {/* PAPER STOP LINES — distinct from key levels: solid, colored by direction, draggable.
                CLIPPED to the price pane (0.1.28): the ±2px pick tolerance below deliberately lets
                a stop sit just OUTSIDE the pane so it stays grabbable, but the paint must not —
                otherwise its rule, its STOP label and its price box reach ~9px into the volume
                pane. Hit tolerance and paint extent are allowed to differ; that is the same split
                the key-level fix established. */}
            {scale && paperStopLegs && paperStopLegs.length > 0 && (
              <g clipPath={`url(#${priceBandClipId})`}>
                {paperStopLegs.map((stop) => {
                  const y = priceToY(stop.stopPrice, scale.lo, scale.hi, plotH);
                  if (y < CHART_TOP - 2 || y > CHART_TOP + plotH + 2) return null;
                  const isDragging = paperStopDragRef.current?.legId === stop.legId && paperStopDragRef.current.moved;
                  const color = stop.direction === 'LONG' ? '#22c55e' : '#ef4444';
                  return (
                    <g key={stop.legId}>
                      <line
                        x1={LEFT_PAD}
                        y1={y}
                        x2={LEFT_PAD + plotW}
                        y2={y}
                        stroke={color}
                        strokeWidth={isDragging ? 2.5 : 1.8}
                        strokeDasharray="none"
                        opacity={isDragging ? 1 : 0.85}
                        style={{ cursor: 'grab' }}
                      />
                      {/* Drag affordance: wider invisible hit area */}
                      <line
                        x1={LEFT_PAD}
                        y1={y}
                        x2={LEFT_PAD + plotW}
                        y2={y}
                        stroke="transparent"
                        strokeWidth={12}
                        // The SVG root is `pointerEvents="none"` (0.1.27); a paper stop is real
                        // user content, so its hit line re-asserts itself to keep the grab
                        // cursor and remain a target (the hit test itself is coordinate-based).
                        pointerEvents="auto"
                        style={{ cursor: 'grab' }}
                      />
                      <text
                        x={LEFT_PAD + 4}
                        y={y - 4}
                        fill={color}
                        fontSize="7.5"
                        fontFamily="var(--font-mono)"
                        fontWeight={700}
                      >
                        STOP {stop.direction === 'LONG' ? 'LONG' : 'SHORT'} {stop.quantity}sh
                      </text>
                      <g>
                        <rect
                          x={LEFT_PAD + plotW}
                          y={y - 7}
                          width={RIGHT_LABEL_W - 4}
                          height={12}
                          rx={2}
                          fill={isDragging ? '#0b0c11' : 'var(--bg-input, #0e1017)'}
                          stroke={color}
                          strokeWidth={isDragging ? 2 : 1}
                        />
                        <text
                          x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2}
                          y={y + 2}
                          textAnchor="middle"
                          fill={color}
                          fontSize="8.5"
                          fontFamily="var(--font-mono)"
                          fontWeight={700}
                        >
                          {formatPrice(stop.stopPrice)}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>
            )}

            {/* Beta 0.1.13 — DRAG PREVIEW OVERLAY. Always mounted; React never reconciles
                its position during drag. The original .kl-hitband/.kl-hitline stay at the
                store price (React-owned y1/y2/y). This overlay follows the pointer via
                imperative transform — no React-owned position attributes to reset.
                WebView2-safe: no useLayoutEffect re-application needed.

                Beta 0.1.28 — CLIPPED, by an OUTER group. Two details matter here and both
                are why this is a wrapper rather than a `clipPath` attribute on the overlay
                itself:

                  1. the overlay is positioned with an imperative `transform`, and an
                     element's own transform also carries its clip-path — so clipping the
                     overlay would move the clip along with the pointer and enforce
                     nothing at all. The wrapper has no transform, so the clip rectangle
                     stays in the SVG's static user space and the boundary holds.
                  2. the drag itself is untouched. The gesture, the price maths and the
                     commit are coordinate-based (never DOM-hit-based), so a drag that
                     continues past the pane edge still tracks and still commits — the
                     preview simply stops painting where the price pane stops, exactly
                     like the committed level it is previewing. */}
            <g clipPath={`url(#${priceBandClipId})`}>
              <g ref={dragOverlayRef} pointerEvents="none" style={{ visibility: 'hidden' }}>
                <rect
                  className="kl-drag-overlay-band"
                  x={LEFT_PAD}
                  y={-LEVEL_PICK_PX}
                  width={plotW}
                  height={LEVEL_PICK_PX * 2}
                  fill="rgba(56, 189, 248, 0.10)"
                />
                <line
                  className="kl-drag-overlay-line"
                  x1={LEFT_PAD}
                  y1={0}
                  x2={LEFT_PAD + plotW}
                  y2={0}
                  stroke="var(--color-cyan)"
                  strokeWidth="1.4"
                />
                <rect
                  className="kl-drag-overlay-box"
                  x={LEFT_PAD + plotW}
                  y={-7}
                  width={RIGHT_LABEL_W - 4}
                  height={12}
                  rx={2}
                  fill="#0b0c11"
                  stroke="var(--color-cyan)"
                />
                <text
                  className="kl-drag-overlay-text"
                  x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2}
                  y={2}
                  textAnchor="middle"
                  fill="var(--color-cyan)"
                  fontSize="8.5"
                  fontFamily="var(--font-mono)"
                  fontWeight={700}
                />
              </g>
            </g>

            {/* Beta 0.1.28 — the GHOST H-LINE PREVIEW is CLIPPED to the price pane.
                `snapPrice` ROUNDS the pointer's price but does NOT clamp it to the visible
                scale, so with the H-LINE tool active a pointer resting on the volume or RVOL
                pane maps to a y BELOW the price pane, and this preview used to draw its dashed
                rule and price box straight across the indicator panes. Clipping (not clamping)
                keeps the preview honest: it still shows the pointer's real price, it simply
                stops existing where the price pane stops. */}
            {ghostY !== null && (
              <g clipPath={`url(#${priceBandClipId})`} pointerEvents="none">
                <line
                  x1={LEFT_PAD}
                  y1={ghostY}
                  x2={LEFT_PAD + plotW}
                  y2={ghostY}
                  stroke="rgba(56,189,248,0.8)"
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                <rect x={LEFT_PAD + plotW} y={ghostY - 7} width={RIGHT_LABEL_W - 4} height={12} rx={2} fill="#0b0c11" stroke="rgba(56,189,248,0.8)" />
                <text
                  x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2}
                  y={ghostY + 2}
                  textAnchor="middle"
                  fill="var(--color-cyan)"
                  fontSize="8.5"
                  fontFamily="var(--font-mono)"
                  fontWeight={700}
                >
                  {formatPrice(ghostPrice as number)}
                </text>
              </g>
            )}

            {/* Crosshair: rendered imperatively via requestAnimationFrame.
                SVG elements are updated by direct attribute mutation in
                updateCrosshairImperative() — no React re-render on pointermove. */}
            <g ref={crosshairGRef} pointerEvents="none">
              <line className="ch-vline" x1={-1} y1={CHART_TOP} x2={-1} y2={axisY} stroke={CROSS} strokeWidth="1" strokeDasharray="3 3" />
              <line className="ch-hline" x1={LEFT_PAD} y1={-1} x2={LEFT_PAD + plotW} y2={-1} stroke={CROSS} strokeWidth="1" strokeDasharray="3 3" />
              <rect className="ch-time-label" x={-100} y={axisY} width={68} height={AXIS_H} rx={2} fill="var(--bg-input, #0e1017)" stroke="var(--border-dim)" />
              <text className="ch-time-text" x={-100} y={axisY + AXIS_H - 4} textAnchor="middle" fill="var(--color-cyan)" fontSize="8" fontFamily="var(--font-mono)">
                {cross?.candle ? formatTime(cross.candle.timestamp, label) : ''}
              </text>
              <rect className="ch-price-label" x={LEFT_PAD + plotW + 1} y={-100} width={RIGHT_LABEL_W - 5} height={14} rx={2} fill="#0b0c11" stroke={CROSS} />
              <text className="ch-price-text" x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2} y={-100} textAnchor="middle" fill="var(--color-cyan)" fontSize="8.5" fontFamily="var(--font-mono)" fontWeight={700}>
                {cross ? formatPrice(cross.price) : ''}
              </text>
            </g>
            {/*
              PANE SEPARATORS.

              Drawn LAST — as the LAST CHILD OF THIS SVG, not merely late in this file — so
              nothing can overdraw them or, far worse, intercept a click meant for them.
              SVG hit-testing takes the topmost PAINTED element, so any later sibling — a
              key-level rule, the ghost price line, the crosshair — silently turns a
              separator into dead space wherever it crosses. Being genuinely last is the
              structural guarantee; `pointerEvents="none"` on the readouts is the specific
              instance of it that was found the hard way. One solid
              1px rule per boundary — no boxes, no borders, no titles. Each one is the top edge of
              the pane below it, so content clipped to that pane starts strictly beneath the rule
              and the reader sees: PRICE ENDS HERE / VOLUME STARTS HERE, VOLUME ENDS HERE / RVOL
              STARTS HERE.

              Each rule is paired with an INVISIBLE grab band centred on it. The band is what makes
              a 1px boundary actually draggable — a mouse cannot reliably hit one pixel — while the
              visible furniture stays exactly one pixel wide. `fill="transparent"` rather than
              `fill="none"`: with `none` the element is not hit-testable at all, which is the
              classic reason a resizer silently does nothing.
            */}
            {volumePanelEnabled && panes.separators.length > 0 && (
              <g data-pane-separators="1m">
                {panes.separators.map((y, index) => {
                  const target: PaneDragTarget = index === 0 ? 'PRICE_VOLUME' : 'VOLUME_RVOL';
                  return (
                    /*
                     * KEYED BY INDEX, NOT BY `y`. This is load-bearing, and it was a real bug.
                     *
                     * `y` is the separator's own position, so `key={`psep${y}`}` gives this element a
                     * NEW identity the instant the boundary moves. React then unmounts the old node
                     * and mounts a new one — and the node being unmounted is the one holding the
                     * pointer capture taken in `onSeparatorPointerDown`. Releasing capture fires
                     * `lostpointercapture`, which runs `endSeparatorDrag`, which clears
                     * `dragStateRef`. So the very first `pointermove` of a real drag ended the drag:
                     * a 60px pull moved the boundary 4px and the remaining moves were delivered to
                     * whatever lay under the cursor instead.
                     *
                     * It only survived the earlier browser test because synthetic `PointerEvent`s
                     * were dispatched onto the freshly re-queried element, which never reproduces a
                     * capture being lost to an unmount. With a real mouse there is no ambiguity.
                     *
                     * The list is positional and top-down, so the index IS the stable identity here.
                     */
                    <g key={`psep${index}`}>
                      <rect
                        x={LEFT_PAD}
                        y={y - PANE_SEPARATOR_HIT_PX / 2}
                        width={plotW}
                        height={PANE_SEPARATOR_HIT_PX}
                        fill="transparent"
                        // The SVG root is `pointerEvents="none"` (0.1.27), so interactive
                        // surfaces re-assert themselves. An EXPLICIT auto also wins a tie
                        // against a level's band only because it is painted later — the level
                        // keeps priority via the early return in `onSeparatorPointerDown`.
                        pointerEvents="auto"
                        style={{
                          cursor: 'ns-resize',
                          // Only DURING the drag: the user must still be able to select the price
                          // and axis text everywhere else in the chart.
                          userSelect: resizingPanes ? 'none' : undefined,
                          WebkitUserSelect: resizingPanes ? 'none' : undefined,
                        }}
                        data-pane-separator-hit={target}
                        onPointerDown={(event) => onSeparatorPointerDown(event, target)}
                        onPointerMove={onSeparatorPointerMove}
                        onPointerUp={endSeparatorDrag}
                        onPointerCancel={endSeparatorDrag}
                        onLostPointerCapture={endSeparatorDrag}
                        onDoubleClick={onSeparatorDoubleClick}
                      />
                      <line
                        x1={LEFT_PAD}
                        y1={y}
                        x2={LEFT_PAD + plotW}
                        y2={y}
                        stroke={resizingPanes ? PANE_SEPARATOR_ACTIVE : PANE_SEPARATOR}
                        strokeWidth="1"
                        shapeRendering="crispEdges"
                        pointerEvents="none"
                        data-pane-separator="true"
                      />
                    </g>
                  );
                })}
              </g>
            )}
          </svg>
        )}

        {/* VWAP VALUE IS NOT PRINTED (interface cleanup pass): the LINE is the readout.
            The number is still computed and still reaches the user — it lives in the
            indicator menu title, one right-click away, which costs no permanent space. */}
        {/*
          THE 1-MINUTE CANDLE INSPECTOR.

          Only appears while the crosshair is over a bar that has an overlay entry, so it costs
          nothing at rest. Positioned in JS rather than CSS because it has to flip when it would
          run off the right edge, and it is anchored to the crosshair's X so it is unambiguous which
          candle every line describes.
        */}
        {volumeInspect && (
          <div
            className="chart-candle-inspect"
            style={{
              left: Math.max(2, Math.min(volumeInspect.cx + 8, Math.max(2, width - 120))),
              top: Math.max(2, volumePane.y + 2),
              // READ-ONLY overlay: it must never capture the pointer, or a level / paper-stop
              // drag that passes under it can never start (Beta 0.1.15 overlay-swallow fix).
              pointerEvents: 'none',
            }}
          >
            <div className="chart-candle-inspect-row">
              <span>{volumeInspect.time}</span>
              <span>VOL {formatInt(volumeInspect.rawVolume)}</span>
            </div>
            <div className="chart-candle-inspect-row">
              <span>RVOL {volumeInspect.rvol == null ? '—' : volumeInspect.rvol.toFixed(2)}</span>
              <span>{volumeInspect.flagged ? 'INTERESTING' : 'NORMAL'}</span>
            </div>
          </div>
        )}

        {/* READ-ONLY overlay: never capture the pointer (Beta 0.1.15 overlay-swallow fix). */}
        {indicatorOverlay?.showAtr && indicatorOverlay.atrValue !== null && indicatorOverlay.atrValue !== undefined && (
          <div className="chart-indicator-readouts" style={{ pointerEvents: 'none' }}>
            <span className="chart-indicator-readout atr">ATR&nbsp; {indicatorOverlay.atrValue.toFixed(2)}</span>
          </div>
        )}

        {indicatorMenu && (
          <div
            className="chart-indicator-menu"
            style={{ left: indicatorMenu.x, top: indicatorMenu.y }}
            onPointerDown={(e) => e.stopPropagation()}
            onPointerMove={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
          >
            <div className="chart-indicator-menu-title">
              INDICATORS
              {indicatorOverlay?.showVwap && visibleVwapValue !== null ? (
                <span className="chart-indicator-menu-vwap-value">
                  VWAP {formatPrice(visibleVwapValue)}
                </span>
              ) : null}
            </div>
            <button className="chart-indicator-menu-item" onClick={indicatorOverlay?.onToggleVwap}>
              <span>{(indicatorOverlay?.vwapEnabled ?? indicatorOverlay?.showVwap) ? '✓' : ''}</span> VWAP
            </button>
            <button className="chart-indicator-menu-item" onClick={indicatorOverlay?.onToggleAtr}>
              <span>{(indicatorOverlay?.atrEnabled ?? indicatorOverlay?.showAtr) ? '✓' : ''}</span> ATR
            </button>
            {/* Intraday volume indicators — 1m only. VOL TREND (participation trend) is the
                default; RVOL (conventional relative volume) is an OPTIONAL separate line. */}
            {volumePanelEnabled && (
              <>
                <button className="chart-indicator-menu-item" onClick={indicatorOverlay?.onToggleVmom}>
                  <span>{indicatorOverlay?.showVmom !== false ? '✓' : ''}</span> VOL TREND
                </button>
                <button className="chart-indicator-menu-item" onClick={indicatorOverlay?.onToggleRvol}>
                  <span>{indicatorOverlay?.showRvol === true ? '✓' : ''}</span> RVOL
                </button>
              </>
            )}
          </div>
        )}

        {editorOwnsSelection && selectedLevel && (
          <div
            className="kl-inspector"
            // BUG 1 FIX: inspector background lets clicks fall through to chart;
            // interactive children (buttons, inputs) have pointer-events: auto via CSS.
            style={{ pointerEvents: 'none' }}
          >
            <div className="kl-inspector-title">
              <span>KEY LEVEL</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', fontWeight: 700, color: getLevelColor(selectedLevel), marginLeft: '8px' }}>
                ${formatPrice(selectedLevel.price)}
              </span>
              <button className="kl-inspector-close" onClick={() => selectLevel(null)} title="CLOSE">
                ✕
              </button>
            </div>
            <div className="kl-inspector-row">
              <span className="kl-inspector-field">PRICE</span>
              <input
                className="kl-inspector-input kl-inspector-price"
                value={draft.price}
                onChange={(e) => setDraft((d) => ({ ...d, price: e.target.value }))}
                onBlur={commitPrice}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                spellCheck={false}
                title="LEVEL PRICE (EXACT)"
              />
            </div>
            <div className="kl-inspector-row">
              <span className="kl-inspector-field">LABEL</span>
              <input
                className="kl-inspector-input kl-inspector-label"
                value={draft.label}
                placeholder="note"
                onChange={(e) => setDraft((d) => ({ ...d, label: e.target.value }))}
                onBlur={commitLabel}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                spellCheck={false}
                title="LABEL (optional)"
              />
            </div>
            <div className="kl-inspector-row">
              <span className="kl-inspector-field" style={{ textTransform: 'uppercase', letterSpacing: '0.04em', fontSize: '9px' }}>STRATEGY</span>
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '2px' }}>
                {(['HAMMER', 'VOLCANO', 'FLOOR_BREAK'] as const).map((setup: KeyLevelSetupId) => {
                  const isSelected = selectedLevel.setupPermission?.includes(setup) ?? false;
                  return (
                    <button
                      key={setup}
                      onClick={() => {
                        const current = selectedLevel.setupPermission ?? [];
                        const next = isSelected
                          ? current.filter((s) => s !== setup)
                          : [...current, setup];
                        onSetSetupPermission?.(selectedLevel.id, next);
                      }}
                      style={{
                        padding: '2px 8px',
                        fontSize: '9px',
                        fontWeight: 700,
                        letterSpacing: '0.04em',
                        textTransform: 'uppercase',
                        fontFamily: 'var(--font-mono)',
                        borderRadius: '2px',
                        border: isSelected ? '1px solid var(--color-cyan)' : '1px solid var(--border-dim)',
                        background: isSelected ? 'var(--color-cyan-bg)' : 'transparent',
                        color: isSelected ? 'var(--color-cyan)' : 'var(--text-secondary)',
                        cursor: 'pointer',
                        transition: 'all 120ms ease',
                      }}
                    >
                      {setup === 'FLOOR_BREAK' ? 'FLOOR' : setup}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="kl-inspector-row" style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border-dim)' }}>
              {selectedLevel.armed ? (
                <button
                  onClick={() => onSetArmed?.(selectedLevel.id, false)}
                  style={{
                    padding: '4px 12px',
                    fontSize: '9px',
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    fontFamily: 'var(--font-mono)',
                    borderRadius: '2px',
                    border: '1px solid var(--color-red)',
                    background: 'rgba(255,59,48,0.15)',
                    color: 'var(--color-red)',
                    cursor: 'pointer',
                  }}
                >
                  DISARM
                </button>
              ) : (
                <button
                  onClick={() => onSetArmed?.(selectedLevel.id, true)}
                  // BUG 2 FIX: Always enabled. Tooltip explains requirement.
                  // Visual style indicates setup state but button remains accessible.
                  style={{
                    padding: '4px 12px',
                    fontSize: '9px',
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    fontFamily: 'var(--font-mono)',
                    borderRadius: '2px',
                    border: (selectedLevel.setupPermission?.length ?? 0) === 0 ? '1px solid var(--border-dim)' : '1px solid var(--color-green)',
                    background: (selectedLevel.setupPermission?.length ?? 0) === 0 ? 'transparent' : 'rgba(0,200,83,0.15)',
                    color: (selectedLevel.setupPermission?.length ?? 0) === 0 ? 'var(--text-secondary)' : 'var(--color-green)',
                    cursor: 'pointer',
                    opacity: 1,
                  }}
                  title={(selectedLevel.setupPermission?.length ?? 0) === 0 ? 'Select a strategy first (HAMMER/VOLCANO/FLOOR), then ARM' : undefined}
                >
                  ARM
                </button>
              )}
              <button className="kl-inspector-delete" onClick={deleteLevel} title="DELETE LEVEL" style={{ marginLeft: 'auto' }}>
                DELETE
              </button>
            </div>
            {selectedLevel.armed && (
              <div style={{ marginTop: '6px', paddingTop: '6px', borderTop: '1px solid var(--border-dim)' }}>
                <div style={{ fontSize: '9px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', fontFamily: 'var(--font-mono)', color: setupStateColor(selectedLevel.setupPermission ?? []) }}>
                  {setupStateLabel(selectedLevel.setupPermission ?? []) || (selectedLevel.setupPermission?.length ? selectedLevel.setupPermission.map((s) => (s === 'FLOOR_BREAK' ? 'FLOOR' : s)).join(' + ') : 'NONE')}  —  WATCHING
                </div>
              </div>
            )}
          </div>
        )}

        <div
          style={{
            position: 'absolute',
            top: 4,
            right: 4,
            display: 'flex',
            gap: 4,
            alignItems: 'center',
            zIndex: 3,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {!config?.pinned && (
            <span
              style={{
                fontSize: '8px',
                fontFamily: 'var(--font-mono)',
                letterSpacing: '0.06em',
                color: '#ffb300',
                background: 'rgba(255,179,0,0.12)',
                border: '1px solid rgba(255,179,0,0.35)',
                borderRadius: 3,
                padding: '1px 5px',
              }}
            >
              HIST
            </span>
          )}
          <button
            onClick={resetView}
            title="RESET VIEW — recent time window AND auto price scale"
            style={{
              fontSize: '8.5px',
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-muted)',
              background: 'var(--bg-input, #0e1017)',
              border: '1px solid var(--border-dim)',
              borderRadius: 3,
              padding: '1px 6px',
              cursor: 'pointer',
            }}
          >
            RESET
          </button>
          <div ref={fitMenuRef} style={{ position: 'relative' }}>
            <button
              onClick={() => setFitMenuOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={fitMenuOpen}
              title="FIT MENU — fit the time axis or the price axis on its own"
              style={{
                fontSize: '8.5px',
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-muted)',
                background: 'var(--bg-input, #0e1017)',
                border: '1px solid var(--border-dim)',
                borderRadius: 3,
                padding: '1px 6px',
                cursor: 'pointer',
              }}
            >
              FIT ▾
            </button>
            {fitMenuOpen && (
              <div
                role="menu"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 3px)',
                  right: 0,
                  zIndex: 5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 1,
                  padding: 2,
                  background: 'var(--bg-input, #0e1017)',
                  border: '1px solid var(--border-dim)',
                  borderRadius: 3,
                }}
              >
                <button
                  role="menuitem"
                  onClick={() => runFit('time')}
                  title="FIT TIME — recent window for this timeframe (does not change the price scale)"
                  style={{
                    fontSize: '8.5px',
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--text-muted)',
                    background: 'transparent',
                    border: 'none',
                    borderRadius: 2,
                    padding: '2px 8px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  FIT TIME
                </button>
                <button
                  role="menuitem"
                  onClick={() => runFit('price')}
                  title="FIT PRICE — return the price scale to AUTO (no vertical zoom or pan)"
                  style={{
                    fontSize: '8.5px',
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--text-muted)',
                    background: 'transparent',
                    border: 'none',
                    borderRadius: 2,
                    padding: '2px 8px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  FIT PRICE
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }
);

CandleChart.displayName = 'CandleChart';
