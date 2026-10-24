/**
 * Paper Party — Bounded Reconnect Controller (M7 self-healing)
 *
 * Per-provider automatic recovery with BOUNDED exponential backoff + jitter. One
 * instance owns the reconnect lifecycle of a single provider transport and drives the
 * "retry automatically until genuinely healthy, then stay quiet" loop.
 *
 * Backoff sequence (base 2000ms, ±15% jitter, 30s cap, never below 1s):
 *   2s → 5s → 10s → 20s → 30s → 30s …
 * The counter resets to 0 the moment an attempt succeeds, so the next failure always
 * starts back at the short delay.
 *
 * Concurrency contract (requirement 2/6):
 *  - `schedule()` arms a timer; no-op while one is already armed (never double-arm).
 *  - `runNow()` is the manual [RETRY] bypass — it cancels any armed timer and runs an
 *    attempt immediately. A concurrent automatic attempt coalesces onto the SAME
 *    in-flight promise (single-flight — no duplicate transports/connects ever).
 *  - On failure the controller re-arms itself with the (bounded) grown delay, so the
 *    loop NEVER tight-loops even when the transport is permanently dead.
 *  - On success the counter resets; the loop goes quiet until the next failure signal.
 *
 * All timers are plain `setTimeout`, deterministic under `vi.useFakeTimers()`.
 */

export interface BoundedReconnectOptions {
  /** First-attempt delay ms (default 2000). */
  baseMs?: number;
  /** Hard cap ms (default 30_000). */
  maxMs?: number;
  /** Jitter ratio around the nominal delay, 0..1 (default 0.15). */
  jitterRatio?: number;
  /** Random source for jitter (injectable for deterministic tests). */
  random?: () => number;
}

/**
 * Attempt outcome: `true` = genuinely healthy now (backoff resets), `false` = still
 * failing (backoff grows), or throw (treated as `false`). `undefined`/void counts as
 * healthy for callers that never report an explicit failure.
 */
export type ReconnectAttempt = () => Promise<boolean | void> | boolean | void;

/** Pure, deterministic backoff for the Nth consecutive attempt (0-based). */
export function backoffDelayForAttempt(
  attempt: number,
  options: { baseMs?: number; maxMs?: number; jitterRatio?: number; random?: () => number } = {}
): number {
  const baseMs = Math.max(1, options.baseMs ?? 2_000);
  const maxMs = Math.max(baseMs, options.maxMs ?? 30_000);
  const jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.15));
  const random = options.random ?? Math.random;
  // 2^attempt is capped so the multiplication can never overflow into Infinity.
  const nominal = Math.min(baseMs * Math.pow(2, Math.min(attempt, 12)), maxMs);
  const amplitude = nominal * jitterRatio;
  const jittered = nominal - amplitude + random() * 2 * amplitude;
  return Math.max(1_000, Math.round(jittered));
}

export class BoundedReconnect {
  private readonly onAttempt: ReconnectAttempt;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;

  private attemptCount = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightPromise: Promise<boolean> | null = null;

  constructor(onAttempt: ReconnectAttempt, options: BoundedReconnectOptions = {}) {
    this.onAttempt = onAttempt;
    this.baseMs = Math.max(1, options.baseMs ?? 2_000);
    this.maxMs = Math.max(this.baseMs, options.maxMs ?? 30_000);
    this.jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.15));
    this.random = options.random ?? Math.random;
  }

  /** Nominal (jittered) backoff delay for the CURRENT attempt count, in ms. */
  get delayMs(): number {
    return backoffDelayForAttempt(this.attemptCount, {
      baseMs: this.baseMs,
      maxMs: this.maxMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    });
  }

  /** True while a timer is armed OR an attempt is currently executing. */
  get active(): boolean {
    return this.timer !== null || this.inFlightPromise !== null;
  }

  /** True while an attempt is executing right now (single-flight guard). */
  get inFlight(): boolean {
    return this.inFlightPromise !== null;
  }

  /** True while a retry timer is armed (waiting out backoff). */
  get pending(): boolean {
    return this.timer !== null;
  }

  /** Consecutive unsuccessful attempts so far (0 = healthy). */
  get attempts(): number {
    return this.attemptCount;
  }

  /**
   * Arms the next automatic attempt with the current backoff delay. No-op when a timer
   * is already armed (or an attempt is in flight — the in-flight one already re-arms
   * itself on failure). Returns true when a NEW timer was armed.
   */
  schedule(): boolean {
    return this.arm();
  }

  /**
   * Manual [RETRY] bypass: cancels any armed backoff and runs the attempt NOW.
   * If an attempt is already running (automatic or manual) it coalesces onto that same
   * in-flight promise — never two transports/connects at once. Resolves when the
   * attempt settles.
   */
  runNow(): Promise<void> {
    const current = this.inFlightPromise;
    if (current) {
      return current.then(
        () => undefined,
        () => undefined
      );
    }
    this.clearTimer();
    void this.executeAttempt();
    const started = this.inFlightPromise;
    return started
      ? started.then(
          () => undefined,
          () => undefined
        )
      : Promise.resolve();
  }

  /** A genuinely healthy feed: cancel any armed timer AND reset the backoff counter. */
  reset(): void {
    this.clearTimer();
    this.attemptCount = 0;
  }

  /** Teardown: cancel any armed timer WITHOUT resetting the counter. */
  cancel(): void {
    this.clearTimer();
  }

  private arm(): boolean {
    if (this.timer !== null) return false;
    const delay = this.delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.executeAttempt();
    }, delay);
    return true;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async executeAttempt(): Promise<void> {
    if (this.inFlightPromise) return; // single-flight
    this.inFlightPromise = (async () => {
      try {
        const result = await this.onAttempt();
        return result !== false;
      } catch {
        return false;
      }
    })();
    let healthy = false;
    try {
      healthy = await this.inFlightPromise;
    } finally {
      // Clear the in-flight flag BEFORE re-arming so `arm()` sees a free slot.
      this.inFlightPromise = null;
    }
    if (healthy) {
      this.attemptCount = 0;
    } else {
      this.attemptCount = Math.min(this.attemptCount + 1, 64);
      // Bounded loop: re-arm ourselves with the grown delay. A permanently-dead
      // transport costs one attempt + one slept delay per cycle — never a tight loop.
      this.arm();
    }
  }
}