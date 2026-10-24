/**
 * Paper Party — the HAMMER REJECTION WINDOW.
 *
 * ── THE RULE BEING IMPLEMENTED ────────────────────────────────────────────────
 *
 *   A valid Hammer rejection requires ALL FIVE of these:
 *
 *     1. Price trades ABOVE the armed key level.
 *     2. The move above the level makes a NEW DAILY HIGH.
 *     3. Price subsequently REJECTS BACK BELOW the key level.
 *     4. The rejection has INTERESTING VOLUME.
 *     5. The whole thing qualifies inside the FIRST THREE COMPLETE 2-MINUTE CANDLES.
 *
 *   Counting from the breakout candle as candle 1:
 *
 *     - The breakout candle ITSELF may be the rejection candle.
 *     - Rejection may also complete on candle 2 or candle 3.
 *     - If it has not occurred by the END of candle 3: `WINDOW_EXPIRED_NO_REJECTION`.
 *
 *   The old structural placeholder (`high > level && close < level`) satisfied only 1 and 3,
 *   which is why it was replaced: it treated a bounce off a level that was already the day's
 *   high as a "failed breakout", and it treated a low-volume poke as a rejection.
 *
 * ── THE 1-MINUTE INTERESTING VOLUME → 2-MINUTE WINDOW MAPPING (the deterministic part) ──
 *
 * There is NO new 2-minute volume formula here. Dizer already ships one leak-free
 * interesting-volume classifier — `calculateVolumeConfirmation` in
 * `src/components/charts/volumeConfirmation.ts` — which classifies each bar against a TRAILING
 * median built from STRICTLY EARLIER bars. That causality is what makes it safe to reuse
 * directly rather than reimplement:
 *
 *   1. `interestingVolumeMinutes(bars)` runs that shipped classifier ONCE over the 1-minute
 *      bars already in hand and returns the ET minute-of-day of every bar it marked
 *      `interestingVolume`.
 *   2. The window's rejection SEQUENCE is the run of 2-minute candles from the breakout candle
 *      through the candle the rejection completes on, inclusive.
 *   3. The rejection qualifies iff AT LEAST ONE 1-minute bar inside that sequence was marked
 *      interesting.
 *
 * So the mapping is "any interesting 1-minute bar within the sequence", and nothing more. A
 * 2-minute candle is never classified as interesting in its own right; it inherits from the two
 * 1-minute bars it aggregates. Because the classifier is causal, re-running it over a truncated
 * window yields the same verdicts it produced live, which is what makes a replay identical to
 * the original run.
 *
 * ── THE NEW DAILY HIGH, AND WHY IT IS LEAK-FREE ──────────────────────────────
 *
 * `previousHod` is the highest high over SAME-DAY 1-minute bars STRICTLY BEFORE the first bar
 * of the breakout 2-minute candle. It is captured at the moment the window opens, so it can
 * never be raised by anything that happened after the breakout. The comparison value is
 * `rejectionSequenceHigh` — the max high across the whole sequence, breakout candle through
 * rejection candle — which is deliberately NOT the breakout candle's high alone, because the
 * sweep may extend after it.
 *
 * The explicitly rejected substitutes are: the trigger candle's high, the key-level price, the
 * previous day's high, and any information from after the rejection.
 *
 * When no same-day bar predates the breakout, `previousHod` is `null` and the new-high
 * requirement is UNVERIFIABLE. The window records a candidate blocked by `NO_NEW_DAILY_HIGH`
 * rather than claiming a new high out of an empty baseline — being strict here is the whole
 * point of the requirement.

 * ── WHY THIS NEEDS ITS OWN MODULE AND ITS OWN STATE ───────────────────────────
 *
 * A window is a STATEFUL, PER-KEY-LEVEL fact about the past. It cannot live in `setups.ts`,
 * which is deliberately a pure function of the current bar, and it cannot be recomputed
 * from the bar history alone, because "has this rejection already been traded?" is engine
 * state. So this file owns the state machine and `setups.ts` merely READS a view of it.
 *
 * ── WHY 2-MINUTE CANDLES ARE AGGREGATED HERE ──────────────────────────────────
 *
 * The rule is written in 2-minute candles while Dizer's evaluation feed is 1-minute
 * (ATR(14) on 1m, per §3). So the 1-minute bars are aggregated into 2-minute candles here,
 * aligned to even clock minutes, and the window is counted in THOSE.
 *
 * ONLY COMPLETE 2-MINUTE CANDLES ARE BUILT. A rejection is defined by a CLOSE back below
 * the level, so it can only be read off a candle that has finished; using the forming
 * bucket would let the engine act on an intrabar wick it could not actually have traded.
 * That is the leak this exclusion exists to prevent.
 *
 * ── THE PER-LEVEL STATE MACHINE ───────────────────────────────────────────────
 *
 *      IDLE ──(a 2m candle breaks above the level)──► OPEN
 *        ▲                                            │
 *        │                    (candle 3 ends, or a fully-qualified rejection is found)
 *        │                                            ▼
 *        └────(price closes back at/below the level)─ DONE
 *
 * Re-arming requires price to RETURN to the level. A breakout that is still extended three
 * candles later is the SAME breakout, and re-opening a window on it would let one break
 * produce an unbounded number of "rejections" on a level that is simply trending away.
 *
 * ── WHY A PARTIALLY-QUALIFIED CANDIDATE KEEPS SCANNING ────────────────────────
 *
 * The scan does not stop at the first candle that swept above and closed back below. A candle
 * can close back below while the sequence has not yet made a new daily high or has no
 * interesting volume; that is recorded as a CANDIDATE with the reasons it was refused, and the
 * scan CONTINUES. A later candle inside the same window may complete a rejection that does
 * qualify — which is what "the entire rejection must qualify inside the window" means when the
 * evidence arrives one candle late.
 *
 * Every candle's conditions are evaluated with data UP TO AND INCLUDING that candle, never
 * with data from a later candle, so a rejection can never be credited with evidence that only
 * appeared afterwards.
 *
 * Pure module: no React, no Tauri, no engine, no persistence.
 */

import {
  calculateVolumeConfirmation,
  confirmationSettings,
} from '../components/charts/volumeConfirmation';
import { etDayKey, etWall } from '../indicators/session';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';

/** §7 of the Hammer rule: the window is three 2-minute candles, breakout candle = 1. */
export const HAMMER_REJECTION_WINDOW_CANDLES = 3;

/** The window is expressed in 2-minute candles. */
export const HAMMER_CANDLE_MINUTES = 2;

/** An aggregated 2-minute candle, built only when BOTH of its 1-minute bars exist. */
export interface Candle2m {
  /** ET minute-of-day the bucket starts at. Always even. */
  readonly startMinute: number;
  /** Timestamp of the FIRST 1-minute bar in the bucket. */
  readonly timestamp: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  /**
   * The ET minute-of-day of every 1-minute bar in this bucket, ascending.
   *
   * Present so the interesting-volume mapping can be checked candle-by-candle from the journal
   * rather than taken on trust. Never used to classify volume at 2-minute granularity — see the
   * module header for why that would be a new formula.
   */
  readonly minutes: readonly number[];
  /** How many 1-minute bars went in. 2 for a genuine bucket, 0 for an incomplete one. */
  readonly barCount: number;
  readonly complete: boolean;
}

/** ET minute-of-day. Re-derived here rather than imported so this module stands alone. */
function minuteOfDay(timestamp: number): number {
  const wall = etWall(timestamp);
  return wall.hour * 60 + wall.minute;
}

/**
 * Aggregates 1-minute bars into COMPLETE 2-minute candles, oldest first.
 *
 * Buckets are aligned to even clock minutes (`floor(minute / 2) * 2`), so they never straddle
 * an hour, and a bucket is emitted only when both of its minutes are present — which
 * guarantees no leak from a forming candle and no fabricated empty candle when the 1-minute
 * feed has a gap.
 *
 * A bucket that has only one of its two minutes is emitted with `complete: false` so a
 * caller can tell "still forming" from "missing data" instead of both being invisible.
 */
export function aggregate2Minute(bars: readonly CandleBar[]): Candle2m[] {
  interface Partial2m {
    startMinute: number;
    timestamp: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    minutes: Set<number>;
  }

  const buckets = new Map<number, Partial2m>();

  for (const bar of bars) {
    if (!Number.isFinite(bar.timestamp)) continue;
    if (!Number.isFinite(bar.open) || !Number.isFinite(bar.high)) continue;
    if (!Number.isFinite(bar.low) || !Number.isFinite(bar.close)) continue;

    const minute = minuteOfDay(bar.timestamp);
    const startMinute = Math.floor(minute / HAMMER_CANDLE_MINUTES) * HAMMER_CANDLE_MINUTES;

    let bucket = buckets.get(startMinute);
    if (!bucket) {
      bucket = {
        startMinute,
        timestamp: bar.timestamp,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: Number.isFinite(bar.volume) ? bar.volume : 0,
        minutes: new Set<number>(),
      };
      buckets.set(startMinute, bucket);
    } else {
      // Bars must arrive oldest-first for OHLC to aggregate correctly. A bar arriving out
      // of order would corrupt the high/low, so it is refused rather than merged.
      if (bar.timestamp < bucket.timestamp) continue;
      if (bar.high > bucket.high) bucket.high = bar.high;
      if (bar.low < bucket.low) bucket.low = bar.low;
      bucket.close = bar.close;
      bucket.volume += Number.isFinite(bar.volume) ? bar.volume : 0;
    }
    bucket.minutes.add(minute);
  }

  const out: Candle2m[] = [];
  for (const startMinute of [...buckets.keys()].sort((a, b) => a - b)) {
    const bucket = buckets.get(startMinute)!;
    const expected =
      startMinute + HAMMER_CANDLE_MINUTES - 1 <= 1439
        ? startMinute + HAMMER_CANDLE_MINUTES - 1
        : 1439;
    const complete =
      bucket.minutes.size === expected - startMinute + 1 &&
      bucket.minutes.has(startMinute) &&
      bucket.minutes.has(expected);
    out.push({
      startMinute,
      timestamp: bucket.timestamp,
      open: bucket.open,
      high: bucket.high,
      low: bucket.low,
      close: bucket.close,
      volume: bucket.volume,
      minutes: [...bucket.minutes].sort((a, b) => a - b),
      barCount: bucket.minutes.size,
      complete,
    });
  }
  return out;
}

/**
 * ET minute-of-day of every 1-MINUTE bar the shipped Interesting Volume classifier marked.
 *
 * THE ONLY VOLUME AUTHORITY IN THIS FILE. It delegates to `calculateVolumeConfirmation` — the
 * same production classifier the chart already uses, with the same trailing-median baseline
 * built from strictly earlier bars — and then reduces it to a set of minutes. No ratio, no
 * threshold, and no 2-minute volume figure is computed here, because there is no specified
 * definition of one.
 *
 * Returns an empty set rather than throwing when the bars cannot be classified: bars that are
 * unusable produce `WARMUP` / `THIN_BASELINE` / `INVALID_BAR` statuses upstream, and those are
 * simply "not interesting", which is the safe direction — a rejection with no qualifying
 * evidence is refused rather than invented.
 */
export function interestingVolumeMinutes(bars: readonly CandleBar[]): ReadonlySet<number> {
  const marked = new Set<number>();
  if (!Array.isArray(bars) || bars.length === 0) return marked;
  const oneMinute = bars.filter((bar) => bar && bar.timeframe === '1m');
  if (oneMinute.length === 0) return marked;
  try {
    const series = calculateVolumeConfirmation(oneMinute, confirmationSettings('1m'));
    for (const point of series.points) {
      if (point.interestingVolume && Number.isFinite(point.timestamp)) {
        marked.add(minuteOfDay(point.timestamp));
      }
    }
  } catch {
    // A classifier failure means "no qualifying evidence", never "evidence exists". The
    // detector then refuses the Hammer, which is the conservative outcome.
    return new Set<number>();
  }
  return marked;
}

/**
 * The highest high over SAME-DAY bars STRICTLY BEFORE `beforeTs`. `null` when none exist.
 *
 * Used to establish the daily high a Hammer breakout has to beat. The strict inequality is the
 * leak guard: the first bar of the breakout 2-minute candle and everything after it is excluded,
 * so `previousHod` cannot be raised by the very move it is being used to judge.
 */
export function previousHodBefore(
  bars: readonly CandleBar[],
  tradingDayKey: string,
  beforeTs: number
): number | null {
  let hod: number | null = null;
  for (const bar of bars) {
    if (!Number.isFinite(bar.timestamp) || bar.timestamp >= beforeTs) continue;
    if (etDayKey(bar.timestamp) !== tradingDayKey) continue;
    if (!Number.isFinite(bar.high)) continue;
    if (hod === null || bar.high > hod) hod = bar.high;
  }
  return hod;
}

/**
 * Why a swept-and-closed-back candle inside the window was NOT a valid rejection.
 *
 * Reported instead of a bare "no rejection", because "price bounced off the level" and "price
 * bounced off the level, made a new high, and had real volume behind it" are completely
 * different trades and the log has to be able to tell them apart.
 */
export type HammerRejectionBlocker =
  /** The sequence never traded above the day's pre-breakout high. */
  | 'NO_NEW_DAILY_HIGH'
  /**
   * No 1-minute bar inside the sequence was marked interesting by the production classifier.
   * The breakout candle's own high is not a substitute — the SWEEP must be on real volume.
   */
  | 'NO_INTERESTING_VOLUME';

/** What `setups.ts` and the engine are allowed to see about a window. */
export interface HammerWindowView {
  readonly keyLevelId: string;
  readonly symbol: string;
  /** Start minute of the breakout 2-minute candle. */
  readonly breakoutStartMinute: number;
  readonly breakoutAtMs: number;
  readonly breakoutHigh: number;
  /**
   * The day's high immediately BEFORE the breakout candle. `null` when no same-day bar
   * predates the breakout, which makes the new-high requirement unverifiable.
   */
  readonly previousHod: number | null;
  /**
   * 1-based position of the CURRENT complete candle relative to the breakout candle.
   * The breakout candle is 1.
   */
  readonly currentIndex: number;
  /**
   * True while `currentIndex <= HAMMER_REJECTION_WINDOW_CANDLES` — i.e. while the window
   * can still produce a valid Hammer.
   */
  readonly open: boolean;
  /** The rejection candle, once a FULLY QUALIFIED one has been found INSIDE the window. */
  readonly rejection?: {
    /** 1-based candle number relative to the breakout candle. Always within 1..3. */
    readonly index: number;
    readonly atMs: number;
    readonly startMinute: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    /** Ticks the candle's high poked above the level. */
    readonly ticksAbove: number;
    /** Ticks the close finished below the level. */
    readonly ticksBelow: number;
    // ── the four fields §3 of the rejection rule requires to be logged ──────────
    /** `previousHod` at window open: the daily high the sweep had to beat. */
    readonly previousHod: number | null;
    /** Max high across the sequence, breakout candle through rejection candle. */
    readonly rejectionSequenceHigh: number;
    /** Whether that max actually exceeded `previousHod`. A Hammer REQUIRES true. */
    readonly madeNewDailyHigh: boolean;
    /**
     * ET minute-of-day of every 1-minute bar inside the sequence the production classifier
     * marked interesting. The deterministic 1-minute → 2-minute mapping, recorded verbatim.
     */
    readonly interestingVolumeMinutes: readonly number[];
    /** Convenience: `interestingVolumeMinutes.length > 0`. */
    readonly interestingVolume: boolean;
  };
  /**
   * The FIRST swept-and-closed-back candle inside the window that did NOT fully qualify, with
   * the conditions it failed. Absent when nothing was even attempted. The scan continues past a
   * candidate, so a later candle may still produce a valid `rejection`.
   */
  readonly candidate?: {
    /** 1-based candle number relative to the breakout candle. */
    readonly index: number;
    readonly startMinute: number;
    readonly high: number;
    readonly close: number;
    readonly previousHod: number | null;
    readonly rejectionSequenceHigh: number;
    readonly madeNewDailyHigh: boolean;
    readonly interestingVolumeMinutes: readonly number[];
    readonly blockedBy: readonly HammerRejectionBlocker[];
  };
  /** True once a trade has been taken off this window's rejection, so it cannot re-fire. */
  readonly fired: boolean;
  /** True when the window closed WITHOUT a valid rejection. */
  readonly expiredWithoutRejection: boolean;
}

/** Internal mutable state for one key level. */
interface LevelWindow {
  readonly keyLevelId: string;
  readonly symbol: string;
  phase: 'IDLE' | 'OPEN' | 'DONE';
  tradingDayKey: string;
  breakoutStartMinute: number;
  breakoutAtMs: number;
  breakoutHigh: number;
  /** Captured at window open, from bars strictly before the breakout candle. */
  previousHod: number | null;
  rejection?: HammerWindowView['rejection'];
  candidate?: HammerWindowView['candidate'];
  fired: boolean;
  expiredWithoutRejection: boolean;
}

/** Inputs to one tracker update. */
export interface HammerWindowUpdate {
  readonly symbol: string;
  readonly bars: readonly CandleBar[];
  readonly levels: readonly KeyLevel[];
  readonly atMs: number;
}

/**
 * Tracks the Hammer rejection window for every armed key level.
 *
 * One instance per engine. `update` must be called with the SAME bar history on every
 * evaluation; it advances its own cursor so the same 2-minute candle is never counted
 * twice, which is what keeps the window from silently extending because an evaluation ran
 * more often than once per candle.
 */
export class HammerWindowTracker {
  /** keyLevelId → window. */
  private readonly windows = new Map<string, LevelWindow>();
  /** Highest 2-minute bucket already folded in, per symbol. */
  private readonly cursors = new Map<string, number>();
  /** ET trading day per symbol, so a new day starts with no windows. */
  private readonly days = new Map<string, string>();

  /**
   * Folds any newly-completed 2-minute candles into the window state machine.
   *
   * Returns the current view for every tracked level, INCLUDING levels that are DONE — so
   * the journal can record that a window expired rather than silently dropping it.
   */
  update(input: HammerWindowUpdate): Map<string, HammerWindowView> {
    const { symbol, bars, levels, atMs } = input;
    const tradingDayKey = etDayKey(atMs);

    // A new ET trading day invalidates every window: yesterday's breakout is not today's
    // setup, and carrying it over would allow a three-candle window that is days old.
    if (this.days.get(symbol) !== tradingDayKey) {
      this.days.set(symbol, tradingDayKey);
      this.windows.clear();
      this.cursors.set(symbol, -1);
    }

    const candles = aggregate2Minute(bars).filter((c) => c.complete);
    const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;

    // The production interesting-volume classifier runs ONCE per update over the 1-minute
    // bars, and the window state machine reads the result. Computed here rather than per level
    // so that N armed levels on one ticker cost one classification, not N.
    const interestingMinutes = interestingVolumeMinutes(bars);

    // Only buckets newer than the cursor are NEW information this call.
    const cursor = this.cursors.get(symbol) ?? -1;
    const fresh = candles.filter((c) => c.startMinute > cursor);
    if (lastCandle) this.cursors.set(symbol, lastCandle.startMinute);

    const indexOf = (startMinute: number): number =>
      candles.findIndex((c) => c.startMinute === startMinute);

    for (const level of levels) {
      if (!level.armed || level.enabled === false) {
        // A disarmed or disabled level must not keep accumulating a window.
        this.windows.delete(level.id);
        continue;
      }
      this.advanceLevel(level, candles, fresh, indexOf, lastCandle, atMs, bars, interestingMinutes);
    }

    const views = new Map<string, HammerWindowView>();
    const lastCandleIndex = lastCandle ? candles.length - 1 : -1;
    for (const level of levels) {
      const window = this.windows.get(level.id);
      if (!window || window.phase === 'IDLE') continue;
      views.set(
        level.id,
        this.toView(window, indexOf(window.breakoutStartMinute), lastCandleIndex)
      );
    }
    return views;
  }

  /** Applies one level's step of the state machine. */
  private advanceLevel(
    level: KeyLevel,
    candles: readonly Candle2m[],
    fresh: readonly Candle2m[],
    indexOf: (startMinute: number) => number,
    lastCandle: Candle2m | null,
    atMs: number,
    bars: readonly CandleBar[],
    interestingMinutes: ReadonlySet<number>
  ): void {
    const levelPrice = level.price;
    if (!Number.isFinite(levelPrice) || levelPrice <= 0) return;

    const window = this.windows.get(level.id);

    // ── IDLE: open a window on the first NEW breakout candle ──────────────────
    if (!window || window.phase === 'IDLE') {
      const breakout = fresh.find((c) => c.high > levelPrice);
      if (!breakout) return;
      const dayKey = etDayKey(atMs);
      const opened: LevelWindow = {
        keyLevelId: level.id,
        symbol: level.symbol,
        phase: 'OPEN',
        tradingDayKey: dayKey,
        breakoutStartMinute: breakout.startMinute,
        breakoutAtMs: breakout.timestamp,
        breakoutHigh: breakout.high,
        // Captured ONCE, here, from bars strictly before the breakout candle. Never re-read
        // later: re-reading would let the very sweep being judged raise the bar it must beat.
        previousHod: previousHodBefore(bars, dayKey, breakout.timestamp),
        fired: false,
        expiredWithoutRejection: false,
      };
      this.windows.set(level.id, opened);
      // Fall through to the OPEN branch so a breakout candle that is ALSO the rejection
      // candle is handled by the same code path as a rejection on candle 2 or 3.
      this.advanceOpen(opened, level, candles, indexOf, lastCandle, interestingMinutes);
      return;
    }

    // ── DONE: re-arm only once price has RETURNED to or below the level ─────────
    if (window.phase === 'DONE') {
      const returned = fresh.find((c) => c.close <= levelPrice);
      if (!returned) return;
      this.windows.delete(level.id);
      // Then CONTINUE into the IDLE branch rather than returning. A single `update` can carry
      // BOTH the return-to-level candle and a later breakout candle — which is exactly what a
      // replay or a backfill delivers when it adds several completed candles at once. A bare
      // `return` here would drop that breakout on the floor and the level would sit idle
      // until the next sweep. The recursion terminates after one step, because the IDLE branch
      // always ends in `advanceOpen` on a window that is now `OPEN`.
      this.advanceLevel(level, candles, fresh, indexOf, lastCandle, atMs, bars, interestingMinutes);
      return;
    }

    this.advanceOpen(window, level, candles, indexOf, lastCandle, interestingMinutes);
  }

  /** The OPEN phase: find the rejection, then close the window at the end of candle 3. */
  private advanceOpen(
    window: LevelWindow,
    level: KeyLevel,
    candles: readonly Candle2m[],
    indexOf: (startMinute: number) => number,
    lastCandle: Candle2m | null,
    interestingMinutes: ReadonlySet<number>
  ): void {
    const breakoutIndex = indexOf(window.breakoutStartMinute);

    // The window starts at the breakout candle itself, so a negative index means the
    // breakout candle has aged out of the retained history. The window is dead either way.
    if (breakoutIndex < 0 || lastCandle === null) {
      window.phase = 'DONE';
      window.expiredWithoutRejection = window.rejection === undefined;
      return;
    }

    // 1-based: the breakout candle itself is candle 1.
    const currentIndex = candles.length - breakoutIndex;

    // Scan from the breakout candle forward, stopping at the window edge. A rejection AFTER
    // candle 3 does not count — that is the rule's whole point.
    //
    // The scan deliberately does NOT stop at the first swept-and-closed-back candle: that
    // candle may be a CANDIDATE that fails the new-daily-high or interesting-volume test, and
    // a later candle inside the same window may complete a rejection that passes. Both
    // accumulators below are rebuilt from the breakout candle on every call, so the verdict is
    // a function of the candle list alone — re-running `update` with the same bars cannot
    // produce a different answer, which is what makes the tracker replay-safe.
    if (window.rejection === undefined) {
      const lastAllowed = Math.min(
        candles.length,
        breakoutIndex + HAMMER_REJECTION_WINDOW_CANDLES
      );
      let sequenceHigh = window.breakoutHigh;
      const interesting: number[] = [];
      for (let i = breakoutIndex; i < lastAllowed; i += 1) {
        const candle = candles[i];
        if (candle.high > sequenceHigh) sequenceHigh = candle.high;
        for (const minute of candle.minutes) {
          if (interestingMinutes.has(minute)) interesting.push(minute);
        }

        // Conditions are evaluated with data UP TO AND INCLUDING this candle only.
        const madeNewDailyHigh =
          window.previousHod !== null && sequenceHigh > window.previousHod;
        const hasInterestingVolume = interesting.length > 0;

        if (candle.high <= level.price || candle.close >= level.price) continue;

        const blockedBy: HammerRejectionBlocker[] = [];
        if (!madeNewDailyHigh) blockedBy.push('NO_NEW_DAILY_HIGH');
        if (!hasInterestingVolume) blockedBy.push('NO_INTERESTING_VOLUME');

        if (blockedBy.length === 0) {
          window.rejection = {
            index: i - breakoutIndex + 1,
            atMs: candle.timestamp,
            startMinute: candle.startMinute,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            volume: candle.volume,
            ticksAbove: Number(((candle.high - level.price) / 0.01).toFixed(2)),
            ticksBelow: Number(((level.price - candle.close) / 0.01).toFixed(2)),
            previousHod: window.previousHod,
            rejectionSequenceHigh: sequenceHigh,
            madeNewDailyHigh,
            interestingVolumeMinutes: [...interesting],
            interestingVolume: true,
          };
          break;
        }

        // First blocked attempt is kept for the reason text; a later qualified rejection, if
        // one arrives, supersedes it by setting `rejection` above.
        if (!window.candidate) {
          window.candidate = {
            index: i - breakoutIndex + 1,
            startMinute: candle.startMinute,
            high: candle.high,
            close: candle.close,
            previousHod: window.previousHod,
            rejectionSequenceHigh: sequenceHigh,
            madeNewDailyHigh,
            interestingVolumeMinutes: [...interesting],
            blockedBy,
          };
        }
      }
    }

    // Candle 3 has ended: the window is now CLOSED. A rejection found inside it stays on
    // the record, but it can no longer open a NEW trade.
    if (currentIndex > HAMMER_REJECTION_WINDOW_CANDLES) {
      window.phase = 'DONE';
      if (window.rejection === undefined) window.expiredWithoutRejection = true;
    }
  }

  /** Marks a window's rejection as traded, so it can never fire twice. */
  markFired(keyLevelId: string): void {
    const window = this.windows.get(keyLevelId);
    if (window) window.fired = true;
  }

  /** The current view for one level, or undefined when there is no window. */
  get(keyLevelId: string): HammerWindowView | undefined {
    const window = this.windows.get(keyLevelId);
    if (!window || window.phase === 'IDLE') return undefined;
    return this.toView(window, -1, -1);
  }

  /**
   * Snapshots a window for the caller.
   *
   * `currentIndex` comes from the candle index delta when candles are available; with no
   * candles (a direct `get` before any `update`) it falls back to the rejection's own index,
   * which is the only thing known and is never larger than the window.
   */
  private toView(
    window: LevelWindow,
    breakoutIndex: number,
    lastCandleIndex: number
  ): HammerWindowView {
    // 1-based candle number: the breakout candle is 1. Falls back to the rejection's own
    // index when no candle list was supplied (a direct `get` before any `update`).
    const currentIndex =
      breakoutIndex >= 0 && lastCandleIndex >= 0
        ? lastCandleIndex - breakoutIndex + 1
        : (window.rejection?.index ?? 1);
    return {
      keyLevelId: window.keyLevelId,
      symbol: window.symbol,
      breakoutStartMinute: window.breakoutStartMinute,
      breakoutAtMs: window.breakoutAtMs,
      breakoutHigh: window.breakoutHigh,
      previousHod: window.previousHod,
      currentIndex,
      open:
        currentIndex <= HAMMER_REJECTION_WINDOW_CANDLES && window.phase === 'OPEN',
      rejection: window.rejection,
      candidate: window.candidate,
      fired: window.fired,
      expiredWithoutRejection: window.expiredWithoutRejection,
    };
  }

  /** Drops all state. Used by `resetAll` and by tests. */
  clear(): void {
    this.windows.clear();
    this.cursors.clear();
    this.days.clear();
  }

  /** Drops one symbol's state, e.g. after that ticker is flattened. */
  clearSymbol(symbol: string): void {
    this.days.delete(symbol);
    this.cursors.delete(symbol);
    for (const [key, window] of [...this.windows]) {
      if (window.symbol === symbol) this.windows.delete(key);
    }
  }
}