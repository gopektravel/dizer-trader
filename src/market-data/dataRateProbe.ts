import { rtLog } from './rtLog';

const PROBE_DURATION_MS = 60_000;

interface ProbeState {
  symbol: string;
  startedAt: number;
  counts: Map<string, number>;
  timer: ReturnType<typeof setTimeout>;
}

let active: ProbeState | null = null;
const completed = new Set<string>();

/** Starts one bounded, observation-only 60s frontend rate probe per symbol/process. */
export function beginDataRateProbe(symbol: string): void {
  const sym = symbol.trim().toUpperCase();
  if (sym !== 'SPY' || active || completed.has(sym) || typeof window === 'undefined') return;
  const startedAt = performance.now();
  const timer = setTimeout(() => finishDataRateProbe(), PROBE_DURATION_MS);
  active = { symbol: sym, startedAt, counts: new Map(), timer };
  rtLog('boundary-rate.frontend_start', `${sym} durationMs=${PROBE_DURATION_MS}`);
}

/** Counts a real event/state/render boundary without changing delivery or scheduling. */
export function countDataRateBoundary(boundary: string, symbol: string): void {
  const probe = active;
  if (!probe || symbol.trim().toUpperCase() !== probe.symbol) return;
  probe.counts.set(boundary, (probe.counts.get(boundary) ?? 0) + 1);
}

function finishDataRateProbe(): void {
  const probe = active;
  if (!probe) return;
  clearTimeout(probe.timer);
  active = null;
  completed.add(probe.symbol);
  const durationSeconds = Math.max(0.001, (performance.now() - probe.startedAt) / 1_000);
  const fields = Array.from(probe.counts.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name}=${count}(${(count / durationSeconds).toFixed(3)}/s)`)
    .join(' ');
  rtLog(
    'boundary-rate.frontend_result',
    `${probe.symbol} duration=${durationSeconds.toFixed(3)}s ${fields || 'no_events'}`
  );
}
