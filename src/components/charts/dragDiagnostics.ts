/**
 * Drag-state diagnostics for CandleChart (Beta 0.1.14 native debugging).
 * OFF by default. Captures hit-test targets, drag state transitions and
 * overlay visibility during the failed second drag.
 */

export interface DragDiagnosticsSnapshot {
  enabled: boolean;
  pointerdownCount: number;
  pointerdownHitLevelId: string | null;
  pointerdownHitBand: boolean;
  pointerdownBandY: number | null;
  pointerdownLevelPriceY: number | null;
  dragStartCount: number;
  dragCommitCount: number;
  dragCancelCount: number;
  overlayVisibleAtPointerdown: boolean;
  lastCommitAtMs: number | null;
  lastCommitPrice: number | null;
  /** Bounded capture-phase press log (newest last). See `DragPressDiagnostic`. */
  presses: DragPressDiagnostic[];
  /** Bounded ordered lifecycle log (newest last). See `DragEventDiagnostic`. */
  events: DragEventDiagnostic[];
  /** How many times a CandleChart instance was created / destroyed. */
  chartMounts: number;
  chartUnmounts: number;
  /** The chart label that produced these events ('DAILY' / '10 MINUTE' / …). */
  chartLabel: string | null;
}

/**
 * One capture-phase `pointerdown` observed by the chart container.
 *
 * The container SEES every press that reaches it, including presses a child
 * overlay (`.kl-inspector`, `.chart-candle-inspect`, `.chart-indicator-menu`)
 * later swallows in the bubble phase with `stopPropagation`. Comparing a press
 * here against the bubble-phase `pointerdownCount` is the decisive test for
 * "the later drag does nothing": a press with no matching pointerdown means an
 * overlay ate the gesture.
 */
export interface DragPressDiagnostic {
  at: number;
  targetTag: string;
  targetClass: string;
  /** Nearest known interactive overlay the target sits inside, else null. */
  insideOverlay: string | null;
  pointerId: number;
  x: number;
  y: number;
}

let enabled = false;
let snap: DragDiagnosticsSnapshot = emptySnapshot();

function emptySnapshot(): DragDiagnosticsSnapshot {
  return {
    enabled: false,
    pointerdownCount: 0,
    pointerdownHitLevelId: null,
    pointerdownHitBand: false,
    pointerdownBandY: null,
    pointerdownLevelPriceY: null,
    dragStartCount: 0,
    dragCommitCount: 0,
    dragCancelCount: 0,
    overlayVisibleAtPointerdown: false,
    lastCommitAtMs: null,
    lastCommitPrice: null,
    presses: [],
    events: [],
    chartMounts: 0,
    chartUnmounts: 0,
    chartLabel: null,
  };
}

/** How many CandleChart instances have been created / destroyed this session. */
let chartMountTotal = 0;
let chartUnmountTotal = 0;

export function dragDiagnosticsEnabled(): boolean {
  return enabled;
}

export function setDragDiagnosticsEnabled(next: boolean): void {
  enabled = next === true;
  if (!enabled) {
    snap = emptySnapshot();
    return;
  }
  // Start fresh when switching ON so a session's evidence is unambiguous — but
  // seed the mount counters from the always-tracked totals so a late toggle still
  // reports the instances that already existed.
  snap = { ...emptySnapshot(), enabled: true, chartMounts: chartMountTotal, chartUnmounts: chartUnmountTotal };
  snap.chartLabel = null;
}

export function recordDragPointerdown(info: {
  hitLevelId: string | null;
  hitBand: boolean;
  bandY: number | null;
  levelPriceY: number | null;
  overlayVisible: boolean;
}): void {
  if (!enabled) return;
  snap.pointerdownCount += 1;
  snap.pointerdownHitLevelId = info.hitLevelId;
  snap.pointerdownHitBand = info.hitBand;
  snap.pointerdownBandY = info.bandY;
  snap.pointerdownLevelPriceY = info.levelPriceY;
  snap.overlayVisibleAtPointerdown = info.overlayVisible;
}

export function recordDragStart(): void {
  if (!enabled) return;
  snap.dragStartCount += 1;
}

export function recordDragCommit(price: number): void {
  if (!enabled) return;
  snap.dragCommitCount += 1;
  snap.lastCommitAtMs = Date.now();
  snap.lastCommitPrice = price;
}

export function recordDragCancel(): void {
  if (!enabled) return;
  snap.dragCancelCount += 1;
}

/** Cap on the press log so the Copy Report stays small. */
const MAX_PRESS_LOG = 40;

/** Cap on the ordered event log. Keeps the Copy Report bounded and the cost flat. */
const MAX_EVENT_LOG = 80;

/** Record a capture-phase press. Bounded; newest last; no-op unless enabled. */
export function recordDragPress(info: Omit<DragPressDiagnostic, 'at'>): void {
  if (!enabled) return;
  snap.presses.push({ at: Date.now(), ...info });
  if (snap.presses.length > MAX_PRESS_LOG) {
    snap.presses.splice(0, snap.presses.length - MAX_PRESS_LOG);
  }
}

// ---------------------------------------------------------------------------
// Bounded ordered event log (Beta 0.1.18)
//
// The summary counters above answer "how many", never "in what order", which is
// exactly the question the native failures raised: a press that reaches the
// container but never starts a drag, a capture that is acquired and then lost, a
// delete click that never becomes a store call. An ORDERED, bounded ring of the
// gesture lifecycle is what distinguishes those modes, and it is what the Copy
// Report has to carry so a user can paste it back as evidence.
//
// Every recorder is a no-op unless diagnostics are ON, and the buffer is capped,
// so leaving it on cannot degrade the chart.
// ---------------------------------------------------------------------------

export type DragEventKind =
  | 'pointerdown'
  | 'pointerdown-ignored-overlay'
  | 'capture-acquired'
  | 'capture-lost'
  | 'pointermove'
  | 'drag-start'
  | 'drag-preview'
  | 'drag-commit'
  | 'drag-cancel'
  | 'pointerup'
  | 'pointerup-absorbed'
  | 'pointerup-ignored-overlay'
  | 'select'
  | 'delete-click'
  | 'daily-bar'
  | 'chart-render'
  | 'chart-mount'
  | 'chart-unmount';

export interface DragEventDiagnostic {
  at: number;
  kind: DragEventKind;
  detail: string;
}

/** Bounded ordered event log (newest last). */
export function recordDragEvent(kind: DragEventKind, detail: string): void {
  if (!enabled) return;
  (snap as DragDiagnosticsSnapshot & { events: DragEventDiagnostic[] }).events.push({ at: Date.now(), kind, detail });
  const ev = (snap as DragDiagnosticsSnapshot & { events: DragEventDiagnostic[] }).events;
  if (ev.length > MAX_EVENT_LOG) ev.splice(0, ev.length - MAX_EVENT_LOG);
}

/**
 * Mount/unmount bookkeeping — proves whether a chart instance was recreated.
 *
 * Deliberately NOT gated on `enabled`: a user who switches diagnostics ON after
 * the charts already mounted must still see `mounts >= 1`, otherwise the count
 * reads as zero and the "the instance was destroyed mid-drag" failure mode
 * becomes invisible exactly when it matters. The counters are two integers, so
 * the cost of tracking them always is nil; only the snapshot carries them.
 */
export function bumpChartMount(delta: 1 | -1, log: boolean): void {
  if (delta === 1) chartMountTotal += 1;
  else chartUnmountTotal += 1;
  const s = snap as DragDiagnosticsSnapshot & { chartMounts: number; chartUnmounts: number };
  s.chartMounts = chartMountTotal;
  s.chartUnmounts = chartUnmountTotal;
  if (!log || !enabled) return;
  if (delta === 1) recordDragEvent('chart-mount', 'instance created');
  else recordDragEvent('chart-unmount', 'instance destroyed');
}

export function dragDiagnosticsSnapshot(): DragDiagnosticsSnapshot {
  return { ...snap };
}
