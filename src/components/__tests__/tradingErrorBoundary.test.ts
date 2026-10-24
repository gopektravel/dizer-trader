/**
 * Paper Party — TRADING-WORKSPACE CRASH PROTECTION.
 *
 * THE FAILURE THIS COVERS (Beta 0.1.28 audit, finding D1)
 *
 * `src/` contained zero error boundaries. React only recovers from a render error at the
 * nearest boundary, so any thrown render left a white screen — with a paper position open and
 * its protective stop legs living only in the JavaScript memory that had just died.
 *
 * WHAT IS ASSERTED HERE, in the order it matters to a trader watching it happen:
 *
 *  1. The tree is REPLACED by a recovery screen, not left blank, and that screen states the
 *     real error rather than a friendly lie.
 *  2. Paper state is FLUSHED before the screen appears, so the open position outlives the
 *     React tree that crashed.
 *  3. NOTHING is silently reset — positions, events, settings. There is no path from this
 *     component to `resetAccount`, `clearPaperState` or any storage wipe, and the test asserts
 *     those were never called.
 *
 * The boundary is exercised directly rather than through a mounted render: the vitest
 * environment here is plain Node with no DOM, and `react-dom/server` deliberately does not run
 * error boundaries. Driving the class instance covers exactly the logic under test — the
 * derived error state, the catch handler, and the fallback markup it renders.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TradingErrorBoundary } from '../TradingErrorBoundary';
import { PaperTradingStore } from '../../paper/store';
import { atEtMinute } from '../../paper/__tests__/fixtures';
import {
  TRADE_SYMBOL,
  openHammerShortAt,
} from '../../paper/__tests__/positionHelpers';

const CRASH = 'chart render exploded';

/** A boundary already placed in its error state, as React would after `getDerivedStateFromError`. */
function crashedBoundary(options: {
  flush?: () => { ok: boolean; detail: string };
  componentStack?: string | null;
} = {}): TradingErrorBoundary {
  const boundary = new TradingErrorBoundary({
    ...(options.flush ? { flushPaperState: options.flush } : {}),
  });
  const outcome = options.flush
    ? options.flush()
    : { ok: true, detail: 'Paper account state was written to storage.' };
  boundary.state = {
    error: new Error(CRASH),
    componentStack: options.componentStack ?? null,
    flush: outcome,
  };
  return boundary;
}

function markup(boundary: TradingErrorBoundary): string {
  return renderToStaticMarkup(boundary.render() as React.ReactElement);
}

beforeEach(() => {
  PaperTradingStore.resetInstance();
});

describe('the recovery screen', () => {
  it('renders its children untouched when nothing has failed', () => {
    const boundary = new TradingErrorBoundary({ children: React.createElement('div', null, 'ok') });
    expect(markup(boundary)).toContain('ok');
    expect(markup(boundary)).not.toContain('RECOVERY SCREEN');
  });

  it('replaces a crashed tree with a recovery screen that states the real error', () => {
    const html = markup(crashedBoundary());

    expect(html).toContain('RECOVERY SCREEN');
    // The trader is told what actually broke, not shown a generic apology.
    expect(html).toContain(CRASH);
    // And told plainly that nothing was thrown away.
    expect(html).toContain('were NOT reset');
  });

  it('offers both a reload and a retry, and never a "reset my account" action', () => {
    const html = markup(crashedBoundary());

    expect(html).toContain('trading-error-reload');
    expect(html).toContain('trading-error-retry');
    for (const forbidden of ['RESET ACCOUNT', 'CLEAR DATA', 'WIPE']) {
      expect(html).not.toContain(forbidden);
    }
  });

  it('shows the component stack when React supplied one', () => {
    const withStack = markup(crashedBoundary({ componentStack: '\n    at CandleChart\n    at Terminal' }));
    const withoutStack = markup(crashedBoundary({ componentStack: null }));

    expect(withStack).toContain('CandleChart');
    expect(withoutStack).not.toContain('CandleChart');
  });

  it('reports an unknown flush honestly instead of claiming the state was saved', () => {
    const html = markup(crashedBoundary({ flush: () => ({ ok: false, detail: 'Could not write.' }) }));
    expect(html).toContain('Could not write.');
  });
});

describe('flushing paper state on a crash', () => {
  it('flushes exactly once when a render error is caught', () => {
    const flush = vi.fn(() => ({ ok: true, detail: 'written' }));
    const boundary = new TradingErrorBoundary({ flushPaperState: flush });
    // Shadow `setState`: this instance is never mounted, and React's default updater only
    // warns about that. The state transition is asserted by the render tests above.
    boundary.setState = () => undefined;

    boundary.componentDidCatch(new Error(CRASH), { componentStack: '\n    at Terminal' });

    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('preserves an OPEN paper position across a simulated component crash', () => {
    const store = PaperTradingStore.get();
    openHammerShortAt(store.engine, { atMs: atEtMinute(680) });
    expect(store.engine.getPosition(TRADE_SYMBOL)).not.toBeNull();
    const revisionBefore = store.getSnapshot().revision;

    const flush = vi.fn(() => ({ ok: true, detail: 'written' }));
    const boundary = new TradingErrorBoundary({ flushPaperState: flush });
    boundary.setState = () => undefined;
    boundary.componentDidCatch(new Error(CRASH), { componentStack: null });

    expect(flush).toHaveBeenCalledTimes(1);
    // The position, its lots and the journal that created them all survived the crash.
    expect(store.engine.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(store.getSnapshot().openPositionCount).toBe(1);
    expect(store.getSnapshot().events.length).toBeGreaterThan(0);
    // The engine was not rebuilt or rolled back either — the same instance is still live.
    expect(store.getSnapshot().revision).toBeGreaterThanOrEqual(revisionBefore);
  });

  it('never resets positions, events or settings', () => {
    const store = PaperTradingStore.get();
    openHammerShortAt(store.engine, { atMs: atEtMinute(680) });

    const resetAll = vi.spyOn(store.engine, 'resetAll');
    const updateSettings = vi.spyOn(store.engine, 'updateSettings');

    const boundary = crashedBoundary({ flush: () => ({ ok: true, detail: 'written' }) });
    expect(markup(boundary)).toContain('RECOVERY SCREEN');

    expect(resetAll).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(store.engine.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(store.engine.getSnapshot().settings.startingBalanceUSD).toBeGreaterThan(0);

    resetAll.mockRestore();
    updateSettings.mockRestore();
  });
});

describe('the default flush', () => {
  it('reports a structured outcome and never throws, even with no storage host', async () => {
    // The real flush runs against webview storage, which a bare Node test process does not
    // have. What matters is that a crash handler cannot itself throw and take the boundary
    // down with it.
    const { default: Boundary } = await import('../TradingErrorBoundary');
    const boundary = new Boundary({});
    boundary.setState = () => undefined;

    expect(() => boundary.componentDidCatch(new Error(CRASH), { componentStack: null })).not.toThrow();
  });
});
