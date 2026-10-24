/**
 * Paper Party — SETUP PERMISSION ENFORCED BY THE ENGINE.
 *
 * The domain tests in `universe/keyLevelSetupPermission.test.ts` prove the permission is
 * stored, defaulted, migrated and kept independent. These prove the thing that actually
 * matters to a trader: a setup a level does not permit CANNOT TRADE, no matter what price
 * action occurs.
 *
 * The four levels from the specification are the fixtures. Each is driven through the real
 * engine with textbook price action for BOTH of its setups, so a collapse of the two
 * permission dimensions into one fails here on a concrete case rather than in review.
 *
 * ── WHY EACH SETUP IS TESTED AT ITS OWN TIME ───────────────────────────────────
 *
 * The three setups have different time rules, so one clock cannot exercise all of them
 * without a setup being refused for a reason that has nothing to do with permission:
 *
 *   HAMMER      no setup-specific window; needs a bearish confirmation and a HOD.
 *               Tested at 10:20 ET so the Floor Break cutoff and the Volcano open block
 *               cannot mask the result.
 *   VOLCANO     blocked for the first 5 minutes. Tested at 10:20 ET, same reason.
 *   FLOOR_BREAK blocked after 10:00 ET. Tested at 09:50 ET, which is inside its window and
 *               inside the Volcano open block, so only a Floor Break can win.
 *
 * A refusal therefore means "this setup is not permitted here", never "it was too early" or
 * "it was too late".
 */

import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import type { Confirmation } from '../types';
import type { KeyLevel, KeyLevelDirection } from '../../universe/keyLevels';
import {
  ALL_KEY_LEVEL_SETUPS,
  type KeyLevelSetupId,
} from '../../universe/keyLevelSetupPermission';
import {
  armedLevel,
  atEtMinute,
  BULLISH_CONFIRMATION,
  BEARISH_CONFIRMATION,
  confirmation,
  interestingCandleMinutes,
  PLACEHOLDER_REJECTION,
  shapeCandle2mBars,
  type Candle2mShape,
} from './fixtures';

const LEVEL_PRICE = 100;

/** Past the Volcano open block and the Floor Break cutoff. */
const LATE_ET_MINUTE = 620;
/** Inside the Floor Break window and inside the Volcano open block. */
const EARLY_ET_MINUTE = 590;

/** A 2-minute candle that sweeps above the level and closes back below: a rejection. */
const REJECTS: Candle2mShape = { high: LEVEL_PRICE + 0.6, close: LEVEL_PRICE - 0.2 };
/** A 2-minute candle holding above the level: the breakout, not yet rejected. */
const HOLDS_ABOVE: Candle2mShape = { high: LEVEL_PRICE + 0.4, close: LEVEL_PRICE + 0.3 };
/** A 2-minute candle that never reaches the level. */
const BELOW: Candle2mShape = { high: LEVEL_PRICE - 0.1, close: LEVEL_PRICE - 0.2 };

/** Textbook Hammer price action: a breakout, then a rejection on the next candle. */
const HAMMER_ACTION: readonly Candle2mShape[] = [HOLDS_ABOVE, REJECTS];
/** Textbook Volcano price action: price is above the level. */
const VOLCANO_ACTION: readonly Candle2mShape[] = [HOLDS_ABOVE];
/** Textbook Floor Break price action: price breaks below the level. */
const FLOOR_BREAK_ACTION: readonly Candle2mShape[] = [BELOW];

interface LevelSpec {
  readonly id: string;
  readonly direction: KeyLevelDirection;
  readonly setupPermission: KeyLevelSetupId[];
}

/**
 * THE FOUR SPECIFIED LEVELS.
 *
 *   A  SHORT, HAMMER only              -> Hammer may qualify; Volcano must not.
 *   B  LONG,  VOLCANO only             -> Volcano may qualify; Hammer must not.
 *   C  SHORT, HAMMER + VOLCANO         -> either permitted setup may qualify.
 *   D  BOTH,  HAMMER only              -> Hammer in either direction; Volcano not permitted.
 */
const LEVEL_A: LevelSpec = { id: 'A', direction: 'SHORT', setupPermission: ['HAMMER'] };
const LEVEL_B: LevelSpec = { id: 'B', direction: 'LONG', setupPermission: ['VOLCANO'] };
const LEVEL_C: LevelSpec = { id: 'C', direction: 'SHORT', setupPermission: ['HAMMER', 'VOLCANO'] };
const LEVEL_D: LevelSpec = { id: 'D', direction: 'BOTH', setupPermission: ['HAMMER'] };

function level(spec: LevelSpec, overrides: Partial<KeyLevel> = {}): KeyLevel {
  return armedLevel({
    id: spec.id,
    price: LEVEL_PRICE,
    direction: spec.direction,
    setupPermission: [...spec.setupPermission],
    ...overrides,
  });
}

/** A VWAP value that sits between the level and the rejection close. */
const VWAP = LEVEL_PRICE - 0.1;

function engineAt(etMinute: number): PaperExecutionEngine {
  return new PaperExecutionEngine({
    settings: { startingBalanceUSD: 1000, riskUSD: 10 },
    now: () => atEtMinute(etMinute),
  });
}

/**
 * Runs one evaluation with a level and a price action, and returns the outcome.
 *
 * `bars` spans enough history for the Hammer's daily-high baseline AND the production volume
 * classifier's 20-bar trailing median to be real, then the supplied action is appended so the
 * rejection and the breakout are genuine completed candles rather than something inferred
 * from a single bar.
 *
 * The Hammer rejection candle is given interesting volume explicitly, because the canonical
 * rule requires it. Marking exactly one candle means the Volcano and Floor Break runs — which
 * use the same history — are not accidentally qualifying on that evidence, so a result is
 * about PERMISSION and not about which candle happened to be heavy.
 */
function run(
  engine: PaperExecutionEngine,
  keyLevel: KeyLevel,
  action: readonly Candle2mShape[],
  options: {
    etMinute: number;
    price: number;
    confirmations: Confirmation[];
    /** Index within `action` of the candle carrying interesting volume. */
    interestingCandle?: number;
  }
) {
  const atMs = atEtMinute(options.etMinute);
  // 20 quiet 2-minute candles of history, then the action under test.
  const history: Candle2mShape[] = Array.from({ length: 20 }, () => BELOW);
  const shapes = [...history, ...action];
  const firstMinute = 570;
  const interestingCandle =
    options.interestingCandle === undefined ? undefined : history.length + options.interestingCandle;
  const bars = shapeCandle2mBars(firstMinute, shapes, LEVEL_PRICE, {
    interestingMinutes:
      interestingCandle === undefined
        ? undefined
        : interestingCandleMinutes(firstMinute + interestingCandle * 2),
  });
  return engine.evaluate({
    symbol: keyLevel.symbol,
    price: options.price,
    atr: 0.25,
    vwap: VWAP,
    bars,
    armedLevels: [keyLevel],
    // §16: confirmations are PER KEY LEVEL. Handing the engine one ticker-wide array is
    // exactly the shape this architecture removed.
    extraConfirmationsByLevel: new Map([[keyLevel.id, options.confirmations]]),
    atMs,
  });
}

/** Textbook Hammer conditions: candle 2 of the action carries the required interesting volume. */
function hammerRun(engine: PaperExecutionEngine, keyLevel: KeyLevel) {
  return run(engine, keyLevel, HAMMER_ACTION, {
    etMinute: LATE_ET_MINUTE,
    price: LEVEL_PRICE - 0.2,
    confirmations: [BEARISH_CONFIRMATION],
    interestingCandle: 1,
  });
}

/** Textbook Volcano conditions: price above the level with a bullish confirmation. */
function volcanoRun(engine: PaperExecutionEngine, keyLevel: KeyLevel) {
  return run(engine, keyLevel, VOLCANO_ACTION, {
    etMinute: LATE_ET_MINUTE,
    price: LEVEL_PRICE + 0.3,
    confirmations: [BULLISH_CONFIRMATION],
  });
}

/** Textbook Floor Break conditions: price below the level with a selling confirmation. */
function floorBreakRun(engine: PaperExecutionEngine, keyLevel: KeyLevel) {
  return run(engine, keyLevel, FLOOR_BREAK_ACTION, {
    etMinute: EARLY_ET_MINUTE,
    price: LEVEL_PRICE - 0.2,
    confirmations: [BEARISH_CONFIRMATION],
  });
}

describe('Level A — SHORT, HAMMER only', () => {
  it('the Hammer may qualify', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, level(LEVEL_A));
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.direction).toBe('SHORT');
    expect(engine.getPosition('SPY')?.quantity).toBe(40);
  });

  it('the Volcano must NOT qualify, however clean the breakout', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, level(LEVEL_A));
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(
      result.rejections.some(
        (r) => r.setup === 'VOLCANO' && r.reasonCode === 'SETUP_NOT_PERMITTED'
      )
    ).toBe(true);
  });

  it('a third, unlisted setup is refused too', () => {
    const engine = engineAt(EARLY_ET_MINUTE);
    const result = floorBreakRun(engine, level(LEVEL_A));
    expect(result.signal).toBeNull();
    expect(
      result.rejections.some(
        (r) => r.setup === 'FLOOR_BREAK' && r.reasonCode === 'SETUP_NOT_PERMITTED'
      )
    ).toBe(true);
  });
});

describe('Level B — LONG, VOLCANO only', () => {
  it('the Volcano may qualify', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, level(LEVEL_B));
    expect(result.signal?.setup).toBe('VOLCANO');
    expect(result.signal?.direction).toBe('LONG');
    expect(engine.getPosition('SPY')?.direction).toBe('LONG');
  });

  it('the Hammer must NOT qualify, however clean the rejection', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, level(LEVEL_B));
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(
      result.rejections.some(
        (r) => r.setup === 'HAMMER' && r.reasonCode === 'SETUP_NOT_PERMITTED'
      )
    ).toBe(true);
  });
});

describe('Level C — SHORT, HAMMER + VOLCANO', () => {
  it('the Hammer qualifies, and the permitted Volcano is judged on its OWN rules', () => {
    // This level is the clearest demonstration of the two permissions being independent.
    // BOTH setups are PERMITTED, so neither is refused for permission. But the Volcano is a
    // LONG pattern and this level permits only SHORT, so the direction gate refuses it —
    // while the Hammer, which is short, qualifies.
    //
    // A design that inferred direction from setup, or setup from direction, could not produce
    // this outcome: it would have had to either drop the Volcano from the permission or
    // widen the direction to LONG. Dizer does neither.
    const engine = engineAt(LATE_ET_MINUTE);
    expect(hammerRun(engine, level(LEVEL_C)).signal?.setup).toBe('HAMMER');

    const volcano = volcanoRun(engineAt(LATE_ET_MINUTE), level(LEVEL_C));
    expect(volcano.signal).toBeNull();
    // Refused on DIRECTION, explicitly not on setup permission.
    expect(
      volcano.rejections.some(
        (r) => r.setup === 'VOLCANO' && r.reasonCode === 'LEVEL_DIRECTION_PERMITS_SHORT'
      )
    ).toBe(true);
    expect(
      volcano.rejections.some((r) => r.setup === 'VOLCANO' && r.reasonCode === 'SETUP_NOT_PERMITTED')
    ).toBe(false);
  });

  it('a genuinely two-sided level lets either permitted setup qualify', () => {
    // The same setup permission with `BOTH` directions: now the Volcano's long side is
    // permitted too, and it qualifies. The ONLY difference from the test above is the
    // direction permission, which is the point.
    const twoSided: LevelSpec = {
      id: 'C2',
      direction: 'BOTH',
      setupPermission: ['HAMMER', 'VOLCANO'],
    };
    expect(hammerRun(engineAt(LATE_ET_MINUTE), level(twoSided)).signal?.setup).toBe('HAMMER');
    expect(volcanoRun(engineAt(LATE_ET_MINUTE), level(twoSided)).signal?.setup).toBe('VOLCANO');
  });

  it('a setup outside the pair is still refused', () => {
    const engine = engineAt(EARLY_ET_MINUTE);
    const result = floorBreakRun(engine, level(LEVEL_C));
    expect(result.signal).toBeNull();
    expect(
      result.rejections.some(
        (r) => r.setup === 'FLOOR_BREAK' && r.reasonCode === 'SETUP_NOT_PERMITTED'
      )
    ).toBe(true);
  });
});

describe('Level D — BOTH directions, HAMMER only', () => {
  it('the Hammer may potentially qualify, and takes the short side it produces', () => {
    // BOTH permits the direction to be EVALUATED. The Hammer is a short pattern, so the
    // candidate direction is short and BOTH lets it through. Permitting the setup did not
    // decide the side, and permitting both sides did not widen the setup list.
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, level(LEVEL_D));
    expect(result.signal?.setup).toBe('HAMMER');
    expect(result.signal?.direction).toBe('SHORT');
  });

  it('the Volcano is not permitted, even with both directions available', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, level(LEVEL_D));
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
  });
});

describe('permission is checked before detection, not after', () => {
  it('a not-permitted setup produces no signal even on textbook price action', () => {
    // If the check ran after detection, the setup would have produced a signal that was then
    // discarded — indistinguishable from a real one in the log, and a leak of a setup the
    // level forbids into the event stream.
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, level(LEVEL_D));
    expect(result.signal).toBeNull();
    const events = engine.getEvents('SPY');
    expect(events.some((e) => e.kind === 'ENTRY')).toBe(false);
    expect(events.some((e) => e.setup === 'VOLCANO' && e.kind === 'ENTRY')).toBe(false);
  });

  it('the refusal names the level and its permission, so it is auditable', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, level(LEVEL_A));
    const refusal = result.rejections.find((r) => r.reasonCode === 'SETUP_NOT_PERMITTED');
    expect(refusal).toBeDefined();
    expect(refusal!.keyLevelId).toBe('A');
    expect(refusal!.reason).toContain('VOLCANO');
    expect(refusal!.reason).toContain('HAMMER');
  });

  it('an empty permission on an armed level is completely inert', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const inert = level(LEVEL_A, { setupPermission: [] });
    expect(hammerRun(engine, inert).signal).toBeNull();
    expect(volcanoRun(engine, inert).signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(engine.getEvents('SPY').filter((e) => e.kind === 'ENTRY')).toHaveLength(0);
  });

  it('every setup is refused with SETUP_NOT_PERMITTED on an inert level', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const inert = level(LEVEL_A, { setupPermission: [] });
    const result = hammerRun(engine, inert);
    const refused = result.rejections.filter((r) => r.reasonCode === 'SETUP_NOT_PERMITTED');
    expect(refused).toHaveLength(3);
    expect(refused.map((r) => r.setup).sort()).toEqual(['FLOOR_BREAK', 'HAMMER', 'VOLCANO']);
  });
});

describe('the two permissions are gated independently at execution time', () => {
  it('the setup permission cannot widen the direction permission', () => {
    // A level permitting the Volcano but restricted to SHORT: the Volcano is a long
    // pattern, so it is detected and then refused on DIRECTION. That is the independence
    // rule holding under real evaluation, not just in storage.
    const longOnlyVolcano = armedLevel({
      id: 'E',
      price: LEVEL_PRICE,
      direction: 'SHORT',
      setupPermission: ['VOLCANO'],
    });
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, longOnlyVolcano);
    expect(result.signal).toBeNull();
    // The refusal is about the DIRECTION, not about the setup: the Volcano was permitted
    // here, so it must not carry a permission refusal.
    expect(
      result.rejections.some((r) => r.setup === 'VOLCANO' && r.reasonCode === 'LEVEL_DIRECTION_PERMITS_SHORT')
    ).toBe(true);
    expect(
      result.rejections.some(
        (r) => r.setup === 'VOLCANO' && r.reasonCode === 'SETUP_NOT_PERMITTED'
      )
    ).toBe(false);
    // The other two setups ARE permission-refused, which is why the assertion above is scoped
    // to the Volcano rather than to the whole rejection list.
    expect(result.rejections.filter((r) => r.reasonCode === 'SETUP_NOT_PERMITTED')).toHaveLength(2);
  });

  it('the direction permission cannot widen the setup permission', () => {
    // The mirror image: a level permitting BOTH directions but only the Hammer setup. Price
    // breaking above with a bullish confirmation is refused on SETUP even though the
    // direction it would need is available.
    const bothDirectionsHammerOnly = armedLevel({
      id: 'F',
      price: LEVEL_PRICE,
      direction: 'BOTH',
      setupPermission: ['HAMMER'],
    });
    const engine = engineAt(LATE_ET_MINUTE);
    const result = volcanoRun(engine, bothDirectionsHammerOnly);
    expect(result.signal).toBeNull();
    expect(
      result.rejections.some((r) => r.setup === 'VOLCANO' && r.reasonCode === 'SETUP_NOT_PERMITTED')
    ).toBe(true);
  });

  it('a contradictory pair is refused by the direction check and reported as such', () => {
    // LONG direction with Hammer-only setup: the Hammer is a SHORT pattern, so the setup is
    // permitted and detected, then the direction refuses it. Dizer does not "fix" the
    // combination, and the refusal is attributed to the dimension that actually refused.
    const contradictory = armedLevel({
      id: 'G',
      price: LEVEL_PRICE,
      direction: 'LONG',
      setupPermission: ['HAMMER'],
    });
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, contradictory);
    expect(result.signal).toBeNull();
    expect(
      result.rejections.some((r) => r.setup === 'HAMMER' && r.reasonCode === 'LEVEL_DIRECTION_PERMITS_LONG')
    ).toBe(true);
    // The window still opened, proving the setup was permitted and detected before the
    // direction gate refused it — the two checks really are separate steps.
    expect(engine.getHammerWindow('G')).toBeDefined();
  });
});

describe('arming still dominates, and an absent permission is still permissive', () => {
  it('a DISARMED level is inert even when every setup is permitted', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, level(LEVEL_C, { armed: false, monitoring: false }));
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
  });

  it('a DISABLED level is inert even when every setup is permitted', () => {
    const engine = engineAt(LATE_ET_MINUTE);
    const result = hammerRun(engine, level(LEVEL_C, { enabled: false }));
    expect(result.signal).toBeNull();
  });

  it('an ABSENT setup permission permits every setup', () => {
    // A hand-built level, or one persisted before the dimension existed, carries no field at
    // all. Nothing was withheld, so nothing is withheld — the level keeps working instead
    // of silently going inert on an upgrade.
    const legacy = level(LEVEL_C);
    delete (legacy as Partial<KeyLevel>).setupPermission;
    const engine = engineAt(LATE_ET_MINUTE);
    expect(hammerRun(engine, legacy).signal?.setup).toBe('HAMMER');
  });

  it('a fully-permitted, two-sided level permits all three setups', () => {
    // `BOTH` directions are required here, not incidental: the Volcano is a long pattern and
    // the other two are short, so a single-direction level could never qualify all three no
    // matter how permissive the setup dimension was.
    const all = armedLevel({
      id: 'ALL',
      price: LEVEL_PRICE,
      direction: 'BOTH',
      setupPermission: [...ALL_KEY_LEVEL_SETUPS],
    });
    // Three separate engines: each setup opens a position, and a second one on the same
    // symbol would be an add or a reversal rather than a fresh qualification.
    expect(hammerRun(engineAt(LATE_ET_MINUTE), all).signal?.setup).toBe('HAMMER');
    expect(volcanoRun(engineAt(LATE_ET_MINUTE), all).signal?.setup).toBe('VOLCANO');
    expect(floorBreakRun(engineAt(EARLY_ET_MINUTE), all).signal?.setup).toBe('FLOOR_BREAK');
  });

  it('permission alone never produces a trade: the volume condition still has to hold', () => {
    // Permitting a setup removes the PERMISSION obstruction only. Every other condition still
    // has to hold, or a permitted setup would fire on any bar.
    //
    // For the Hammer that other condition is the interesting volume the rejection rule itself
    // demands — so with the SAME permitted level and the SAME price action, the only variable
    // here is whether the rejection candle carries heavy volume, and the answer decides the
    // trade. That is the sharpest available statement of "permission is not sufficient".
    const engine = engineAt(LATE_ET_MINUTE);
    const result = run(engine, level(LEVEL_A), HAMMER_ACTION, {
      etMinute: LATE_ET_MINUTE,
      price: LEVEL_PRICE - 0.2,
      // A BULLISH confirmation only, and the level is permitted: nothing but the missing
      // volume can be refusing this.
      confirmations: [confirmation('level2_large_buyer', { sideSize: 1 })],
    });
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(
      result.rejections.some((r) => r.setup === 'HAMMER' && r.reasonCode === 'HAMMER_NO_INTERESTING_VOLUME')
    ).toBe(true);
  });

  it('a PLACEHOLDER confirmation cannot buy a trade on a setup that needs separate evidence', () => {
    // `price_rejection` is measured and journalled, but its price-action definition is
    // undecided, so `isQualifyingConfirmation` excludes it from every qualifying set.
    //
    // The Floor Break is the honest place to prove that, because it has NO volume requirement:
    // its evidence is a separate selling confirmation, so a placeholder is the ONLY thing on
    // offer and the refusal is unambiguously about the placeholder rather than about a
    // condition that was never met. `FLOOR_BREAK` is explicitly permitted here, or the
    // refusal would be `SETUP_NOT_PERMITTED` and would prove nothing about confirmations.
    const engine = engineAt(EARLY_ET_MINUTE);
    const permitted = level(LEVEL_A, {
      direction: 'SHORT',
      setupPermission: ['FLOOR_BREAK'],
    });
    const result = run(engine, permitted, FLOOR_BREAK_ACTION, {
      etMinute: EARLY_ET_MINUTE,
      price: LEVEL_PRICE - 0.35,
      confirmations: [PLACEHOLDER_REJECTION],
    });
    expect(result.signal).toBeNull();
    expect(engine.getPosition('SPY')).toBeNull();
    expect(
      result.rejections.some((r) => r.setup === 'FLOOR_BREAK' && r.reasonCode === 'NO_CONFIRMATION')
    ).toBe(true);
  });

  it('a BULLISH confirmation does not sell a short: direction still has to line up', () => {
    // The control for the placeholder test — same permitted level, same setup, same refusal —
    // but with a real, measured, NON-placeholder confirmation on the wrong side. So the
    // placeholder test above is not passing merely because nothing bearish was supplied.
    const engine = engineAt(EARLY_ET_MINUTE);
    const permitted = level(LEVEL_A, {
      direction: 'SHORT',
      setupPermission: ['FLOOR_BREAK'],
    });
    const result = run(engine, permitted, FLOOR_BREAK_ACTION, {
      etMinute: EARLY_ET_MINUTE,
      price: LEVEL_PRICE - 0.35,
      confirmations: [BULLISH_CONFIRMATION],
    });
    expect(result.signal).toBeNull();
    expect(
      result.rejections.some((r) => r.setup === 'FLOOR_BREAK' && r.reasonCode === 'NO_CONFIRMATION')
    ).toBe(true);
  });
});
