/**
 * HISTORICAL OWNERSHIP STABILITY — the anti-flip-flap contract.
 *
 * Measured defect: 27 Moomoo ↔ Webull historical ownership flips in 75 s. Root cause, proven
 * from the runtime trace rather than from source reading: TWO authorities wrote
 * `historicalBars`. `AutoDataRouter` kept its own `current` slot from an evidence-based pick,
 * while the seed pipeline independently adopted the MEASURED fast-paint winner. Every 5 s
 * AUTO recheck saw them disagree and re-proposed the router's stale pick, re-seeding a chart
 * that was already healthy. The ownership gate now lets a healthy canonical owner keep the
 * capability unless the incumbent genuinely FAILS, and the seed's measured adoption writes
 * the router's slot so there is one authority.
 *
 * Everything here drives the REAL manager. Fake timers own `Date.now()` so staleness,
 * ownership dwell and freshness windows are exercised deterministically.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, MarketDataCapabilities, Timeframe } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';
const FULL_CAPS: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true
};

/** A full dense ET session (04:00-20:00) for `day` of 2026-09, stamped for `symbol`. */
function denseDayBars(source: string, day: number, symbol: string = SYM): CandleBar[] {
  const bars: CandleBar[] = [];
  for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
    bars.push({
      symbol,
      timeframe: '1m',
      timestamp: etWallToMs(2026, 9, day, Math.floor(minute / 60), minute % 60, 'America/New_York'),
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 500,
      source
    });
  }
  return bars;
}

function denseDaysBars(source: string, days: number[], symbol: string = SYM): CandleBar[] {
  return days.flatMap((day) => denseDayBars(source, day, symbol));
}

/** Ten deep sessions plus the most recent complete one and the live one: adequate + complete. */
const GOOD_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21];

/**
 * A provider whose behaviour the test controls: what it serves, whether it is connected,
 * whether its 1m request throws, how fast it answers, and how many times it was asked.
 */
class ControllableFake extends FakeProvider {
  fastCalls = 0;
  overrideBars: CandleBar[] | null = null;
  connected = true;
  failRequests = false;
  delayMs = 0;

  constructor(
    name: string,
    private readonly bars: CandleBar[]
  ) {
    super(name, []);
  }

  override getStatus() {
    return { ...super.getStatus(), connected: this.connected };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...FULL_CAPS };
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m') return [];
    this.fastCalls += 1;
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.failRequests) throw new Error(`${this.name} historical request failed`);
    let out = this.overrideBars ?? this.bars;
    if (startIso && endIso) {
      const start = Date.parse(startIso);
      const end = Date.parse(endIso);
      out = out.filter((bar) => bar.timestamp >= start && bar.timestamp <= end);
    }
    return out;
  }

  override async getDaySnapshot(): Promise<null> {
    return null;
  }
}

/** Re-runs the exact path `recheckAutoRouting` uses: re-evaluate and re-apply ownership. */
async function runAutoRecheck(mgr: MarketDataSubscriptionManager): Promise<void> {
  const self = mgr as unknown as {
    recheckAutoRouting(): void;
    reapplyHistorical(): Promise<void>;
  };
  self.recheckAutoRouting();
  // `recheckAutoRouting` fires `reapplyHistorical` without awaiting it, so await the
  // re-evaluation itself: the ownership decision is made synchronously in its loop, but the
  // re-seed it may start must be given a chance to run.
  await self.reapplyHistorical();
  await vi.advanceTimersByTimeAsync(5);
  await Promise.resolve();
}

/**
 * Counts ACCEPTED ownership transitions by watching the runtime log.
 *
 * Sampling `owner()` after each recheck is NOT sufficient to detect flip-flop: without the
 * gate the switch is accepted and then immediately undone by the re-seed, so consecutive
 * samples can look stable while a real churn happened underneath. The invariant is about
 * transitions, so they are counted directly.
 */
function countAcceptedSwitches(captured: string[]): number {
  return captured.filter((line) => line.includes('historical_reroute') && line.includes('ACCEPT')).length;
}

/** Canonical historical provider as routing reports it. */
function owner(mgr: MarketDataSubscriptionManager): string | null {
  return (
    mgr.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier ?? null
  );
}

function sources(mgr: MarketDataSubscriptionManager): (string | undefined)[] {
  return mgr.getBarSeries(SYM, '1m').map((bar) => bar.source);
}

let manager: MarketDataSubscriptionManager | undefined;
let captured: string[] = [];
let logSpy: ReturnType<typeof vi.spyOn> | undefined;

afterEach(async () => {
  if (manager) await manager.resetForTest();
  manager = undefined;
  logSpy?.mockRestore();
  logSpy = undefined;
  captured = [];
  vi.useRealTimers();
});

/** Captures the manager's runtime log so ownership transitions can be counted. */
function captureLogs(): string[] {
  captured = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    captured.push(args.map((arg) => String(arg)).join(' '));
  });
  return captured;
}

/** Fixed "now": Monday 2026-09-21 12:00 ET, inside a running REGULAR session. */
function fixedNow(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
}

describe('historical ownership: a healthy canonical owner is not flipped by a wobble', () => {
  it('Moomoo healthy, Webull healthy, tiny score oscillations -> no flip', async () => {
    fixedNow();
    const logs = captureLogs();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    // Moomoo registers first so it wins the fast race and becomes canonical.
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // Oscillate the rival's freshness/registration pressure for well over the 75 s workload
    // that produced 27 flips. Coverage is identical, so nothing should move.
    for (let i = 0; i < 15; i += 1) {
      webull.delayMs = i % 2 === 0 ? 0 : 40;
      await runAutoRecheck(manager);
      expect(owner(manager)).toBe('Moomoo/OpenD');
    }
    // The chart was never cleared or re-sourced.
    expect(sources(manager).length).toBeGreaterThan(0);
    expect(sources(manager).every((source) => source === 'Moomoo/OpenD')).toBe(true);
    // THE INVARIANT: zero accepted ownership transitions across the whole wobble workload.
    expect(countAcceptedSwitches(logs)).toBe(0);
  }, 30_000);

  it('Webull healthy, Moomoo healthy, tiny score oscillations -> no flip', async () => {
    fixedNow();
    const logs = captureLogs();
    const registry = new MarketDataProviderRegistry();
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    // Webull registers first, so Webull is the canonical owner and must be the one protected.
    registry.register(webull);
    registry.register(moomoo);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Webull');

    for (let i = 0; i < 15; i += 1) {
      moomoo.delayMs = i % 2 === 0 ? 0 : 40;
      await runAutoRecheck(manager);
      expect(owner(manager)).toBe('Webull');
    }
    expect(sources(manager).every((source) => source === 'Webull')).toBe(true);
    expect(countAcceptedSwitches(logs)).toBe(0);
  }, 30_000);

  /**
   * THE GATE ITSELF, isolated from the single-authority sync.
   *
   * `adoptOwner` stops the two authorities diverging in the first place, which is why most of
   * these scenarios never even reach the gate. To prove the gate independently, this
   * reconstructs the exact live precondition — the router's ownership slot naming a DIFFERENT
   * provider than the canonical series — and then asserts the gate refuses to act on it.
   * Removing the gate's rejection must fail this test.
   */
  it('rejects a router proposal that contradicts a healthy canonical owner', async () => {
    fixedNow();
    const logs = captureLogs();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // Reproduce the divergence: the router's slot points at Webull while the canonical,
    // healthy, adequate series is Moomoo's. This is precisely the state the 75 s trace showed
    // (`canonicalSource=Moomoo/OpenD` while the router proposed Webull).
    const internals = manager as unknown as {
      autoRouter: { adoptOwner(capability: string, provider: unknown): void };
    };
    internals.autoRouter.adoptOwner('historicalBars', webull);

    const acceptedBefore = countAcceptedSwitches(logs);
    await runAutoRecheck(manager);

    // The healthy canonical owner kept the capability...
    expect(owner(manager)).toBe('Moomoo/OpenD');
    expect(sources(manager).every((source) => source === 'Moomoo/OpenD')).toBe(true);
    // ...no ownership transition was accepted...
    expect(countAcceptedSwitches(logs)).toBe(acceptedBefore);
    // ...and the rejection is reported with its reason, for the trace.
    expect(logs.some((line) => line.includes('REJECT') && line.includes('Webull'))).toBe(true);
  }, 30_000);

  it('a challenger that is faster but historically INADEQUATE never takes ownership', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const good = new ControllableFake('Good', denseDaysBars('Good', GOOD_DAYS));
    // Thin: real bars, but only the live session, so it is genuinely un-paintable.
    const thin = new ControllableFake('Thin', denseDayBars('Thin', 21).slice(0, 8));
    registry.register(good);
    registry.register(thin);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Good');

    // The thin provider is now the FASTEST responder. Speed must not buy canonical history.
    thin.delayMs = 0;
    good.delayMs = 5_000;
    for (let i = 0; i < 6; i += 1) {
      await runAutoRecheck(manager);
      expect(owner(manager)).toBe('Good');
    }
    expect(sources(manager).every((source) => source === 'Good')).toBe(true);
  }, 30_000);
});

describe('historical ownership: failover still works (stability must not block it)', () => {
  it('incumbent DISCONNECTS -> immediate legitimate switch', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // The incumbent is genuinely gone.
    moomoo.connected = false;
    await runAutoRecheck(manager);

    expect(owner(manager)).toBe('Webull');
    await vi.advanceTimersByTimeAsync(200);
    expect(sources(manager).some((source) => source === 'Webull')).toBe(true);
  }, 30_000);

  it('incumbent historical request FAILS -> legitimate switch', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // The failure is only EVIDENCE once a real request is issued. A canonical series is
    // re-validated once it ages past the capability's own staleness window
    // (`STALE_AFTER_MS.historicalBars` = 300 s); before that it is still legitimately healthy.
    moomoo.failRequests = true;
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager);
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager);

    expect(owner(manager)).toBe('Webull');
  }, 30_000);

  it('incumbent returns an EMPTY backfill -> legitimate switch', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // Moomoo stays connected but stops delivering history. The gate cannot know that until a
    // real request is made, so let the staleness window (300s) expire: that forces the
    // revalidation probe, which is where the empty delivery becomes evidence.
    moomoo.overrideBars = [];
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager);
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager);

    expect(owner(manager)).toBe('Webull');
  }, 30_000);

  it('a challenger with MATERIALLY better measured coverage does take ownership', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    // The incumbent serves a thin-but-real series; the challenger a full 12-session one.
    const incumbent = new ControllableFake('Thin', denseDaysBars('Thin', [17, 18, 21]));
    const challenger = new ControllableFake('Rich', denseDaysBars('Rich', GOOD_DAYS));
    registry.register(challenger);
    registry.register(incumbent);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    // The richer provider wins the race outright here, so prove the controlled path instead:
    // force the thinner provider to own, then let the richer one prove itself.
    const internals = manager as unknown as {
      intradayHistoryProviderBySymbol: Map<string, unknown>;
      historicalCoverageScores: Map<string, Map<string, number>>;
      autoRouter: { adoptOwner(c: string, p: unknown): void };
      router: { get(name: string): unknown };
      subscriptions: Map<string, Map<string, unknown>>;
    };
    const thin = internals.router.get('Thin') as ControllableFake;
    const rich = internals.router.get('Rich') as ControllableFake;
    internals.intradayHistoryProviderBySymbol.set(SYM, thin);
    internals.subscriptions.get(SYM)?.set('historicalBars', thin);
    internals.autoRouter.adoptOwner('historicalBars', thin);
    // Recorded coverage: thin measurably worse than rich (the real 0..100 coverage model).
    internals.historicalCoverageScores.set(
      SYM,
      new Map([
        ['Thin', 25],
        ['Rich', 100]
      ])
    );

    expect(owner(manager)).toBe('Thin');
    await runAutoRecheck(manager);

    expect(owner(manager)).toBe('Rich');
    expect(rich.fastCalls).toBeGreaterThan(0);
  }, 30_000);
});

describe('historical ownership: pins, release, and late losers', () => {
  it('a manual pin takes ownership immediately, bypassing the anti-flap gate', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Moomoo/OpenD');

    // The user names the other provider. It must win NOW, even though Moomoo is healthy and
    // equally well covered — the gate protects AUTO from wobbling, not the user.
    await manager.setBarsOverride('Webull');
    expect(owner(manager)).toBe('Webull');
  }, 30_000);

  it('releasing the pin back to AUTO resumes normal ownership rules (no ping-pong)', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', GOOD_DAYS));
    const webull = new ControllableFake('Webull', denseDaysBars('Webull', GOOD_DAYS));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    await manager.setBarsOverride('Webull');
    expect(owner(manager)).toBe('Webull');

    // Back to AUTO: the canonical owner is settled by measurement and must then HOLD.
    await manager.setBarsOverride('AUTO');
    const settled = owner(manager);
    expect(settled).not.toBeNull();
    for (let i = 0; i < 10; i += 1) {
      await runAutoRecheck(manager);
      expect(owner(manager)).toBe(settled);
    }
  }, 30_000);

  it('a late LOSING probe completing after the winner cannot steal ownership', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const winner = new ControllableFake('Winner', denseDaysBars('Winner', GOOD_DAYS));
    // Slower, so it is still in flight when the winner settles and paints.
    const loser = new ControllableFake('Loser', denseDaysBars('Loser', GOOD_DAYS));
    loser.delayMs = 400;
    registry.register(loser); // registry order favours the LOSER
    registry.register(winner);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe('Winner');

    // Let the straggler actually finish its request.
    await vi.advanceTimersByTimeAsync(600);
    await runAutoRecheck(manager);

    expect(owner(manager)).toBe('Winner');
    expect(sources(manager).every((source) => source === 'Winner')).toBe(true);
  }, 30_000);

  it('a symbol change with an outstanding probe does not contaminate the new symbol', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const slow = new ControllableFake('Slow', denseDaysBars('Slow', GOOD_DAYS, 'AAA'));
    slow.delayMs = 500;
    const quick = new ControllableFake('Quick', denseDaysBars('Quick', GOOD_DAYS, 'BBB'));
    registry.register(slow);
    registry.register(quick);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50
    });

    // Symbol A leaves a probe in flight...
    const watchA = manager.watchSymbol('AAA');
    await vi.advanceTimersByTimeAsync(10);
    // ...and B is selected before A's slow probe settles.
    await manager.watchSymbol('BBB');
    await vi.advanceTimersByTimeAsync(10);
    await watchA.catch(() => undefined);

    // A's late response must not paint into B, and B must be single-source.
    const bSeries = manager.getBarSeries('BBB', '1m');
    expect(bSeries.every((bar) => bar.symbol === 'BBB')).toBe(true);
    expect(new Set(bSeries.map((bar) => bar.source)).size).toBeLessThanOrEqual(1);
    // A must not have adopted B's provider as its own canonical owner.
    expect(manager.getHistoricalCoverage('BBB')?.provider).toBe('Quick');
  }, 30_000);
});
