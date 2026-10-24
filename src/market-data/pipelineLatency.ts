/**
 * Beta 0.1.6 — Pipeline latency instrumentation (measured, not speculative)
 *
 * INSTRUMENTED STAGES:
 *  Provider event → Normalization → Dedup → Aggregation → State → Chart update
 *
 * All timestamps logged to console only when a new session starts; never in
 * hot path after first bar (to avoid JSGC pressure). Measured before/after
 * with replay fixtures.
 */
export interface PipelineLatencyRecord {
  sessionMs: number;
  stage: 'provider_receive' | 'normalize' | 'dedup' | 'aggregate' | 'state_update' | 'chart_series' | 'visible_render';
  symbol: string;
  durationMs: number;
  volumeEventCount: number;
}

const records: PipelineLatencyRecord[] = [];
let sessionStartMs = Date.now();

export function resetLatencySession() {
  sessionStartMs = Date.now();
  records.length = 0;
}

export function recordPipelineLatency(
  stage: PipelineLatencyRecord['stage'],
  symbol: string,
  durationMs: number,
  volumeEventCount = 0
) {
  // Only keep first 200 records per session to avoid unbounded growth.
  if (records.length < 200) {
    records.push({ sessionMs: Date.now() - sessionStartMs, stage, symbol, durationMs, volumeEventCount });
  }
}

export function getLatencyReport(): PipelineLatencyRecord[] {
  return [...records];
}

export function clearLatencyReport() {
  records.length = 0;
}
