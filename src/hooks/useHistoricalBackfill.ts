/**
 * Paper Party — MANUAL HISTORICAL BACKFILL STATE (Ctrl+B)
 *
 * A thin React adapter over the NON-React `MarketDataSubscriptionManager.requestHistoricalBackfill`.
 *
 * What it owns (and nothing else):
 *  - The FEEDBACK state machine the shortcut needs: `requested` -> `loading` -> a terminal
 *    status, plus the bars/merge counts and the provider's error text when there is one.
 *  - Duplicate suppression at the UI edge: `isBackfillInFlight` is consulted SYNCHRONOUSLY so
 *    a repeated Ctrl+B press reports "already loading" instead of spawning a second request
 *    (the manager enforces the same rule a second time, as defence in depth).
 *
 * What it deliberately does NOT touch: the chart's view state. It only observes the manager,
 * so zoom, scroll, indicators, key levels, pane sizes and paper positions survive untouched,
 * and the bars themselves are merged into the manager's buffer (deduped by timestamp) — the
 * chart picks them up through the existing `onSupplyChange` repaint it already performs.
 *
 * The whole decision (phase transitions, message text) is a pure function of the state so it
 * is testable without mounting React.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  BackfillResult,
  MarketDataSubscriptionManager,
} from '../market-data/MarketDataSubscriptionManager';
import type { Timeframe } from '../types/marketData';

/**
 * UI phase.
 *  - `idle`      nothing requested yet.
 *  - `requested` the key was pressed and the attempt was accepted (immediate feedback).
 *  - `loading`   the attempt is in flight (or was already, when the press was a duplicate).
 *  - terminal    `completed` / `empty` / `failed`, straight from the manager.
 */
export type BackfillPhase = 'idle' | 'requested' | 'loading' | 'completed' | 'empty' | 'failed';

export interface HistoricalBackfillState {
  /** Monotonic id; a stale attempt's result can never overwrite a newer press. */
  runId: number;
  phase: BackfillPhase;
  symbol: string;
  timeframe: Timeframe;
  /** True when this press attached to an attempt another press had already started. */
  coalesced: boolean;
  /** Bars the provider delivered (before the merge). */
  bars?: number;
  /** Bars present in the buffered series after the merge. */
  merged?: number;
  error?: string;
  at: number;
}

export const INITIAL_BACKFILL_STATE: HistoricalBackfillState = {
  runId: 0,
  phase: 'idle',
  symbol: '',
  timeframe: '1m',
  coalesced: false,
  at: 0,
};

/**
 * The user-facing line for a state, or `null` when there is nothing to say.
 *
 * Pure so the four required labels ("Backfill requested", "Loading", "Completed", "Failed")
 * are asserted directly by tests instead of by a rendered-DOM guess. A genuine empty delivery
 * is reported as a COMPLETED request that found no data — honest about the provider's answer
 * without dressing a missing-history limitation up as a hard failure.
 */
export function backfillMessage(state: HistoricalBackfillState): string | null {
  switch (state.phase) {
    case 'idle':
      return null;
    case 'requested':
      return `Backfill requested — ${state.symbol} ${state.timeframe}`;
    case 'loading':
      return state.coalesced
        ? `Loading — backfill already running for ${state.symbol} ${state.timeframe}`
        : `Loading — backfill for ${state.symbol} ${state.timeframe}`;
    case 'completed':
      return `Backfill completed — ${state.bars ?? 0} bars (${state.merged ?? 0} in series) for ${state.symbol} ${state.timeframe}`;
    case 'empty':
      return `Backfill completed — no historical data available for ${state.symbol} ${state.timeframe} (0 bars)`;
    case 'failed':
      return state.error
        ? `Backfill failed — ${state.error}`
        : `Backfill failed — historical data unavailable for ${state.symbol} ${state.timeframe}`;
  }
}

/** True for the phases that are still moving (used for the spinner and the repeat-press rule). */
export function isBackfillBusy(phase: BackfillPhase): boolean {
  return phase === 'requested' || phase === 'loading';
}

/** The timeframe a manual retry targets: the 1m historical channel coverage/status track. */
export const BACKFILL_TIMEFRAME: Timeframe = '1m';

export interface UseHistoricalBackfill {
  state: HistoricalBackfillState;
  /** Human-readable status, or `null` when idle. */
  message: string | null;
  /** True while an attempt is running. */
  busy: boolean;
  /** Fires a retry for the active symbol; never launches a duplicate concurrent request. */
  requestBackfill: () => void;
  /** Clears the feedback line without touching any data. */
  dismiss: () => void;
}

export function useHistoricalBackfill(
  manager: MarketDataSubscriptionManager,
  symbol: string
): UseHistoricalBackfill {
  const [state, setState] = useState<HistoricalBackfillState>(INITIAL_BACKFILL_STATE);
  const runIdRef = useRef(0);

  const requestBackfill = useCallback(() => {
    const sym = symbol.trim().toUpperCase();
    if (!sym) {
      const runId = runIdRef.current + 1;
      runIdRef.current = runId;
      setState({
        runId,
        phase: 'failed',
        symbol: '',
        timeframe: BACKFILL_TIMEFRAME,
        coalesced: false,
        error: 'No symbol selected.',
        at: Date.now(),
      });
      return;
    }
    const timeframe = BACKFILL_TIMEFRAME;
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;

    // Synchronous duplicate check: a repeat press reports the CURRENT status immediately
    // instead of waiting for a promise to prove there is already one running.
    const alreadyRunning = manager.isBackfillInFlight(sym, timeframe);
    setState({
      runId,
      phase: alreadyRunning ? 'loading' : 'requested',
      symbol: sym,
      timeframe,
      coalesced: alreadyRunning,
      at: Date.now(),
    });
    if (!alreadyRunning) {
      // Upgrade `requested` -> `loading` on the next tick, unless the attempt already settled
      // (a rejected/offline provider can resolve quickly; the guard keeps the terminal state).
      queueMicrotask(() => {
        setState((prev) =>
          prev.runId === runId && prev.phase === 'requested' ? { ...prev, phase: 'loading' } : prev
        );
      });
    }

    void manager.requestHistoricalBackfill(sym, timeframe).then((result: BackfillResult) => {
      setState((prev) =>
        prev.runId === runId
          ? {
              runId,
              phase: result.status,
              symbol: sym,
              timeframe,
              coalesced: alreadyRunning || Boolean(result.coalesced),
              bars: result.bars,
              merged: result.merged,
              error: result.error,
              at: Date.now(),
            }
          : prev
      );
    });
  }, [manager, symbol]);

  const dismiss = useCallback(() => {
    // Bump the id first: an attempt still in flight must not resurrect the line afterwards.
    runIdRef.current += 1;
    setState(INITIAL_BACKFILL_STATE);
  }, []);

  return useMemo(
    () => ({ state, message: backfillMessage(state), busy: isBackfillBusy(state.phase), requestBackfill, dismiss }),
    [state, requestBackfill, dismiss]
  );
}
