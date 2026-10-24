/**
 * Paper Party — shared fixtures for the paper-execution tests.
 *
 * ONE RULE FOR EVERYTHING HERE: fixtures describe INPUTS ONLY. No fixture creates a position,
 * a fill or a stop, and no test is allowed to reach past the public engine API to build one.
 * If a test needs a state, it has to be produced by the engine doing real work — otherwise
 * the test proves nothing about the engine.
 *
 * THE CLOCK IS INJECTED EVERYWHERE. Every helper takes an explicit `atMs`, and the engine is
 * constructed with a `now` the test controls, so no assertion can depend on the wall clock.
 *
 * ── WHY INTERESTING VOLUME IS INJECTED, NOT STUBBED ─────────────────────────────
 *
 * The canonical Hammer requires the rejection to carry interesting volume, and it is required
 * to come from the PRODUCTION classifier (`calculateVolumeConfirmation`), not from a Hammer-
 * specific threshold invented for this codebase. A test that stubbed volume would prove
 * nothing about the real mapping.
 *
 * So these fixtures build REAL bars that the real classifier marks: a long quiet baseline whose
 * median volume clears the classifier's liquidity floor, plus specific 1-minute minutes whose
 * volume is tripled so they clear its heaviness and climax gates. The numbers below are
 * therefore chosen against the classifier's own published defaults rather than to suit the
 * assertions — if the classifier's defaults ever change, these tests fail loudly instead of
 * quietly stopping testing anything.
 *
 * THE THREE DEFAULTS THEY SATISFY (`volumeConfirmation.ts`):
 *   window              20   → at least 20 usable bars strictly before the interesting one
 *   minBaselineVolume 1000   → the trailing median volume must clear the floor
 *   heavyVolumeRatio   2.5   → and climaxRatio / churnRatio must also clear 2.5
 */

import type { CandleBar } from '../../types/marketData';
import type { KeyLevel, KeyLevelDirection } from '../../universe/keyLevels';
import { ALL_KEY_LEVEL_SETUPS } from '../../universe/keyLevelSetupPermission';
import type { EvaluationInput } from '../engine';
import type { Confirmation, ConfirmationId } from '../types';

/** 2026-10-05 09:30:00 ET, as an absolute instant. A Monday inside a regular session. */
export const ET_OPEN_MS = Date.UTC(2026, 9, 5, 13, 30, 0);

/** 09:30 ET as a minute-of-day. No fixture builds bars before the regular open. */
export const REGULAR_OPEN_ET_MINUTE = 570;

/** ET minute-of-day → absolute instant on the fixture day. 570 = 09:30 ET. */
export function atEtMinute(minuteOfDay: number, baseMs: number = ET_OPEN_MS): number {
  // 2026-10-05 is EDT (UTC-4), so ET = UTC+4h.
  const etMidnightUtc = Date.UTC(2026, 9, 5, 4, 0, 0);
  return etMidnightUtc + minuteOfDay * 60_000 + (baseMs - ET_OPEN_MS);
}

/** A 1-minute candle at a specific ET minute. Overridable per field. */
export function bar(minuteOfDay: number, fields: Partial<CandleBar> = {}): CandleBar {
  const timestamp = atEtMinute(minuteOfDay);
  return {
    symbol: 'SPY',
    timeframe: '1m',
    timestamp,
    open: 100,
    high: 100.5,
    low: 99.5,
    close: 100,
    volume: 1000,
    ...fields,
  };
}

/**
 * The volume every fixture bar carries unless it is explicitly marked interesting.
 *
 * 5,000 clears the classifier's 1,000 minimum baseline volume with room to spare, so a long
 * quiet run produces a real median rather than a `THIN_BASELINE` refusal. The exact number is
 * arbitrary above that floor — only the floor matters, and that is the point.
 */
export const CLASSIFIER_BASE_VOLUME = 5000;

/** Triples volume on the marked minutes: 3.0x clears the 2.5x heaviness gate with margin. */
export const INTERESTING_VOLUME_MULTIPLIER = 3;

/**
 * A quiet run of 1-minute bars: the boring baseline BOTH the daily-high requirement and the
 * Interesting Volume classifier need before either can say anything about what follows.
 *
 * Defaults place the whole run BELOW a $100 level (high 99.80) so it never opens a Hammer
 * window by itself, and give it a 0.60 range so its trailing impact median is non-zero.
 */
export function baselineBars(
  fromMinute: number,
  count: number,
  fields: Partial<CandleBar> = {}
): CandleBar[] {
  const out: CandleBar[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      bar(fromMinute + i, {
        symbol: 'SPY',
        open: 99.4,
        high: 99.8,
        low: 99.2,
        close: 99.5,
        volume: CLASSIFIER_BASE_VOLUME,
        ...fields,
      })
    );
  }
  return out;
}

/** How many baseline bars the classifier needs before its first verdict is possible. */
export const CLASSIFIER_WARMUP_BARS = 24;

/**
 * An armed key level. `direction` defaults to BOTH so §4's inference path is what's tested,
 * and `setupPermission` defaults to EVERY setup so a test that is not about permissions
 * never has to think about them. A test that IS about permissions passes them explicitly.
 */
export function armedLevel(overrides: Partial<KeyLevel> & { id: string; price: number }): KeyLevel {
  const direction: KeyLevelDirection = overrides.direction ?? 'BOTH';
  return {
    symbol: 'SPY',
    enabled: true,
    source: 'manual',
    armed: true,
    monitoring: true,
    direction,
    setupPermission: [...ALL_KEY_LEVEL_SETUPS],
    createdAt: ET_OPEN_MS,
    updatedAt: ET_OPEN_MS,
    ...overrides,
  };
}

/**
 * A confirmation stub, for the `extraConfirmationsByLevel` replay path only.
 *
 * `measured` defaults TRUE because `isQualifyingConfirmation` refuses an unmeasured one — which
 * is the guarantee that a caller (including a test) cannot inject a trade trigger. The tests
 * that need a genuine unqualifiable confirmation pass `measured: false` or `placeholder: true`
 * explicitly, so the refusal is the thing under test rather than an accident.
 *
 * Prefer ids that have a REAL detector (`interesting_volume`, `rising_rvol`, `vwap_break`).
 * The `level2_*` and `t_s_*` ids stay inert in production, so using them here would test the
 * supplied path with a value that can never occur live.
 */
export function confirmation(
  id: ConfirmationId,
  values: Record<string, number | string | boolean | null> = {},
  flags: { measured?: boolean; placeholder?: boolean } = {}
): Confirmation {
  const measured = flags.measured ?? true;
  const base: Confirmation = { id, measured, source: `test.${id}`, values };
  return flags.placeholder === true ? { ...base, placeholder: true } : base;
}

/** A qualifying bullish confirmation: one of these is enough for a LONG breakout (§7). */
export const BULLISH_CONFIRMATION = confirmation('vwap_break', {
  side: 'ABOVE',
  vwap: 99.9,
  price: 100.3,
  requiredTicks: 0,
});

/** A qualifying bearish confirmation: one of these is enough for a Floor Break (§8). */
export const BEARISH_CONFIRMATION = confirmation('vwap_break', {
  side: 'BELOW',
  vwap: 100.1,
  price: 99.8,
  requiredTicks: 0,
});

/** A volume confirmation for testing VWAP adds that require volume confirmation. */
export const INTERESTING_VOLUME_CONFIRMATION = confirmation('interesting_volume', {
  interestingVolume: true,
  volumeRatio: 2.5,
  churnRatio: 1.2,
  climaxRatio: 3.0,
  lowVolumeRatio: 0.5,
  medianVolume: 10000,
  volume: 25000,
  range: 0.5,
  status: 'OK',
  reason: 'Volume 25000 vs median 10000 (ratio 2.50) — climax',
  thresholdClimaxRatio: 3.0,
  thresholdChurnRatio: 1.5,
  thresholdWindow: 20,
});

/** The structural rejection reading — measured, but PLACEHOLDER, so it never qualifies. */
export const PLACEHOLDER_REJECTION = confirmation(
  'price_rejection',
  { direction: 'BELOW', levelPrice: 100, ticksSwept: 60 },
  { placeholder: true }
);

/** Every minute-of-day in `[from, from+count)`. */
export function minutes(from: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => from + i);
}

/**
 * The 2-minute candles implied by a list of 1-minute bars, oldest first.
 *
 * Used by the window tests to assert WHICH 2-minute candle a rejection landed on, so the
 * assertion is about the real aggregation rather than about the test's own arithmetic.
 */
export function candle2mMinutes(from: number, count: number): number[] {
  // Buckets are even-aligned, so the first bucket start is the even minute at or below `from`.
  const first = Math.floor(from / 2) * 2;
  const out: number[] = [];
  for (let start = first; start < from + count; start += 2) out.push(start);
  return out;
}

/** One 2-minute candle, described by the only two fields the window rule reads. */
export interface Candle2mShape {
  readonly high: number;
  readonly close: number;
}

/** Volume control for `shapeCandle2mBars`. */
export interface ShapeVolumeOptions {
  /**
   * ET minutes whose 1-minute bars carry interesting volume.
   *
   * Pass `interestingCandleMinutes(fromMinute, index)` to mark a whole 2-minute candle. There
   * is no way to mark "this candle" other than naming its two minutes, which is deliberate:
   * the interesting-volume evidence really is per 1-minute bar, and the mapping to the
   * 2-minute window is what the production code has to get right.
   */
  readonly interestingMinutes?: readonly number[];
  readonly baseVolume?: number;
  readonly interestingVolumeMultiplier?: number;
}

/** Both 1-minute minutes of the 2-minute candle starting at `startMinute`. */
export function interestingCandleMinutes(startMinute: number): number[] {
  return [startMinute, startMinute + 1];
}

/**
 * Builds the 1-minute bars for a list of 2-minute candles, oldest first.
 *
 * `shapes` is one entry per 2-minute candle as `{ high, close }`, because a rejection is
 * defined by a high poking above a level and a close finishing back below it — those are the
 * only two numbers a test needs to control. Both minutes of a candle get the same high and
 * close so the aggregation has no ambiguity to resolve, and the low is placed below the
 * level so every candle is a plausible break-and-reject rather than a gap.
 *
 * Volume defaults to the classifier's usable baseline so a sequence without
 * `interestingMinutes` genuinely produces NO interesting volume — which is what the
 * "rejection had no interesting volume" tests need, and is the opposite of a test that quietly
 * satisfied the rule by accident.
 *
 * Sharing this keeps the window tests and the permission tests describing price action the
 * same way, so a difference in their results is a difference in the RULE being tested and
 * not in how the bars were built.
 */
export function shapeCandle2mBars(
  firstMinute: number,
  shapes: readonly Candle2mShape[],
  levelPrice: number,
  options: ShapeVolumeOptions = {}
): CandleBar[] {
  const base = options.baseVolume ?? CLASSIFIER_BASE_VOLUME;
  const spike = options.interestingVolumeMultiplier ?? INTERESTING_VOLUME_MULTIPLIER;
  const marked = new Set(options.interestingMinutes ?? []);
  const out: CandleBar[] = [];
  shapes.forEach((shape, index) => {
    const start = firstMinute + index * 2;
    for (const minute of [start, start + 1]) {
      out.push(
        bar(minute, {
          symbol: 'SPY',
          high: shape.high,
          close: shape.close,
          low: Math.min(shape.close, levelPrice) - 0.05,
          open: shape.close,
          volume: marked.has(minute) ? base * spike : base,
        })
      );
    }
  });
  return out;
}

/**
 * THE STANDARD HAMMER SETUP: a same-day baseline, then the 2-minute candles under test.
 *
 * Two things this guarantees, both of which the canonical rule requires and neither of which
 * a bare candle list can provide:
 *
 *   1. `previousHod` IS MEASURABLE. The baseline's high is the day's high before the
 *      breakout, so the new-daily-high requirement is checked against a real number rather
 *      than refused for having no baseline.
 *   2. THE VOLUME CLASSIFIER HAS A BASELINE. `CLASSIFIER_WARMUP_BARS` quiet minutes give it
 *      its full 20-bar trailing window, so a marked minute is marked because its volume is
 *      genuinely heavy — not because the classifier refused everything for want of history.
 *
 * The baseline sits entirely BELOW `levelPrice`, so it can never open a Hammer window itself.
 */
export function hammerBars(params: {
  readonly firstMinute: number;
  readonly shapes: readonly Candle2mShape[];
  readonly levelPrice: number;
  readonly interestingMinutes?: readonly number[];
  readonly warmupBars?: number;
  /** Minute the warmup run starts at. Defaults to 24 minutes before the first candle. */
  readonly warmupFromMinute?: number;
}): CandleBar[] {
  const warmup = params.warmupBars ?? CLASSIFIER_WARMUP_BARS;
  // The warmup never runs earlier than the regular open, so a fixture's `previousHod` is
  // always built from session bars rather than from a pre-market print nobody is trading.
  const from = params.warmupFromMinute ?? Math.max(REGULAR_OPEN_ET_MINUTE, params.firstMinute - warmup);
  return [
    ...baselineBars(from, warmup),
    ...shapeCandle2mBars(params.firstMinute, params.shapes, params.levelPrice, {
      interestingMinutes: params.interestingMinutes,
    }),
  ];
}

/**
 * Builds an `EvaluationInput`, with confirmations supplied PER KEY LEVEL.
 *
 * §16 made the confirmation map per-level, and every test that supplies confirmations has to
 * say WHICH level they belong to. Funnelling that through one helper means a test cannot
 * accidentally assert on a ticker-wide shape the engine no longer accepts.
 */
export function evaluationInput(params: {
  readonly price: number;
  readonly bars: readonly CandleBar[];
  readonly levels: readonly KeyLevel[];
  readonly atMs: number;
  readonly symbol?: string;
  /** Explicit ATR override (a replay input). `null` forces the canonical 1m ATR(14). */
  readonly atr?: number | null;
  readonly vwap?: number | null;
  /** Caller-supplied confirmations, keyed by key-level id. */
  readonly confirmations?: readonly Confirmation[];
  /** Which level the supplied confirmations belong to. Defaults to the first level. */
  readonly confirmationsForLevelId?: string;
}): EvaluationInput {
  const byLevel = new Map<string, readonly Confirmation[]>();
  if (params.confirmations && params.confirmations.length > 0) {
    const targetId = params.confirmationsForLevelId ?? params.levels[0]?.id;
    if (targetId) byLevel.set(targetId, params.confirmations);
  }
  return {
    symbol: params.symbol ?? params.levels[0]?.symbol ?? 'SPY',
    price: params.price,
    atr: params.atr ?? null,
    vwap: params.vwap ?? null,
    bars: params.bars,
    armedLevels: params.levels,
    extraConfirmationsByLevel: byLevel,
    atMs: params.atMs,
  };
}

/**
 * THE ONLY WAY `previousHod` CAN SIT **ABOVE** THE LEVEL, as a list of bar snapshots to feed
 * to `update()` one at a time.
 *
 * This is worth a fixture rather than an inline construction, because the constraint is easy
 * to trip over: `previousHod` is captured from bars STRICTLY BEFORE the window's breakout
 * candle, and the only bars that can raise it above the level are bars that themselves broke
 * the level — which means they opened an EARLIER window. So a level whose day-high is already
 * above it can only be reached by stepping:
 *
 *   1. an early sweep above the level that never rejects, so its window opens and expires;
 *   2. a candle that closes back at/below the level, which re-arms the level;
 *   3. a LATER, WEAKER sweep above the level that closes back below without beating the
 *      early high — the exact situation `NO_NEW_DAILY_HIGH` exists to refuse.
 *
 * Returning snapshots rather than a single bar list is the point: a single list would open
 * the window at step 1 and never reach step 3.
 */
export function weakerSweepSteps(params: {
  readonly levelPrice: number;
  /** High of the EARLY sweep, which becomes the day's high. Must exceed the level. */
  readonly earlyHigh: number;
  /** High of the LATER sweep. Must exceed the level. Pass a value above `earlyHigh` to test the volume condition in isolation. */
  readonly laterHigh: number;
  readonly earlyMinute: number;
  readonly interestingMinutes?: readonly number[];
}): CandleBar[][] {
  const level = params.levelPrice;
  const volume = { interestingMinutes: params.interestingMinutes };
  const holdShape = { high: params.earlyHigh, close: level + 0.2 };

  // Cumulative snapshots: every entry is the FULL bar list as of that step, because the
  // tracker indexes the whole history to locate its breakout candle and only uses the cursor
  // to decide which candles are new.
  const base = baselineBars(REGULAR_OPEN_ET_MINUTE, CLASSIFIER_WARMUP_BARS);
  const candle = (from: number, shapes: readonly { high: number; close: number }[]) =>
    shapeCandle2mBars(from, shapes, level, volume);

  const steps: CandleBar[][] = [];
  // 1. The early sweep opens the first window. Nothing rejects, so it will expire.
  steps.push([...base, ...candle(params.earlyMinute, [holdShape])]);
  // 2. Candles 2 and 3 keep holding: still no rejection, window still open.
  steps.push([...base, ...candle(params.earlyMinute, [
    holdShape,
    holdShape,
    holdShape,
  ])]);
  // 3. Candle 4 ends the first window as EXPIRED, which is what frees the level to re-arm.
  steps.push([...base, ...candle(params.earlyMinute, [
    holdShape,
    holdShape,
    holdShape,
    holdShape,
  ])]);
  // 4. A close back at/below the level re-arms it. The window is dropped, not reused.
  steps.push([...base, ...candle(params.earlyMinute, [
    holdShape,
    holdShape,
    holdShape,
    holdShape,
    { high: level - 0.05, close: level - 0.1 },
  ])]);
  // 5. The weaker sweep: above the level, closing back below, on whatever volume was asked
  // for. This is where `previousHod` is finally above the level.
  steps.push([...base, ...candle(params.earlyMinute, [
    holdShape,
    holdShape,
    holdShape,
    holdShape,
    { high: level - 0.05, close: level - 0.1 },
    { high: params.laterHigh, close: level - 0.1 },
  ])]);
  return steps;
}
