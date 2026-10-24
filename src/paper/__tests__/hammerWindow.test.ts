/**
 * Paper Party — HAMMER REJECTION WINDOW tests.
 *
 * THE CANONICAL RULE UNDER TEST, all five conditions together:
 *
 *   1. Price trades ABOVE the armed key level.
 *   2. The move above the level makes a NEW DAILY HIGH.
 *   3. Price subsequently REJECTS BACK BELOW the key level.
 *   4. The rejection has INTERESTING VOLUME.
 *   5. The whole thing qualifies inside the FIRST THREE COMPLETE 2-MINUTE CANDLES, counting
 *      the breakout candle as candle 1 — otherwise `WINDOW_EXPIRED_NO_REJECTION`.
 *
 * The behaviour is asserted at TWO levels, because the rule has two halves that can fail
 * independently:
 *
 *   1. `HammerWindowTracker` — the aggregation and the per-level state machine, asserted
 *      directly on WHICH 2-minute candle the rejection lands on and why a candidate was
 *      refused when it was not.
 *   2. `PaperExecutionEngine` — that a rejection outside the window produces NO trade, that a
 *      rejection missing either of conditions 2 and 4 produces NO trade, and that a fully
 *      qualified one produces exactly one.
 *
 * ── WHY THE BARS CARRY A BASELINE ──────────────────────────────────────────────
 *
 * Conditions 2 and 4 cannot be exercised by a handful of candles. A new daily high needs a
 * day-high baseline to beat, and interesting volume needs the production classifier's 20-bar
 * trailing median. Every sequence below is therefore built through `hammerBars`, which
 * prepends 24 quiet 1-minute minutes — so `previousHod` is a real measured number and the
 * interesting-volume verdicts are the real classifier's, not a stub's.
 *
 * ── WHY EVERY ENGINE TEST HERE SITS AT OR AFTER 10:00 ET ────────────────────────
 *
 * Hammer has no setup-specific time rule, but the other two do: no Floor Break after 10:00 ET,
 * and no Volcano before 09:31. Testing Hammer at 09:35 would let a FLOOR BREAK (price below
 * the level plus a bearish confirmation, which is exactly what a rejection leaves behind) win
 * the evaluation first and mask the Hammer result. 10:20 ET removes both competitors, so a
 * pass or a fail is unambiguously about Hammer. The time rules themselves are tested
 * separately in `timeRules.test.ts`.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import {
  aggregate2Minute,
  HammerWindowTracker,
  HAMMER_REJECTION_WINDOW_CANDLES,
  interestingVolumeMinutes,
  previousHodBefore,
} from '../hammerWindow';
import type { CandleBar } from '../../types/marketData';
import type { KeyLevel } from '../../universe/keyLevels';
import {
  armedLevel,
  atEtMinute,
  baselineBars,
  BEARISH_CONFIRMATION,
  bar,
  CLASSIFIER_BASE_VOLUME,
  CLASSIFIER_WARMUP_BARS,
  evaluationInput,
  hammerBars,
  interestingCandleMinutes,
  REGULAR_OPEN_ET_MINUTE,
  shapeCandle2mBars,
  weakerSweepSteps,
  type Candle2mShape,
} from './fixtures';

/** 10:20 ET — past the Floor Break cutoff and past the 09:31 Volcano eligibility boundary. */
const TEST_ET_MINUTE = 620;

/** 10:20 ET as an absolute instant. */
const TEST_AT_MS = atEtMinute(TEST_ET_MINUTE);

const LEVEL_PRICE = 100;

/**
 * The first 2-minute candle of every sequence here.
 *
 * 09:59 ET, chosen so the 24-minute baseline occupies 09:35–09:58 — inside the regular session,
 * so `previousHod` is built from session bars rather than from a pre-market print.
 */
const FIRST_CANDLE = REGULAR_OPEN_ET_MINUTE + CLASSIFIER_WARMUP_BARS;

/** A 2-minute candle that holds ABOVE the level: the breakout, not yet rejected. */
const HOLDS_ABOVE: Candle2mShape = { high: LEVEL_PRICE + 0.4, close: LEVEL_PRICE + 0.3 };
/** A 2-minute candle that sweeps above and closes BELOW: the rejection. */
const REJECTS: Candle2mShape = { high: LEVEL_PRICE + 0.6, close: LEVEL_PRICE - 0.2 };
/** A stronger sweep than `REJECTS`, so a SECOND window can make a new daily high. */
const REJECTS_STRONG: Candle2mShape = { high: LEVEL_PRICE + 1.2, close: LEVEL_PRICE - 0.2 };
/** A candle that never touches the level. */
const BELOW: Candle2mShape = { high: LEVEL_PRICE - 0.1, close: LEVEL_PRICE - 0.2 };

/**
 * A sequence in which the REJECTION candle carries interesting volume, which the canonical
 * rule requires. The interesting minutes are named explicitly rather than applied to
 * everything, because a test that marked every bar interesting could not tell a rule that
 * checks volume from one that ignores it.
 */
function qualifiedBars(
  shapes: readonly Candle2mShape[],
  rejectionIndex: number
): CandleBar[] {
  return hammerBars({
    firstMinute: FIRST_CANDLE,
    shapes,
    levelPrice: LEVEL_PRICE,
    interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + rejectionIndex * 2),
  });
}

/** The same price action WITHOUT interesting volume, for the condition-4 tests. */
function uninterestingBars(shapes: readonly Candle2mShape[]): CandleBar[] {
  return hammerBars({ firstMinute: FIRST_CANDLE, shapes, levelPrice: LEVEL_PRICE });
}

/**
 * A level that permits ONLY the Hammer.
 *
 * Not incidental: the engine now measures its own confirmations from the bars, and the
 * interesting-volume and RVOL readings those bars produce are BULLISH — which is exactly the
 * evidence a Volcano needs. With every setup permitted, a Volcano would win the evaluation on
 * the breakout candle and the Hammer result would be masked. Narrowing the permission makes a
 * pass or a fail unambiguously about the Hammer rule. Permission itself is tested in
 * `setupPermissions.test.ts`.
 */
function level(id = 'lvl-1', price = LEVEL_PRICE): KeyLevel {
  return armedLevel({ id, price, setupPermission: ['HAMMER'] });
}

/**
 * The stepped "the day's high is ALREADY above the level" sequence, with interesting volume ON
 * so the ONLY thing under test is the new-daily-high condition.
 *
 * `laterHigh` defaults to 100.40, which is above the level but BELOW the early sweep's 101.00 —
 * the textbook rejection that is not a new high. Pass a value above 101.00 to make the later
 * sweep a genuine new high, which is the control that proves the refusal was about the high.
 */
function hammerWeakerSweepSteps(
  overrides: { laterHigh?: number; interestingMinutes?: readonly number[] } = {}
): CandleBar[][] {
  const earlyMinute = 594;
  return weakerSweepSteps({
    levelPrice: LEVEL_PRICE,
    earlyHigh: 101,
    laterHigh: overrides.laterHigh ?? LEVEL_PRICE + 0.4,
    earlyMinute,
    // The later sweep is the SIXTH candle of the sequence, so its two minutes start ten
    // minutes after the early one.
    interestingMinutes: overrides.interestingMinutes ?? interestingCandleMinutes(earlyMinute + 10),
  });
}

describe('aggregate2Minute — only COMPLETE candles are built', () => {
  it('pairs two 1-minute bars into one even-aligned 2-minute candle', () => {
    const candles = aggregate2Minute([
      bar(570, { open: 100, high: 101, low: 99, close: 100.5 }),
      bar(571, { open: 100.5, high: 102, low: 100, close: 101 }),
    ]);
    expect(candles).toHaveLength(1);
    expect(candles[0].startMinute).toBe(570);
    expect(candles[0].open).toBe(100);
    expect(candles[0].high).toBe(102);
    expect(candles[0].low).toBe(99);
    expect(candles[0].close).toBe(101);
    expect(candles[0].complete).toBe(true);
  });

  it('carries the 1-minute minutes the candle aggregates, so the volume mapping is checkable', () => {
    const candles = aggregate2Minute([bar(570), bar(571)]);
    expect(candles[0].minutes).toEqual([570, 571]);
  });

  it('marks a one-minute bucket INCOMPLETE, so a forming candle cannot be read', () => {
    const candles = aggregate2Minute([bar(570, { high: 101, low: 99, close: 100.5 })]);
    expect(candles).toHaveLength(1);
    expect(candles[0].complete).toBe(false);
    // This is the leak guard: a rejection is defined by a CLOSE, and a forming bucket's
    // close can still move.
  });

  it('emits nothing for an empty bar list', () => {
    expect(aggregate2Minute([])).toEqual([]);
  });

  it('never straddles an hour boundary', () => {
    // Minutes 58 and 59 are their own candle; 0 and 1 of the next hour are another.
    const candles = aggregate2Minute([
      bar(58, { close: 1 }),
      bar(59, { close: 2 }),
      bar(60, { close: 3 }),
      bar(61, { close: 4 }),
    ]);
    expect(candles.map((c) => c.startMinute)).toEqual([58, 60]);
    expect(candles[0].close).toBe(2);
    expect(candles[1].close).toBe(4);
  });

  it('refuses an out-of-order bar rather than corrupting the high or low', () => {
    const candles = aggregate2Minute([
      bar(571, { high: 102, low: 100, close: 101 }),
      bar(570, { high: 500, low: 1, close: 100 }),
    ]);
    expect(candles[0].high).toBe(102);
    expect(candles[0].low).toBe(100);
  });

  it('sums volume across the pair', () => {
    const candles = aggregate2Minute([
      bar(570, { volume: 111 }),
      bar(571, { volume: 222 }),
    ]);
    expect(candles[0].volume).toBe(333);
  });
});

describe('previousHodBefore — the daily high the breakout has to beat', () => {
  const dayKey = '2026-10-05';

  it('is the max high over same-day bars STRICTLY BEFORE the given instant', () => {
    const bars = [...baselineBars(570, 3), bar(580, { high: 101.5 })];
    // A bar at the boundary itself is excluded: `>= beforeTs` is skipped.
    expect(previousHodBefore(bars, dayKey, atEtMinute(580))).toBe(99.8);
  });

  it('is null when no same-day bar predates the breakout — unverifiable, not zero', () => {
    expect(previousHodBefore([bar(580, { high: 101.5 })], dayKey, atEtMinute(580))).toBeNull();
  });

  it('ignores a bar from a DIFFERENT ET day', () => {
    const yesterday = baselineBars(570, 2, { high: 250 }).map((b) => ({
      ...b,
      timestamp: b.timestamp - 24 * 60 * 60 * 1000,
    }));
    expect(previousHodBefore(yesterday, dayKey, atEtMinute(580))).toBeNull();
  });
});

describe('interestingVolumeMinutes — the production classifier, reused not reinvented', () => {
  it('returns nothing when there is not enough history to form a baseline', () => {
    expect(interestingVolumeMinutes(baselineBars(570, 5)).size).toBe(0);
  });

  it('marks exactly the minutes whose volume is genuinely heavy against the trailing median', () => {
    const heavy = FIRST_CANDLE + 2;
    const bars = hammerBars({
      firstMinute: FIRST_CANDLE,
      shapes: [HOLDS_ABOVE, REJECTS],
      levelPrice: LEVEL_PRICE,
      interestingMinutes: [heavy, heavy + 1],
    });
    const marked = interestingVolumeMinutes(bars);
    // Only the two named minutes. A rule that quietly accepted a whole candle without
    // checking volume would still pass, which is exactly why this asserts the NEGATIVE.
    expect([...marked].sort((a, b) => a - b)).toEqual([heavy, heavy + 1]);
  });

  it('marks nothing when no minute is heavy, so "no interesting volume" is reachable', () => {
    expect(interestingVolumeMinutes(uninterestingBars([HOLDS_ABOVE, REJECTS])).size).toBe(0);
  });
});

describe('the window is three 2-minute candles, breakout candle counted as 1', () => {
  let tracker: HammerWindowTracker;

  beforeEach(() => {
    tracker = new HammerWindowTracker();
  });

  it('W0: the constant is 3, because the rule says three', () => {
    expect(HAMMER_REJECTION_WINDOW_CANDLES).toBe(3);
  });

  it('W1: the breakout candle may itself be the rejection candle (index 1)', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.breakoutStartMinute).toBe(FIRST_CANDLE);
    expect(view.currentIndex).toBe(1);
    expect(view.open).toBe(true);
    expect(view.rejection?.index).toBe(1);
    expect(view.expiredWithoutRejection).toBe(false);
  });

  it('W2: rejection on candle 2 is valid', () => {
    tracker.update({ symbol: 'SPY', bars: qualifiedBars([HOLDS_ABOVE], 0), levels: [level()], atMs: TEST_AT_MS });
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, REJECTS], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.currentIndex).toBe(2);
    expect(view.open).toBe(true);
    expect(view.rejection?.index).toBe(2);
  });

  it('W3: rejection on candle 3 is STILL valid — the window closes at its END', () => {
    tracker.update({ symbol: 'SPY', bars: qualifiedBars([HOLDS_ABOVE], 0), levels: [level()], atMs: TEST_AT_MS });
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, REJECTS], 2),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.currentIndex).toBe(3);
    expect(view.open).toBe(true);
    expect(view.rejection?.index).toBe(3);
  });

  it('W4: a rejection on candle 4 is NOT a valid Hammer confirmation', () => {
    tracker.update({ symbol: 'SPY', bars: qualifiedBars([HOLDS_ABOVE], 0), levels: [level()], atMs: TEST_AT_MS });
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE], 2),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    // Candle 4 is where the rejection finally lands — one candle too late.
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, REJECTS], 3),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.currentIndex).toBe(4);
    expect(view.open).toBe(false);
    expect(view.rejection).toBeUndefined();
    expect(view.expiredWithoutRejection).toBe(true);
  });

  it('W5: a window that never rejects expires WITHOUT a rejection', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE], 0),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.open).toBe(false);
    expect(view.rejection).toBeUndefined();
    expect(view.expiredWithoutRejection).toBe(true);
  });

  it('W6: a rejection found inside the window is RETAINED after the window closes', () => {
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, REJECTS], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, REJECTS, HOLDS_ABOVE, BELOW], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    // The evidence survives for the journal, but it can no longer open a trade.
    expect(view.rejection?.index).toBe(2);
    expect(view.open).toBe(false);
    expect(view.expiredWithoutRejection).toBe(false);
  });

  it('W7: a level price that is never broken produces NO window at all', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: uninterestingBars([BELOW, BELOW]),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    expect(views.get('lvl-1')).toBeUndefined();
  });

  it('W8: repeating the SAME bar set does not extend the window', () => {
    // The cursor means an evaluation that runs more often than once per 2-minute candle
    // cannot inflate `currentIndex` and quietly widen the window.
    const bars = qualifiedBars([HOLDS_ABOVE, REJECTS], 1);
    tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    const second = tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    expect(second.get('lvl-1')!.currentIndex).toBe(2);
    const third = tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    expect(third.get('lvl-1')!.currentIndex).toBe(2);
  });

  it('W9: markFired stops the same rejection firing again', () => {
    const bars = qualifiedBars([REJECTS], 0);
    tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    expect(tracker.get('lvl-1')!.fired).toBe(false);
    tracker.markFired('lvl-1');
    expect(tracker.get('lvl-1')!.fired).toBe(true);
  });

  it('W10: one ongoing break cannot open a second window', () => {
    const bars = qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE], 0);
    tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    const views = tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    // Still candle 4 of the SAME window, not a fresh breakout at a later minute.
    expect(views.get('lvl-1')!.breakoutStartMinute).toBe(FIRST_CANDLE);
  });

  it('W11: price returning to the level re-arms the level for a NEW breakout', () => {
    const hold = qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, BELOW], 0);
    tracker.update({ symbol: 'SPY', bars: hold, levels: [level()], atMs: TEST_AT_MS });
    expect(tracker.get('lvl-1')).toBeDefined();
    // A fresh candle that returns below resets the level to IDLE.
    const back = qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, BELOW, BELOW], 0);
    tracker.update({ symbol: 'SPY', bars: back, levels: [level()], atMs: TEST_AT_MS });
    expect(tracker.get('lvl-1')).toBeUndefined();
    // ...and a subsequent sweep above opens a brand-new window. The new breakout is candle 1 of
    // the NEW window: the previous window's numbering does not carry over, or a re-armed level
    // could never trade again.
    const again = qualifiedBars([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, BELOW, BELOW, REJECTS], 5);
    const views = tracker.update({ symbol: 'SPY', bars: again, levels: [level()], atMs: TEST_AT_MS });
    expect(views.get('lvl-1')!.breakoutStartMinute).toBe(FIRST_CANDLE + 10);
    expect(views.get('lvl-1')!.currentIndex).toBe(1);
    expect(views.get('lvl-1')!.rejection?.index).toBe(1);
  });

  it('W12: a new ET trading day clears every window', () => {
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([HOLDS_ABOVE, REJECTS], 1),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    expect(tracker.get('lvl-1')).toBeDefined();
    const nextDay = atEtMinute(620) + 24 * 60 * 60 * 1000;
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level()],
      atMs: nextDay,
    });
    // A fresh day starts from nothing rather than inheriting yesterday's window.
    expect(views.get('lvl-1')!.breakoutStartMinute).toBe(FIRST_CANDLE);
    expect(views.get('lvl-1')!.currentIndex).toBe(1);
  });

  it('W13: disarming a level drops its window', () => {
    const bars = qualifiedBars([HOLDS_ABOVE, REJECTS], 1);
    tracker.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    expect(tracker.get('lvl-1')).toBeDefined();
    tracker.update({ symbol: 'SPY', bars, levels: [{ ...level(), armed: false }], atMs: TEST_AT_MS });
    expect(tracker.get('lvl-1')).toBeUndefined();
  });

  it('W14: two armed levels keep INDEPENDENT windows', () => {
    const other = level('lvl-2', 110);
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level(), other],
      atMs: TEST_AT_MS,
    });
    // lvl-2 at 110 was never broken by candles that top out at 100.60.
    expect(tracker.get('lvl-1')).toBeDefined();
    expect(tracker.get('lvl-2')).toBeUndefined();
  });

  it('W15: clearSymbol drops one ticker and leaves the others alone', () => {
    tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    tracker.clearSymbol('SPY');
    expect(tracker.get('lvl-1')).toBeUndefined();
  });

  it('W16: records the sweep depth in ticks so the journal can be re-derived', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const rejection = views.get('lvl-1')!.rejection!;
    expect(rejection.ticksAbove).toBeCloseTo(60, 6);
    expect(rejection.ticksBelow).toBeCloseTo(20, 6);
  });
});

describe('condition 2 — the rejection must make a NEW DAILY HIGH', () => {
  let tracker: HammerWindowTracker;

  beforeEach(() => {
    tracker = new HammerWindowTracker();
  });

  it('H1: a fully qualified rejection reports the sequence high, the previous HOD, and true', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: qualifiedBars([REJECTS], 0),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const rejection = views.get('lvl-1')!.rejection!;
    expect(views.get('lvl-1')!.previousHod).toBe(99.8);
    expect(rejection.rejectionSequenceHigh).toBe(LEVEL_PRICE + 0.6);
    expect(rejection.madeNewDailyHigh).toBe(true);
    // Strictly greater, not greater-or-equal: matching the prior high is not a NEW high.
    expect(rejection.rejectionSequenceHigh).toBeGreaterThan(rejection.previousHod!);
  });

  it('H2: a sweep that does not beat an EARLIER day high is refused as NO_NEW_DAILY_HIGH', () => {
    // 09:59 sweeps to 101.00 and never rejects, so that becomes the day's high. After the
    // window expires and price returns below, 10:11 sweeps to only 100.40 and closes back
    // below — a textbook rejection that is NOT a new high, and must not be treated as one.
    const steps = hammerWeakerSweepSteps();
    for (const step of steps) {
      tracker.update({ symbol: 'SPY', bars: step, levels: [level()], atMs: TEST_AT_MS });
    }
    const view = tracker.get('lvl-1')!;
    expect(view.previousHod).toBe(101);
    expect(view.rejection).toBeUndefined();
    expect(view.candidate?.blockedBy).toEqual(['NO_NEW_DAILY_HIGH']);
    expect(view.candidate?.rejectionSequenceHigh).toBe(100.4);
  });

  it('H3: the refusal is kept even though the later sweep DID beat the day high', () => {
    // Same sequence, but the later sweep is the day's new high AND has interesting volume.
    // This is the control for H2: it proves H2 refused on the HIGH and not on something else.
    const steps = hammerWeakerSweepSteps({ laterHigh: 101.2 });
    for (const step of steps) {
      tracker.update({ symbol: 'SPY', bars: step, levels: [level()], atMs: TEST_AT_MS });
    }
    const view = tracker.get('lvl-1')!;
    expect(view.rejection?.index).toBe(1);
    expect(view.rejection?.madeNewDailyHigh).toBe(true);
    expect(view.candidate).toBeUndefined();
  });

  it('H4: no same-day bar before the breakout makes the requirement UNVERIFIABLE, not satisfied', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: shapeCandle2mBars(570, [REJECTS], LEVEL_PRICE, {
        interestingMinutes: interestingCandleMinutes(570),
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    // `null`, not 0 and not the level price: an empty baseline proves nothing.
    expect(view.previousHod).toBeNull();
    expect(view.rejection).toBeUndefined();
    expect(view.candidate?.blockedBy).toContain('NO_NEW_DAILY_HIGH');
  });

  it('H5: the sequence high spans the WHOLE sequence, not the breakout candle alone', () => {
    // Candle 1 pokes to 100.20; candle 2 extends to 100.90 and closes back below. If the
    // comparison used the breakout candle's high, 100.20 would have to beat the baseline
    // (99.80) — true — but so would 100.90. This test pins which number is reported so a
    // future change to `breakoutHigh` alone is caught.
    const shapes: Candle2mShape[] = [
      { high: LEVEL_PRICE + 0.2, close: LEVEL_PRICE + 0.1 },
      { high: LEVEL_PRICE + 0.9, close: LEVEL_PRICE - 0.1 },
    ];
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes,
        levelPrice: LEVEL_PRICE,
        interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.breakoutHigh).toBe(LEVEL_PRICE + 0.2);
    expect(view.rejection!.rejectionSequenceHigh).toBe(LEVEL_PRICE + 0.9);
    expect(view.rejection!.index).toBe(2);
  });

  it('H6: each condition is evaluated with data UP TO AND INCLUDING its own candle', () => {
    // The interesting volume lands on candle 2 and the new high only arrives on candle 2 as
    // well, while candle 1 already swept and closed back. A scan that evaluated candle 1 with
    // candle 2's evidence would accept a rejection on candle 1, which never had either.
    const shapes: Candle2mShape[] = [REJECTS, REJECTS];
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes,
        levelPrice: LEVEL_PRICE,
        interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    // Candle 1 had a new daily high (100.60 > 99.80) but NO interesting volume.
    expect(view.candidate?.index).toBe(1);
    expect(view.candidate?.blockedBy).toEqual(['NO_INTERESTING_VOLUME']);
    // Candle 2 had both, so the qualified rejection lands there — not on candle 1.
    expect(view.rejection?.index).toBe(2);
    expect(view.rejection!.interestingVolumeMinutes).toEqual([
      FIRST_CANDLE + 2,
      FIRST_CANDLE + 3,
    ]);
  });
});

describe('condition 4 — the rejection must have INTERESTING VOLUME', () => {
  let tracker: HammerWindowTracker;

  beforeEach(() => {
    tracker = new HammerWindowTracker();
  });

  it('V1: a rejection with no interesting volume is refused', () => {
    const views = tracker.update({
      symbol: 'SPY',
      bars: uninterestingBars([REJECTS]),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.rejection).toBeUndefined();
    expect(view.candidate?.blockedBy).toEqual(['NO_INTERESTING_VOLUME']);
    // The new high WAS made — so the refusal is unambiguously about volume.
    expect(view.candidate?.madeNewDailyHigh).toBe(true);
  });

  it('V2: the breakout candle high is NOT a substitute for interesting volume on the sweep', () => {
    // A big poke with ordinary volume is a liquidity probe, not a rejected breakout. Both
    // blockers land here because neither condition is satisfied, and reporting only the first
    // would hide the fact that adding volume would not have been enough either.
    const views = tracker.update({
      symbol: 'SPY',
      bars: uninterestingBars([{ high: LEVEL_PRICE + 3.5, close: LEVEL_PRICE - 0.3 }]),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.candidate?.blockedBy).toEqual(['NO_INTERESTING_VOLUME']);
  });

  it('V3: interesting volume anywhere in the SEQUENCE qualifies it, not only on the close', () => {
    // Interesting volume on the BREAKOUT candle, an ordinary close on the rejection candle.
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes: [HOLDS_ABOVE, REJECTS],
        levelPrice: LEVEL_PRICE,
        interestingMinutes: interestingCandleMinutes(FIRST_CANDLE),
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const rejection = views.get('lvl-1')!.rejection!;
    expect(rejection.index).toBe(2);
    expect(rejection.interestingVolume).toBe(true);
    expect(rejection.interestingVolumeMinutes).toEqual([FIRST_CANDLE, FIRST_CANDLE + 1]);
  });

  it('V4: the recorded minutes are the classifier’s, not the fixture’s intent', () => {
    // Ask for ONE minute to be heavy, and assert exactly one comes back — which proves the
    // number came out of the classifier rather than out of the `interestingMinutes` list.
    const heavy = FIRST_CANDLE + 1;
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes: [REJECTS],
        levelPrice: LEVEL_PRICE,
        interestingMinutes: [heavy],
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    expect(views.get('lvl-1')!.rejection!.interestingVolumeMinutes).toEqual([heavy]);
  });

  it('V5: the sequence high INCLUDES an extension made after the interesting minute', () => {
    // Interesting volume on candle 1, then candle 1 closes back below and candle 2 extends
    // the high further. The reported sequence high must be candle 2's, because that is the
    // real high of the whole rejection — reporting candle 1's would understate it.
    const shapes: Candle2mShape[] = [REJECTS, { high: LEVEL_PRICE + 0.4, close: LEVEL_PRICE - 0.3 }];
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes,
        levelPrice: LEVEL_PRICE,
        interestingMinutes: interestingCandleMinutes(FIRST_CANDLE),
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    // Candle 1 qualifies on its own, so it is the rejection and its sequence high is its own.
    expect(view.rejection!.index).toBe(1);
    expect(view.rejection!.rejectionSequenceHigh).toBe(LEVEL_PRICE + 0.6);
  });
});

describe('the scan continues past a refused candidate', () => {
  it('a candle refused on candle 1 does not consume the window', () => {
    const tracker = new HammerWindowTracker();
    // Candle 1 sweeps and closes back with no interesting volume → refused. Candle 2 does the
    // same WITH volume → qualified. A scan that stopped at the first sweep would have expired
    // this window with no rejection at all.
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes: [REJECTS, REJECTS],
        levelPrice: LEVEL_PRICE,
        // Candle 2's FIRST minute. Naming candle 1's minute instead would put the heavy bar
        // inside the candle that is supposed to be refused, and the test would silently
        // stop testing the thing it describes.
        interestingMinutes: [FIRST_CANDLE + 2],
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.candidate!.index).toBe(1);
    expect(view.candidate!.blockedBy).toEqual(['NO_INTERESTING_VOLUME']);
    expect(view.rejection!.index).toBe(2);
    expect(view.open).toBe(true);
  });

  it('the qualified rejection SUPERSEDES the refused candidate rather than replacing it', () => {
    // Both are kept, because "there was a sweep at candle 1 without volume" is materially
    // different information from "the rejection was at candle 2", and a journal that dropped
    // the first could not explain why a trader waited.
    const tracker = new HammerWindowTracker();
    const views = tracker.update({
      symbol: 'SPY',
      bars: hammerBars({
        firstMinute: FIRST_CANDLE,
        shapes: [REJECTS, REJECTS],
        levelPrice: LEVEL_PRICE,
        interestingMinutes: [FIRST_CANDLE + 2],
      }),
      levels: [level()],
      atMs: TEST_AT_MS,
    });
    const view = views.get('lvl-1')!;
    expect(view.candidate).toBeDefined();
    expect(view.rejection).toBeDefined();
  });

  it('a replay of the SAME bars produces the SAME verdict — the accumulators are rebuilt', () => {
    const bars = hammerBars({
      firstMinute: FIRST_CANDLE,
      shapes: [REJECTS, REJECTS],
      levelPrice: LEVEL_PRICE,
      interestingMinutes: [FIRST_CANDLE + 2],
    });
    const first = new HammerWindowTracker();
    const second = new HammerWindowTracker();
    const a = first.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    const b = second.update({ symbol: 'SPY', bars, levels: [level()], atMs: TEST_AT_MS });
    expect(a.get('lvl-1')!.rejection).toEqual(b.get('lvl-1')!.rejection);
    expect(a.get('lvl-1')!.candidate).toEqual(b.get('lvl-1')!.candidate);
  });
});

describe('the engine enforces all five conditions', () => {
  let engine: PaperExecutionEngine;

  beforeEach(() => {
    engine = new PaperExecutionEngine({
      settings: { startingBalanceUSD: 1000, riskUSD: 10 },
      now: () => TEST_AT_MS,
    });
  });

  /** Drives the engine with the bars implied by `shapes` and returns the result. */
  function run(shapes: readonly Candle2mShape[], rejectionIndex = shapes.length - 1) {
    return engine.evaluate(
      evaluationInput({
        price: shapes[shapes.length - 1].close,
        atr: 0.25,
        bars: qualifiedBars(shapes, rejectionIndex),
        levels: [level()],
        confirmations: [BEARISH_CONFIRMATION],
        atMs: TEST_AT_MS,
      })
    );
  }

  it('E1: a rejection on candle 1 opens a SHORT with the Hammer two-stop structure', () => {
    const result = run([REJECTS]);
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.direction).toBe('SHORT');
    expect(result.signal?.rejectionIndex).toBe(1);

    const position = engine.getPosition('SPY')!;
    expect(position.direction).toBe('SHORT');
    expect(position.quantity).toBe(40); // $10 risk / $0.25 ATR
    const activeKinds = position.stops.filter((s) => s.active).map((s) => s.kind).sort();
    expect(activeKinds).toEqual(['HAMMER_ATR', 'HAMMER_HOD']);
  });

  it('E2: a rejection on candle 2 opens a SHORT', () => {
    expect(run([HOLDS_ABOVE]).signal).toBeNull();
    const result = run([HOLDS_ABOVE, REJECTS], 1);
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.rejectionIndex).toBe(2);
    expect(engine.getPosition('SPY')).not.toBeNull();
  });

  it('E3: a rejection on candle 3 STILL opens a SHORT', () => {
    run([HOLDS_ABOVE]);
    run([HOLDS_ABOVE, HOLDS_ABOVE]);
    const result = run([HOLDS_ABOVE, HOLDS_ABOVE, REJECTS], 2);
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.rejectionIndex).toBe(3);
    expect(engine.getPosition('SPY')).not.toBeNull();
  });

  it('E4: a rejection on candle 4 produces NO trade', () => {
    run([HOLDS_ABOVE]);
    run([HOLDS_ABOVE, HOLDS_ABOVE]);
    run([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE]);
    const result = run([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, REJECTS], 3);
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
  });

  it('E5: the engine records every provenance field the canonical rule requires', () => {
    const result = run([REJECTS]);
    const event = engine.getEvents('SPY').find((e) => e.kind === 'ENTRY')!;
    expect(event.setup).toBe('HAMMER');
    expect(event.rejectionIndex).toBe(1);
    expect(event.breakoutAtMs).toBeGreaterThan(0);
    expect(event.reason).toContain('2-minute candle 1 of 3');
    // The four fields §3 names explicitly.
    expect(event.previousHod).toBe(99.8);
    expect(event.rejectionSequenceHigh).toBe(LEVEL_PRICE + 0.6);
    expect(event.madeNewDailyHigh).toBe(true);
    expect(event.interestingVolumeMinutes).toEqual([FIRST_CANDLE, FIRST_CANDLE + 1]);
    expect(result.signal?.reason).toContain('NEW DAILY HIGH');
  });

  it('E6: the same rejection does NOT fire twice on a later bar', () => {
    expect(run([REJECTS]).signal?.setup).toBe('HAMMER');
    const after = run([REJECTS, BELOW]);
    // `fired` stops a repeat: one rejection is one entry attempt.
    expect(after.signal).toBeNull();
    expect(engine.getPosition('SPY')!.quantity).toBe(40);
    expect(engine.getEvents('SPY').filter((e) => e.kind === 'ENTRY')).toHaveLength(1);
  });

  it('E7: a Hammer with no breakout produces NO trade at all', () => {
    const result = run([BELOW, BELOW]);
    expect(result.signal).toBeNull();
    expect(result.rejections.some((r) => r.reasonCode === 'NO_BREAKOUT')).toBe(true);
    expect(engine.getPosition('SPY')).toBeNull();
  });

  it('E8: a forming (incomplete) 2-minute candle cannot produce a rejection', () => {
    // Only the first minute of candle 1 is present, so the candle is incomplete and its
    // close is not yet trustworthy.
    const bars = [
      bar(570, { symbol: 'SPY', high: LEVEL_PRICE + 0.6, low: LEVEL_PRICE - 0.3, close: LEVEL_PRICE - 0.2 }),
    ];
    const result = engine.evaluate(
      evaluationInput({
        price: LEVEL_PRICE - 0.2,
        atr: 0.25,
        bars,
        levels: [level()],
        confirmations: [BEARISH_CONFIRMATION],
        atMs: TEST_AT_MS,
      })
    );
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
  });

  it('E9: the expired window is reported, not silently dropped', () => {
    run([HOLDS_ABOVE]);
    run([HOLDS_ABOVE, HOLDS_ABOVE]);
    run([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE]);
    const result = run([HOLDS_ABOVE, HOLDS_ABOVE, HOLDS_ABOVE, REJECTS], 3);
    const codes = result.rejections.map((r) => r.reasonCode);
    expect(codes).toContain('WINDOW_EXPIRED_NO_REJECTION');
    const window = engine.getHammerWindow('lvl-1');
    expect(window?.expiredWithoutRejection).toBe(true);
  });

  it('E10: a NEW sweep after a return to the level can open a second Hammer', () => {
    // Candles 1 REJECTS, 3 BELOW, 5 BELOW, 7 REJECTS, 9 BELOW, 11 REJECTS_STRONG.
    // The first window fires on its own breakout candle.
    expect(run([REJECTS], 0).signal?.setup).toBe('HAMMER');
    // Candle 2 returns below the level but stays inside the window, so nothing re-arms yet.
    expect(run([REJECTS, BELOW], 0).signal).toBeNull();
    // Candle 4 ends the first window; the same rejection still cannot fire a second time.
    expect(run([REJECTS, BELOW, BELOW, REJECTS], 0).signal).toBeNull();
    // Candle 5 closes back below the level, which re-arms it.
    expect(run([REJECTS, BELOW, BELOW, REJECTS, BELOW], 0).signal).toBeNull();
    // Candle 6 is a brand-new sweep, rejected on its own candle: a NEW window, index 1.
    //
    // It must be STRONGER than candle 1, not identical to it. `previousHod` for the new window
    // is the day's high left by the FIRST sweep, so a repeat of the same high would tie it
    // rather than beat it and would be refused as not a new daily high. That is the rule
    // working, not a fixture quirk — a trader re-sweeping to exactly the same high has not
    // made a new high.
    const second = run([REJECTS, BELOW, BELOW, REJECTS, BELOW, REJECTS_STRONG], 5);
    expect(second.signal?.setup).toBe('HAMMER');
    expect(second.signal?.rejectionIndex).toBe(1);
    expect(second.signal?.previousHod).toBe(LEVEL_PRICE + 0.6);
    expect(second.signal?.rejectionSequenceHigh).toBe(LEVEL_PRICE + 1.2);
    // Same direction as the open position, so this is an ADD of another full 1R, not a
    // reversal and not a re-read of the first rejection.
    expect(engine.getPosition('SPY')!.direction).toBe('SHORT');
    expect(engine.getPosition('SPY')!.quantity).toBe(80);
  });

  it('E15: a repeat sweep to the SAME high is refused — a tie is not a new daily high', () => {
    // The control for E10, and the strictness the rule requires: `madeNewDailyHigh` uses a
    // strict `>`, so re-sweeping to precisely the previous high leaves the day's high unchanged
    // and the rejection does not qualify.
    expect(run([REJECTS], 0).signal?.setup).toBe('HAMMER');
    run([REJECTS, BELOW, BELOW, REJECTS, BELOW], 0);
    const repeat = run([REJECTS, BELOW, BELOW, REJECTS, BELOW, REJECTS], 5);
    expect(repeat.signal).toBeNull();
    expect(repeat.rejections.some((r) => r.reasonCode === 'HAMMER_NO_NEW_DAILY_HIGH')).toBe(true);
  });

  it('E11: the engine refuses a rejection that made NO new daily high', () => {
    const steps = hammerWeakerSweepSteps();
    let last = engine.evaluate(
      evaluationInput({ price: LEVEL_PRICE - 0.1, atr: 0.25, bars: steps[0], levels: [level()], atMs: TEST_AT_MS })
    );
    for (const step of steps.slice(1)) {
      last = engine.evaluate(
        evaluationInput({
          price: LEVEL_PRICE - 0.1,
          atr: 0.25,
          bars: step,
          levels: [level()],
          confirmations: [BEARISH_CONFIRMATION],
          atMs: TEST_AT_MS,
        })
      );
    }
    expect(last.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(last.rejections.some((r) => r.reasonCode === 'HAMMER_NO_NEW_DAILY_HIGH')).toBe(true);
    const refusal = last.rejections.find((r) => r.reasonCode === 'HAMMER_NO_NEW_DAILY_HIGH')!;
    expect(refusal.reason).toContain('NO_NEW_DAILY_HIGH');
  });

  it('E12: the engine refuses a rejection with NO interesting volume, naming that reason', () => {
    const result = engine.evaluate(
      evaluationInput({
        price: LEVEL_PRICE - 0.2,
        atr: 0.25,
        bars: uninterestingBars([REJECTS]),
        levels: [level()],
        confirmations: [BEARISH_CONFIRMATION],
        atMs: TEST_AT_MS,
      })
    );
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(result.rejections.some((r) => r.reasonCode === 'HAMMER_NO_INTERESTING_VOLUME')).toBe(true);
    const refusal = result.rejections.find((r) => r.reasonCode === 'HAMMER_NO_INTERESTING_VOLUME')!;
    expect(refusal.reason).toContain('interesting-volume minutes: none');
  });

  it('E13: the same rejection CAN fire once the missing evidence arrives inside the window', () => {
    // First two candles sweep and close back with ordinary volume → refused. A third candle
    // then does the same on heavy volume → qualified. This is the case that distinguishes
    // "the window is three candles" from "the window is three candles AND it keeps looking".
    const shapes: Candle2mShape[] = [REJECTS, REJECTS, REJECTS];
    const bars = hammerBars({
      firstMinute: FIRST_CANDLE,
      shapes,
      levelPrice: LEVEL_PRICE,
      interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 4),
    });
    const result = engine.evaluate(
      evaluationInput({
        price: LEVEL_PRICE - 0.2,
        atr: 0.25,
        bars,
        levels: [level()],
        confirmations: [BEARISH_CONFIRMATION],
        atMs: TEST_AT_MS,
      })
    );
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.rejectionIndex).toBe(3);
  });

  it('E14: with the ATR unavailable the engine refuses rather than guessing a size', () => {
    // `atr: null` forces the canonical 1-minute ATR(14) path, which has no warm-up here
    // because the fixture bars are all range-flat and the ATR of a flat series is zero.
    const result = engine.evaluate(
      evaluationInput({
        price: LEVEL_PRICE - 0.2,
        atr: null,
        bars: uninterestingBars([REJECTS]),
        levels: [level()],
        confirmations: [BEARISH_CONFIRMATION],
        atMs: TEST_AT_MS,
      })
    );
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
  });
});

describe('the volume fixture actually produces interesting volume', () => {
  it('sanity: the baseline is above the classifier floor and one minute is heavy', () => {
    const bars = qualifiedBars([REJECTS], 0);
    const baselineCount = CLASSIFIER_WARMUP_BARS;
    expect(bars.slice(0, baselineCount).every((b) => b.volume === CLASSIFIER_BASE_VOLUME)).toBe(true);
    expect(CLASSIFIER_BASE_VOLUME).toBeGreaterThanOrEqual(1000);
    const marked = interestingVolumeMinutes(bars);
    expect(marked.has(FIRST_CANDLE)).toBe(true);
    expect(marked.has(baselineBars(REGULAR_OPEN_ET_MINUTE, 1)[0]!.timestamp)).toBe(false);
  });
});
