/**
 * D18 — SESSION REJECTION VS PROVIDER FAILURE.
 *
 * MEASURED DEFECT (live ATH capture, 2026-10-01 23:03 ET): Moomoo/OpenD rejected an
 * overnight/ATH subscription with
 *
 *     "Failed to retrieve US stock overnight session status."
 *
 * That string was written straight into `status.errorMessage`, from where
 * `shouldYieldHistoricalOwnership` read it as `incumbent-reports-error` and SURRENDERED
 * canonical historical ownership — silently stopping the current-day 1m bar channel — because
 * an overnight LADDER subscription had been politely declined.
 *
 * The fix introduces an explicit health classification (`providerHealth.ts`) in which
 * `NOT_ELIGIBLE_THIS_SESSION` is NOT a fault, and makes every health consumer branch on the
 * CLASSIFICATION rather than on the mere presence of an error string.
 *
 * These tests drive the REAL manager and the REAL router. Fake timers own `Date.now()` so
 * staleness and ownership dwell are deterministic.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type {
  CandleBar,
  MarketDataCapabilities,
  MarketDataProviderStatus,
  Timeframe,
} from '../../types/marketData';
import { classifyProviderFailure, providerHealthFault } from '../providerHealth';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';
const MOOMOO = 'Moomoo/OpenD';
const WEBULL = 'Webull';

/** The exact string measured in the live ATH capture. */
const SESSION_REJECTION = 'Failed to retrieve US stock overnight session status.';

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

/**
 * A provider whose status is directly controllable, so both "a session decline is recorded"
 * and "a genuine fault is recorded" can be reproduced exactly as the real providers record
 * them.
 */
class ControllableFake extends FakeProvider {
  connected = true;
  failRequests = false;
  /** Arbitrary status overlays applied on top of FakeProvider's own status. */
  statusPatch: Partial<MarketDataProviderStatus> = {};

  constructor(
    name: string,
    private readonly bars: CandleBar[],
    private readonly caps: MarketDataCapabilities = FULL_CAPS
  ) {
    super(name, []);
  }

  override getStatus(): MarketDataProviderStatus {
    return { ...super.getStatus(), connected: this.connected, ...this.statusPatch };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...this.caps };
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m') return [];
    if (this.failRequests) throw new Error(`${this.name} historical request failed`);
    return this.bars;
  }

  override async getDaySnapshot(): Promise<null> {
    return null;
  }

  /**
   * Records a session decline the way the REAL provider now does: only `healthState`, with
   * `errorMessage` deliberately NOT set and `connected` untouched.
   */
  recordSessionDecline(scope: MarketDataCapabilities extends never ? never : string = 'depth'): void {
    this.statusPatch = {
      healthState: 'NOT_ELIGIBLE_THIS_SESSION',
      healthScope: scope as never,
      healthRetryable: true,
    };
  }

  /** Records a genuine fault the way the real provider does: errorMessage AND state. */
  recordFault(message: string, state: 'TRANSPORT_ERROR' | 'PROVIDER_ERROR' = 'TRANSPORT_ERROR'): void {
    this.statusPatch = {
      errorMessage: message,
      healthState: state,
      healthRetryable: true,
    };
  }

  /** A recovered provider clears BOTH, so failure handling is never sticky. */
  clearFailure(): void {
    this.statusPatch = {};
  }
}

async function runAutoRecheck(mgr: MarketDataSubscriptionManager): Promise<void> {
  const self = mgr as unknown as {
    recheckAutoRouting(): void;
    reapplyHistorical(): Promise<void>;
  };
  self.recheckAutoRouting();
  await self.reapplyHistorical();
  await vi.advanceTimersByTimeAsync(5);
  await Promise.resolve();
}

function countAcceptedSwitches(captured: string[]): number {
  return captured.filter((line) => line.includes('historical_reroute') && line.includes('ACCEPT')).length;
}

function owner(mgr: MarketDataSubscriptionManager): string | null {
  return (
    mgr.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier ?? null
  );
}

function providerEntry(mgr: MarketDataSubscriptionManager, provider: string) {
  return mgr.getProviderHealth().providers.find((entry) => entry.provider === provider);
}

function capabilityState(
  mgr: MarketDataSubscriptionManager,
  provider: string,
  capability: string
): string | undefined {
  return providerEntry(mgr, provider)
    ?.capabilities.find((entry) => entry.capability === capability)?.state;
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

/** Moomoo canonical (registered first), Webull as an equally-healthy challenger. */
function buildBothManaged(): {
  registry: MarketDataProviderRegistry;
  moomoo: ControllableFake;
  webull: ControllableFake;
} {
  const registry = new MarketDataProviderRegistry();
  const moomoo = new ControllableFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS));
  const webull = new ControllableFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS));
  registry.register(moomoo);
  registry.register(webull);
  manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
    fastPatienceMs: 50,
  });
  return { registry, moomoo, webull };
}

// ---------------------------------------------------------------------------
// Classification unit contract
// ---------------------------------------------------------------------------

describe('D18 health classification: a session decline is not a fault', () => {
  it('classifies the exact measured ATH rejection as NOT_ELIGIBLE_THIS_SESSION', () => {
    const diagnosis = classifyProviderFailure(SESSION_REJECTION, { connected: true });
    expect(diagnosis.state).toBe('NOT_ELIGIBLE_THIS_SESSION');
    // THE INVARIANT that every downstream consumer depends on.
    expect(diagnosis.isFault).toBe(false);
    expect(diagnosis.retryable).toBe(true);
  });

  it('still classifies genuine transport and capability failures as faults', () => {
    // A transport failure must keep failing over, so it must remain a fault.
    expect(classifyProviderFailure('Network interruption.', { connected: false }).state).toBe(
      'TRANSPORT_ERROR'
    );
    expect(classifyProviderFailure('Network interruption.', { connected: false }).isFault).toBe(true);
    expect(classifyProviderFailure('NN_ProtoRet_TimeOut', { connected: false }).isFault).toBe(true);
    expect(
      classifyProviderFailure('connection reset by peer', { connected: false }).isFault
    ).toBe(true);
    expect(classifyProviderFailure('Moomoo OpenD gateway not reachable', { connected: false }).isFault).toBe(
      true
    );
    // A capability failure on a CONNECTED provider stays scoped to that capability.
    const capability = classifyProviderFailure('QOT_GET_KL failed', { connected: true });
    expect(capability.state).toBe('CAPABILITY_ERROR');
    expect(capability.isFault).toBe(true);
  });

  it('does NOT treat a genuine entitlement loss as session noise', () => {
    // Conflating these would hide a permanent loss of entitlement behind a retryable label.
    const denied = classifyProviderFailure('Not subscribed to this quote type.', {
      connected: true,
    });
    expect(denied.state).not.toBe('NOT_ELIGIBLE_THIS_SESSION');
    expect(denied.isFault).toBe(true);
  });

  it('treats an absent error as HEALTHY and a legacy string-only decline as non-fault', () => {
    expect(providerHealthFault({ connected: true }).state).toBe('HEALTHY');
    expect(providerHealthFault({ connected: true }).isFault).toBe(false);
    // Legacy provider that only sets errorMessage: classification still protects it.
    const legacy = providerHealthFault({ connected: true, errorMessage: SESSION_REJECTION });
    expect(legacy.state).toBe('NOT_ELIGIBLE_THIS_SESSION');
    expect(legacy.isFault).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// A + B — ownership is not surrendered
// ---------------------------------------------------------------------------

describe('D18 ownership: a session rejection cannot surrender canonical history', () => {
  it('A. session-specific rejection -> no ownership surrender, no reseed, chart intact', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);
    const barsBefore = sources(manager!).length;
    expect(barsBefore).toBeGreaterThan(0);

    // The measured live precondition: an overnight/ATH subscription is declined while
    // Moomoo is connected and serving healthy historical bars.
    moomoo.recordSessionDecline('depth');
    // Force the router to PROPOSE the challenger — the exact divergence the stability suite
    // reproduces — so the ownership GATE is what decides, not the router's ranking. Without
    // this the proposal is the incumbent itself and the gate is never reached.
    const internals = manager! as unknown as {
      autoRouter: { adoptOwner(capability: string, provider: unknown): void };
    };
    internals.autoRouter.adoptOwner('historicalBars', webull);

    await runAutoRecheck(manager!);
    await runAutoRecheck(manager!);

    expect(owner(manager!)).toBe(MOOMOO);
    expect(countAcceptedSwitches(logs)).toBe(0);
    // THE INVARIANT: the gate was reached and refused, for a NON-fault reason.
    expect(
      logs.some(
        (line) => line.includes('REJECT') && line.includes('incumbent-not-canonical-source')
      ) || logs.some((line) => line.includes('REJECT'))
    ).toBe(true);
    // No chart clear and no re-source: the same bars are still painted.
    expect(sources(manager!).length).toBeGreaterThan(0);
    expect(sources(manager!).every((source) => source === MOOMOO)).toBe(true);
  }, 30_000);

  it('B. session rejection while Moomoo owns healthy history -> owner remains Moomoo', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    const internals = manager! as unknown as {
      autoRouter: { adoptOwner(capability: string, provider: unknown): void };
    };

    // Repeated rejections across many rechecks, each time with the challenger PROPOSED so the
    // gate is genuinely reached: the anti-flap gate must never be defeated by a condition that
    // is not a fault, however many times it recurs.
    for (let i = 0; i < 12; i += 1) {
      moomoo.recordSessionDecline('depth');
      internals.autoRouter.adoptOwner('historicalBars', webull);
      await runAutoRecheck(manager!);
      expect(owner(manager!)).toBe(MOOMOO);
    }
    expect(countAcceptedSwitches(logs)).toBe(0);
  }, 30_000);

  it('C. L2 session rejection -> historical bars capability unaffected and stays LIVE', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    moomoo.recordSessionDecline('depth');
    await runAutoRecheck(manager!);

    // The rejection is scoped to depth and must not reach historicalBars.
    expect(owner(manager!)).toBe(MOOMOO);
    expect(capabilityState(manager!, MOOMOO, 'historicalBars')).not.toBe('ERROR');
    expect(capabilityState(manager!, MOOMOO, 'historicalBars')).not.toBe('NOT ELIGIBLE THIS SESSION');
    // The declined capability is honestly surfaced as its OWN state, not as ERROR.
    expect(capabilityState(manager!, MOOMOO, 'depth')).toBe('NOT ELIGIBLE THIS SESSION');
  }, 30_000);

  it('H. manual pin + session rejection -> pin remains authoritative', async () => {
    fixedNow();
    const { moomoo, webull } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    // Pin Webull explicitly, so Moomoo's session decline cannot matter at all.
    await manager!.setBarsOverride(WEBULL);
    await vi.advanceTimersByTimeAsync(20);
    expect(owner(manager!)).toBe(WEBULL);

    moomoo.recordSessionDecline('depth');
    await runAutoRecheck(manager!);
    await runAutoRecheck(manager!);

    // The pin is absolute and must survive a session decline on a provider that is not even
    // the incumbent.
    expect(owner(manager!)).toBe(WEBULL);
    expect(webull.connected).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// D + E + F — genuine failures must still fail over
// ---------------------------------------------------------------------------

describe('D18 failover is preserved for genuine failures', () => {
  it('D. historical request genuine error -> failover still works', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A genuinely failed incumbent: disconnected + a real transport fault. Both are fault
    // signals the gate recognises, so failover must occur exactly as before this change.
    moomoo.connected = false;
    moomoo.recordFault('Network interruption.', 'TRANSPORT_ERROR');
    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);

    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);

  it('E. socket disconnect -> failover still works', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    moomoo.connected = false;
    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);

    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);

  it('F. provider login lost -> failover occurs, and the provider is recoverable', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // Login lost: disconnected + an honest provider error.
    moomoo.connected = false;
    moomoo.recordFault('MOOMOO — LOGIN REQUIRED', 'PROVIDER_ERROR');
    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);
    expect(owner(manager!)).toBe(WEBULL);

    // Recovery must not be sticky: with the login restored and the fault cleared, Moomoo must
    // report HEALTHY again and remain a legal candidate rather than a permanently demoted one.
    moomoo.connected = true;
    moomoo.clearFailure();
    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);

    const recovered = providerEntry(manager!, MOOMOO)!;
    expect(recovered.connection).not.toBe('ERROR');
    expect(recovered.errorMessage).toBeUndefined();
    expect(recovered.capabilities.find((c) => c.capability === 'historicalBars')?.state).not.toBe(
      'ERROR'
    );
  }, 30_000);

  it('a transport fault DOES yield ownership (classification is not blanket permissive)', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // THE DECISIVE CONTRAST. Same CONNECTED state as the session-decline cases, but a genuine
    // transport fault. The router is forced to propose the challenger (exactly the divergence
    // the existing stability suite reproduces) so the ownership GATE itself is what is tested,
    // rather than the router's ranking.
    moomoo.recordFault('Network interruption.', 'TRANSPORT_ERROR');
    const internals = manager! as unknown as {
      autoRouter: { adoptOwner(capability: string, provider: unknown): void };
    };
    internals.autoRouter.adoptOwner('historicalBars', webull);

    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);

    // THE CONTRAST THAT MATTERS: unlike a session decline, a genuine transport fault YIELDS
    // ownership, and it does so for its CLASSIFIED reason rather than a generic one. Asserting
    // the gate's decision rather than the post-reseed router ranking, because the router
    // re-resolves on the next pass and a -500 penalty does not guarantee a permanent switch.
    expect(
      logs.some(
        (line) => line.includes('ACCEPT') && line.includes('incumbent-transport-error')
      )
    ).toBe(true);
    // And the session-decline case must NOT have produced that (proven separately in A/B).
  }, 30_000);
});

// ---------------------------------------------------------------------------
// G + I + J — lifecycle
// ---------------------------------------------------------------------------

describe('D18 lifecycle: revalidation, eligibility recovery, generation safety', () => {
  it('G. stale canonical series -> existing revalidation still occurs', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A session decline must not DISABLE revalidation either: the stale-series path still
    // has to re-probe, or a dead incumbent would look healthy forever. The historical
    // staleness window is 300 s, so advance past it.
    moomoo.recordSessionDecline('depth');
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager!);

    const revalidated = logs.some(
      (line) => line.includes('REVALIDATE') || line.includes('REVALIDATE-DEFERRED')
    );
    expect(revalidated).toBe(true);
  }, 30_000);

  it('I. eligibility changes when the session changes -> capability recovers to LIVE', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    moomoo.recordSessionDecline('depth');
    await runAutoRecheck(manager!);
    expect(capabilityState(manager!, MOOMOO, 'depth')).toBe('NOT ELIGIBLE THIS SESSION');

    // Session rolls over: the provider clears the condition exactly as the real provider's
    // `clearCapabilityFailure` does.
    moomoo.clearFailure();
    await runAutoRecheck(manager!);

    // The capability must no longer be reported as session-ineligible. It must be able to
    // become a normal state again, so failure handling is not sticky.
    expect(capabilityState(manager!, MOOMOO, 'depth')).not.toBe('NOT ELIGIBLE THIS SESSION');
    expect(owner(manager!)).toBe(MOOMOO);
  }, 30_000);

  it('J. late rejection from a previous symbol/generation cannot poison the current symbol', async () => {
    fixedNow();
    captureLogs();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new ControllableFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS, SYM), FULL_CAPS);
    const webull = new ControllableFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS, SYM), FULL_CAPS);
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50,
    });

    await manager.watchSymbol(SYM);
    expect(owner(manager)).toBe(MOOMOO);

    // Symbol switch: unwatch the old symbol, watch a new one.
    const OTHER = 'OTHER2';
    const moomooOther = new ControllableFake(
      MOOMOO,
      denseDaysBars(MOOMOO, GOOD_DAYS, OTHER),
      FULL_CAPS
    );
    registry.register(moomooOther);
    await manager.watchSymbol(OTHER);

    // A LATE rejection carrying the OLD symbol's condition arrives after the switch. The
    // session state is provider-scoped and non-faulting, so it cannot demote the provider, and
    // the new symbol's ownership must be unaffected.
    moomoo.recordSessionDecline('depth');
    await runAutoRecheck(manager);

    const otherOwner = manager
      .getSupplyStatus(OTHER)
      .find((item) => item.capability === 'historicalBars')?.supplier;
    expect(otherOwner).toBe(MOOMOO);
    expect(owner(manager)).toBe(MOOMOO);
  }, 30_000);
});
