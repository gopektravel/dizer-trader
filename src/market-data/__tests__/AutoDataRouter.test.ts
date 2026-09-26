/**
 * M6 — AutoDataRouter deterministic unit tests (fake clock, no network).
 *
 * The router is a NON-React state machine: it keeps one owner per capability and only
 * moves it under strict conditions (hysteresis, failover, recovery dwell, session-aware
 * staleness). These tests drive it purely with synthetic evidence and an injected clock,
 * proving the transitions that the live system cannot demonstrate while markets are closed:
 *  - healthy owner never flaps on score deltas
 *  - failover when request fails / data goes stale / backfill empty
 *  - recovery back to the failed-away home only after a sustained-dwell
 *  - closed-session staleness suspension
 */

import { describe, expect, it } from 'vitest';
import { AutoDataRouter } from '../AutoDataRouter';
import type { AutoRoutingEvidence } from '../CapabilityRouting';
import type { MarketDataProvider } from '../MarketDataProvider';
import type { MarketDataCapabilities } from '../../types/marketData';
import { FakeProvider, makeBar } from './FakeProvider';

const EVIDENCE_NONE: AutoRoutingEvidence = {
  symbolDataAgeMs: null,
  providerDataAgeMs: null,
  stalenessMs: null,
  historicalEmptyMs: null,
  requestError: null,
};

const STALE: AutoRoutingEvidence = {
  ...EVIDENCE_NONE,
  symbolDataAgeMs: 15_000,
  providerDataAgeMs: 15_000,
  stalenessMs: 10_000,
};

const LIVE_AND_FRESH: AutoRoutingEvidence = {
  ...EVIDENCE_NONE,
  symbolDataAgeMs: 300,
  providerDataAgeMs: 300,
  stalenessMs: 10_000,
};

/** Depth-less provider: proves AUTO will never route L2 to a non-declaring feed. */
class DepthlessProvider extends FakeProvider {
  override getCapabilities(): MarketDataCapabilities {
    return { ...super.getCapabilities(), depth: false };
  }
}

function names(providers: Array<MarketDataProvider | null>): Array<string | null> {
  return providers.map((p) => p?.name ?? null);
}

describe('AutoDataRouter selection', () => {
  it('ties prefer the first-declared candidate (deterministic)', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    // Both score 1000 → the earlier-declared candidate (first in array) wins.
    const winner = router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(a);
  });

  it('scores genuine delivery over registration order', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    const winner = router.resolve(
      'quotes',
      [a, b],
      (p) => (p === b ? LIVE_AND_FRESH : EVIDENCE_NONE),
      { live: true }
    );
    expect(winner).toBe(b);
  });

  it('never routes to a disconnected provider', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    a.setConnected(false);
    const winner = router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(b);
  });

  it('never routes L2 (depth) to a provider that does not declare it', () => {
    const router = new AutoDataRouter();
    const noDepth = new DepthlessProvider('NoDepth');
    const full = new FakeProvider('FullDepth');
    const winner = router.resolve('depth', [noDepth, full], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(full);
  });

  it('returns null when no candidate exists at all', () => {
    const router = new AutoDataRouter();
    expect(router.resolve('quotes', [], () => EVIDENCE_NONE, { live: true })).toBeNull();
  });
});

describe('AutoDataRouter hysteresis + failover', () => {
  const staleFor = (a: FakeProvider) => (p: MarketDataProvider) =>
    p === a ? STALE : EVIDENCE_NONE;

  it('a healthy owner STAYS the owner regardless of a rival scoring higher', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true }); // A becomes owner
    // B is now fresher, but A is healthy → A must NOT be displaced (no flapping).
    const winner = router.resolve(
      'quotes',
      [a, b],
      (p) => (p === b ? LIVE_AND_FRESH : EVIDENCE_NONE),
      { live: true }
    );
    expect(winner).toBe(a);
  });

  it('fails over when the owner request actually failed', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    const winner = router.resolve(
      'quotes',
      [a, b],
      (p) => (p === a ? { ...EVIDENCE_NONE, requestError: 'request failed' } : EVIDENCE_NONE),
      { live: true }
    );
    expect(winner).toBe(b);
  });

  it('fails over when the owner feed goes stale during an open session', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    const winner = router.resolve('quotes', [a, b], staleFor(a), { live: true });
    expect(winner).toBe(b);
  });

  it('fails over when the owner recently returned an empty historical backfill', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA', []);
    const b = new FakeProvider('FakeB', [makeBar('AAPL', '1m', 1000)]);
    router.resolve('historicalBars', [a, b], () => EVIDENCE_NONE, { live: true });
    const emptyForA = (p: MarketDataProvider) =>
      p === a ? { ...EVIDENCE_NONE, historicalEmptyMs: Date.now() } : EVIDENCE_NONE;
    const winner = router.resolve('historicalBars', [a, b], emptyForA, { live: true });
    expect(winner).toBe(b);
  });

  it('sole surviving candidate keeps serving even while degraded (honest, never empty)', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    router.resolve('quotes', [a], () => EVIDENCE_NONE, { live: true });
    const winner = router.resolve('quotes', [a], staleFor(a), { live: true });
    expect(winner).toBe(a);
  });

  it('never fails over to an equally-broken rival (no churn between two broken feeds)', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    // Both pick up request errors → both unserviceable. The broken owner must NOT bounce
    // to the equally-broken rival on re-resolve (that churns subscriptions forever);
    // it keeps serving honestly and arms recovery.
    const broken = (p: MarketDataProvider) => ({
      ...EVIDENCE_NONE,
      requestError: `burst failure ${p.name}`,
    });
    // a (owner) breaks → fails over to the still-healthy b.
    const winner1 = router.resolve('quotes', [a, b], (p) => (p === a ? broken(a) : EVIDENCE_NONE), {
      live: true,
    });
    expect(winner1).toBe(b);
    // Now the RIVAL (b) breaks too — owner is b, but a (on home) is no better than b.
    const winner2 = router.resolve('quotes', [a, b], broken, { live: true });
    expect(winner2).toBe(b);
    // And steady-state: repeated re-resolves never flip (deterministic, loop-free).
    expect(router.resolve('quotes', [a, b], broken, { live: true })).toBe(b);
    expect(router.resolve('quotes', [a, b], broken, { live: true })).toBe(b);
  });
});

describe('AutoDataRouter session-aware staleness', () => {
  it('suspends live-staleness failover when the session is CLOSED', () => {
    const router = new AutoDataRouter();
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    // Weekend: every provider reports CLOSED → absence of ticks is expected, no failover.
    const winner = router.resolve('quotes', [a, b], (p) => (p === a ? STALE : EVIDENCE_NONE), {
      live: false,
    });
    expect(winner).toBe(a);
  });
});

describe('AutoDataRouter recovery-dwell', () => {
  const staleFor = (a: FakeProvider) => (p: MarketDataProvider) =>
    p === a ? STALE : EVIDENCE_NONE;

  it('recovers to the failed-away home only after a sustained healthy dwell', () => {
    let now = 0;
    const router = new AutoDataRouter({ recoveryDwellMs: 10_000, now: () => now });
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true }); // A owner
    // A fails → B takes over, A is remembered as home.
    expect(router.resolve('quotes', [a, b], staleFor(a), { live: true })).toBe(b);
    // A healthy again immediately → dwell barely started, stays on B (no bounce).
    now = 1_000;
    expect(router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true })).toBe(b);
    // Still inside the 10 s window: B holds even though A has recovered.
    now = 6_000;
    expect(router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true })).toBe(b);
    // Dwell (started at t=1000) elapsed → AUTO finally returns to A.
    now = 16_000;
    expect(router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true })).toBe(a);
    now = 26_000;
    const winner = router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(a);
  });

  it('A recovery dwelling is interrupted if the home flaps stale mid-dwell', () => {
    let now = 0;
    const router = new AutoDataRouter({ recoveryDwellMs: 10_000, now: () => now });
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    router.resolve('quotes', [a, b], staleFor(a), { live: true }); // → B
    // Healthy for a bit...
    now = 4_000;
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    // ...then flaps stale BEFORE dwell, resetting the clock.
    now = 5_000;
    router.resolve('quotes', [a, b], staleFor(a), { live: true });
    // Even far after the original dwell would have elapsed, the reset means: still B.
    now = 20_000;
    const winner = router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(b);
  });

  it('recovers to the home that FULLY DISCONNECTED after it reconnects and dwells', () => {
    let now = 0;
    const router = new AutoDataRouter({ recoveryDwellMs: 10_000, now: () => now });
    const a = new FakeProvider('FakeA');
    const b = new FakeProvider('FakeB');
    router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true }); // A owner
    // A hard-disconnects → disappears from candidates → B takes over.
    a.setConnected(false);
    expect(router.resolve('quotes', [b], () => EVIDENCE_NONE, { live: true })).toBe(b);
    // Reconnects but ONLY a tick later — must not bounce instantly.
    now = 1_000;
    a.setConnected(true);
    expect(router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true })).toBe(b);
    // Dwell elapsed on the healthy home → AUTO returns to A.
    now = 21_000;
    const winner = router.resolve('quotes', [a, b], () => EVIDENCE_NONE, { live: true });
    expect(winner).toBe(a);
  });
});

describe('AutoDataRouter rank ordering', () => {
  it('orders candidates by score, ties by registration order', () => {
    const router = new AutoDataRouter();
    const stale = new FakeProvider('Stale');
    const fresh = new FakeProvider('Fresh');
    const ordered = router.rank(
      'quotes',
      [stale, fresh],
      (p) => (p === fresh ? LIVE_AND_FRESH : EVIDENCE_NONE)
    );
    expect(names(ordered)).toEqual(['Fresh', 'Stale']);
  });
});