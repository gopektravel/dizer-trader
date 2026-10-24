/**
 * Paper Party — Ctrl+B BACKFILL FEEDBACK: the four required states, as pure strings.
 *
 * The state machine is deliberately a pure function of `HistoricalBackfillState`, so the
 * exact wording a user sees is asserted directly rather than inferred from a rendered DOM
 * (this suite runs without one). What is covered here:
 *
 *  - SUCCESS      "Backfill completed" with the REAL bar/merge counts.
 *  - FAILURE      "Backfill failed" carrying the provider's own error, verbatim.
 *  - REPEATED     a duplicate press reports the ALREADY RUNNING attempt, not a new one.
 *  - UNAVAILABLE  a provider that honestly has no history is reported as an empty COMPLETED
 *                 request — never as a failure, and never as data that does not exist.
 *  - SCOPE        the hook observes the manager only; it can never touch chart view state.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BACKFILL_TIMEFRAME,
  INITIAL_BACKFILL_STATE,
  backfillMessage,
  isBackfillBusy,
  type HistoricalBackfillState,
} from '../useHistoricalBackfill';

const ROOT = join(__dirname, '..', '..', '..');
const HOOK = readFileSync(join(ROOT, 'src', 'hooks', 'useHistoricalBackfill.ts'), 'utf8');
const WORKSPACE = readFileSync(
  join(ROOT, 'src', 'components', 'workspace', 'DizerWorkspace.tsx'),
  'utf8'
);

function state(overrides: Partial<HistoricalBackfillState> = {}): HistoricalBackfillState {
  return {
    ...INITIAL_BACKFILL_STATE,
    runId: 1,
    symbol: 'AAPL',
    timeframe: BACKFILL_TIMEFRAME,
    at: 1,
    ...overrides,
  };
}

describe('backfill feedback labels', () => {
  it('says nothing while idle', () => {
    expect(backfillMessage(INITIAL_BACKFILL_STATE)).toBeNull();
  });

  it('reports REQUESTED the instant the key lands', () => {
    expect(backfillMessage(state({ phase: 'requested' }))).toBe('Backfill requested — AAPL 1m');
    expect(backfillMessage(state({ phase: 'requested' }))).toContain('Backfill requested');
  });

  it('reports LOADING while the attempt runs', () => {
    const message = backfillMessage(state({ phase: 'loading' }));
    expect(message).toContain('Loading');
    expect(message).toContain('AAPL 1m');
  });

  it('reports a repeated press as the attempt ALREADY RUNNING (no duplicate request)', () => {
    const message = backfillMessage(state({ phase: 'loading', coalesced: true }));
    expect(message).toContain('Loading');
    expect(message).toContain('already running');
  });

  it('reports COMPLETED with the bars actually delivered and held', () => {
    expect(backfillMessage(state({ phase: 'completed', bars: 512, merged: 6_401 }))).toBe(
      'Backfill completed — 512 bars (6401 in series) for AAPL 1m'
    );
  });

  it('reports genuinely UNAVAILABLE history as a completed request that found no data', () => {
    const message = backfillMessage(state({ phase: 'empty', bars: 0, merged: 6_401 }));
    expect(message).toContain('no historical data available');
    expect(message).toContain('AAPL 1m');
    // Honest about the provider's answer: not a success with invented candles, and not an
    // error either — there simply is no history to give.
    expect(message).not.toContain('failed');
    expect(message).not.toContain('NaN');
  });

  it('reports FAILURE with the provider error when there is one, and a reason when not', () => {
    expect(backfillMessage(state({ phase: 'failed', error: 'rate limited by provider' }))).toBe(
      'Backfill failed — rate limited by provider'
    );
    expect(backfillMessage(state({ phase: 'failed' }))).toBe(
      'Backfill failed — historical data unavailable for AAPL 1m'
    );
  });

  it('marks only the in-flight phases as busy', () => {
    expect(isBackfillBusy('idle')).toBe(false);
    expect(isBackfillBusy('requested')).toBe(true);
    expect(isBackfillBusy('loading')).toBe(true);
    expect(isBackfillBusy('completed')).toBe(false);
    expect(isBackfillBusy('empty')).toBe(false);
    expect(isBackfillBusy('failed')).toBe(false);
  });

  it('targets the 1m historical channel, which is the one coverage and status track', () => {
    expect(BACKFILL_TIMEFRAME).toBe('1m');
  });
});

describe('backfill hook — single-flight and state hygiene (source contract)', () => {
  it('asks the manager SYNCHRONOUSLY whether one is already running, before awaiting', () => {
    const inFlightAt = HOOK.indexOf('manager.isBackfillInFlight(sym, timeframe)');
    const requestAt = HOOK.indexOf('manager.requestHistoricalBackfill(sym, timeframe)');
    expect(inFlightAt).toBeGreaterThan(-1);
    expect(requestAt).toBeGreaterThan(inFlightAt);
    // ...and the duplicate answer becomes immediate feedback rather than a second request.
    expect(HOOK).toContain("phase: alreadyRunning ? 'loading' : 'requested'");
  });

  it('ignores a stale attempt so an older press can never overwrite a newer status', () => {
    expect(HOOK).toContain('prev.runId === runId');
    expect(HOOK.split('prev.runId === runId').length - 1).toBeGreaterThanOrEqual(2);
    // Dismiss must invalidate anything still in flight for the same reason.
    const dismissAt = HOOK.indexOf('const dismiss = useCallback');
    expect(HOOK.slice(dismissAt)).toContain('runIdRef.current += 1;');
  });

  it('observes the manager ONLY — it can never reset zoom, panes, levels or paper state', () => {
    // Comments are stripped first: the contract is about what the CODE can reach, and the
    // file's own documentation is precisely where those words are explained.
    const code = HOOK.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const forbidden = [
      /\.zoom\(/,
      /\.scroll/,
      /keyLevel/i,
      /paper/i,
      /pane/i,
      /layout/i,
      /indicator/i,
      /activateSelection/,
      /synchronizeWatchedSymbols/,
      /setSymbol/,
    ];
    for (const pattern of forbidden) expect(code).not.toMatch(pattern);
    // The only manager surface it touches is the two calls it exists for.
    expect(HOOK).toContain('manager.isBackfillInFlight(');
    expect(HOOK).toContain('manager.requestHistoricalBackfill(');
  });
});

describe('backfill feedback is rendered as a status line, not a dialog', () => {
  it('uses a polite live region so a retry never disturbs the charts', () => {
    expect(WORKSPACE).toContain('role="status"');
    expect(WORKSPACE).toContain('aria-live="polite"');
    expect(WORKSPACE).toContain('data-phase={backfill.state.phase}');
  });

  it('exposes a manual RETRY and a dismiss without ever blocking a press', () => {
    expect(WORKSPACE).toContain('onClick={backfill.requestBackfill}');
    expect(WORKSPACE).toContain('onClick={backfill.dismiss}');
    // Deliberately NOT disabled while busy: Ctrl+B during a run must report the running
    // attempt's status, and a disabled button would hide that affordance.
    expect(WORKSPACE).not.toContain('disabled={backfill.busy}');
  });
});
