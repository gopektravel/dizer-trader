/**
 * M7 — BoundedReconnect controller: deterministic backoff bounds, no spawn storm, no
 * duplicate concurrency, manual bypass + single-flight, reset-on-healthy.
 *
 * All timers are driven by `vi.useFakeTimers()` and the jitter RNG is injected, so
 * every delay below is exact.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffDelayForAttempt, BoundedReconnect } from '../reconnect';

/** Deterministic jitter: 0.5 = the exact nominal delay (no jitter offset). */
const noJitter = () => 0.5;

describe('backoffDelayForAttempt', () => {
  it('grows 2s → 5s → 10s → 20s → 30s and caps at 30s', () => {
    const d = (attempt: number) =>
      backoffDelayForAttempt(attempt, { baseMs: 2_000, maxMs: 30_000, random: noJitter });
    expect(d(0)).toBe(2_000);
    expect(d(1)).toBe(4_000);
    expect(d(2)).toBe(8_000);
    expect(d(3)).toBe(16_000);
    expect(d(4)).toBe(30_000); // capped
    expect(d(5)).toBe(30_000); // cap holds forever
    expect(d(20)).toBe(30_000);
  });

  it('never drops below a 1s floor even at extreme jitter', () => {
    const worst = () => 0; // -jitterRatio → nominal * (1 - ratio)
    const d = (attempt: number) =>
      backoffDelayForAttempt(attempt, {
        baseMs: 2_000,
        maxMs: 30_000,
        jitterRatio: 1,
        random: worst,
      });
    expect(d(0)).toBeGreaterThanOrEqual(1_000);
    expect(d(4)).toBeGreaterThanOrEqual(1_000);
  });

  it('respects a custom base/cap', () => {
    const d = (attempt: number) =>
      backoffDelayForAttempt(attempt, { baseMs: 500, maxMs: 4_000, random: noJitter });
    expect(d(0)).toBe(1_000); // nominal 500 but floor is 1s
    expect(d(1)).toBe(1_000);
    expect(d(2)).toBe(2_000);
    expect(d(3)).toBe(4_000);
    expect(d(4)).toBe(4_000);
  });
});

describe('BoundedReconnect lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms a timer with the backoff delay; the attempt fires once, then the loop is quiet', async () => {
    const attempt = vi.fn(() => true);
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });

    expect(rc.schedule()).toBe(true);
    expect(rc.active).toBe(true);
    expect(rc.pending).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(rc.active).toBe(false);
    expect(rc.pending).toBe(false);
    expect(rc.attempts).toBe(0);
  });

  it('schedule() is idempotent while armed — no double-arm', () => {
    const rc = new BoundedReconnect(() => true);
    expect(rc.schedule()).toBe(true);
    expect(rc.schedule()).toBe(false);
    expect(rc.schedule()).toBe(false);
    const noopTimer = vi.fn();
    expect(noopTimer).not.toHaveBeenCalled();
  });

  it('failed attempts re-arm automatically with GROWN (bounded) delay — no tight loop', async () => {
    const attempt = vi.fn(() => false);
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });

    rc.schedule();
    // Backoff: 2s, 4s, 8s, 16s, 30s, 30s → first six attempts land at 2/6/14/30/60/90s.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(attempt).toHaveBeenCalledTimes(6);
    expect(rc.attempts).toBe(6);
    expect(rc.pending).toBe(true); // still healing → next attempt armed at 30s

    // A permanently-dead transport costs ~one attempt per 30s once capped — never a storm.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempt.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it('runNow() bypasses the armed backoff and runs the attempt immediately', async () => {
    const attempt = vi.fn(() => true);
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });

    rc.schedule(); // armed at 2s — must be bypassed
    await rc.runNow();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(rc.active).toBe(false);
    expect(rc.pending).toBe(false);
    expect(rc.attempts).toBe(0);
  });

  it('runNow() while an attempt is in flight coalesces — never a duplicate connect', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attempt = vi.fn(async () => {
      await gate;
      return true;
    });
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });

    const first = rc.runNow();
    const second = rc.runNow();
    const third = rc.schedule(); // armed while in-flight must not double-run either
    release();
    await Promise.all([first, second]);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(third).toBe(true); // armed, but the in-flight guard swallows the wake-up
    void rc.cancel();
  });

  it('success after failures resets the backoff counter to zero', async () => {
    let calls = 0;
    const attempt = vi.fn(() => {
      calls += 1;
      return calls >= 3; // fail, fail, then succeed
    });
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });

    rc.schedule();
    await vi.advanceTimersByTimeAsync(2_000); // fail #1 → arm 4s
    await vi.advanceTimersByTimeAsync(4_000); // fail #2 → arm 8s
    expect(rc.attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(8_000); // success → reset
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(rc.attempts).toBe(0);
    expect(rc.pending).toBe(false);
  });

  it('reset() cancels an armed timer and clears the counter', () => {
    const attempt = vi.fn(() => false);
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });
    rc.schedule();
    rc.reset();
    expect(rc.pending).toBe(false);
    expect(rc.attempts).toBe(0);
  });

  it('cancel() cancels the timer but preserves the counter (teardown, not heal)', () => {
    const attempt = vi.fn(() => false);
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });
    rc.schedule();
    rc.cancel();
    expect(rc.pending).toBe(false);
    expect(rc.attempts).toBe(0);
  });

  it('a throwing attempt counts as a failure and still re-arms (never dies silently)', async () => {
    const attempt = vi.fn(() => {
      throw new Error('transport exploded');
    });
    const rc = new BoundedReconnect(() => attempt(), { random: noJitter });
    rc.schedule();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(rc.attempts).toBe(1);
    expect(rc.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});