/**
 * M7 — fast seed + progressive deep backfill + honest extended-hours coverage.
 *
 * Proves the manager-level behaviors behind the runtime decisions:
 *  - a SLOW provider's overdue 1m request never blocks a fast, healthy competitor's
 *    paint (patience-capped concurrent fast phase);
 *  - Webull-style HISTORY-ONLY providers are routable Bars sources, and a MANUAL
 *    Bars pin never silently falls back to another provider (empty OR request-failure);
 *  - the async DEEP backfill upgrades the source to a provider with real 10-day
 *    extended coverage, source-REPLACING the series (never a blend);
 *  - deep backfills are TTL-bounded (no re-deep on a fresh fill) and re-seeds borrow
 *    the fresh per-symbol 1m cache instead of re-requesting it.
 */

import { describe, expect, it, vi } from 'vitest';
import { etWall, etWallToMs, ET_TIME_ZONE } from '../../indicators/session';
import type {
  CandleBar,
  MarketDataCapabilities,
  Timeframe,
} from '../../types/marketData';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const SYM = 'TEST';

const FULL_CAPS: MarketDataCapabilities = {
  quotes: true,
  historicalBars: true,
  streamingBars: true,
  trades: true,
  depth: true,
};

/** A full dense ET session (04:00–20:00, 960 one-minute bars) for `day` of 2026-09. */
function denseDayBars(source: string, day: number): CandleBar[] {
  const bars: CandleBar[] = [];
  for (let minute = 4 * 60; minute < 20 * 60; minute += 1) {
    bars.push({
      symbol: SYM, timeframe: '1m',
      timestamp: etWallToMs(2026, 9, day, Math.floor(minute / 60), minute % 60, 'America/New_York'),
      open: 100, high: 101, low: 99, close: 100.5, volume: 500, source,
    });
  }
  return bars;
}

function denseDaysBars(source: string, days: number[]): CandleBar[] {
  return days.flatMap((day) => denseDayBars(source, day));
}

const ALL_1M_DAYS = [1, 2, 3, 4, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21];
/** Dense days that sit INSIDE the 3-calendar-day fast window around "now" (Sep 21 2026). */
function denseBarsInFastWindow(source: string): CandleBar[] {
  return [18, 21].flatMap((day) => denseDayBars(source, day));
}
/** 10 dense days that ALL end before the 3-day fast window (starts Sep 18 16:00Z). */
const DEEP_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17];

/**
 * Fake with controllable latency + optional window filtering + request counting, so
 * tests assert the manager's measured-probe behavior (patience cap, window semantics,
 * request counts) instead of its internals.
 */
class ObservableFake extends FakeProvider {
  readonly count1m = { calls: 0 };
  readonly spans: number[] = [];
  readonly caps: MarketDataCapabilities;
  private readonly bars: CandleBar[];
  private readonly delayMs: number;
  private readonly windowed: boolean;

  constructor(
    name: string,
    bars: CandleBar[],
    options: { delayMs?: number; windowed?: boolean; caps?: Partial<MarketDataCapabilities> } = {}
  ) {
    super(name, [], null);
    this.bars = bars;
    this.delayMs = options.delayMs ?? 0;
    this.windowed = options.windowed ?? true;
    this.caps = { ...FULL_CAPS, ...options.caps };
  }

  override getCapabilities(): MarketDataCapabilities {
    return { ...this.caps };
  }

  /** Number of 1m requests that asked for the bounded FAST window (≤ 5 calendar days). */
  get fastProbes(): number {
    return this.spans.filter((spanDays) => spanDays >= 0 && spanDays <= 5).length;
  }

  /** Number of 1m requests that asked for the full DEEP (21-day) window. */
  get deepProbes(): number {
    return this.spans.filter((spanDays) => spanDays > 5).length;
  }

  override async getHistoricalBars(
    _symbol: string,
    timeframe: Timeframe,
    _limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m') return [];
    this.count1m.calls += 1;
    if (startIso && endIso) {
      this.spans.push((Date.parse(endIso) - Date.parse(startIso)) / 86_400_000);
    }
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    let out = this.bars;
    if (this.windowed && startIso && endIso) {
      const start = Date.parse(startIso);
      const end = Date.parse(endIso);
      out = out.filter((bar) => bar.timestamp >= start && bar.timestamp <= end);
    }
    return out;
  }
}

/**
 * ObservableFake whose 1m responses stay UNRESOLVED until `settle()` is called.
 *
 * A "slow" provider modelled with `delayMs` is only slow in wall-clock terms, so any
 * assertion about it races the host's load. A gate instead makes the slowness
 * unconditional: the request is provably still in flight at any point the test chooses to
 * look, and it stays in flight indefinitely until released.
 */
class GatedFake extends ObservableFake {
  private releaseGate: () => void = () => undefined;
  private readonly gate: Promise<void>;
  private inFlight = 0;
  private resolved1mCount = 0;

  constructor(name: string, bars: CandleBar[]) {
    super(name, bars, { delayMs: 0, windowed: false });
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
  }

  /** 1m requests issued but not yet answered. */
  get pending1m(): number {
    return this.inFlight;
  }

  /** 1m requests that have actually delivered a response. */
  get resolved1m(): number {
    return this.resolved1mCount;
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (timeframe !== '1m') return [];
    this.inFlight += 1;
    try {
      await this.gate; // never settles until settle() is called
      return await super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
    } finally {
      this.inFlight -= 1;
      this.resolved1mCount += 1;
    }
  }

  /** Releases every gated 1m request so no async work leaks past the test. */
  settle(): void {
    this.releaseGate();
  }
}

/**
 * ObservableFake whose DEEP (21-day) 1m probes begin THROWING after `failAfterSuccesses`
 * successful spans — simulating a provider that works at first, then hits the OpenD-style
 * "high frequency" rate limit on later deep requests (observed at runtime on Moomoo).
 */
class FlakyDeepFake extends ObservableFake {
  private readonly failAfterSuccesses: number;
  private deepAttemptCount = 0;

  constructor(
    name: string,
    bars: CandleBar[],
    options: { delayMs?: number; windowed?: boolean; failAfterSuccesses?: number } = {}
  ) {
    super(name, bars, { delayMs: options.delayMs, windowed: options.windowed });
    this.failAfterSuccesses = options.failAfterSuccesses ?? Number.POSITIVE_INFINITY;
  }

  /** Every DEEP-window 1m attempt (successful or thrown) — proves re-probing really ran. */
  get deepAttempts(): number {
    return this.deepAttemptCount;
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (
      timeframe === '1m' &&
      startIso &&
      endIso &&
      (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 > 5
    ) {
      this.deepAttemptCount += 1;
      if (this.deepAttemptCount > this.failAfterSuccesses) {
        throw new Error('Get Historical Candlestick request failed due to high frequency');
      }
    }
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}

/** Every 1m request rejects so the request-failure contracts can be proven. */
class ThrowingFake extends FakeProvider {
  override async getHistoricalBars(
    _symbol: string,
    _timeframe: Timeframe,
    _limit?: number,
    _startIso?: string,
    _endIso?: string
  ): Promise<CandleBar[]> {
    throw new Error('boom');
  }
}

/**
 * ObservableFake whose 1m requests can be switched to FAIL (and healed) on demand, so one
 * provider can play both roles in a pin lifecycle: the provider that owns the series, and
 * then the same provider failing a refresh or a re-seed.
 */
class ToggleFailFake extends ObservableFake {
  private failing = false;

  constructor(name: string, bars: CandleBar[], options: { windowed?: boolean } = {}) {
    super(name, bars, { delayMs: 0, windowed: options.windowed ?? false });
  }

  /** Every later 1m request rejects with `message`. */
  failWith(message: string): void {
    this.failing = true;
    this.failureMessage = message;
  }

  private failureMessage = 'Moomoo gateway request timed out; GetKL fallback empty';

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    if (this.failing && timeframe === '1m') throw new Error(this.failureMessage);
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}
async function flush(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

/**
 * Fake that records the OVERLAP of its DEEP-window requests, so a test can assert whether
 * two deep walks against the same provider were in flight at the same time.
 *
 * `maxConcurrentDeep` is the peak number of simultaneously open deep requests. That is the
 * quantity the deep-history deadline turns on: a quota-paced provider can only finish one
 * walk at a time inside its per-request budget, so a peak above 1 means the walks were
 * queueing behind each other on the shared pacer.
 */
class ConcurrencyProbeFake extends ObservableFake {
  private deepInFlight = 0;
  private peakDeep = 0;
  private startedDeep = 0;
  private readonly deepGate: Promise<void>;

  constructor(name: string, bars: CandleBar[], deepGate: Promise<void>) {
    super(name, bars, { delayMs: 0, windowed: false });
    this.deepGate = deepGate;
  }

  /** Highest number of this provider's DEEP requests that were open at the same moment. */
  get maxConcurrentDeep(): number {
    return this.peakDeep;
  }

  /** DEEP requests that have been ISSUED, whether or not they have answered yet. */
  get deepStarted(): number {
    return this.startedDeep;
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const spanDays =
      startIso && endIso ? (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 : 0;
    if (timeframe === '1m' && spanDays > 5) {
      // Counted and measured BEFORE the blocking wait, so the peak reflects requests that
      // genuinely overlapped. The wait is on a promise the TEST resolves, never on a timer,
      // so it behaves under the suite's fake timers.
      this.startedDeep += 1;
      this.deepInFlight += 1;
      this.peakDeep = Math.max(this.peakDeep, this.deepInFlight);
      try {
        await this.deepGate;
      } finally {
        this.deepInFlight -= 1;
      }
    }
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}

/**
 * Provider that wins the FAST race with genuine recent bars but genuinely CANNOT serve the
 * 21-day window: its DEEP request returns empty. Used to prove the single-provider deep phase
 * escalates to another eligible provider only after a real inadequacy, never as a matter of
 * routine.
 */
class DeepEmptyFake extends ObservableFake {
  private attemptedDeep = 0;

  constructor(name: string, bars: CandleBar[]) {
    super(name, bars, { delayMs: 0, windowed: true });
  }

  /** DEEP-window 1m requests that were actually issued. */
  get deepAttempts(): number {
    return this.attemptedDeep;
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const spanDays =
      startIso && endIso ? (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 : 0;
    if (timeframe === '1m' && spanDays > 5) {
      this.attemptedDeep += 1;
      return [];
    }
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}

/**
 * ObservableFake that answers the bounded FAST window immediately but holds the DEEP
 * (21-day) walk until `releaseDeep()`.
 *
 * This is the runtime shape once OpenD history requests are paced against the
 * 60-per-30s quota: the fast payload is on screen and the deep walk is STILL in flight
 * (queued behind the pacer), possibly for many seconds. The window is therefore provably
 * open at any point the test inspects it, rather than racing the host's load.
 */
class PacedDeepFake extends ObservableFake {
  private release: () => void = () => undefined;
  private readonly deepGate: Promise<void>;
  private deepPending = 0;

  constructor(
    name: string,
    fastBars: CandleBar[],
    private readonly deepBars: CandleBar[]
  ) {
    super(name, fastBars, { delayMs: 0, windowed: true });
    this.deepGate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  /** DEEP-window 1m requests issued but not yet answered. */
  get deepInFlight(): number {
    return this.deepPending;
  }

  /** Lets the paced deep walk finish. */
  releaseDeep(): void {
    this.release();
  }

  override async getHistoricalBars(
    symbol: string,
    timeframe: Timeframe,
    limit?: number,
    startIso?: string,
    endIso?: string
  ): Promise<CandleBar[]> {
    const spanDays =
      startIso && endIso ? (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000 : 0;
    if (timeframe === '1m' && spanDays > 5) {
      this.deepPending += 1;
      try {
        await this.deepGate;
      } finally {
        this.deepPending -= 1;
      }
      return this.deepBars.slice(-(limit ?? this.deepBars.length));
    }
    return super.getHistoricalBars(symbol, timeframe, limit, startIso, endIso);
  }
}

describe('fast seed phase (concurrent, patience-capped)', () => {
  it('a slow provider never blocks the paint of a healthy competitor', async () => {
    const registry = new MarketDataProviderRegistry();
    // Registered FIRST, so registry order alone would favour the slow feed. The gate keeps
    // its 1m request unanswered for the entire seed below.
    const slow = new GatedFake('Slow-feed', denseDayBars('Slow-feed', 21));
    const fast = new ObservableFake('Fast-feed', denseDayBars('Fast-feed', 21), { delayMs: 0, windowed: false });
    registry.register(slow);
    registry.register(fast);
    const manager = new MarketDataSubscriptionManager(registry, undefined, undefined, { fastPatienceMs: 25 });

    // The contract is proven by CONTROL FLOW, not by a stopwatch: `Slow-feed` cannot answer
    // until `settle()` far below, so if the seed waited on it this await could never return
    // and the test would time out. Reaching the first assertion IS the non-blocking proof.
    await manager.watchSymbol(SYM);

    // The slow provider really is still mid-request while the fast one is fully adopted.
    expect(slow.pending1m).toBeGreaterThan(0);
    expect(slow.resolved1m).toBe(0);
    expect(fast.count1m.calls).toBeGreaterThan(0);

    // Adoption came from the healthy competitor, and only from it.
    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Fast-feed');
    const series = manager.getBarSeries(SYM, '1m');
    expect(series.length).toBeGreaterThan(0);
    expect(series.every((bar) => bar.source === 'Fast-feed')).toBe(true);

    // Release the slow provider so its pending request (and the deep backfill it may have
    // started) settles instead of leaking past the end of the test.
    slow.settle();
    await flush(20);
    await manager.resetForTest();
  });
});

describe('manual Bars pin (Webull-style history-only provider)', () => {
  it('routes historical bars to a history-only provider on demand', async () => {
    const registry = new MarketDataProviderRegistry();
    const webull = new ObservableFake('Webull', denseDaysBars('Webull', ALL_1M_DAYS), {
      windowed: false,
      caps: { streamingBars: false, depth: false },
    });
    const rich = new ObservableFake('Rich', denseDaysBars('Rich', ALL_1M_DAYS), { windowed: false });
    registry.register(webull);
    registry.register(rich);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await manager.setBarsOverride('Webull');

    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Webull');
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier)
      .toBe('Webull');
    const series = manager.getBarSeries(SYM, '1m');
    expect(series.length).toBeGreaterThan(0);
    expect(series.every((bar) => bar.source === 'Webull')).toBe(true);
    await manager.resetForTest();
  }, 30_000);

  it('a manual pin that returns NO bars stays honestly empty (no silent fallback)', async () => {
    const registry = new MarketDataProviderRegistry();
    const empty = new ObservableFake('Empty', [], {
      windowed: false,
      caps: { streamingBars: false, depth: false },
    });
    const rich = new ObservableFake('Rich', denseDaysBars('Rich', ALL_1M_DAYS), { windowed: false });
    registry.register(empty);
    registry.register(rich);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await manager.setBarsOverride('Empty');

    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Empty');
    expect(manager.getBarSeries(SYM, '1m')).toHaveLength(0);
    // The richer competitor must NOT have been silently substituted for the pin.
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier)
      .toBe('Empty');
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.quality)
      .toBe('REALTIME');
    await manager.resetForTest();
  }, 30_000);

  it('a manual pin whose 1m request FAILS surfaces the error (no silent fallback)', async () => {
    const registry = new MarketDataProviderRegistry();
    const broken = new ThrowingFake('Broken');
    const rich = new ObservableFake('Rich', denseDaysBars('Rich', ALL_1M_DAYS), { windowed: false });
    registry.register(broken);
    registry.register(rich);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await manager.setBarsOverride('Broken');

    const coverage = manager.getHistoricalCoverage(SYM);
    expect(coverage?.provider).toBe('ERROR');
    expect(coverage?.attemptErrors.join(' ')).toContain('boom');
    // The broken pin is still the reported supplier — AUTO never sneaks Rich in.
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier)
      .toBe('Broken');
    await manager.resetForTest();
  }, 30_000);
});

/**
 * MANUAL-PIN BAR AUTHORITY (lifecycle).
 *
 * A pinned Bars provider has exactly ONE authority. The invariant under test:
 *
 *     manual Moomoo pin  =>  Moomoo bars, OR an honest Moomoo failure.
 *                           NEVER Alpaca bars shown as if they were Moomoo's.
 *
 * The runtime defect this pins down: BARS -> Moomoo/OpenD, the pinned 1m request failed,
 * and the 1 MINUTE pane kept rendering the previously seeded Alpaca series. Adoption was
 * already provider-aware, but adoption only runs when the new provider DELIVERS — on
 * failure nothing was adopted, so the previous provider's bars simply stayed in the buffer.
 *
 * These cases also lock in what must NOT change: the pin's own bars survive its own
 * refresh/deep enrichment, switching providers may replace bars, a successful pin replaces
 * rather than blends, and AUTO keeps its independent last-known-good retention.
 */
describe('manual pin bar authority (no foreign series survives a pin)', () => {
  /** The Moomoo-shaped failure seen live: the gateway request times out and GetKL is empty. */
  const MOOMOO_TIMEOUT = 'Moomoo gateway request timed out; GetKL fallback empty';

  function sourcesOf(manager: MarketDataSubscriptionManager): (string | undefined)[] {
    return manager.getBarSeries(SYM, '1m').map((bar) => bar.source);
  }

  it('AUTO/Alpaca data -> manual Moomoo pin while Moomoo is INELIGIBLE leaves NO Alpaca candles', async () => {
    const registry = new MarketDataProviderRegistry();
    const alpaca = new ObservableFake('Alpaca', denseDaysBars('Alpaca', ALL_1M_DAYS), { windowed: false });
    const moomoo = new ToggleFailFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', ALL_1M_DAYS));
    registry.register(alpaca);
    registry.register(moomoo);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    // Let the fire-and-forget AUTO deep backfill settle so no pre-pin request is in flight.
    await flush(60);

    // The starting point the defect needs: a real, Alpaca-sourced series on screen.
    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Alpaca');
    expect(sourcesOf(manager).length).toBeGreaterThan(0);
    expect(sourcesOf(manager).every((source) => source === 'Alpaca')).toBe(true);

    // Pin Moomoo while the pinned provider reports itself OFFLINE. This is the runtime
    // shape: OpenD was genuinely authenticated (qot_logined=true) but the app's own
    // WAITING_FOR_LOGIN state made the provider ineligible, so the pinned seed had NO
    // candidates at all — `pickHistoricalWinner` returned null, `supplier` was null, and
    // therefore `adoptSeries` was false. Nothing was adopted, and the previous provider's
    // bars simply stayed in the buffer and kept rendering.
    moomoo.setConnected(false);
    await manager.setBarsOverride('Moomoo/OpenD');

    // THE INVARIANT: not one Alpaca candle may remain under the Moomoo pin. Whatever the
    // chart shows is either the PIN's own bars or nothing at all — never another
    // provider's, and never silently relabelled as the pin's.
    const sources = sourcesOf(manager);
    expect(sources.filter((source) => source === 'Alpaca')).toHaveLength(0);
    expect(sources.filter((source) => source !== 'Moomoo/OpenD')).toHaveLength(0);

    // ...and the pin is still what routing reports, so the chart reads as "Moomoo's series",
    // never as a healthy Alpaca one.
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier)
      .not.toBe('Alpaca');
    await manager.resetForTest();
  }, 30_000);

  it('AUTO/Alpaca data -> manual Moomoo pin -> Moomoo request FAILS leaves NO Alpaca candles', async () => {
    const registry = new MarketDataProviderRegistry();
    const alpaca = new ObservableFake('Alpaca', denseDaysBars('Alpaca', ALL_1M_DAYS), { windowed: false });
    const moomoo = new ToggleFailFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', ALL_1M_DAYS));
    registry.register(alpaca);
    registry.register(moomoo);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await flush(60);
    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Alpaca');
    expect(sourcesOf(manager).every((source) => source === 'Alpaca')).toBe(true);

    // Pin Moomoo and make the pinned request fail on the wire.
    moomoo.failWith(MOOMOO_TIMEOUT);
    await manager.setBarsOverride('Moomoo/OpenD');

    const sources = sourcesOf(manager);
    expect(sources.filter((source) => source === 'Alpaca')).toHaveLength(0);
    expect(sources.filter((source) => source !== 'Moomoo/OpenD')).toHaveLength(0);

    // ...and the failure is reported honestly as the PIN's own, not as Alpaca's data.
    const coverage = manager.getHistoricalCoverage(SYM);
    expect(coverage?.provider).toBe('ERROR');
    expect(coverage?.attemptErrors.join(' ')).toContain('Moomoo gateway request timed out');
    expect(manager.getSupplyStatus(SYM).find((item) => item.capability === 'historicalBars')?.supplier)
      .toBe('Moomoo/OpenD');
    await manager.resetForTest();
  }, 30_000);

  it('a pinned provider\'s OWN bars survive its own failing refresh (monotonic retention)', async () => {
    const registry = new MarketDataProviderRegistry();
    const alpaca = new ObservableFake('Alpaca', denseDaysBars('Alpaca', ALL_1M_DAYS), { windowed: false });
    const moomoo = new ToggleFailFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', ALL_1M_DAYS));
    registry.register(alpaca);
    registry.register(moomoo);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await flush(60);
    await manager.setBarsOverride('Moomoo/OpenD');
    const pinnedBars = sourcesOf(manager);
    expect(pinnedBars.length).toBeGreaterThan(0);
    expect(pinnedBars.every((source) => source === 'Moomoo/OpenD')).toBe(true);

    // A successful pin REPLACES the Alpaca series rather than blending into it.
    expect(pinnedBars.filter((source) => source === 'Alpaca')).toHaveLength(0);

    // Now the pinned provider starts failing. Its own valid bars must stay on screen —
    // the purge is provider-scoped, not "clear the chart when a request fails".
    moomoo.failWith(MOOMOO_TIMEOUT);
    await manager.setBarsOverride('Moomoo/OpenD');
    await flush(40);

    const after = sourcesOf(manager);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((source) => source === 'Moomoo/OpenD')).toBe(true);
    await manager.resetForTest();
  }, 30_000);

  it('switching the pin from Moomoo to Alpaca replaces the series (Moomoo -> Alpaca allowed)', async () => {
    const registry = new MarketDataProviderRegistry();
    const alpaca = new ObservableFake('Alpaca', denseDaysBars('Alpaca', ALL_1M_DAYS), { windowed: false });
    const moomoo = new ToggleFailFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', ALL_1M_DAYS));
    registry.register(alpaca);
    registry.register(moomoo);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await flush(60);
    await manager.setBarsOverride('Moomoo/OpenD');
    expect(sourcesOf(manager).every((source) => source === 'Moomoo/OpenD')).toBe(true);

    // Swap the pin: the Moomoo series is foreign under an Alpaca pin and must go, replaced
    // by Alpaca's own bars.
    await manager.setBarsOverride('Alpaca');

    const sources = sourcesOf(manager);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((source) => source === 'Alpaca')).toBe(true);
    expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Alpaca');
    await manager.resetForTest();
  }, 30_000);

  it('AUTO keeps its independent last-known-good retention (the purge is pin-scoped only)', async () => {
    const registry = new MarketDataProviderRegistry();
    const alpaca = new ToggleFailFake('Alpaca', denseDaysBars('Alpaca', ALL_1M_DAYS));
    const moomoo = new ToggleFailFake('Moomoo/OpenD', denseDaysBars('Moomoo/OpenD', ALL_1M_DAYS));
    registry.register(alpaca);
    registry.register(moomoo);
    const manager = new MarketDataSubscriptionManager(registry);

    await manager.watchSymbol(SYM);
    await flush(60);
    await manager.setBarsOverride('Moomoo/OpenD');
    expect(sourcesOf(manager).every((source) => source === 'Moomoo/OpenD')).toBe(true);

    // Hand routing back to AUTO with EVERY provider failing. AUTO has no single
    // authoritative provider, so the series already on screen must be retained — this is
    // the existing last-known-good contract, and the pin purge must not extend to it.
    moomoo.failWith(MOOMOO_TIMEOUT);
    alpaca.failWith('Alpaca 1m backfill timed out after 65s');
    await manager.setBarsOverride('AUTO');
    await flush(40);

    const after = sourcesOf(manager);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((source) => source === 'Moomoo/OpenD')).toBe(true);
    await manager.resetForTest();
  }, 30_000);
});

describe('deep enrichment pacing (the per-request deadline is a per-WALK budget)', () => {
  /** Fixed "now": Monday 2026-09-21 12:00 ET, so the deep window is a real 21-day span. */
  function fixedNow(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
  }

  const DEEP_DAYS = [3, 4, 8, 9, 10, 11, 14, 15, 16, 17];

  it('serialises DEEP walks against the SAME provider so none queues behind another', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      let release = (): void => undefined;
      const deepGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // ONE provider serving several watched symbols — the runtime shape of a manual
      // Moomoo/OpenD pin across a multi-ticker watchlist.
      const moomoo = new ConcurrencyProbeFake(
        'Moomoo/OpenD',
        denseDaysBars('Moomoo/OpenD', DEEP_DAYS),
        deepGate
      );
      registry.register(moomoo);
      const manager = new MarketDataSubscriptionManager(registry);

      for (const symbol of ['SYM1', 'SYM2', 'SYM3', 'SYM4']) {
        await manager.watchSymbol(symbol);
        // Let each symbol's fast paint settle so the deep phase is what is being measured.
        await flush(60);
      }

      // Every symbol's deep walk is wanted, but the gate is still shut, so exactly ONE of
      // them may have been issued. The rest must be WAITING, not running: two concurrent
      // 21-day walks against one quota-paced gateway queue each other past the seed
      // deadline, which is the defect this pins down.
      expect(moomoo.deepStarted).toBe(1);
      expect(moomoo.maxConcurrentDeep).toBe(1);

      // Let the serialised queue drain: all four must eventually run, still one at a time.
      release();
      for (let i = 0; i < 400 && moomoo.deepStarted < 4; i += 1) await flush();
      expect(moomoo.deepStarted).toBe(4);
      expect(moomoo.maxConcurrentDeep).toBe(1);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('runs DEEP enrichment against the FAST winner only (no cross-provider comparison walk)', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      let release = (): void => undefined;
      const deepGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const a = new ConcurrencyProbeFake('A-feed', denseDaysBars('A-feed', DEEP_DAYS), deepGate);
      const b = new ConcurrencyProbeFake('B-feed', denseDaysBars('B-feed', DEEP_DAYS), deepGate);
      registry.register(a);
      registry.register(b);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      for (let i = 0; i < 200 && a.deepStarted === 0; i += 1) await flush();

      // Requirement: once the fast winner is selected, the 21-day walk runs against THAT
      // provider only. The other eligible provider must NOT be walked concurrently merely to
      // compare the two — that doubled gateway load for no coverage gain. The winner's deep
      // request is issued and still blocked on the shut gate, proving it really ran.
      expect(a.deepStarted).toBe(1);
      expect(b.deepStarted).toBe(0);
      expect(a.maxConcurrentDeep).toBe(1);

      release();
      await flush(120);
      // The winner's deep delivery was adequate, so no fallback walk was ever needed.
      expect(b.deepStarted).toBe(0);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('falls back to another eligible provider when the fast winner cannot deliver deep coverage', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      // `Shallow` wins the fast race but genuinely cannot serve the 21-day window (empty
      // deep), so the deep phase must escalate ONCE to the next eligible provider.
      const shallow = new DeepEmptyFake('Shallow', denseBarsInFastWindow('Shallow'));
      const deep = new ObservableFake('Deep-feed', denseDaysBars('Deep-feed', DEEP_DAYS));
      registry.register(shallow);
      registry.register(deep);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      let coverage = manager.getHistoricalCoverage(SYM);
      for (let i = 0; i < 200 && coverage?.provider !== 'Deep-feed'; i += 1) {
        await flush();
        coverage = manager.getHistoricalCoverage(SYM);
      }

      expect(shallow.deepAttempts).toBe(1);
      expect(deep.deepProbes).toBeGreaterThanOrEqual(1);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Deep-feed');
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('async deep backfill (fire-and-forget upgrade)', () => {
  /** Fixed "now": Monday 2026-09-21 12:00 ET. Fast window = Fri/Mon tails; deep window = 10 dense days. */
  function fixedNow(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
  }

  it('deep-fills the 10-trading-day window and source-replaces a shallow fast paint', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      // Registered first ⇒ wins the fast tie; its day 21 sits INSIDE the 3-day fast
      // window while Deep-feed's fuller history only appears in the 21-day deep window.
      const shallow = new ObservableFake('Shallow', denseDayBars('Shallow', 21));
      const deep = new ObservableFake('Deep-feed', denseDaysBars('Deep-feed', DEEP_DAYS));
      registry.register(shallow);
      registry.register(deep);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Shallow');

      // Let the fire-and-forget deep backfill settle (pure-microtask probes).
      let coverage = manager.getHistoricalCoverage(SYM);
      for (let i = 0; i < 100 && coverage?.provider !== 'Deep-feed'; i += 1) {
        await flush();
        coverage = manager.getHistoricalCoverage(SYM);
      }

      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Deep-feed');
      const upgraded = manager.getHistoricalCoverage(SYM);
      expect(upgraded?.complete).toBe(true);
      expect(upgraded?.regularUsableDays).toBe(10);
      expect(upgraded?.pmUsableDays).toBe(10);
      expect(upgraded?.ahUsableDays).toBe(10);
      const series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBeGreaterThan(0);
      // Source-coherent REPLACE: the whole series is the deep winner's, never a blend.
      expect(series.every((bar) => bar.source === 'Deep-feed')).toBe(true);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('re-seeds within the TTL never re-deep and borrow the fresh cache instead of re-requesting', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      const shallow = new ObservableFake('Shallow', denseDayBars('Shallow', 21));
      const deep = new ObservableFake('Deep-feed', denseDaysBars('Deep-feed', DEEP_DAYS));
      registry.register(shallow);
      registry.register(deep);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);
      let coverage = manager.getHistoricalCoverage(SYM);
      for (let i = 0; i < 100 && coverage?.provider !== 'Deep-feed'; i += 1) {
        await flush();
        coverage = manager.getHistoricalCoverage(SYM);
      }
      // Exactly ONE bounded fast probe + ONE full deep probe per provider.
      expect(shallow.fastProbes).toBe(1);
      expect(deep.fastProbes).toBe(1);
      expect(shallow.deepProbes).toBe(1);
      expect(deep.deepProbes).toBe(1);

      const totalDeep = () => shallow.deepProbes + deep.deepProbes;
      const totalFast = () => shallow.fastProbes + deep.fastProbes;

      // Manual re-seed right away: bounded fast probes only, and the DEEP phase must
      // NOT re-run (TTL still fresh) — the 21-day window is never requested again.
      await manager.setBarsOverride('Shallow');
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Shallow');
      expect(totalDeep()).toBe(2);
      expect(totalFast()).toBeLessThanOrEqual(4);

      // AUTO re-seed right away: again bounded fast probes, still no re-deep. The fresh
      // fast evidence wins (Deep-feed hold no bars inside the 3-day window), which is
      // exactly the honest bounded behavior — the deep phase already did its fill.
      await manager.setBarsOverride('AUTO');
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Shallow');
      expect(totalDeep()).toBe(2);
      expect(totalFast()).toBeLessThanOrEqual(6);

      // A streaming-only re-route to the deep-coverage champion borrows the FRESH
      // per-symbol 1m cache: zero new 1m requests of either kind, and the series is
      // restored from the cached seed rather than re-requested.
      const fastBefore = totalFast();
      const deepBefore = totalDeep();
      manager.setCapabilityOverride('streamingBars', 'Deep-feed');
      await flush();
      expect(totalFast()).toBe(fastBefore);
      expect(totalDeep()).toBe(deepBefore);
      const series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBeGreaterThan(0);
      expect(series.every((bar) => bar.source === 'Shallow')).toBe(true);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('monotonic extended-hours history (a later inferior result never replaces a better series)', () => {
  /** Fixed "now": Monday 2026-09-21 12:00 ET (same reference as the deep-backfill suite). */
  function fixedNow(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
  }

  it('keeps the complete deep series when later fast AND deep winners are worse (disappearing-history regression)', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      // Recent-day provider FILLS the 3-day fast window but only carries day 21 (partial).
      const recent = new ObservableFake('Recent-Day', denseDayBars('Recent-Day', 21));
      // Full provider carries the complete 10-trading-day extended window (04:00–20:00) but
      // its DEEP probes begin FAILING after the first success — the runtime OpenD "high
      // frequency" rate-limit shape seen on Moomoo 1m deep requests.
      const full = new FlakyDeepFake('Full-947', denseDaysBars('Full-947', DEEP_DAYS), {
        failAfterSuccesses: 1,
      });
      registry.register(recent);
      registry.register(full);
      const manager = new MarketDataSubscriptionManager(registry);

      await manager.watchSymbol(SYM);

      // Fast phase paints the recent provider; the FIRST deep phase legitimately UPGRADES
      // to the complete provider (the monotonic gate must still ALLOW real upgrades).
      let coverage = manager.getHistoricalCoverage(SYM);
      for (let i = 0; i < 100 && coverage?.provider !== 'Full-947'; i += 1) {
        await flush();
        coverage = manager.getHistoricalCoverage(SYM);
      }
      expect(coverage?.provider).toBe('Full-947');
      expect(coverage?.complete).toBe(true);
      let series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBe(9_600);
      expect(series.every((bar) => bar.source === 'Full-947')).toBe(true);

      // The full provider's deep probes now FAIL, so any LATER deep winner is the inferior
      // recent provider. A heal/reconnect fires the AUTO reconsideration path which —
      // before the fix — DESTRUCTIVELY invalidated the stored 1m series and then reseeded,
      // letting the worse fast result paint over the complete extended series (appear →
      // disappear → reappear at runtime).
      vi.advanceTimersByTime(61_000); // deep-fill TTL AND seed-cache freshness (60s) expire
      await manager.reconnectAll();
      await flush(50);

      series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBe(9_600);
      expect(series.every((bar) => bar.source === 'Full-947')).toBe(true);
      coverage = manager.getHistoricalCoverage(SYM);
      expect(coverage?.provider).toBe('Full-947');
      expect(coverage?.complete).toBe(true);

      // The re-seed REALLY re-probed both the fast and deep phases (fresh probes after the
      // cache expired) — the monotonic guards, not a skipped fetch, preserved the series.
      expect(recent.fastProbes).toBeGreaterThanOrEqual(2);
      expect(full.deepAttempts).toBeGreaterThanOrEqual(2);

      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('keeps the manual Bars pin authoritative through later async re-seed phases', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      const pinned = new ObservableFake('Pinned-M', denseDayBars('Pinned-M', 21));
      const richer = new ObservableFake('Richer-R', denseDaysBars('Richer-R', DEEP_DAYS), { windowed: false });
      registry.register(pinned);
      registry.register(richer);
      const manager = new MarketDataSubscriptionManager(registry);

      const richerProbes = () => richer.fastProbes + richer.deepProbes;

      await manager.watchSymbol(SYM);
      // The INITIAL AUTO watch legitimately probed the richer competitor (fast + deep), so
      // record the baseline BEFORE the manual pin exists.
      const richerProbesAtPin = richerProbes();
      await manager.setBarsOverride('Pinned-M');

      let series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBeGreaterThan(0);
      expect(series.every((bar) => bar.source === 'Pinned-M')).toBe(true);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Pinned-M');
      expect(richerProbes()).toBe(richerProbesAtPin);

      // A heal/reseed cycle (no route change) and the deep-backfill re-run must NOT sneak
      // the richer, later-finishing AUTO candidate into a manual Bars pin.
      vi.advanceTimersByTime(61_000);
      await manager.reconnectAll();
      await flush(50);

      series = manager.getBarSeries(SYM, '1m');
      expect(series.length).toBeGreaterThan(0);
      expect(series.every((bar) => bar.source === 'Pinned-M')).toBe(true);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Pinned-M');
      // The AUTO competitor was never probed again while the pin was active.
      expect(richerProbes()).toBe(richerProbesAtPin);
      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('paced deep enrichment (displayed history is never blanked while Moomoo loads deeper)', () => {
  /**
   * The ten newest ET sessions a COMPLETED 21-day Moomoo walk returns, newest session
   * included: 2026-09-04, -08, -09, -10, -11, -14, -15, -16, -17 and -21.
   */
  const PACED_DEEP_DAYS = [4, 8, 9, 10, 11, 14, 15, 16, 17, 21];

  /** Fixed "now": Monday 2026-09-21 12:00 ET (same reference as the deep-backfill suite). */
  function fixedNow(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-21T16:00:00.000Z'));
  }

  it('keeps the fast Moomoo payload on screen, then upgrades to the newest 10 ET dates with PRE + ATH', async () => {
    fixedNow();
    try {
      const registry = new MarketDataProviderRegistry();
      // The pinned provider's bounded FAST window only reaches part of the newest
      // session (the window trims day 21 to its recent tail)...
      const moomoo = new PacedDeepFake(
        'Moomoo/OpenD',
        denseDayBars('Moomoo/OpenD', 21),
        // ...while its 21-day DEEP walk — the full ten newest ET sessions, newest
        // session included — is still queued behind the OpenD history pacer.
        denseDaysBars('Moomoo/OpenD', PACED_DEEP_DAYS)
      );
      registry.register(moomoo);
      const manager = new MarketDataSubscriptionManager(registry);

      // Manual pin: the pinned provider is the ONLY candidate, and a pin stays
      // authoritative (unchanged behaviour).
      await manager.setBarsOverride('Moomoo/OpenD');
      await manager.activateSelection(SYM);

      // 1. The fast paint is real, single-source data — never a blank chart.
      const painted = manager.getBarSeries(SYM, '1m');
      expect(painted.length).toBeGreaterThan(0);
      expect(painted.every((bar) => bar.source === 'Moomoo/OpenD')).toBe(true);
      expect(manager.getHistoricalCoverage(SYM)?.provider).toBe('Moomoo/OpenD');

      // 2. The deep walk really is still in flight at this point.
      for (let i = 0; i < 100 && moomoo.deepInFlight === 0; i += 1) await flush();
      expect(moomoo.deepInFlight).toBe(1);

      // 3. While it loads, the DISPLAYED series is preserved exactly — enrichment must
      //    never blank or partially replace what the user is looking at.
      const during = manager.getBarSeries(SYM, '1m');
      expect(during.length).toBe(painted.length);
      expect(during.every((bar) => bar.source === 'Moomoo/OpenD')).toBe(true);

      // 4. Release the paced walk: the series upgrades to the newest ten ET dates.
      moomoo.releaseDeep();
      for (let i = 0; i < 200 && manager.getBarSeries(SYM, '1m').length <= painted.length; i += 1) {
        await flush();
      }
      const coverage = manager.getHistoricalCoverage(SYM);

      const enriched = manager.getBarSeries(SYM, '1m');
      // Exactly the ten newest real ET trading dates from the completed walk.
      const etDates = new Set(
        enriched.map((bar) => {
          const wall = etWall(bar.timestamp, ET_TIME_ZONE);
          return `${wall.year}-${wall.month}-${wall.day}`;
        })
      );
      expect(etDates.size).toBe(10);
      expect(etDates.has('2026-9-21')).toBe(true);
      expect(etDates.has('2026-9-4')).toBe(true);
      expect(etDates.has('2026-9-3')).toBe(false);
      // Real bars only: 10 dense sessions x 960 one-minute bars, all from the pin.
      expect(enriched.length).toBe(9_600);
      expect(enriched.every((bar) => bar.source === 'Moomoo/OpenD')).toBe(true);
      expect(coverage?.provider).toBe('Moomoo/OpenD');

      // 5. Real extended hours survive: the newest session still carries PRE and ATH.
      const newestDayStart = etWallToMs(2026, 9, 21, 0, 0, 'America/New_York');
      const newest = enriched.filter((bar) => bar.timestamp >= newestDayStart);
      expect(newest.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 4, 0, 'America/New_York'))).toBe(true);
      expect(newest.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 9, 30, 'America/New_York'))).toBe(true);
      expect(newest.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 16, 0, 'America/New_York'))).toBe(true);
      expect(newest.some((bar) => bar.timestamp === etWallToMs(2026, 9, 21, 19, 59, 'America/New_York'))).toBe(true);

      await manager.resetForTest();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});