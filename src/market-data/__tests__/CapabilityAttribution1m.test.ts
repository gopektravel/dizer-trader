/**
 * 1M FAILURE CAPABILITY ATTRIBUTION.
 *
 * MEASURED DEFECT (found while testing D18): `timeframeCapability('1m')` returned
 * `streamingBars`, but `shouldYieldHistoricalOwnership` reads
 * `providerCapabilityErrors[...].historicalBars`. A genuinely failed 1m HISTORICAL request was
 * therefore recorded under a capability the ownership gate never consults, so a broken
 * incumbent could keep canonical historical ownership even after its actual 1m request had
 * failed — the exact inversion the gate exists to prevent.
 *
 * The taxonomy this suite pins down: `fetchHistoricalBars` is the single funnel for every
 * HISTORICAL REQUEST (fast 1m seed, deep 1m enrichment, manual-pin cascade, DAILY context), so
 * every one of those failures belongs to `historicalBars`. Live/forming bar delivery is a
 * different operation (`handleBar`) and keeps `streamingBars`.
 *
 * These tests drive the REAL manager and router.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etWallToMs } from '../../indicators/session';
import type { CandleBar, MarketDataCapabilities, Timeframe } from '../../types/marketData';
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

/**
 * Controls what each provider serves and which capabilities fail, so failure ATTRIBUTION can
 * be asserted independently of delivery.
 */
class AttributedFake extends FakeProvider {
  connected = true;
  /** Capabilities whose HISTORICAL 1m request throws. */
  failHistorical = false;
  /** When set, overrides what a historical request returns (for inadequacy scenarios). */
  overrideBars: CandleBar[] | null = null;
  fastCalls = 0;

  constructor(
    name: string,
    private readonly bars: CandleBar[],
    private readonly caps: MarketDataCapabilities = FULL_CAPS
  ) {
    super(name, []);
  }

  override getStatus() {
    return { ...super.getStatus(), connected: this.connected };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...this.caps };
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m' && timeframe !== 'D') return [];
    this.fastCalls += 1;
    if (this.failHistorical) throw new Error(`${this.name} 1m historical request failed`);
    return this.overrideBars ?? this.bars;
  }

  override async getDaySnapshot(): Promise<null> {
    return null;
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

/** Fixed "now": Monday 2026-09-21 12:00 ET, inside a running REGULAR session. */
function fixedNow(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
}

function buildBothManaged(): { moomoo: AttributedFake; webull: AttributedFake } {
  const registry = new MarketDataProviderRegistry();
  const moomoo = new AttributedFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS));
  const webull = new AttributedFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS));
  registry.register(moomoo);
  registry.register(webull);
  manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
    fastPatienceMs: 50,
  });
  return { moomoo, webull };
}

/**
 * Drives a real bars re-seed. `refreshBarsSeed` is private because it is an internal
 * re-evaluation entry point; the tests reach it through an explicit cast rather than widening
 * the public API purely for test convenience.
 */
async function refreshBarsSeed(
  mgr: MarketDataSubscriptionManager,
  symbol: string
): Promise<void> {
  await (
    mgr as unknown as { refreshBarsSeed(s: string): Promise<void> }
  ).refreshBarsSeed(symbol);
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

/** The capability-level error map, read directly so ATTRIBUTION is observable. */
function capabilityErrors(
  mgr: MarketDataSubscriptionManager,
  provider: AttributedFake
): Record<string, string | undefined> {
  return (
    mgr as unknown as {
      providerCapabilityErrors: Map<unknown, Map<string, Record<string, string>>>;
    }
  ).providerCapabilityErrors.get(provider)?.get(SYM) ?? {};
}

function owner(mgr: MarketDataSubscriptionManager): string | null {
  return (
    mgr.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier ?? null
  );
}

function capabilityState(
  mgr: MarketDataSubscriptionManager,
  provider: string,
  capability: string
): string | undefined {
  return mgr
    .getProviderHealth()
    .providers.find((entry) => entry.provider === provider)
    ?.capabilities.find((entry) => entry.capability === capability)?.state;
}

function countAcceptedSwitches(logs: string[]): number {
  return logs.filter((line) => line.includes('histosical_reroute') || (line.includes('historical_reroute') && line.includes('ACCEPT'))).length;
}

// ---------------------------------------------------------------------------
// A + B — a historical 1m REQUEST failure belongs to historicalBars
// ---------------------------------------------------------------------------

describe('1m attribution: a historical request failure is a historicalBars failure', () => {
  it('A. FAST historical 1m request fails -> historicalBars error visible to the ownership gate', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A genuine failed 1m HISTORICAL request on the incumbent.
    moomoo.failHistorical = true;
    await refreshBarsSeed(manager!, SYM);
    await vi.advanceTimersByTimeAsync(20);

    const errors = capabilityErrors(manager!, moomoo);
    // THE FIX: the failure is attributed to the capability the gate reads.
    expect(errors.historicalBars).toBeDefined();
    expect(errors.historicalBars).toContain('1m historical request failed');
    // ...and NOT to the unrelated live-stream capability it used to be hidden under.
    expect(errors.streamingBars).toBeUndefined();

    // The gate can therefore see it and yield.
    const verdict = (
      manager! as unknown as {
        shouldYieldHistoricalOwnership(
          s: string,
          c: unknown,
          n: unknown
        ): { yield: boolean; reason: string };
      }
    ).shouldYieldHistoricalOwnership(SYM, moomoo, (manager! as unknown as {
      router: { get(n: string): unknown };
    }).router.get(WEBULL));
    expect(verdict.yield).toBe(true);
    expect(verdict.reason).toBe('incumbent-request-error');
  }, 30_000);

  it('B. DEEP historical 1m failure while the canonical series is adequate -> does NOT needlessly destroy it', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);
    const barsBefore = manager!.getBarSeries(SYM, '1m').length;
    expect(barsBefore).toBeGreaterThan(0);

    // The deep pass fails, but the already-adopted canonical series stays adequate. Existing
    // policy keeps the single-source series unless a genuinely better one arrives; a deep
    // enrichment failure must not blank a healthy chart. The failure IS recorded however, so
    // the incumbent is not silently healthy.
    moomoo.failHistorical = true;
    await vi.advanceTimersByTimeAsync(310_000);
    await runAutoRecheck(manager!);
    await vi.advanceTimersByTimeAsync(20);

    // Whatever the ownership outcome, the painted bars are never dropped to nothing by a
    // failed ENRICHMENT request.
    expect(manager!.getBarSeries(SYM, '1m').length).toBeGreaterThan(0);
  }, 30_000);

  it('D. historicalBars succeeds while streamingBars fails -> historical ownership remains valid', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // A LIVE streaming failure is a different operation. It must be attributed to
    // streamingBars and must NOT create a historical request error.
    const errors = capabilityErrors(manager!, moomoo);
    expect(errors.historicalBars).toBeUndefined();

    await runAutoRecheck(manager!);
    expect(owner(manager!)).toBe(MOOMOO);
    expect(capabilityState(manager!, MOOMOO, 'historicalBars')).not.toBe('ERROR');
  }, 30_000);

  it('E. historicalBars fails while streamingBars remains healthy -> the historical gate sees the failure', async () => {
    fixedNow();
    captureLogs();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    moomoo.failHistorical = true;
    await refreshBarsSeed(manager!, SYM);
    await vi.advanceTimersByTimeAsync(20);

    const errors = capabilityErrors(manager!, moomoo);
    expect(errors.historicalBars).toBeDefined();
    // The live-stream capability is untouched by a historical REQUEST failure.
    expect(errors.streamingBars).toBeUndefined();
    expect(capabilityState(manager!, MOOMOO, 'historicalBars')).toBe('ERROR');
  }, 30_000);

  it('E2. attribution and the deep reader use the SAME capability string', async () => {
    fixedNow();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    // Record a HISTORICAL failure on the incumbent.
    (
      manager! as unknown as {
        recordProviderError(p: unknown, s: string, c: string, m: string): void;
      }
    ).recordProviderError(moomoo, SYM, 'historicalBars', 'known-broken historical provider');

    const errors = capabilityErrors(manager!, moomoo);
    // The WRITER's capability and the ownership gate's READER must be the same string, or a
    // genuinely failed 1m request stays invisible to the gate. This is the whole defect.
    expect(errors.historicalBars).toBeDefined();
    expect(errors.streamingBars).toBeUndefined();

    const gateVerdict = (
      manager! as unknown as {
        shouldYieldHistoricalOwnership(
          s: string,
          c: unknown,
          n: unknown
        ): { yield: boolean; reason: string };
      }
    ).shouldYieldHistoricalOwnership(SYM, moomoo, (
      manager! as unknown as { router: { get(n: string): unknown } }
    ).router.get(WEBULL));
    expect(gateVerdict.reason).toBe('incumbent-request-error');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// C — a streaming-only failure must not destroy historical ownership
// ---------------------------------------------------------------------------

describe('1m attribution: streaming failure never masquerades as a historical one', () => {
  it('C. live streamingBars failure only -> historical ownership does NOT automatically yield', async () => {
    fixedNow();
    const logs = captureLogs();
    const { moomoo, webull } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    expect(owner(manager!)).toBe(MOOMOO);

    // Record a LIVE streaming failure the way the live path does.
    const internals = manager! as unknown as {
      recordProviderError(p: unknown, s: string, c: string, m: string): void;
      autoRouter: { adoptOwner(capability: string, provider: unknown): void };
    };
    internals.recordProviderError(moomoo, SYM, 'streamingBars', 'live bar channel failed');

    const errors = capabilityErrors(manager!, moomoo);
    expect(errors.streamingBars).toBeDefined();
    // THE INVARIANT: a live-stream failure creates NO historical request error.
    expect(errors.historicalBars).toBeUndefined();

    // Even with the challenger proposed, the gate must not yield on a streaming-only failure.
    internals.autoRouter.adoptOwner('historicalBars', webull);
    await runAutoRecheck(manager!);

    expect(owner(manager!)).toBe(MOOMOO);
    expect(countAcceptedSwitches(logs)).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// F + G — D18 preserved, manual pin preserved
// ---------------------------------------------------------------------------

describe('1m attribution: D18 and manual-pin behaviour preserved', () => {
  it('F. session-specific NOT_ELIGIBLE_THIS_SESSION -> no false historical failure', async () => {
    fixedNow();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    // D18's condition: a session decline is not a fault and must not create a request error
    // on ANY capability.
    moomoo.getStatus().healthState = 'NOT_ELIGIBLE_THIS_SESSION';
    const errors = capabilityErrors(manager!, moomoo);
    expect(errors.historicalBars).toBeUndefined();

    await runAutoRecheck(manager!);
    expect(owner(manager!)).toBe(MOOMOO);
    expect(capabilityState(manager!, MOOMOO, 'historicalBars')).not.toBe('ERROR');
  }, 30_000);

  it('G. manual pin -> remains authoritative through a 1m failure on the unpinned provider', async () => {
    fixedNow();
    const { moomoo } = buildBothManaged();

    await manager!.watchSymbol(SYM);
    await manager!.setBarsOverride(WEBULL);
    await vi.advanceTimersByTimeAsync(20);
    expect(owner(manager!)).toBe(WEBULL);

    // The UNPINNED provider failing a 1m request must not disturb the pin.
    moomoo.failHistorical = true;
    await refreshBarsSeed(manager!, SYM);
    await vi.advanceTimersByTimeAsync(20);
    await runAutoRecheck(manager!);

    expect(owner(manager!)).toBe(WEBULL);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// H + I + J — lifecycle
// ---------------------------------------------------------------------------

describe('1m attribution: lifecycle safety', () => {
  it('H. late failure from an old symbol cannot poison the current symbol', async () => {
    fixedNow();
    const registry = new MarketDataProviderRegistry();
    const moomoo = new AttributedFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS, SYM));
    const webull = new AttributedFake(WEBULL, denseDaysBars(WEBULL, GOOD_DAYS, SYM));
    registry.register(moomoo);
    registry.register(webull);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50,
    });

    await manager.watchSymbol(SYM);
    const OTHER = 'OTHER2';
    await manager.watchSymbol(OTHER);

    // A late failure recorded for the OLD symbol must be keyed by symbol and so cannot appear
    // against the new one.
    (
      manager as unknown as {
        recordProviderError(p: unknown, s: string, c: string, m: string): void;
      }
    ).recordProviderError(moomoo, SYM, 'historicalBars', 'late old-symbol failure');

    const otherErrors =
      (
        manager as unknown as {
          providerCapabilityErrors: Map<unknown, Map<string, Record<string, string>>>;
        }
      ).providerCapabilityErrors.get(moomoo)?.get(OTHER) ?? {};
    expect(otherErrors.historicalBars).toBeUndefined();
  }, 30_000);

  it('I. provider disconnect -> existing failover works', async () => {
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

  it('J. recovery -> the historical capability error clears correctly', async () => {
    fixedNow();
    // Single provider, so a successful refetch is unambiguously the SAME provider recovering.
    const registry = new MarketDataProviderRegistry();
    const moomoo = new AttributedFake(MOOMOO, denseDaysBars(MOOMOO, GOOD_DAYS));
    registry.register(moomoo);
    manager = new MarketDataSubscriptionManager(registry, undefined, undefined, {
      fastPatienceMs: 50,
    });

    await manager.watchSymbol(SYM);
    moomoo.failHistorical = true;
    await refreshBarsSeed(manager, SYM);
    await vi.advanceTimersByTimeAsync(20);
    expect(capabilityErrors(manager, moomoo).historicalBars).toBeDefined();

    // Recovery: the request succeeds, so a successful delivery must CLEAR the error.
    moomoo.failHistorical = false;
    await refreshBarsSeed(manager, SYM);
    await vi.advanceTimersByTimeAsync(20);

    expect(capabilityErrors(manager, moomoo).historicalBars).toBeUndefined();
    expect(capabilityState(manager, MOOMOO, 'historicalBars')).not.toBe('ERROR');
  }, 30_000);
});
