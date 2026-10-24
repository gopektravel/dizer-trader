import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteCallback } from '../MarketDataProvider';
import { MoomooMarketDataProvider } from '../moomoo/MoomooMarketDataProvider';
import type { MoomooOpenDState, MoomooQuote, MoomooStreamSnapshot } from '../moomoo/types';
import type { MarketDataTrade } from '../../types/marketData';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue([() => {}]),
  UnlistenFn: undefined,
}));

type TradePayload = {
  symbol: string;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  /** RAW OpenD ticker_type, preserved for provenance. */
  tickerType?: number;
  /** Classified kind: only 'EXECUTION' is admitted to the canonical tape. */
  kind?: string;
  direction?: number;
  timestampMs: number;
};

const provider = () =>
  new MoomooMarketDataProvider() as unknown as {
    onTrade(cb: (t: MarketDataTrade) => void): () => void;
    onQuote(cb: QuoteCallback): () => void;
    onMoomooTrade(payload: TradePayload): void;
    onMoomooQuote(payload: MoomooQuote): void;
    applyStreamSnapshot(snapshot: MoomooStreamSnapshot): void;
    getStatus(): {
      connected: boolean;
      dataQuality: string;
      errorMessage?: string;
      statusLabel?: string;
    };
    getOpenDState(): MoomooOpenDState;
    getNonExecutionCount(symbol: string): number;
  };

/** Minimal backend snapshot fixture; opendState defaults to CONNECTED. */
function snapshot(overrides: Partial<MoomooStreamSnapshot>): MoomooStreamSnapshot {
  return {
    state: 'DISCONNECTED',
    gatewayHost: '127.0.0.1',
    gatewayPort: 11111,
    entitlementFeed: 'NONE',
    quoteRight: 'NONE',
    orderBookCapable: false,
    subscribedSymbols: [],
    connectedAtMs: null,
    lastActivityMs: null,
    errorMessage: null,
    warningMessage: null,
    sessionPhase: null,
    staleAfterMs: 10_000,
    opendState: 'CONNECTED',
    opendPath: null,
    opendDetail: null,
    ...overrides,
  };
}

describe('Moomoo/OpenD trade normalization (T&S)', () => {
  it('normalizes a backend ticker push into a MarketDataTrade preserving all metadata', () => {
    const p = provider();
    let seen: MarketDataTrade | null = null;
    p.onTrade((t) => {
      seen = t;
    });
    p.onMoomooTrade({
      symbol: 'NVDA',
      price: 225.02,
      size: 350,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestampMs: 1_234_600,
      tickerType: 22,
      kind: 'EXECUTION',
    });

    expect(seen).toEqual({
      symbol: 'NVDA',
      source: 'Moomoo/OpenD',
      price: 225.02,
      size: 350,
      exchange: undefined,
      condition: 'ExtendedTradingHours',
      direction: 2,
      timestamp: 1_234_600,
    });
  });

  it('never invents direction or condition when the feed omits them', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => {
      seen.push(t);
    });
    p.onMoomooTrade({
      symbol: 'AAPL',
      price: 341.07,
      size: 100,
      timestampMs: 55,
      kind: 'EXECUTION',
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].direction).toBeUndefined();
    expect(seen[0].condition).toBeUndefined();
    expect(seen[0].exchange).toBeUndefined();
  });

  it('emits each print in order — a batch from the backend stays a batch', () => {
    const p = provider();
    const prices: number[] = [];
    p.onTrade((t) => prices.push(t.price));

    p.onMoomooTrade({ symbol: 'TSLA', price: 265.1, size: 10, timestampMs: 1, kind: 'EXECUTION' });
    p.onMoomooTrade({ symbol: 'TSLA', price: 265.15, size: 500, timestampMs: 2, kind: 'EXECUTION' });
    p.onMoomooTrade({ symbol: 'TSLA', price: 265.2, size: 75, timestampMs: 3, kind: 'EXECUTION' });

    expect(prices).toEqual([265.1, 265.15, 265.2]);
  });

  it('does NOT de-duplicate: Moomoo carries no reliable trade id, so events are preserved', () => {
    // Per the Stage-5 rule, identity that is not reliable must never delete volume. Two
    // genuinely distinct prints that share every field are BOTH kept.
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    const print = { symbol: 'NVDA', price: 225, size: 100, tickerType: 1, kind: 'EXECUTION', timestampMs: 1 } as const;
    p.onMoomooTrade(print);
    p.onMoomooTrade(print);
    expect(seen).toHaveLength(2);
  });

  it('advances the L1 tape last price from a genuine trade (once the quote tape is seeded)', () => {
    const p = provider();
    const updated: number[] = [];
    p.onQuote((q) => updated.push(q.last));
    // Snapshot/live seed establishes the quote cell (real app: snapshot seeding).
    p.onMoomooQuote({ symbol: 'SOFI', bid: 19.84, ask: 19.86, bidSize: 50, askSize: 60, last: 19.85, lastSize: 0, timestampMs: 100 });
    p.onMoomooTrade({ symbol: 'SOFI', price: 19.87, size: 500, timestampMs: 999, kind: 'EXECUTION' });

    expect(updated).toEqual([19.86, 19.87]);
  });
});

describe('Moomoo/OpenD execution integrity (only genuine executions reach the tape)', () => {
  it('A. AUTOMATCH (EXECUTION) is emitted as a canonical print', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    // tickerType 1 === AUTOMATCH, the canonical matched-execution type.
    p.onMoomooTrade({ symbol: 'NVDA', price: 225, size: 100, tickerType: 1, kind: 'EXECUTION', timestampMs: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0].price).toBe(225);
  });

  it('B. NONE_AUTOMATCH (NON_EXECUTION) never reaches the tape', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    // tickerType 3 === NONE_AUTOMATCH, the measured offender.
    p.onMoomooTrade({ symbol: 'NVDA', price: 225, size: 100, tickerType: 3, kind: 'NON_EXECUTION', timestampMs: 1 });
    expect(seen).toHaveLength(0);
    expect(p.getNonExecutionCount('NVDA')).toBe(1);
  });

  it('C. UNKNOWN is never emitted as a canonical execution', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    p.onMoomooTrade({ symbol: 'NVDA', price: 225, size: 100, tickerType: 4242, kind: 'UNKNOWN', timestampMs: 1 });
    expect(seen).toHaveLength(0);
  });

  it('C2. a MISSING kind fails safe (not treated as an execution)', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    // No `kind` at all: the provider cannot vouch for this event, so it must not print.
    p.onMoomooTrade({ symbol: 'NVDA', price: 225, size: 100, timestampMs: 1 });
    expect(seen).toHaveLength(0);
  });

  it('D. a mixed stream yields exactly the executions', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    for (let i = 0; i < 100; i += 1) {
      p.onMoomooTrade({ symbol: 'SPY', price: 763 + i / 100, size: 1, tickerType: 1, kind: 'EXECUTION', timestampMs: i });
    }
    for (let i = 0; i < 150; i += 1) {
      p.onMoomooTrade({ symbol: 'SPY', price: 800 + i, size: 1, tickerType: 3, kind: 'NON_EXECUTION', timestampMs: i });
    }
    // 100 prints, not 250.
    expect(seen).toHaveLength(100);
    expect(p.getNonExecutionCount('SPY')).toBe(150);
  });

  it('E. a non-execution with plausible price and size is still rejected', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    p.onMoomooTrade({
      symbol: 'SPY',
      price: 763.42,
      size: 5_000_000,
      condition: 'NoneAutomatch',
      tickerType: 3,
      kind: 'NON_EXECUTION',
      timestampMs: 1,
    });
    expect(seen).toHaveLength(0);
  });

  it('F. an execution with an unusual price is retained (no appearance filter)', () => {
    const p = provider();
    const seen: MarketDataTrade[] = [];
    p.onTrade((t) => seen.push(t));
    p.onMoomooTrade({ symbol: 'XYZ', price: 0.0001, size: 1, tickerType: 1, kind: 'EXECUTION', timestampMs: 1 });
    expect(seen).toHaveLength(1);
  });

  it('G. the raw provider event is still inspectable in diagnostics', () => {
    const p = provider();
    p.onMoomooTrade({ symbol: 'NVDA', price: 225, size: 100, tickerType: 3, kind: 'NON_EXECUTION', timestampMs: 1 });
    // The rejected event is counted (observable) rather than silently dropped.
    expect(p.getNonExecutionCount('NVDA')).toBe(1);
  });

  it('J. non-executions do not advance the L1 tape last price', () => {
    const p = provider();
    const updated: number[] = [];
    p.onQuote((q) => updated.push(q.last));
    p.onMoomooQuote({ symbol: 'SOFI', bid: 19.84, ask: 19.86, bidSize: 50, askSize: 60, last: 19.85, lastSize: 0, timestampMs: 100 });
    // A non-execution must not move the last price.
    p.onMoomooTrade({ symbol: 'SOFI', price: 99.99, size: 1, tickerType: 3, kind: 'NON_EXECUTION', timestampMs: 200 });
    expect(updated).toEqual([19.86]);
    // A genuine execution does.
    p.onMoomooTrade({ symbol: 'SOFI', price: 19.87, size: 1, tickerType: 1, kind: 'EXECUTION', timestampMs: 300 });
    expect(updated).toEqual([19.86, 19.87]);
  });
});

describe('Moomoo/OpenD gateway lifecycle (OpenD auto-start states)', () => {
  it('STARTING OPEN D = standby, chip shown, launch detail surfaced, no ERROR over-reach', () => {
    const p = provider();
    p.applyStreamSnapshot(
      snapshot({
        opendState: 'STARTING_OPEN_D',
        opendDetail: 'Launching C:\\…\\OpenD.exe …',
      })
    );
    const s = p.getStatus();
    expect(s.connected).toBe(false);
    expect(s.dataQuality).toBe('DISCONNECTED');
    expect(s.statusLabel).toBe('STARTING_OPEN_D');
    expect(s.errorMessage).toContain('Launching');
    expect(p.getOpenDState()).toBe('STARTING_OPEN_D');
  });

  it('WAITING FOR LOGIN surfaces the honest MOOMOO — LOGIN REQUIRED state', () => {
    const p = provider();
    p.applyStreamSnapshot(
      snapshot({
        opendState: 'WAITING_FOR_LOGIN',
        opendDetail: 'MOOMOO — LOGIN REQUIRED: finish the OpenD console login, then reconnect.',
      })
    );
    const s = p.getStatus();
    expect(s.connected).toBe(false);
    expect(s.statusLabel).toBe('WAITING_FOR_LOGIN');
    expect(s.errorMessage).toContain('MOOMOO — LOGIN REQUIRED');
    expect(p.getOpenDState()).toBe('WAITING_FOR_LOGIN');
  });

  it('OPEN D OFFLINE reports the gateway missing without inventing data', () => {
    const p = provider();
    p.applyStreamSnapshot(
      snapshot({
        opendState: 'OPEN_D_OFFLINE',
        opendDetail: 'OPEN D OFFLINE — OpenD.exe not found.',
      })
    );
    const s = p.getStatus();
    expect(s.connected).toBe(false);
    expect(s.dataQuality).toBe('DISCONNECTED');
    expect(s.statusLabel).toBe('OPEN_D_OFFLINE');
    expect(s.errorMessage).toContain('OPEN D OFFLINE');
  });

  it('CONNECTED gateway + CONNECTED stream is a live provider with no lifecycle chip', () => {
    const p = provider();
    p.applyStreamSnapshot(
      snapshot({
        state: 'CONNECTED',
        opendState: 'CONNECTED',
        orderBookCapable: true,
        subscribedSymbols: ['NVDA'],
      })
    );
    const s = p.getStatus();
    expect(s.connected).toBe(true);
    expect(s.dataQuality).toBe('REALTIME');
    expect(s.statusLabel).toBeUndefined();
    expect(s.errorMessage).toBeUndefined();
    expect(p.getOpenDState()).toBe('CONNECTED');
  });
});

/**
 * A gateway parked in one non-CONNECTED state is re-published on EVERY backend poll. Acting
 * on each of those was measured in the running app as a hot loop: 4,620 identical
 * `boundary-live.moomoo_state` lines out of 20,212 total, each also pushing a fresh status
 * object through every listener and so re-rendering the UI.
 */
describe('Moomoo/OpenD gateway state is surfaced once, not once per poll', () => {
  it('emits exactly one status transition for a repeatedly re-published identical state', () => {
    const p = new MoomooMarketDataProvider() as unknown as {
      applyStreamSnapshot(s: MoomooStreamSnapshot): void;
      onStatusChange(cb: (s: { statusLabel?: string }) => void): () => void;
    };
    let emissions = 0;
    p.onStatusChange(() => {
      emissions += 1;
    });

    const waiting = snapshot({
      opendState: 'WAITING_FOR_LOGIN',
      opendDetail: 'LOGIN REQUIRED: complete the OpenD interactive login.',
    });
    for (let i = 0; i < 500; i += 1) p.applyStreamSnapshot(waiting);

    // One transition to the new state, then silence — not 500 emissions.
    expect(emissions).toBe(1);
  });

  it('still surfaces the SAME state again after a recovery and a relapse', () => {
    const p = new MoomooMarketDataProvider() as unknown as {
      applyStreamSnapshot(s: MoomooStreamSnapshot): void;
      onStatusChange(cb: (s: { statusLabel?: string }) => void): () => void;
    };
    const seen: (string | undefined)[] = [];
    p.onStatusChange((s: { statusLabel?: string }) => {
      seen.push(s.statusLabel);
    });

    const waiting = snapshot({
      opendState: 'WAITING_FOR_LOGIN',
      opendDetail: 'LOGIN REQUIRED.',
    });
    p.applyStreamSnapshot(waiting);
    p.applyStreamSnapshot(waiting);
    // Recovery clears the dedupe...
    p.applyStreamSnapshot(snapshot({ opendState: 'CONNECTED' }));
    // ...so an identical relapse must NOT be swallowed as "already seen".
    p.applyStreamSnapshot(waiting);
    p.applyStreamSnapshot(waiting);

    expect(seen.filter((s) => s === 'WAITING_FOR_LOGIN')).toHaveLength(2);
  });

  it('surfaces a genuinely CHANGED state immediately', () => {
    const p = new MoomooMarketDataProvider() as unknown as {
      applyStreamSnapshot(s: MoomooStreamSnapshot): void;
      onStatusChange(cb: (s: { statusLabel?: string }) => void): () => void;
    };
    const seen: (string | undefined)[] = [];
    p.onStatusChange((s) => {
      seen.push(s.statusLabel);
    });

    p.applyStreamSnapshot(snapshot({ opendState: 'OPEN_D_OFFLINE' }));
    p.applyStreamSnapshot(snapshot({ opendState: 'OPEN_D_OFFLINE' }));
    p.applyStreamSnapshot(snapshot({ opendState: 'OPEN_D_RETRYING' }));

    expect(seen).toEqual(['OPEN_D_OFFLINE', 'OPEN_D_RETRYING']);
  });
});

describe('Moomoo/OpenD self-healing (M7 reconnect regime)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockReset();
    // A plain `{}` resolve means "opend=CONNECTED but stream DISCONNECTED" — the
    // provider treats that as NOT healthy, so it keeps retrying (deterministic).
    vi.mocked(invoke).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { window?: unknown }).window;
  });

  /** Provider surfaced with its PRIVATE snapshot injector exposed (existing pattern). */
  function live(): {
    applyStreamSnapshot(s: MoomooStreamSnapshot): void;
    getStatus(): { connected: boolean; dataQuality: string; statusLabel?: string; errorMessage?: string };
    getOpenDState(): MoomooOpenDState;
    isRecovering(): boolean;
    recoverConnection(): Promise<void>;
    disconnect(): Promise<void>;
    subscribeQuotes(s: string): void;
    subscribeBars(s: string, tf: '1m' | '5m'): void;
    subscribeDepth(s: string): void;
  } {
    return new MoomooMarketDataProvider() as unknown as {
      applyStreamSnapshot(s: MoomooStreamSnapshot): void;
      getStatus(): { connected: boolean; dataQuality: string; statusLabel?: string; errorMessage?: string };
      getOpenDState(): MoomooOpenDState;
      isRecovering(): boolean;
      recoverConnection(): Promise<void>;
      disconnect(): Promise<void>;
      subscribeQuotes(s: string): void;
      subscribeBars(s: string, tf: '1m' | '5m'): void;
      subscribeDepth(s: string): void;
    };
  }

  /** Cast a backend-style RAW lifecycle label (spaces) into the enum slot for fixtures. */
  function raw(s: string): MoomooOpenDState {
    return s as MoomooOpenDState;
  }

  function tauriWindow(): void {
    // Inside Tauri `window.__TAURI_INTERNALS__` exists; tests use it to flip the
    // runtime guard so the real connect/reconnect code path runs.
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
  }

  it('normalizes backend raw labels to the canonical enum (spaces → underscores)', () => {
    const p = live();
    p.applyStreamSnapshot(snapshot({ opendState: raw('OPEN D OFFLINE') }));
    expect(p.getOpenDState()).toBe('OPEN_D_OFFLINE');
    p.applyStreamSnapshot(snapshot({ opendState: raw('STARTING OPEN D') }));
    expect(p.getOpenDState()).toBe('STARTING_OPEN_D');
    p.applyStreamSnapshot(snapshot({ opendState: raw('WAITING FOR LOGIN') }));
    expect(p.getOpenDState()).toBe('WAITING_FOR_LOGIN');
    p.applyStreamSnapshot(snapshot({ opendState: raw('OPEN D RETRYING') }));
    expect(p.getOpenDState()).toBe('OPEN_D_RETRYING');
  });

  it('OPEN D EXIT → OFFLINE snapshot schedules a bounded auto-reconnect that heals to CONNECTED', async () => {
    tauriWindow();
    const p = live();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'moomoo_connect') {
        return snapshot({ state: 'CONNECTED', opendState: 'CONNECTED' });
      }
      return {};
    });

    // Gateway dies mid-session (backend relaunches it): honest OFFLINE + retry armed.
    p.applyStreamSnapshot(
      snapshot({ opendState: raw('OPEN D OFFLINE'), opendDetail: 'gateway exited' })
    );
    expect(p.getStatus().connected).toBe(false);
    expect(p.getStatus().statusLabel).toBe('OPEN D OFFLINE');
    expect(p.isRecovering()).toBe(true);

    await vi.advanceTimersByTimeAsync(2_400); // first backoff fires (2s ± 15% jitter ≤ 2.3s)
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('moomoo_connect');
    const s = p.getStatus();
    expect(s.connected).toBe(true);
    expect(s.dataQuality).toBe('REALTIME');
    expect(p.isRecovering()).toBe(false);
  });

  it('WAITING FOR LOGIN never schedules a reconnect — a human action is not a retry storm', async () => {
    tauriWindow();
    const p = live();
    p.applyStreamSnapshot(
      snapshot({
        opendState: raw('WAITING FOR LOGIN'),
        opendDetail: 'MOOMOO — LOGIN REQUIRED',
      })
    );
    expect(p.getStatus().statusLabel).toBe('WAITING FOR LOGIN');
    expect(p.isRecovering()).toBe(false);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith('moomoo_connect');
  });

  it('OPEN D RETRYING surfaces the honest lifecycle AND re-arms recovery', () => {
    tauriWindow();
    const p = live();
    p.applyStreamSnapshot(
      snapshot({
        opendState: raw('OPEN D RETRYING'),
        opendDetail: 'relaunching in ~2s',
      })
    );
    expect(p.getStatus().connected).toBe(false);
    expect(p.getStatus().statusLabel).toBe(raw('OPEN D RETRYING'));
    expect(p.getStatus().errorMessage).toBeTruthy();
    expect(p.isRecovering()).toBe(true);
  });

  it('repeated Connect failures grow the bounded backoff — no spawn storm', async () => {
    tauriWindow();
    const p = live();
    // The gateway stays DEAD for every attempt: each connect snapshot re-reports
    // OPEN D OFFLINE, so the backoff counter truly grows (2s → 4s → 8s → 16s → 30s…).
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'moomoo_connect') {
        return snapshot({ opendState: raw('OPEN D OFFLINE'), opendDetail: 'exited' });
      }
      return {};
    });
    p.applyStreamSnapshot(
      snapshot({ opendState: raw('OPEN D OFFLINE'), opendDetail: 'exited' })
    );
    // Bounded backoff within the first 90s (jitter ±15% shifts arrivals within 5–6
    // attempts). A storm would land 30+ connects; a dead gateway here lands ≤ 7.
    await vi.advanceTimersByTimeAsync(90_000);
    const connects = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === 'moomoo_connect').length;
    expect(connects).toBeGreaterThanOrEqual(4);
    expect(connects).toBeLessThanOrEqual(7);
    expect(p.isRecovering()).toBe(true);
  });

  it('recoverConnection() bypasses remaining backoff and restores DESIRED subscriptions', async () => {
    tauriWindow();
    const p = live();
    // EVERY command resolves a CONNECTED stream so fire-and-forget re-assert snapshots
    // keep the provider connected (deterministic; the assert targets are the invoke calls).
    vi.mocked(invoke).mockImplementation(async () =>
      snapshot({ state: 'CONNECTED', opendState: 'CONNECTED', subscribedSymbols: ['AAPL', 'MSFT'] })
    );

    p.subscribeQuotes('AAPL');
    p.subscribeBars('MSFT', '1m');
    p.subscribeDepth('NVDA');

    // Gateway dies: OFFLINE arms a 2s retry — manual [RETRY] must ignore that wait.
    p.applyStreamSnapshot(snapshot({ opendState: raw('OPEN D OFFLINE') }));
    expect(p.isRecovering()).toBe(true);
    await p.recoverConnection();

    expect(vi.mocked(invoke)).toHaveBeenCalledWith('moomoo_connect');
    expect(p.getStatus().connected).toBe(true);
    expect(p.isRecovering()).toBe(false);
    // Desired subscriptions re-asserted after the healed transport.
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('moomoo_subscribe', {
      args: { symbol: 'AAPL' },
    });
    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      'moomoo_subscribe_bars',
      { args: { symbol: 'MSFT' } }
    );
    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      'moomoo_subscribe_depth',
      { args: { symbol: 'NVDA' } }
    );
  });

  it('a CONNECTED snapshot while retrying resets the regime (healthy, no stale retry)', async () => {
    tauriWindow();
    const p = live();
    p.applyStreamSnapshot(snapshot({ opendState: raw('OPEN D OFFLINE') }));
    expect(p.isRecovering()).toBe(true);
    // Backend heals on its own (backend-side relaunch raced ahead of the TS retry).
    p.applyStreamSnapshot(snapshot({ state: 'CONNECTED', opendState: 'CONNECTED' }));
    expect(p.isRecovering()).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith('moomoo_connect');
  });

  it('disconnect() cancels an armed retry (clean teardown, no phantom reconnect)', () => {
    tauriWindow();
    const p = live();
    p.applyStreamSnapshot(snapshot({ opendState: raw('OPEN D OFFLINE') }));
    expect(p.isRecovering()).toBe(true);
    void p.disconnect();
    expect(p.isRecovering()).toBe(false);
    // Vitest would fail on a pending timer during fake-timer teardown otherwise.
    vi.runAllTimers();
  });
});
/**
 * A reconnect that restores NOTHING must not be able to report that it restored
 * everything.
 *
 * The re-assert path used to log the size of its *desired* symbol sets while discarding
 * every rejection, so a reconnect against a gateway that was not logged in still printed
 * `restored 2 quotes/2 bars/2 depth`. That false success is what let stale-recovery run 70
 * times with nothing flowing: the log claimed recovery worked, so nothing escalated.
 */
describe('Moomoo/OpenD re-assert reports delivered-of-attempted, never the desired count', () => {
  /** Provider with its private re-assert entry point and desired-set fields exposed. */
  function live(): {
    desiredQuoteSymbols: Set<string>;
    desiredBarSymbols: Set<string>;
    desiredDepthSymbols: Set<string>;
    reassertDesiredSubscriptions(): void;
    applyStreamSnapshot(s: MoomooStreamSnapshot): void;
  } {
    return new MoomooMarketDataProvider() as unknown as {
      desiredQuoteSymbols: Set<string>;
      desiredBarSymbols: Set<string>;
      desiredDepthSymbols: Set<string>;
      reassertDesiredSubscriptions(): void;
      applyStreamSnapshot(s: MoomooStreamSnapshot): void;
    };
  }

  /** rtLog writes to console.log; capture just that one line. */
  function captureResubLog(run: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(' '));
    });
    return run().then(() => {
      spy.mockRestore();
      return lines.find((l) => l.includes('moomoo_resub')) ?? '';
    });
  }

  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('counts only the re-issues that actually resolved', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'moomoo_subscribe') return snapshot({ opendState: 'CONNECTED' });
      if (cmd === 'moomoo_subscribe_bars') throw new Error('bars refused by gateway');
      throw new Error('depth refused by gateway');
    });

    const p = live();
    p.desiredQuoteSymbols.add('AAPL');
    p.desiredBarSymbols.add('AAPL');
    p.desiredDepthSymbols.add('AAPL');

    const line = await captureResubLog(async () => {
      p.reassertDesiredSubscriptions();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // One of three resolved. The desired count (3/3/3) would be a lie.
    expect(line).toContain('restored 1/1 quotes, 0/1 bars, 0/1 depth');
    expect(line).toContain('2 FAILED');
    expect(line).not.toContain('restored 1/1 quotes/1/1/1');
  });

  it('reports a clean re-assert with no FAILED clause', async () => {
    vi.mocked(invoke).mockImplementation(async () => snapshot({ opendState: 'CONNECTED' }));

    const p = live();
    p.desiredQuoteSymbols.add('AAPL');
    p.desiredBarSymbols.add('AAPL');
    p.desiredDepthSymbols.add('AAPL');

    const line = await captureResubLog(async () => {
      p.reassertDesiredSubscriptions();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(line).toContain('restored 1/1 quotes, 1/1 bars, 1/1 depth');
    expect(line).not.toContain('FAILED');
  });

  it('stays silent when there is nothing desired, rather than claiming 0/0 restored', async () => {
    vi.mocked(invoke).mockResolvedValue(snapshot({ opendState: 'CONNECTED' }));
    const p = live();

    const line = await captureResubLog(async () => {
      p.reassertDesiredSubscriptions();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(line).toBe('');
    expect(vi.mocked(invoke)).not.toHaveBeenCalled();
  });
});
