/**
 * Paper Party — LIVE-MARKET DIAGNOSTICS (optional, OFF by default)
 *
 * Lightweight, self-describing measurements for the live pipeline, so the next release can have
 * REAL numbers instead of estimates:
 *
 *   - provider event arrival (provider timestamp -> this module)
 *   - quote freshness
 *   - 1m candle update delay (provider timestamp -> the bar's `updatedAtMs`)
 *   - Level 2 and T&S freshness
 *   - chart update latency (data -> the next scheduled render)
 *
 * DESIGN RULES, and they are load-bearing:
 *
 *  1. **OFF BY DEFAULT.** `enabled` starts false and nothing is recorded until it is switched on,
 *     so there is zero measurable overhead on the hot path in a normal session. The recording
 *     calls are guarded on that flag, and `note*` returns early when disabled.
 *  2. **NO SYNTHETIC DATA.** Nothing here fabricates an event, a timestamp or a value. Every
 *     sample is a real arrival or a real timestamp that already existed.
 *  3. **NO CLOCK INSIDE the measurements the caller supplies.** The caller passes `nowMs`, so
 *     tests are exact and nothing reads `Date.now()` implicitly.
 *  4. **STATISTICS, NOT A FLOOD.** Only bounded aggregates are kept (count, min, max, mean, and a
 *     percentile), never an unbounded per-event log. Memory is O(1) in events.
 *  5. **HONEST SNAPSHOT.** A snapshot with no samples reports `samples: 0` and `null` for every
 *     statistic — it never reports 0 ms as if that were a measurement.
 */

export type LiveMetricId =
  | 'providerEventArrival'
  | 'quoteFreshness'
  | 'candle1mUpdateDelay'
  | 'level2Freshness'
  | 'tradesFreshness'
  | 'chartUpdateLatency';

/** One bounded aggregate for one metric. */
export interface LiveMetricStats {
  readonly samples: number;
  /** Minimum observed value in ms, or null with no samples. */
  readonly min: number | null;
  /** Maximum observed value in ms, or null with no samples. */
  readonly max: number | null;
  /** Arithmetic mean in ms, or null with no samples. */
  readonly mean: number | null;
  /** Nearest-rank p95 in ms, or null with no samples. */
  readonly p95: number | null;
  /** Timestamp of the newest sample, or null with no samples. */
  readonly lastAtMs: number | null;
}

export interface LiveDiagnosticsSnapshot {
  enabled: boolean;
  metrics: Record<LiveMetricId, LiveMetricStats>;
}

const EMPTY: LiveMetricStats = Object.freeze({
  samples: 0,
  min: null,
  max: null,
  mean: null,
  p95: null,
  lastAtMs: null,
});

/** Bounded reservoir per metric. A fixed-size ring keeps memory O(1) in events. */
const RING_CAP = 256;

interface MetricRing {
  count: number;
  values: number[];
  cursor: number;
  lastAtMs: number | null;
}

function newRing(): MetricRing {
  return { count: 0, values: [], cursor: 0, lastAtMs: null };
}

function ringStats(ring: MetricRing): LiveMetricStats {
  if (ring.count === 0 || ring.values.length === 0) return EMPTY;
  const sorts = [...ring.values].sort((a, b) => a - b);
  const n = sorts.length;
  const sum = sorts.reduce((total, value) => total + value, 0);
  const p95Index = Math.min(n - 1, Math.floor(0.95 * n));
  return {
    samples: ring.count,
    min: sorts[0],
    max: sorts[n - 1],
    mean: sum / n,
    p95: sorts[p95Index],
    lastAtMs: ring.lastAtMs,
  };
}

const rings = new Map<LiveMetricId, MetricRing>();
let enabled = false;

/** Whether recording is active. Default false; nothing is recorded while false. */
export function liveDiagnosticsEnabled(): boolean {
  return enabled;
}

/**
 * Turn recording on or off. Turning it OFF does not clear the samples: the report survives a
 * pause, and only `resetLiveDiagnostics()` erases them.
 */
export function setLiveDiagnosticsEnabled(next: boolean): void {
  enabled = next === true;
}

/** Erase every sample and the enabled flag. */
export function resetLiveDiagnostics(): void {
  rings.clear();
  enabled = false;
}

/** Record one observation in MILLISECONDS for a metric. No-op while disabled. */
export function recordLiveMetric(metric: LiveMetricId, valueMs: number, atMs: number): void {
  if (!enabled) return;
  if (!Number.isFinite(valueMs)) return;
  const value = Math.max(0, valueMs);
  let ring = rings.get(metric);
  if (!ring) {
    ring = newRing();
    rings.set(metric, ring);
  }
  ring.count += 1;
  ring.lastAtMs = Number.isFinite(atMs) ? atMs : ring.lastAtMs;
  if (ring.values.length < RING_CAP) {
    ring.values.push(value);
  } else {
    ring.values[ring.cursor] = value;
    ring.cursor = (ring.cursor + 1) % RING_CAP;
  }
}

/**
 * The elapsed time between a provider timestamp and now, in ms.
 *
 * A negative delta (a provider clock ahead of ours) is clamped to 0 rather than reported as a
 * negative latency. `Number.NaN` is returned only when the input is unusable — never a fabricated
 * 0. Returns null when diagnostics are disabled, so a caller can tell "not measured" from "0 ms".
 */
export function elapsedSince(providerTsMs: number | null | undefined, nowMs: number): number | null {
  if (!enabled) return null;
  if (typeof providerTsMs !== 'number' || !Number.isFinite(providerTsMs)) return Number.NaN;
  if (!Number.isFinite(nowMs)) return Number.NaN;
  return Math.max(0, nowMs - providerTsMs);
}

/** A full, honest snapshot. `metrics` always holds every id, so a reader never sees a gap. */
export function liveDiagnosticsSnapshot(): LiveDiagnosticsSnapshot {
  const ids: LiveMetricId[] = [
    'providerEventArrival',
    'quoteFreshness',
    'candle1mUpdateDelay',
    'level2Freshness',
    'tradesFreshness',
    'chartUpdateLatency',
  ];
  const metrics = {} as Record<LiveMetricId, LiveMetricStats>;
  for (const id of ids) {
    const ring = rings.get(id);
    metrics[id] = ring ? ringStats(ring) : EMPTY;
  }
  return { enabled, metrics };
}

/** One-line human summary for the Settings panel, or null when nothing was recorded. */
export function liveDiagnosticsSummary(): string | null {
  if (!enabled) return 'Diagnostics are off.';
  const snap = liveDiagnosticsSnapshot();
  const parts: string[] = [];
  for (const [id, stats] of Object.entries(snap.metrics)) {
    if (stats.samples === 0) continue;
    parts.push(`${id}: n=${stats.samples} mean=${stats.mean?.toFixed(1) ?? '—'}ms p95=${stats.p95?.toFixed(1) ?? '—'}ms`);
  }
  if (parts.length === 0) return 'Recording is on; no samples yet.';
  return parts.join(' · ');
}
