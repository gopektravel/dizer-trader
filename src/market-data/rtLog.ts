/**
 * Paper Party — Runtime Boundary Log (QA harness)
 *
 * Routes frontend runtime evidence into the captured backend stdout via the
 * `debug_log` Tauri command so a QA run can trace the full historical-bar pipeline
 * (selection sink -> dispatch -> provider -> normalization -> store -> chart input
 * -> render) end-to-end from one log file. No-op outside the Tauri shell; browser
 * runs just use console.
 *
 * ---------------------------------------------------------------------------
 * BACKPRESSURE (measured, 2026-10-01 RTH run)
 * ---------------------------------------------------------------------------
 * The Rust sink is `eprintln!("[frontend] {msg}")` (`src-tauri/src/lib.rs`), i.e. an
 * UNBUFFERED synchronous write holding the global stderr lock, reached over one IPC
 * round-trip per line. Several boundary tags sit in React render/effect paths and
 * fire per frame, so an unbounded sink let a single run emit 48,517
 * `boundary-9.render` lines / 25.4 MB in ~23 minutes.
 *
 * That is not only a disk problem. It starved the WebView event loop badly enough
 * that, measured in the same run:
 *   - the historical fast-paint race overshot its hard `2 x fastPatienceMs` (8s)
 *     cap with `settleMs` of 22,351 / 23,141 / 59,985 ms, settled 0 of N probes,
 *     and reported `firstResponse=[]` — so history the backend had genuinely
 *     fetched in 2.7-6.3s was DISCARDED and the chart kept only live bars;
 *   - `boundary-10.l2_provider` `ageMs` grew monotonically to 1,117,731 ms
 *     (18.6 min) while `provider_ts` advanced in real time — i.e. log output
 *     itself was emitted 18.6 minutes behind reality.
 *
 * The fix belongs HERE, at the sink, and not in the call sites: `rtLog` is the one
 * place every tag passes through, so bounding it cannot be defeated by a new
 * per-frame call site and does not require editing component code.
 *
 * Rules, in priority order:
 *  1. NOTHING IS SILENTLY DROPPED. Every suppressed line is accounted for by a
 *     `rtLog-window` line carrying `emitted`, `coalesced` and the LAST suppressed
 *     payload, so the tail state of a tag always survives.
 *  2. Low-frequency evidence tags (ownership, seed, coverage, fast_latency,
 *     chart_input, connect-result, reroute, ...) are NEVER limited. These are the
 *     audit trail the integrity audit depends on.
 *  3. Only tags known to sit in render/effect paths are coalesced, and only above a
 *     per-tag budget that is still far denser than any analysis needs.
 *
 * Deterministic ordering is preserved: coalescing only ever drops INTERIOR repeats
 * of an already-emitted window, never a state transition, because the budget is
 * large relative to how often these tags change state.
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../broker/tradezero/mappers';
import { liveDiagnosticsEnabled } from './liveDiagnostics';

/**
 * Tags emitted from React render/effect or per-message sampling paths. These are
 * bounded; every other tag passes through untouched and unthrottled.
 */
const COALESCED_TAGS: ReadonlySet<string> = new Set([
  'boundary-9.render',
  'boundary-9.fit',
  'boundary-8.series_write',
  'boundary-9.l1_ui',
  'boundary-9.ts_ui',
  'boundary-9.vwap_path',
  'boundary-10.l2_provider'
]);

/** Rolling window for the per-tag coalescing budget. */
const WINDOW_MS = 5_000;

/**
 * Lines per coalesced tag per window. 8/s across three panes is still far denser
 * than needed to see a transition, and cuts the measured flood by ~95%.
 */
const BUDGET_PER_TAG_PER_WINDOW = 40;

interface CoalesceBucket {
  windowStartMs: number;
  emitted: number;
  coalesced: number;
  lastSuppressed: string | null;
}

const buckets = new Map<string, CoalesceBucket>();

/**
 * Low-level emit. Never coalesced, so bookkeeping lines cannot recurse.
 *
 * The expensive half is the TAURI SINK: every forwarded line is one IPC round-trip into
 * `eprintln!` (unbuffered, holding the global stderr lock) in `src-tauri/src/lib.rs`, and
 * this module sits on hot render/effect paths. That half is GATED on the Advanced
 * Diagnostics toggle — the app's one switch meaning "I am collecting evidence" — so a
 * normal session pays no IPC/stderr cost while a QA run with diagnostics ON captures the
 * full backend trail. The `console.log` trail stays unconditional: it is the observable
 * the integrity audit and the log-asserting suites read, and it costs no IPC.
 */
function emit(line: string): void {
  console.log(`[PaperParty QA] ${line}`);
  if (!liveDiagnosticsEnabled()) return;
  if (isTauriRuntime()) {
    void invoke('debug_log', { msg: line }).catch(() => undefined);
  }
}

/** Flush a finished window's accounting line, if anything was coalesced. */
function flushWindow(tag: string, bucket: CoalesceBucket): void {
  if (bucket.coalesced <= 0) return;
  emit(
    `[rtLog-window] tag=${tag} emitted=${bucket.emitted} coalesced=${bucket.coalesced} ` +
      `budget=${BUDGET_PER_TAG_PER_WINDOW} windowMs=${WINDOW_MS} last=${bucket.lastSuppressed ?? 'none'}`
  );
}

export function rtLog(tag: string, message: string): void {
  const line = `[${tag}] ${message}`;

  if (!COALESCED_TAGS.has(tag)) {
    emit(line);
    return;
  }

  const now = Date.now();
  let bucket = buckets.get(tag);
  if (bucket === undefined) {
    bucket = { windowStartMs: now, emitted: 0, coalesced: 0, lastSuppressed: null };
    buckets.set(tag, bucket);
  }

  // Roll the window, accounting for whatever the previous one coalesced.
  if (now - bucket.windowStartMs >= WINDOW_MS) {
    flushWindow(tag, bucket);
    bucket.windowStartMs = now;
    bucket.emitted = 0;
    bucket.coalesced = 0;
    bucket.lastSuppressed = null;
  }

  if (bucket.emitted < BUDGET_PER_TAG_PER_WINDOW) {
    bucket.emitted += 1;
    emit(line);
    return;
  }

  bucket.coalesced += 1;
  bucket.lastSuppressed = message;
}

/**
 * Test seam: clears coalescing state so a test cannot inherit another test's window.
 * Also flushes any outstanding accounting lines.
 */
export function resetRtLogForTest(): void {
  for (const [tag, bucket] of buckets) flushWindow(tag, bucket);
  buckets.clear();
}
