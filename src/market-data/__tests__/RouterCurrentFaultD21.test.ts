/**
 * D21 — ROUTER RE-SELECTS A TRANSPORT-FAULTED PROVIDER.
 *
 * MEASURED DEFECT: after the historical-ownership gate correctly yielded `Moomoo → Webull` on a
 * transport fault, the faulted Moomoo was re-selected. Two independent causes, both fixed here:
 *
 *  1. `AutoDataRouter.isServiceable` never consulted provider health. For `historicalBars` it
 *     checked only request errors, empty backfills and live staleness, so a provider carrying a
 *     hard `TRANSPORT_ERROR` was still judged SERVICEABLE and the hysteresis branch ("a healthy
 *     owner STAYS the owner") kept it forever.
 *
 *     This created a circular routing trap. The incumbent's `+400` "delivered for this symbol"
 *     and `+500` "producing fresh data" bonuses both derive from `lastDataAtBySymbol`, which is
 *     only non-null WHILE THE PROVIDER IS THE OWNER. So the faulted incumbent scored
 *     `1000 + 400 + 500 - 500 = 1400` against a never-delivered challenger's `1000`. The fault
 *     penalty WAS applied; it was simply swamped by +900 of incumbent-only bonuses that the
 *     challenger could not earn, because earning them required first being selected, and
 *     selection required having delivered.
 *
 *  2. Even once the router resolved correctly, the SEED re-adopted the measured fast winner
 *     (Moomoo, which still had usable history) into the canonical slot and called `adoptOwner`,
 *     silently reversing the ownership gate's decision.
 *
 * The semantic contract: historical success is evidence of CAPABILITY, not of CURRENT HEALTH.
 * A provider that delivered an hour ago and then lost its transport is not currently
 * serviceable, and past delivery must not outvote a current hard fault. Recovery remains
 * evidence-driven: as soon as the fault clears, the provider is a normal candidate again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, MarketDataCapabilities, MarketDataProviderStatus } from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';
const MOOMOO = 'Moomoo/OpenD';
const WEBULL = 'Webull';

const FULL_CAPS: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true,
};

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
      source,
    });
  }
  return bars;
}

function denseDaysBars(source: string, days: number[], symbol: string = SYM): CandleBar[] {
  return days.flatMap((day) => denseDayBars(source, day, symbol));
}

const GOOD_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21];

class RouterFake extends FakeProvider {
  patch: Partial<MarketDataProviderStatus> = {};
  /** When false, the provider serves no historical bars (never delivered for the symbol). */
  servesHistory = true;

  constructor(name: string, private readonly bars: CandleBar[]) {
    super(name, []);
  }

  override getStatus(): MarketDataProviderStatus {
    return { ...super.getStatus(), ...this.patch };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...FULL_CAPS };
  }

  override async getHistoricalBars(_symbol: string, timeframe: string): Promise<CandleBar[]> {
    if (timeframe !== '1m' && timeframe !== 'D') return [];
    return this.servesHistory ? this.bars : [];
  }

  override async getDaySnapshot(): Promise<null> {
    return null;
  }

  /** A genuine transport/provier fault, as the real provider records it. */
  fault(message = 'Network interruption.', state: 'TRANSPORT_ERROR' | 'PROVIDER_ERROR' = 'TRANSPORT_ERROR'): void {
    this.patch = { errorMessage: message, healthState: state, healthRetryable: true };
  }

  /** Recovery: the fault clears and the provider is healthy again. */
  recover(): void {
    this.patch = {};
  }

  /** D18: a session decline is NOT a fault. */
  sessionDecline(scope: string = 'depth'): void {
    this.patch = {
      healthState: 'NOT_ELIGIBLE_THIS_SESSION',
      healthScope: scope as never,
      healthRetryable: true,
    };
  }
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

function captureLogs(): string[] {
  captured = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    captured.push(args.map((arg) => String(arg)).join(' '));
  });
  return captured;
}

function fixedNow(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
}

/** Moomoo registered first (incumbent), Webull as the challenger. */
function build(): { moomoo: RouterFake; webull: RouterFake } {
  const registry = new MarketDataProviderRegistry();
  const moomoo = new RouterFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS));
  const webull = new RouterFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS));
  registry.register(moomoo);
  registry.register(webull);
  manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
    fastPatienceMs: 50,
  });
  return { moomoo, webull };
}

function internals(mgr: MarketDataSubscriptionManager) {
  return mgr as unknown as {
    autoRouter: { adoptOwner(capability: string, provider: unknown): void; owner(c: string): unknown };
    recheckAutoRouting(): void;
    reapplyHistorical(): Promise<void>;
    refreshBarsSeed(sym: string): Promise<void>;
    resolveCapabilityProvider(c: string, s: string): { name: string } | null;
    providerCapabilityErrors: Map<unknown, Map<string, Record<string, string>>>;
    recordProviderError(p: unknown, s: string, c: string, m: string): void;
  };
}

/** One full AUTO cycle: recheck -> reapply -> seed settle. */
async function autoCycle(mgr: MarketDataSubscriptionManager): Promise<void> {
  const self = internals(mgr);
  self.recheckAutoRouting();
  await self.reapplyHistorical();
  await vi.advanceTimersByTimeAsync(20);
}

function owner(mgr: MarketDataSubscriptionManager): string | null {
  return (
    mgr.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier ?? null
  );
}

function resolved(mgr: MarketDataSubscriptionManager): string | null {
  return internals(mgr).resolveCapabilityProvider('historicalBars', SYM)?.name ?? null;
}

// ---------------------------------------------------------------------------
// A–E — fault classes
// ---------------------------------------------------------------------------

describe('D21 current-fault routing', () => {
  it('A. healthy incumbent with delivery history vs healthy challenger -> no unnecessary flip', async () => {
    fixedNow();
    const logs = captureLogs();
    const { webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // Two genuinely healthy providers. The anti-flap hysteresis must keep the incumbent.
    for (let i = 0; i < 8; i += 1) {
      internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
      await autoCycle(manager!);
      expect(owner(manager!)).toBe(MOOMOO);
    }
    expect(logs.filter((l) => l.includes('ACCEPT')).length).toBe(0);
  }, 30_000);

  it('B. TRANSPORT_ERROR incumbent with delivery history -> challenger wins and REMAINS owner', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    moomoo.fault('Network interruption.', 'TRANSPORT_ERROR');
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);

    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
    expect(resolved(manager!)).toBe(WEBULL);

    // THE D21 INVARIANT: the next pass must NOT restore the faulted incumbent.
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
    expect(resolved(manager!)).toBe(WEBULL);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
    expect(resolved(manager!)).toBe(WEBULL);
  }, 30_000);

  it('C. PROVIDER_ERROR incumbent with delivery history -> challenger can win', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    moomoo.fault('MOOMOO — LOGIN REQUIRED', 'PROVIDER_ERROR');
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);

    expect(owner(manager!)).toBe(WEBULL);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);

  it('D. disconnected incumbent -> challenger can win', async () => {
    fixedNow();
    const { moomoo } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    moomoo.setConnected(false);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);

  it('E. NOT_ELIGIBLE_THIS_SESSION is NOT a fault -> D18 semantics preserved, no failover', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A session decline, even with the challenger proposed, must not trigger a failover.
    moomoo.sessionDecline('depth');
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);

    expect(owner(manager!)).toBe(MOOMOO);
    expect(resolved(manager!)).toBe(MOOMOO);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// F–G — capability scoping (preserves the 1m attribution fix)
// ---------------------------------------------------------------------------

describe('D21 capability scoping', () => {
  it('F. streamingBars-only failure -> historical ownership unaffected', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A fault explicitly SCOPED to streamingBars must not make the provider unserviceable for
    // historicalBars.
    moomoo.patch = {
      errorMessage: 'live bar channel failed',
      healthState: 'CAPABILITY_ERROR',
      healthScope: 'streamingBars',
      healthRetryable: false,
    };
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);

    expect(owner(manager!)).toBe(MOOMOO);
    expect(resolved(manager!)).toBe(MOOMOO);
  }, 30_000);

  it('G. historicalBars genuine failure -> historical gate can yield', async () => {
    fixedNow();
    const { moomoo } = build();

    await manager!.watchSymbol(SYM);
    // Let the initial watch seed settle completely before introducing the failure, so the
    // request error is what drives the transition rather than a still-in-flight first seed.
    await vi.advanceTimersByTimeAsync(20);
    expect(owner(manager!)).toBe(MOOMOO);

    // A genuine historical REQUEST failure (attributed to historicalBars since the D20 fix).
    internals(manager!).recordProviderError(
      moomoo,
      SYM,
      'historicalBars',
      '1m historical request failed'
    );
    await autoCycle(manager!);

    // The gate can see it and yields...
    expect(resolved(manager!)).toBe(WEBULL);
    // ...and a SECOND cycle confirms the adopt-suppression holds the canonical slot too.
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// H–J — durability, recovery, and no blind restore
// ---------------------------------------------------------------------------

describe('D21 recovery semantics', () => {
  it('H. challenger adopted after incumbent fault -> next AUTO recheck must NOT restore the faulted incumbent', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    moomoo.fault();
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);

    // The incumbent is STILL faulted: many further passes must never restore it.
    for (let i = 0; i < 10; i += 1) {
      await autoCycle(manager!);
      expect(owner(manager!)).toBe(WEBULL);
      expect(resolved(manager!)).toBe(WEBULL);
    }
    // And no switch back to Moomoo was ever accepted.
    expect(
      logs.some((line) => line.includes('ACCEPT') && line.includes('Webull -> Moomoo'))
    ).toBe(false);
  }, 30_000);

  it('I. old provider genuinely recovers -> becomes ELIGIBLE again (not permanently blacklisted)', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    moomoo.fault();
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);

    // Recovery: the fault clears. The provider must NOT remain permanently excluded — but
    // recovery is ELIGIBILITY, not automatic ownership restoration. It must be able to win on
    // merit, so the router can now consider it.
    moomoo.recover();
    await autoCycle(manager!);

    // It is a legal candidate again; the router may keep Webull (healthy incumbent) or, once
    // Moomoo is serviceable AND the home dwell elapses, recover to it. Either way Moomoo must
    // not be filtered out of the candidate set.
    const candidates = (
      manager! as unknown as { autoCandidates(c: string): { name: string }[] }
    ).autoCandidates('historicalBars').map((p) => p.name);
    expect(candidates).toContain(MOOMOO);
    expect(owner(manager!)).toBeTruthy();
  }, 30_000);

  it('J. recovered provider does not STEAL ownership from a challenger with superior coverage', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    moomoo.fault();
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);

    // Moomoo recovers, but Webull is now the healthy canonical owner with real coverage.
    moomoo.recover();
    await autoCycle(manager!);
    await autoCycle(manager!);

    // The ownership gate decides: a healthy Webull incumbent is not stolen from without proof.
    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// K–N — preserved semantics
// ---------------------------------------------------------------------------

describe('D21 preserved semantics', () => {
  it('K. manual pin remains authoritative even when the pinned provider faults', async () => {
    fixedNow();
    const { moomoo } = build();

    await manager!.watchSymbol(SYM);
    await manager!.setBarsOverride(WEBULL);
    await vi.advanceTimersByTimeAsync(20);
    expect(owner(manager!)).toBe(WEBULL);

    moomoo.fault();
    await autoCycle(manager!);
    // The pin is absolute.
    expect(owner(manager!)).toBe(WEBULL);
    expect(resolved(manager!)).toBe(WEBULL);
  }, 30_000);

  it('L. fault on an old symbol cannot affect the current symbol', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new RouterFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS, SYM));
    const webull = new RouterFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS, SYM));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50,
    });

    await manager.watchSymbol(SYM);
    const OTHER = 'OTHER2';
    const moomooOther = new RouterFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS, OTHER));
    registry.register(moomooOther);
    await manager.watchSymbol(OTHER);

    // A fault scoped to the OLD symbol's provider must not poison the new symbol's routing.
    internals(manager!).recordProviderError(moomoo, SYM, 'historicalBars', 'old symbol failure');
    const errors =
      internals(manager!).providerCapabilityErrors.get(moomoo)?.get(OTHER) ?? {};
    expect(errors.historicalBars).toBeUndefined();
  }, 30_000);

  it('M. stale incumbent -> existing revalidation is preserved', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // Advance past the historical staleness window (300 s) and keep the owner HEALTHY: the
    // stale path must re-validate rather than silently trust the series.
    await vi.advanceTimersByTimeAsync(310_000);
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);

    expect(
      logs.some((l) => l.includes('REVALIDATE') || l.includes('REVALIDATE-DEFERRED'))
    ).toBe(true);
    expect(moomoo.getStatus().connected).toBe(true);
  }, 30_000);

  it('N. both providers unhealthy -> no fabricated healthy route', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    moomoo.fault('Network interruption.', 'TRANSPORT_ERROR');
    webull.fault('Network interruption.', 'TRANSPORT_ERROR');
    await autoCycle(manager!);

    // Neither provider carries a genuine health fault: the failure is surfaced HONESTLY on
    // both, rather than one being presented as a healthy route. The manager keeps SERVING the
    // current owner (a real, previously-delivered provider) with its failure visible — it never
    // invents a working provider and never blanks the channel.
    const providers = manager!.getProviderHealth().providers;
    expect(providers.length).toBe(2);
    for (const provider of providers) {
      expect(provider.errorMessage).toBeDefined();
      expect(
        provider.capabilities.find((c) => c.capability === 'historicalBars')?.state
      ).toBe('ERROR');
    }
    // A route still exists (honest last-known provider), not a fabricated "healthy" one.
    expect(owner(manager!)).toBeTruthy();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Starvation / bootstrap — the circular trap itself
// ---------------------------------------------------------------------------

describe('D21 starvation / bootstrap', () => {
  it('a never-delivered healthy challenger CAN become canonical and earn delivery history', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // THE TRAP: Moomoo has already delivered (so it earns +400/+500 that Webull cannot), and now
    // it faults. Before the fix the incumbent's past-delivery bonuses outvoted the fault and
    // Webull could never be selected — but selection was required before Webull could deliver,
    // and delivery was required before selection. Circular.
    moomoo.fault('Network interruption.', 'TRANSPORT_ERROR');
    expect(webull.getStatus().connected).toBe(true);

    // The healthy challenger has NEVER delivered for this symbol.
    const webullBefore = manager!
      .getProviderHealth()
      .providers.find((p) => p.provider === WEBULL)!;
    expect(
      webullBefore.capabilities.find((c) => c.capability === 'historicalBars')?.state
    ).not.toBe('LIVE');

    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);

    // The trap is broken: the never-delivered challenger becomes canonical...
    expect(owner(manager!)).toBe(WEBULL);
    // ...and therefore gets its opportunity to deliver, which is the only way it can ever
    // accumulate the evidence the old scoring demanded up front.
    expect(resolved(manager!)).toBe(WEBULL);
  }, 30_000);

  it('the desirability ratio is invertible only when healthy (fault is what breaks the tie)', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    await vi.advanceTimersByTimeAsync(20);

    // Healthy incumbent + healthy challenger with no ownership proposal: Moomoo keeps it.
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(MOOMOO);

    // Now fault it and re-propose: the challenger must win on the SAME proposal.
    moomoo.fault();
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Recovery — full lifecycle
// ---------------------------------------------------------------------------

describe('D21 recovery lifecycle', () => {
  it('fault -> challenger takes ownership and delivers -> incumbent reconnects without a blind flip', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);

    // 1. Moomoo faults; Webull takes ownership.
    moomoo.fault('Network interruption.', 'TRANSPORT_ERROR');
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);

    // 2. Webull delivers (it is now canonical, so it earns its own delivery evidence).
    await vi.advanceTimersByTimeAsync(20);

    // 3. Moomoo reconnects and its health/capability is revalidated.
    moomoo.recover();
    await autoCycle(manager!);
    await autoCycle(manager!);

    // 4. NO blind flip: recovery means ELIGIBLE, not automatically restored. Webull is the
    //    healthy canonical owner with real coverage, so the ownership gate keeps it.
    expect(owner(manager!)).toBe(WEBULL);
    expect(
      manager!
        .getProviderHealth()
        .providers.find((p) => p.provider === MOOMOO)!.errorMessage
    ).toBeUndefined();
    // Moomoo is once again a legal candidate.
    expect(
      (manager! as unknown as { autoCandidates(c: string): { name: string }[] })
        .autoCandidates('historicalBars')
        .map((p) => p.name)
    ).toContain(MOOMOO);
  }, 30_000);

  it('a permanently faulted provider never reclaims ownership however many passes run', async () => {
    fixedNow();
    const { moomoo, webull } = build();

    await manager!.watchSymbol(SYM);
    moomoo.fault();
    internals(manager!).autoRouter.adoptOwner('historicalBars', webull);
    await autoCycle(manager!);
    expect(owner(manager!)).toBe(WEBULL);

    for (let i = 0; i < 15; i += 1) {
      await autoCycle(manager!);
      expect(owner(manager!)).toBe(WEBULL);
    }
  }, 30_000);
});
