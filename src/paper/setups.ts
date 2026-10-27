/**
 * Paper Party — setup detection for VOLCANO, HAMMER and FLOOR BREAK.
 *
 * ── WHAT A "SETUP" IS HERE ────────────────────────────────────────────────────
 *
 * These functions answer one narrow question: "on this bar, at this price, with this
 * evidence, has one of the three named setups fired?" They emit a SIGNAL, not an order.
 * They do not know whether a position is open, whether this would be a first entry or an
 * add, whether a reversal is warranted, or how many shares to trade. That is the engine's
 * job (§25: the strategy emits intents, execution owns state), and keeping the split here
 * is what lets the same detector serve a first entry, an add, a re-entry and a reversal
 * without duplicating the trigger logic four times.
 *
 * ── DIRECTION IS INFERRED, NOT ASKED (§4) ────────────────────────────────────
 *
 * Each setup has a mechanically determined direction: VOLCANO is always LONG, HAMMER and
 * FLOOR BREAK are always SHORT. The user is NOT required to mark a level LONG or SHORT.
 * `KeyLevel.direction` is still honoured, but as a PERMISSION FILTER (a level explicitly
 * marked SHORT will not produce a Volcano), so the day the UI offers an explicit override,
 * it works — without this pass having invented a required-input that does not exist yet.
 *
 * ── A LEVEL IS NOT AN ORDER (§5) ─────────────────────────────────────────────
 *
 * Every detector here requires CROSSING + CONFIRMATION. `testsLevel()` alone never
 * produces a signal. A level that price has been sitting on for an hour produces nothing,
 * because being AT a level is not a trade; breaking it with evidence is.
 *
 * Pure module. No clock, no engine, no persistence.
 */

import { etDayKey } from '../indicators/session';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';
import { classifyDirection, isQualifyingConfirmation } from './confirmations';
import {
  HAMMER_REJECTION_WINDOW_CANDLES,
  type HammerWindowView,
} from './hammerWindow';
import { permitsDirection } from '../universe/keyLevels';
import {
  describeSetupPermission,
  permitsSetup,
} from '../universe/keyLevelSetupPermission';
import { restrictNewEntry, type TimeRuleSettings } from './timeRules';
import type { Confirmation, Direction, SetupId, StopKind } from './types';

/**
 * A detected setup. The engine turns this into a `TradeIntent` once it knows the position
 * state, which is why `kind` is deliberately absent here.
 */
export interface SetupSignal {
  readonly setup: SetupId;
  readonly direction: Direction;
  readonly keyLevelId: string;
  readonly keyLevelPrice: number;
  readonly triggerPrice: number;
  readonly atr: number;
  readonly confirmations: readonly Confirmation[];
  readonly reason: string;
  readonly reasonCode: string;
  readonly vwap: number | null;
  readonly hod: number | null;
  /**
   * §18: on a VWAP re-entry, which previously-spent stop the add is replacing. Carried on
   * the signal rather than patched onto the event afterwards, so the event is built whole
   * once and stays immutable.
   */
  readonly hitStopKind?: StopKind;
  readonly hitStopPrice?: number;
  /** HAMMER WINDOW PROVENANCE (§1–§3 of the canonical rejection rule). */
  /** 1-based 2-minute candle the rejection completed on, 1..3. */
  readonly rejectionIndex?: number;
  readonly rejectionAtMs?: number;
  /**
   * The execution instant of an intent that has no breakout/rejection bar of its own (VWAP
   * add / §18 reconfirmation). Part of the duplicate-signature key, so two DIFFERENT
   * reconfirmations are not mistaken for one re-delivered signal.
   */
  readonly intentAtMs?: number;
  readonly breakoutAtMs?: number;
  readonly breakoutHigh?: number;
  /**
   * The day's high BEFORE the breakout candle. The new-daily-high requirement compares against
   * this, never against the trigger candle's high or the key-level price.
   */
  readonly previousHod?: number | null;
  /** Max high across the breakout candle through the rejection candle. */
  readonly rejectionSequenceHigh?: number;
  /** Whether that max beat `previousHod`. Always true on a Hammer — it is a requirement. */
  readonly madeNewDailyHigh?: boolean;
  /** ET minutes of the 1-minute bars inside the sequence the production classifier marked. */
  readonly interestingVolumeMinutes?: readonly number[];
}

/** Why a detector returned nothing. Recorded so silence is auditable (§29). */
export interface SetupRejection {
  readonly setup: SetupId;
  readonly keyLevelId: string;
  readonly reasonCode: string;
  readonly reason: string;
}

/** Outcome of a full evaluation pass over one ticker. */
export interface SetupEvaluation {
  readonly signal: SetupSignal | null;
  readonly rejections: readonly SetupRejection[];
}

/** Everything the detectors read. Deliberately narrow and fully serializable. */
export interface SetupDetectionInput {
  readonly symbol: string;
  readonly price: number;
  readonly atr: number | null;
  readonly vwap: number | null;
  readonly bars: readonly CandleBar[];
  readonly armedLevels: readonly KeyLevel[];
  /**
   * §16: CONFIRMATIONS PER KEY LEVEL, keyed by key-level id.
   *
   * NOT a single ticker-wide array. One ticker may hold several armed levels, and a
   * confirmation is only meaningful relative to the level it is claimed for — a rejection sweep
   * of $10.00 says nothing about a level at $10.40. Replacing this with a flat array would
   * reintroduce the exact bug the audit found: one `levelPrice` shared by every armed level, so
   * evidence was attributed to the wrong level.
   *
   * A level with no entry here has NO confirmations, and therefore cannot qualify anything. That
   * is the safe default: absent evidence never produces a trade.
   */
  readonly confirmationsByLevel: ReadonlyMap<string, readonly Confirmation[]>;
  readonly etMinute: number;
  readonly sessionPhase: 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS' | 'CLOSED';
  readonly tradingDayKey: string;
  /** Current open direction on this ticker, or null when flat. Drives reversal detection. */
  readonly openDirection: Direction | null;
  readonly timeRules: TimeRuleSettings;
  /**
   * HAMMER REJECTION WINDOWS, keyed by key-level id.
   *
   * Supplied by `HammerWindowTracker`, which owns the state. A level with NO entry here has
   * no open breakout window, and the Hammer detector refuses it — which is what enforces
   * the three-2-minute-candle rule from the outside.
   */
  readonly hammerWindows?: ReadonlyMap<string, HammerWindowView>;
}

/**
 * HIGH OF DAY for the current ET day, from the bars actually available.
 *
 * §9 is explicit that the Hammer HOD stop uses "the actual High Of Day associated with the
 * rejection, not simply the high of the trigger candle". So it is measured as the maximum
 * high over the ET day TO DATE — which is genuinely different from the trigger bar's high,
 * and using the latter is the specific bug §9 warns about.
 *
 * Bars before the current trading day are excluded, so a previous day's high can never
 * become today's stop. Returns null when no bar belongs to today, which makes a Hammer
 * refuse rather than invent a stop.
 */
export function highOfDay(bars: readonly CandleBar[], tradingDayKey: string): number | null {
  let hod: number | null = null;
  for (const bar of bars) {
    if (etDayKey(bar.timestamp) !== tradingDayKey) continue;
    if (!Number.isFinite(bar.high)) continue;
    if (hod === null || bar.high > hod) hod = bar.high;
  }
  return hod;
}

/**
 * Whether the level's DIRECTION permission permits this setup's direction.
 *
 * THE SECOND OF TWO INDEPENDENT PERMISSION CHECKS, and a thin delegation to the domain
 * owner of the direction half. It is kept as a local name so each detector reads as
 * "the level's direction permission permits this direction", and so the two permissions are
 * visibly checked as two separate questions at the two places they apply:
 *
 *   - `setupAllowed` above gates WHETHER a setup may be DETECTED at this level at all;
 *   - this gates WHETHER the direction that setup produces may be traded.
 *
 * A setup can pass one and fail the other, and that is a legitimate, meaningful outcome.
 */
function directionAllowed(level: KeyLevel, direction: Direction): boolean {
  return permitsDirection(level, direction);
}

/**
 * Whether the level's SETUP permission permits this setup type at all.
 *
 * THE FIRST OF THE TWO INDEPENDENT PERMISSION CHECKS, and the one that gates dispatch: a
 * setup that is not permitted at a level is never DETECTED there, so a not-permitted setup
 * cannot qualify no matter what price action occurs. It reads `level.setupPermission` and
 * nothing else, so a permitted direction never implies a permitted setup and vice versa.
 *
 * Checked BEFORE detection rather than after, which is the whole point: filtering after the
 * fact would mean the setup had already produced a signal, and a signal nobody may act on is
 * worse than no signal, because it is indistinguishable from a real one in a log.
 */
function setupAllowed(level: KeyLevel, setup: SetupId): boolean {
  return permitsSetup(level, setup);
}

/** A level is a candidate only when armed and enabled. §4/§5: unarmed levels are inert. */
function isArmedAndEnabled(level: KeyLevel): boolean {
  return level.armed === true && level.enabled !== false;
}

/** Ticks a price sits above/below a level, at 0.01. Used in reason text only. */
function ticksFrom(levelPrice: number, price: number): number {
  return Number(((price - levelPrice) / 0.01).toFixed(2));
}

/** The confirmations THIS LEVEL has, and nothing belonging to another level. */
function confirmationsFor(
  input: SetupDetectionInput,
  level: KeyLevel
): readonly Confirmation[] {
  return input.confirmationsByLevel.get(level.id) ?? [];
}

/**
 * Confirmations that qualify a LONG breakout (§7).
 *
 * "At least ONE qualifying bullish/volume confirmation" — so this is a non-empty set, and
 * the test is a count of qualifying confirmations, never a specific one. A single
 * `interesting_volume` bar is enough; so is a single rising-RVOL reading.
 *
 * EVERY SET PASSES THROUGH `isQualifyingConfirmation`, which is the single place that decides
 * what counts as evidence. Doing it here rather than inside each detector means a placeholder
 * cannot qualify any setup, now or after a new detector is added to this file.
 */
function qualifyingBullish(confirmations: readonly Confirmation[]): Confirmation[] {
  const { bullish } = classifyDirection(confirmations);
  return bullish.filter(isQualifyingConfirmation);
}

/**
 * Confirmations that qualify a Hammer (§8).
 *
 * INTENTIONALLY BROADER THAN VOLCANO, and that asymmetry is a requirement, not an oversight.
 * A failed breakout is a rejection whose evidence is often merely "this had real volume behind
 * it", so `interesting_volume` and `rising_rvol` qualify a Hammer WITHOUT a directional lean.
 *
 * §8 forbids making Hammer require "one overly rigid volume condition", so no single
 * confirmation is mandatory beyond the interesting volume the rejection rule itself demands,
 * and there is no minimum count above one.
 *
 * NOTE WHAT IS NO LONGER HERE: the structural `price_rejection` used to qualify by itself. It
 * is now a placeholder, because the price-action definition behind it is undecided — the
 * Hammer's rejection test is the canonical new-daily-high + interesting-volume rule in
 * `hammerWindow.ts` instead, not a bolt-on structural reading.
 */
function qualifyingBearishOrVolume(confirmations: readonly Confirmation[]): Confirmation[] {
  const { bearish, bullish, neutral } = classifyDirection(confirmations);
  const qualifies: Confirmation[] = [];
  for (const c of bearish) if (isQualifyingConfirmation(c)) qualifies.push(c);
  // Volume and participation are direction-neutral evidence of a real rejection.
  for (const c of bullish) {
    if (isQualifyingConfirmation(c) && (c.id === 'interesting_volume' || c.id === 'rising_rvol')) {
      qualifies.push(c);
    }
  }
  for (const c of neutral) if (isQualifyingConfirmation(c)) qualifies.push(c);
  return qualifies;
}

/** Confirmations that qualify a Floor Break (§8): selling-side evidence, one is enough. */
function qualifyingSelling(confirmations: readonly Confirmation[]): Confirmation[] {
  const { bearish } = classifyDirection(confirmations);
  return bearish.filter(isQualifyingConfirmation);
}

/**
 * VOLCANO — the LONG breakout (§7).
 *
 * Conditions, exactly as written in the brief:
 *   1. price reaches / crosses ABOVE the key level  →  `price > level.price`
 *   2. NO candle close is required                 →  this reads PRICE, never `bar.close`
 *   3. at least ONE qualifying bullish confirmation
 *
 * The strict `>` on the price matters: requiring a whole tick of clearance means a price
 * resting exactly ON the level is not a breakout, which is the difference between "watching
 * a level" and "trading a break".
 *
 * Short-circuits in this order so a rejection names the FIRST unmet condition — the most
 * useful reason for a trader reading the log.
 */
function detectVolcano(input: SetupDetectionInput, level: KeyLevel): SetupSignal | SetupRejection {
  const setup = 'VOLCANO' as const;
  const reject = (reasonCode: string, reason: string): SetupRejection => ({
    setup,
    keyLevelId: level.id,
    reasonCode,
    reason,
  });

  if (!directionAllowed(level, 'LONG')) {
    return reject('LEVEL_DIRECTION_PERMITS_SHORT', `Level ${level.id} is marked SHORT; Volcano is LONG only.`);
  }
  if (input.price <= level.price) {
    return reject(
      'NO_CROSS_ABOVE',
      `Price ${input.price.toFixed(2)} has not crossed above level ${level.price.toFixed(2)} (+${ticksFrom(level.price, input.price)} ticks).`
    );
  }
  if (input.atr === null || !(input.atr > 0)) {
    return reject('ATR_UNAVAILABLE', 'ATR(14) is unavailable; sizing is unknown so no trade is taken.');
  }

  const confirmations = qualifyingBullish(confirmationsFor(input, level));
  if (confirmations.length === 0) {
    return reject(
      'NO_CONFIRMATION',
      `Crossed level ${level.price.toFixed(2)} but no qualifying bullish confirmation for THIS level ` +
        `(measured: volume / RVOL / VWAP; L2 and T&S remain inert; price_rejection is a placeholder).`
    );
  }

  const restriction = restrictNewEntry({
    setup,
    etMinute: input.etMinute,
    price: input.price,
    sessionPhase: input.sessionPhase,
    settings: input.timeRules,
    isFirstEntry: input.openDirection === null,
  });
  if (restriction) {
    return reject(restriction.code, restriction.reason);
  }

  return {
    setup,
    direction: 'LONG',
    keyLevelId: level.id,
    keyLevelPrice: level.price,
    triggerPrice: input.price,
    atr: input.atr,
    confirmations,
    reason: `Volcano: price ${input.price.toFixed(2)} crossed above armed level ${level.price.toFixed(2)} with ${confirmations.length} bullish confirmation(s): ${confirmations.map((c) => c.id).join(', ')}.`,
    reasonCode: 'VOLCANO_BREAK_CONFIRMED',
    vwap: input.vwap,
    hod: highOfDay(input.bars, input.tradingDayKey),
  };
}

/**
 * HAMMER — the SHORT failed-breakout / rejection (§8), with the CANONICAL rejection rule.
 *
 * THE COMPLETE RULE, all five conditions, none of them optional:
 *
 *   1. Price trades ABOVE the armed key level.
 *   2. The move above the level makes a NEW DAILY HIGH.
 *   3. Price subsequently REJECTS BACK BELOW the key level.
 *   4. The rejection has INTERESTING VOLUME (the production 1-minute classifier).
 *   5. The whole sequence qualifies inside the FIRST THREE COMPLETE 2-MINUTE CANDLES,
 *      counting the breakout candle as candle 1.
 *
 * Conditions 1, 3, 4 and 5 are decided by `HammerWindowTracker`, which owns the state, and it
 * only records `rejection` when ALL of them hold. This detector therefore does not re-derive
 * the price action — it reads a verdict that was already computed leak-free, plus the four
 * provenance fields the journal requires.
 *
 * WHY THE WINDOW IS CHECKED FIRST, IN THIS ORDER:
 *
 *   - `!window` → no 2-minute breakout candle above the level, so there is no failed break;
 *   - `window.fired` → this rejection has already been traded. One rejection is ONE entry
 *     attempt; a re-entry needs a genuinely new sweep, which opens a new window;
 *   - `!window.open` → the three-candle window has closed, with the specific reason recorded
 *     (`WINDOW_EXPIRED_NO_REJECTION` when nothing qualified in time);
 *   - `!window.rejection` → still waiting, and the reason says exactly which conditions are
 *     outstanding when a candidate was refused.
 *
 * Direction inference (§4): price swept ABOVE a level and closed BELOW it, so SHORT is derived
 * mechanically. No user LONG/SHORT marking is needed.
 */
function detectHammer(
  input: SetupDetectionInput,
  level: KeyLevel,
  window?: HammerWindowView
): SetupSignal | SetupRejection {
  const setup = 'HAMMER' as const;
  const reject = (reasonCode: string, reason: string): SetupRejection => ({
    setup,
    keyLevelId: level.id,
    reasonCode,
    reason,
  });

  if (!directionAllowed(level, 'SHORT')) {
    return reject(
      'LEVEL_DIRECTION_PERMITS_LONG',
      `Level ${level.id} is marked LONG; Hammer is SHORT only.`
    );
  }
  if (!input.bars.length) {
    return reject('NO_BARS', 'No closed bar available to evaluate the level test.');
  }

  // ── 1–5: the breakout-to-rejection window, already fully qualified ───────────
  if (!window) {
    return reject(
      'NO_BREAKOUT',
      `No 2-minute breakout candle above level ${level.price.toFixed(2)} yet, so there is no failed break to reject.`
    );
  }
  if (window.fired) {
    return reject(
      'WINDOW_ALREADY_TRADED',
      `The rejection on 2-minute candle ${window.rejection?.index ?? '?'} of the breakout at ${window.breakoutStartMinute}m has already been traded; a re-entry needs a new breakout sweep.`
    );
  }
  if (!window.open) {
    return reject(
      window.expiredWithoutRejection
        ? 'WINDOW_EXPIRED_NO_REJECTION'
        : 'WINDOW_EXPIRED',
      window.expiredWithoutRejection
        ? `No qualifying rejection within the first ${HAMMER_REJECTION_WINDOW_CANDLES} 2-minute candles of the breakout at ${window.breakoutStartMinute}m, so it is no longer a valid Hammer confirmation.`
        : `The ${HAMMER_REJECTION_WINDOW_CANDLES}-candle rejection window (breakout at ${window.breakoutStartMinute}m) has closed; now on candle ${window.currentIndex}.`
    );
  }
  const rejection = window.rejection;
  if (!rejection) {
    // The window is still open but nothing has qualified yet. When a candle DID sweep and close
    // back and was refused, say which condition it failed — "waiting" would hide the difference
    // between no rejection yet and a rejection that lacked volume.
    const candidate = window.candidate;
    if (candidate) {
      const missing = candidate.blockedBy.join(' + ');
      return reject(
        candidate.blockedBy.includes('NO_NEW_DAILY_HIGH')
          ? 'HAMMER_NO_NEW_DAILY_HIGH'
          : 'HAMMER_NO_INTERESTING_VOLUME',
        `Breakout above level ${level.price.toFixed(2)} swept to ${candidate.high.toFixed(2)} and closed back at ` +
          `${candidate.close.toFixed(2)} on 2-minute candle ${candidate.index}, but the rejection is not ` +
          `qualified: ${missing}. Sequence high ${candidate.rejectionSequenceHigh.toFixed(2)} vs ` +
          `previous HOD ${candidate.previousHod === null ? 'no same-day bar before the breakout' : candidate.previousHod.toFixed(2)}; ` +
          `interesting-volume minutes: ${candidate.interestingVolumeMinutes.join(', ') || 'none'}.`
      );
    }
    return reject(
      'NO_REJECTION_YET',
      `Breakout above level ${level.price.toFixed(2)} on 2-minute candle ${window.currentIndex} of ${HAMMER_REJECTION_WINDOW_CANDLES}; ` +
        `waiting for a close back below the level on a new daily high with interesting volume.`
    );
  }
  if (input.atr === null || !(input.atr > 0)) {
    return reject(
      'ATR_UNAVAILABLE',
      'ATR(14) is unavailable; sizing is unknown so no trade is taken.'
    );
  }

  // ── Confirmation evidence: the window's own classified volume, PLUS anything else ──
  //
  // The canonical Hammer rule ALREADY demands interesting volume on the rejection — the
  // window state machine measured it with the production classifier and recorded WHICH
  // 1-minute minutes carried it. That measurement IS this setup's confirmation evidence, and
  // it is promoted to a `Confirmation` here rather than re-derived from the last bar alone.
  //
  // WHY THIS IS NOT A NEW RULE, AND WHY IT MATTERS: the ticker-level detectors only look at
  // the most recent bar (`detectInterestingVolume` reports the final point of the series), so
  // a rejection whose interesting minute sits on an earlier candle of the sequence would be
  // satisfied by its own volume rule and then refused by `NO_CONFIRMATION`. The setup would
  // be refusing a trade for evidence the same rule had just measured and accepted. Reusing
  // the window's verdict removes that contradiction and keeps exactly one source of truth
  // for "was this volume interesting" — the shipped classifier.
  const windowVolumeEvidence: Confirmation = {
    id: 'interesting_volume',
    measured: true,
    source: 'paper.hammerWindow.interestingVolumeMinutes',
    values: {
      interestingVolume: true,
      // Comma-joined rather than an array: `Confirmation.values` is a flat
      // scalar record so a UI can render any value without knowing its shape. The structured
      // per-minute list is carried on the signal and on the entry event as
      // `interestingVolumeMinutes: number[]`, which is where a consumer should read it from.
      minutes: rejection.interestingVolumeMinutes.join(','),
      basis: 'production volumeConfirmation classifier, 1-minute bars',
      rejectionIndex: rejection.index,
    },
  };
  const measured = confirmationsFor(input, level);
  const alreadyHasVolume = measured.some((c) => c.id === 'interesting_volume');
  const confirmations = qualifyingBearishOrVolume(
    alreadyHasVolume ? measured : [...measured, windowVolumeEvidence]
  );
  if (confirmations.length === 0) {
    // DEFENSIVE ONLY, and unreachable while the canonical rule holds: a qualified `rejection`
    // always carries interesting-volume minutes, and those minutes were just added as evidence,
    // so this branch can only be reached by a `HammerWindowView` that says otherwise. It stays
    // rather than being removed, because "open a short on a rejection with no evidence" is the
    // single worst failure this detector could have, and a loud refusal is the right response
    // to ever reaching it.
    return reject(
      'NO_CONFIRMATION',
      `Rejected level ${level.price.toFixed(2)} on 2-minute candle ${rejection.index} but no qualifying rejection evidence for this level.`
    );
  }

  const restriction = restrictNewEntry({
    setup,
    etMinute: input.etMinute,
    price: input.price,
    sessionPhase: input.sessionPhase,
    settings: input.timeRules,
    isFirstEntry: input.openDirection === null,
  });
  if (restriction) {
    return reject(restriction.code, restriction.reason);
  }

  const hod = highOfDay(input.bars, input.tradingDayKey);
  if (hod === null) {
    // A Hammer needs a real HOD for its HOD stop (§9). Refusing here is better than
    // opening a short whose second stop would have to be invented.
    return reject(
      'HOD_UNAVAILABLE',
      'High of day for the current ET session is unavailable; the Hammer HOD stop cannot be built.'
    );
  }

  return {
    setup,
    direction: 'SHORT',
    keyLevelId: level.id,
    keyLevelPrice: level.price,
    triggerPrice: input.price,
    atr: input.atr,
    confirmations,
    reason:
      `Hammer: 2-minute candle ${rejection.index} of ${HAMMER_REJECTION_WINDOW_CANDLES} from the breakout ` +
      `at ${window.breakoutStartMinute}m swept level ${level.price.toFixed(2)} ` +
      `(high ${rejection.high.toFixed(2)}, +${rejection.ticksAbove} ticks) and closed back below at ` +
      `${rejection.close.toFixed(2)} (-${rejection.ticksBelow} ticks). ` +
      `Sequence high ${rejection.rejectionSequenceHigh.toFixed(2)} ` +
      `made a NEW DAILY HIGH over the pre-breakout HOD ${rejection.previousHod === null ? 'n/a' : rejection.previousHod.toFixed(2)}: ${rejection.madeNewDailyHigh}. ` +
      `Interesting volume on 1-minute minute(s) ${rejection.interestingVolumeMinutes.join(', ') || 'none'} ` +
      `inside the sequence. ` +
      `${confirmations.length} rejection evidence item(s): ${confirmations.map((c) => c.id).join(', ')}.`,
    reasonCode: 'HAMMER_REJECTION_CONFIRMED',
    vwap: input.vwap,
    hod,
    /** §7 window provenance, carried onto the event so the journal can be re-derived. */
    rejectionIndex: rejection.index,
    rejectionAtMs: rejection.atMs,
    breakoutAtMs: window.breakoutAtMs,
    breakoutHigh: window.breakoutHigh,
    previousHod: rejection.previousHod,
    rejectionSequenceHigh: rejection.rejectionSequenceHigh,
    madeNewDailyHigh: rejection.madeNewDailyHigh,
    interestingVolumeMinutes: rejection.interestingVolumeMinutes,
  };
}

/**
 * THE "CLEAN FLUSH" COMPONENT OF FLOOR BREAK IS NOT YET QUANTIFIED.
 *
 * Floor Break is a break / flush BELOW the armed level with a selling confirmation. The word
 * "clean" implies structure — how far below, how fast, whether it held — and NONE of that has a
 * specified definition. Inventing one (a minimum number of ticks below, a maximum time to
 * reclaim, a volume floor) would put an unapproved number directly on the trade decision, which
 * is the specific thing this codebase refuses to do.
 *
 * So the detector implements EXACTLY what is specified — break below plus a qualifying selling
 * confirmation before the cutoff — and records this marker on every signal. A reader can see
 * that the clean-flush refinement was not evaluated, rather than having to guess whether it
 * exists.
 *
 * This is a NAMED CONSTANT rather than a comment, so a test can assert the refinement is still
 * unquantified and will fail loudly if somebody later adds a threshold without updating it.
 */
export const CLEAN_FLUSH_DEFINITION = 'UNDEFINED' as const;

/**
 * FLOOR BREAK — the bearish break of an armed support level (§8).
 *
 * Conditions, exactly as specified:
 *   - price breaks / flushes BELOW the armed key level,
 *   - a qualifying SELLING confirmation exists (one is sufficient),
 *   - before the 10:00 ET cutoff.
 *
 * THERE IS NO VWAP REQUIREMENT. The previous pass was audited for it and none exists; this
 * comment exists so a later reader does not "helpfully" add one. `vwap_break` below VWAP counts
 * as one selling confirmation among others — it is never required, and VWAP being unavailable
 * does not block a Floor Break.
 *
 * STRUCTURALLY THE MIRROR OF VOLCANO: the same "no close required" reading of price, on the
 * bearish side, with the time restriction applied. The clean-flush refinement is unquantified
 * — see `CLEAN_FLUSH_DEFINITION`.
 */
function detectFloorBreak(input: SetupDetectionInput, level: KeyLevel): SetupSignal | SetupRejection {
  const setup = 'FLOOR_BREAK' as const;
  const reject = (reasonCode: string, reason: string): SetupRejection => ({
    setup,
    keyLevelId: level.id,
    reasonCode,
    reason,
  });

  if (!directionAllowed(level, 'SHORT')) {
    return reject('LEVEL_DIRECTION_PERMITS_LONG', `Level ${level.id} is marked LONG; Floor Break is SHORT only.`);
  }
  if (input.price >= level.price) {
    return reject(
      'NO_CROSS_BELOW',
      `Price ${input.price.toFixed(2)} has not broken below level ${level.price.toFixed(2)} (${ticksFrom(level.price, input.price)} ticks).`
    );
  }
  if (input.atr === null || !(input.atr > 0)) {
    return reject('ATR_UNAVAILABLE', 'ATR(14) is unavailable; sizing is unknown so no trade is taken.');
  }

  const confirmations = qualifyingSelling(confirmationsFor(input, level));
  if (confirmations.length === 0) {
    return reject(
      'NO_CONFIRMATION',
      `Broke level ${level.price.toFixed(2)} but no qualifying selling confirmation for THIS level ` +
        `(measured: bearish VWAP break / large seller; L2 and T&S remain inert; price_rejection is a placeholder). ` +
        `VWAP is NOT a requirement for this setup.`
    );
  }

  const restriction = restrictNewEntry({
    setup,
    etMinute: input.etMinute,
    price: input.price,
    sessionPhase: input.sessionPhase,
    settings: input.timeRules,
    isFirstEntry: input.openDirection === null,
  });
  if (restriction) {
    return reject(restriction.code, restriction.reason);
  }

  return {
    setup,
    direction: 'SHORT',
    keyLevelId: level.id,
    keyLevelPrice: level.price,
    triggerPrice: input.price,
    atr: input.atr,
    confirmations,
    reason:
      `Floor Break: price ${input.price.toFixed(2)} broke below armed level ${level.price.toFixed(2)} ` +
      `with ${confirmations.length} qualifying selling confirmation(s): ${confirmations.map((c) => c.id).join(', ')}. ` +
      `No VWAP rejection is required. Clean-flush structure: ${CLEAN_FLUSH_DEFINITION} (not evaluated).`,
    reasonCode: 'FLOOR_BREAK_BELOW_CONFIRMED',
    vwap: input.vwap,
    hod: highOfDay(input.bars, input.tradingDayKey),
  };
}

/**
 * One detector per setup. Adding a fourth setup means adding one entry here and nothing else.
 *
 * Only HAMMER reads a window, which is why the signature is uniform anyway: a future setup
 * with its own window gets it the same way, without changing this map's shape.
 *
 * SAME-PRINT CONFLICTS (audit note, not a rule): when several armed levels/setups qualify
 * on one print, evaluation is level-major in armed-array order and VOLCANO → HAMMER →
 * FLOOR_BREAK within a level — the first signal wins. No priority rule is specified;
 * multi-level same-print arming therefore resolves by array order (pinned by adversarial
 * probe P1). Do not read seniority into this order.
 */
const DETECTORS: Record<
  SetupId,
  (i: SetupDetectionInput, l: KeyLevel, w?: HammerWindowView) => SetupSignal | SetupRejection
> = {
  VOLCANO: detectVolcano,
  HAMMER: detectHammer,
  FLOOR_BREAK: detectFloorBreak,
};

/**
 * Evaluates EVERY armed level against EVERY setup and returns the first signal found.
 *
 * Two details worth stating because they are easy to get wrong:
 *
 *  - ALL levels are evaluated, not just the nearest. An armed level is an independent
 *    watch item (§4: a ticker may have several armed levels), so the cheapest-but-wrong
 *    "nearest level wins" shortcut would let a level 20 ticks away veto a level price is
 *    actually breaking.
 *  - A level that rejects one setup is still tried against the others, because a single
 *    level can legitimately be the Hammer trigger and the Floor Break trigger on
 *    different bars. The rejections are COLLECTED rather than returned early, so the log
 *    explains why nothing fired.
 */
export function evaluateSetups(input: SetupDetectionInput): SetupEvaluation {
  const rejections: SetupRejection[] = [];
  const levels = input.armedLevels.filter(isArmedAndEnabled);

  if (levels.length === 0) {
    return { signal: null, rejections };
  }

  for (const level of levels) {
    // §16: confirmations are per LEVEL, and a level with no entry has none — so an armed level
    // nobody measured can never qualify. Read once here rather than per detector.
    for (const setup of Object.keys(DETECTORS) as SetupId[]) {
      // SETUP PERMISSION is checked before the detector runs, never after: a setup that is
      // not permitted at this level must produce no signal at all, not a signal that is
      // later discarded. The rejection is recorded so a level that permits nothing is
      // visibly inert rather than silently silent.
      if (!setupAllowed(level, setup)) {
        rejections.push({
          setup,
          keyLevelId: level.id,
          reasonCode: 'SETUP_NOT_PERMITTED',
          reason:
            `Level ${level.id} does not permit the ${setup} setup ` +
            `(setup permission: ${describeSetupPermission(level.setupPermission ?? [])}).`,
        });
        continue;
      }
      const outcome = DETECTORS[setup](input, level, input.hammerWindows?.get(level.id));
      if ('reasonCode' in outcome && 'setup' in outcome && !('confirmations' in outcome)) {
        rejections.push(outcome);
        continue;
      }
      return { signal: outcome as SetupSignal, rejections };
    }
  }

  return { signal: null, rejections };
}

/**
 * The setup ids that actually have a detector, in registration order.
 *
 * Exported so the test can assert the SETUP PERMISSION registry and the detector table agree
 * in both directions. `Record<SetupId, ...>` already makes the check at compile time, but
 * only for the TYPE union: this catches the runtime registry (`KEY_LEVEL_SETUP_IDS`) falling
 * out of step, which is what would let a user arm a level for a setup nothing can evaluate.
 */
export const DETECTOR_SETUP_IDS: readonly SetupId[] = Object.freeze(
  Object.keys(DETECTORS) as SetupId[]
);

/** Exported for the tests that pin each detector's own contract. */
export const __detectors = {
  detectVolcano,
  detectHammer,
  detectFloorBreak,
};