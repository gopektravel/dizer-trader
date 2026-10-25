/**
 * Paper Party — SETUP + RISK SCENARIO CATALOG (SIMULATION).
 *
 * Every scenario here drives the REAL `PaperExecutionEngine` with scripted bars, quotes and
 * timestamps. Nothing is mocked: setup detection, time rules, sizing, stop construction,
 * profit targets and the VWAP trail/merge are the production code. The only simulation is
 * the INPUT, which is labelled SIMULATION in every name.
 *
 * ── THE NO-LOOK-AHEAD CONTRACT ────────────────────────────────────────────────
 *
 * A step may only feed data that is COMPLETE at its own `atMs`:
 *
 *   - bars are added only once both minutes of a 2-minute bucket have closed, and the
 *     evaluation instant is the minute AFTER that bucket (`596-597` bars → evaluate at `598`);
 *   - a stop-out print is dated after the entry that created the stop and before the next
 *     bar is fed;
 *   - no scenario reads a future close to decide an entry. The Hammer window state machine
 *     is driven one transition per call, because a re-arm (close back at/below the level)
 *     and a fresh breakout are separate, causally ordered events.
 *
 * ── WHAT IS DELIBERATELY ABSENT ───────────────────────────────────────────────
 *
 * Level 2 and Time & Sales are NOT simulated. This repository has no historical L2/T&S
 * source, and the production detectors for them are inert. A test that invented an L2 wall
 * would prove nothing about the engine, so the Volcano "absorbing wall"/"wall consumption"
 * cases are reported BLOCKED in the validation report rather than faked here.
 *
 * The unresolved "+4R/ADD special rule" activation condition is likewise not asserted: no
 * scenario encodes a rule the strategy documents do not define.
 */

import type { PaperExecutionEngine } from '../paper/engine';
import type { Confirmation } from '../paper/types';
import {
  armedLevel,
  atEtMinute,
  baselineBars,
  BEARISH_CONFIRMATION,
  BULLISH_CONFIRMATION,
  confirmation,
  hammerBars,
  interestingCandleMinutes,
  shapeCandle2mBars,
} from '../paper/__tests__/fixtures';
import type { KeyLevel } from '../universe/keyLevels';
import type { Scenario, ScenarioContext } from './ScenarioLab';

/** Shared price inputs. A $100 level, a $0.20 ATR → 50 shares at 1R of $10. */
const LEVEL_PRICE = 100;
const ATR = 0.2;
const REGULAR_OPEN_ET = 570;
const WARMUP_BARS = 24;

/** An armed level that permits EXACTLY the setup under test. */
function setupLevel(
  id: string,
  price: number,
  setup: 'VOLCANO' | 'HAMMER' | 'FLOOR_BREAK',
  direction: 'LONG' | 'SHORT'
): KeyLevel {
  return armedLevel({ id, price, direction, setupPermission: [setup] });
}

function bullishAt(price: number): Confirmation {
  return confirmation('vwap_break', {
    side: 'ABOVE',
    vwap: Number((price - 0.1).toFixed(4)),
    price,
    requiredTicks: 0,
  });
}

function bearishAt(price: number): Confirmation {
  return confirmation('vwap_break', {
    side: 'BELOW',
    vwap: Number((price + 0.1).toFixed(4)),
    price,
    requiredTicks: 0,
  });
}

const LEVELS = {
  volcano100: setupLevel('volcano-100', 100, 'VOLCANO', 'LONG'),
  volcano101: setupLevel('volcano-101', 101, 'VOLCANO', 'LONG'),
  volcanoLow: setupLevel('volcano-low', 4.8, 'VOLCANO', 'LONG'),
  hammer100: setupLevel('hammer-100', 100, 'HAMMER', 'SHORT'),
  floor100: setupLevel('floor-100', 100, 'FLOOR_BREAK', 'SHORT'),
  floorAdd1: setupLevel('floor-add-99.5', 99.5, 'FLOOR_BREAK', 'SHORT'),
  floorAdd2: setupLevel('floor-add-98.8', 98.8, 'FLOOR_BREAK', 'SHORT'),
  floorAdd3: setupLevel('floor-add-98.1', 98.1, 'FLOOR_BREAK', 'SHORT'),
} as const;

interface EvaluationStep {
  readonly atMs: number;
  readonly price: number;
  readonly level: KeyLevel;
  /** Confirmations supplied FOR THIS LEVEL. Omitted means none were observed. */
  readonly confirmations?: readonly Confirmation[];
  readonly atr?: number;
}

/**
 * Drives one REAL `evaluate` call. Confirmations are keyed by level because §16 made the
 * evidence per-level; a map keyed by ticker would let one level borrow another's evidence.
 */
function evaluate(
  engine: PaperExecutionEngine,
  ctx: ScenarioContext,
  step: EvaluationStep
): void {
  const byLevel = new Map<string, readonly Confirmation[]>();
  if (step.confirmations && step.confirmations.length > 0) {
    byLevel.set(step.level.id, step.confirmations);
  }
  engine.evaluate({
    symbol: ctx.symbol,
    price: step.price,
    atr: step.atr ?? ATR,
    vwap: null,
    bars: ctx.bars,
    armedLevels: [step.level],
    extraConfirmationsByLevel: byLevel,
    atMs: step.atMs,
  });
}

/** Adds complete 2-minute candles (both 1m minutes) at `firstMinute`, oldest first. */
function addCandles(
  ctx: ScenarioContext,
  firstMinute: number,
  shapes: readonly { readonly high: number; readonly close: number }[],
  interestingMinutes?: readonly number[]
): void {
  ctx.bars.push(
    ...shapeCandle2mBars(firstMinute, shapes, LEVEL_PRICE, { interestingMinutes })
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// VOLCANO — confirmed LONG and each independent refusal
// ─────────────────────────────────────────────────────────────────────────────

/** Scenario 1 — the approved Volcano path: break above + one bullish confirmation. */
export const volcanoConfirmedScenario: Scenario = {
  id: 'volcano-confirmed-long',
  name: 'Volcano LONG confirmed (SIMULATION)',
  description:
    'A $100.30 print above an armed $100 level with one qualifying bullish confirmation opens a LONG. ' +
    'ATR $0.20 and 1R $10 size it at 50 shares with a single 1-ATR stop at $100.09 (the stop is ' +
    'rounded to the tick on the protective side).',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Cross above $100 with a bullish confirmation; Volcano opens the LONG.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
  ],
  expected: { eventKinds: ['ENTRY'], position: 'LONG' },
};

/** Scenario 2 — no confirmation means no Volcano, even though the level was crossed. */
export const volcanoNoConfirmationScenario: Scenario = {
  id: 'volcano-no-confirmation',
  name: 'Volcano refusal — no confirmation (SIMULATION)',
  description:
    'Price crosses above the armed level but no qualifying bullish confirmation is measured, so the ' +
    'entry is refused with NO_CONFIRMATION and no position opens.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Cross above $100 with NO confirmation; entry refused.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, { atMs: atEtMinute(600), price: 100.3, level: LEVELS.volcano100 }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['NO_CONFIRMATION'],
  },
};

/** Scenario 3 — no Volcano during the first minute of the regular session (09:30 ET). */
export const volcanoNotEligibleScenario: Scenario = {
  id: 'volcano-not-eligible-at-open',
  name: 'Volcano refusal — before 09:31 ET (SIMULATION)',
  description:
    'A confirmed cross at 09:30 ET is refused with VOLCANO_NOT_ELIGIBLE_UNTIL; Volcano may only fire ' +
    'from 09:31:00 ET.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    // Deliberately NO bars: a 09:30 evaluation may not see bars stamped at 09:30–09:53,
    // which is what any warm-up run would hand it. The 09:31 eligibility rule is a pure
    // time rule and needs no market data, so an empty bar list is the honest input here.
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Confirmed cross at the 09:30 open minute; entry refused as too early.',
      atMs: atEtMinute(REGULAR_OPEN_ET),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(REGULAR_OPEN_ET),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['VOLCANO_NOT_ELIGIBLE_UNTIL'],
  },
};

/** Scenario 4 — the independent $5 Volcano price floor. */
export const volcanoPriceFloorScenario: Scenario = {
  id: 'volcano-price-floor',
  name: 'Volcano refusal — below $5 (SIMULATION)',
  description:
    'A confirmed cross at $4.90 is refused with VOLCANO_PRICE_FLOOR. The price floor is a separate ' +
    'restriction from the 09:31 eligibility boundary.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.levels.push(LEVELS.volcanoLow);
  },
  steps: [
    {
      label: 'Confirmed cross at $4.90; entry refused by the $5 floor.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 4.9,
          level: LEVELS.volcanoLow,
          confirmations: [bullishAt(4.9)],
        }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['VOLCANO_PRICE_FLOOR'],
  },
};

/** Scenario 5 — 11:30 ET blocks a NEW initial position. */
export const volcanoNewTradeCutoffScenario: Scenario = {
  id: 'volcano-new-trade-cutoff',
  name: 'Volcano refusal — 11:30 ET cutoff (SIMULATION)',
  description:
    'A confirmed cross at exactly 11:30 ET is refused with NEW_TRADE_CUTOFF because it would open a ' +
    'brand-new position.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Confirmed cross at 11:30 ET; new entry refused.',
      atMs: atEtMinute(690),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(690),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['NEW_TRADE_CUTOFF'],
  },
};

/** Scenario 6 — 11:30 ET does NOT block management of an already-open position. */
export const volcanoManagementAfterCutoffScenario: Scenario = {
  id: 'volcano-management-after-cutoff',
  name: 'Management after the 11:30 ET cutoff (SIMULATION)',
  description:
    'A Volcano LONG opens at 10:00 ET, then a second confirmed Volcano level adds at 11:40 ET. The ' +
    '11:30 cutoff blocks new initial positions only, so the ADD is accepted.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100, LEVELS.volcano101);
  },
  steps: [
    {
      label: 'Open the initial Volcano LONG at 10:00 ET.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
    {
      label: 'Add at 11:40 ET on a new $101 level; management is still allowed.',
      atMs: atEtMinute(700),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(700),
          price: 101.2,
          level: LEVELS.volcano101,
          confirmations: [bullishAt(101.2)],
        }),
    },
  ],
  expected: { eventKinds: ['ENTRY', 'ADD'], position: 'LONG' },
};

// ─────────────────────────────────────────────────────────────────────────────
// HAMMER — window expiry and the two-failed-attempts block
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Scenario 7 — a breakout that never rejects inside the first three 2-minute candles.
 *
 * Candles 1–3 stay at/above the level (nothing to reject). Candle 4 closes below it, which is
 * one candle TOO LATE, so the window closes as EXPIRED rather than trading the late reject.
 */
export const hammerWindowExpiredScenario: Scenario = {
  id: 'hammer-window-expired',
  name: 'Hammer refusal — rejection window expired (SIMULATION)',
  description:
    'A $100 breakout holds above the level for three 2-minute candles and only closes back below on ' +
    'candle 4. The window has already expired, so the late rejection is refused.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.bars.push(
      ...hammerBars({
        firstMinute: 594,
        shapes: [
          { high: 100.5, close: 100.2 },
          { high: 100.45, close: 100.1 },
          { high: 100.4, close: 100.15 },
          { high: 100.3, close: 99.8 },
        ],
        levelPrice: LEVEL_PRICE,
      })
    );
    ctx.levels.push(LEVELS.hammer100);
  },
  steps: [
    {
      label: 'Candle 4 closes below $100; the 3-candle window is already closed.',
      atMs: atEtMinute(602),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(602),
          price: 99.8,
          level: LEVELS.hammer100,
          confirmations: [BEARISH_CONFIRMATION],
        }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['WINDOW_EXPIRED_NO_REJECTION'],
  },
};

/**
 * Scenario 8 — two failed Hammer attempts at one level block the third.
 *
 * Each attempt is a REAL rejection (new daily high + interesting volume inside three 2-minute
 * candles). Attempts 1 and 2 are stopped out, which is what increments the FAILED counter.
 * Attempt 3 qualifies identically and is refused with HAMMER_FAILED_ATTEMPTS_EXHAUSTED.
 *
 * The window state machine is driven one transition per call, in causal order:
 *   window OPEN (rejection traded) → candle 4 DONE → close at/below level re-arms →
 *   fresh breakout opens the next window.
 */
export const hammerFailedAttemptsScenario: Scenario = {
  id: 'hammer-failed-attempts-block',
  name: 'Hammer — two failed attempts block the third (SIMULATION)',
  description:
    'Two qualifying Hammer rejections are stopped out at the same level, consuming both failed ' +
    'attempts. A third qualifying rejection is then refused with HAMMER_FAILED_ATTEMPTS_EXHAUSTED.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.hammer100);
  },
  steps: [
    {
      label: 'Attempt 1: breakout + rejection on volume opens the Hammer short.',
      atMs: atEtMinute(598),
      run: (engine, ctx) => {
        addCandles(
          ctx,
          594,
          [
            { high: 100.5, close: 100.2 },
            { high: 100.45, close: 99.8 },
          ],
          interestingCandleMinutes(596)
        );
        evaluate(engine, ctx, {
          atMs: atEtMinute(598),
          price: 99.8,
          level: LEVELS.hammer100,
          confirmations: [BEARISH_CONFIRMATION],
        });
      },
    },
    {
      label: 'Attempt 1 stop-out: price trades through both protective stops (failed 1/2).',
      atMs: atEtMinute(599),
      run: (engine, ctx) => {
        engine.onPrice({ symbol: ctx.symbol, price: 100.52, atMs: atEtMinute(599) });
      },
    },
    {
      label: 'Candles 3–4 hold above $100; the window is closed (DONE), not yet re-armed.',
      atMs: atEtMinute(602),
      run: (engine, ctx) => {
        addCandles(ctx, 598, [
          { high: 100.3, close: 100.1 },
          { high: 100.3, close: 99.9 },
        ]);
        evaluate(engine, ctx, { atMs: atEtMinute(602), price: 99.8, level: LEVELS.hammer100 });
      },
    },
    {
      label: 'A candle closes back at/below $100, re-arming the level.',
      atMs: atEtMinute(604),
      run: (engine, ctx) => {
        addCandles(ctx, 602, [{ high: 99.95, close: 99.9 }]);
        evaluate(engine, ctx, { atMs: atEtMinute(604), price: 99.8, level: LEVELS.hammer100 });
      },
    },
    {
      label: 'Attempt 2: new daily high at $100.70 then rejection on volume.',
      atMs: atEtMinute(608),
      run: (engine, ctx) => {
        addCandles(
          ctx,
          604,
          [
            { high: 100.7, close: 100.2 },
            { high: 100.65, close: 99.8 },
          ],
          interestingCandleMinutes(606)
        );
        evaluate(engine, ctx, {
          atMs: atEtMinute(608),
          price: 99.8,
          level: LEVELS.hammer100,
          confirmations: [BEARISH_CONFIRMATION],
        });
      },
    },
    {
      label: 'Attempt 2 stop-out through both stops (failed 2/2 — level now blocked).',
      atMs: atEtMinute(609),
      run: (engine, ctx) => {
        engine.onPrice({ symbol: ctx.symbol, price: 100.72, atMs: atEtMinute(609) });
      },
    },
    {
      label: 'Second window closes; candles hold above $100.',
      atMs: atEtMinute(612),
      run: (engine, ctx) => {
        addCandles(ctx, 608, [
          { high: 100.6, close: 100.1 },
          { high: 100.5, close: 99.9 },
        ]);
        evaluate(engine, ctx, { atMs: atEtMinute(612), price: 99.8, level: LEVELS.hammer100 });
      },
    },
    {
      label: 'Re-arm candle closes back below $100.',
      atMs: atEtMinute(614),
      run: (engine, ctx) => {
        addCandles(ctx, 612, [{ high: 99.95, close: 99.9 }]);
        evaluate(engine, ctx, { atMs: atEtMinute(614), price: 99.8, level: LEVELS.hammer100 });
      },
    },
    {
      label: 'Attempt 3 qualifies at $100.90, but the level has two failures: entry refused.',
      atMs: atEtMinute(618),
      run: (engine, ctx) => {
        addCandles(
          ctx,
          614,
          [
            { high: 100.9, close: 100.3 },
            { high: 100.85, close: 99.8 },
          ],
          interestingCandleMinutes(616)
        );
        evaluate(engine, ctx, {
          atMs: atEtMinute(618),
          price: 99.8,
          level: LEVELS.hammer100,
          confirmations: [BEARISH_CONFIRMATION],
        });
      },
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'PARTIAL_STOP', 'FULL_STOP', 'NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['HAMMER_FAILED_ATTEMPTS_EXHAUSTED'],
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// FLOOR BREAK — confirmed SHORT, its refusals, and the 2-add sequence limit
// ─────────────────────────────────────────────────────────────────────────────

/** Scenario 9 — the approved Floor Break path: break below + one selling confirmation. */
export const floorBreakConfirmedScenario: Scenario = {
  id: 'floor-break-confirmed-short',
  name: 'Floor Break SHORT confirmed (SIMULATION)',
  description:
    'A $99.80 print below an armed $100 support level with one qualifying selling confirmation opens ' +
    'a SHORT at 09:45 ET, sized at 50 shares with a 1-ATR stop at $100.01.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, 15));
    ctx.levels.push(LEVELS.floor100);
  },
  steps: [
    {
      label: 'Break below $100 with a selling confirmation; Floor Break opens the SHORT.',
      atMs: atEtMinute(585),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(585),
          price: 99.8,
          level: LEVELS.floor100,
          confirmations: [BEARISH_CONFIRMATION],
        }),
    },
  ],
  expected: { eventKinds: ['ENTRY'], position: 'SHORT' },
};

/** Scenario 10 — Floor Break without a selling confirmation. */
export const floorBreakNoConfirmationScenario: Scenario = {
  id: 'floor-break-no-confirmation',
  name: 'Floor Break refusal — no confirmation (SIMULATION)',
  description:
    'Price breaks below the armed support level with no qualifying selling confirmation, so the ' +
    'entry is refused with NO_CONFIRMATION.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, 15));
    ctx.levels.push(LEVELS.floor100);
  },
  steps: [
    {
      label: 'Break below $100 with NO selling confirmation; entry refused.',
      atMs: atEtMinute(585),
      run: (engine, ctx) =>
        evaluate(engine, ctx, { atMs: atEtMinute(585), price: 99.8, level: LEVELS.floor100 }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['NO_CONFIRMATION'],
  },
};

/** Scenario 11 — the 10:00 ET Floor Break cutoff is unconditional. */
export const floorBreakCutoffScenario: Scenario = {
  id: 'floor-break-cutoff',
  name: 'Floor Break refusal — 10:00 ET cutoff (SIMULATION)',
  description:
    'A confirmed break at exactly 10:00 ET is refused with FLOOR_BREAK_CUTOFF; Floor Break is valid ' +
    'only before 10:00 ET.',
  setup: (ctx) => {
    ctx.engine.updateSettings({ logNoTradeRejections: true });
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, 24));
    ctx.levels.push(LEVELS.floor100);
  },
  steps: [
    {
      label: 'Confirmed break at 10:00 ET; entry refused by the Floor Break cutoff.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 99.8,
          level: LEVELS.floor100,
          confirmations: [BEARISH_CONFIRMATION],
        }),
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['FLOOR_BREAK_CUTOFF'],
  },
};

/** Scenario 12 — two adds are accepted, the third is refused by the sequence limit. */
export const floorBreakAddLimitScenario: Scenario = {
  id: 'floor-break-add-limit',
  name: 'Floor Break — two adds then ADD_LIMIT_EXCEEDED (SIMULATION)',
  description:
    'A Floor Break SHORT opens, then two confirmed breaks at lower support add 50 shares each. A third ' +
    'qualifying break is refused with ADD_LIMIT_EXCEEDED, leaving the position at 150 shares.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, 15));
    ctx.levels.push(LEVELS.floor100, LEVELS.floorAdd1, LEVELS.floorAdd2, LEVELS.floorAdd3);
  },
  steps: [
    {
      label: 'Entry: confirmed break below $100 at 09:45 ET.',
      atMs: atEtMinute(585),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(585),
          price: 99.8,
          level: LEVELS.floor100,
          confirmations: [BEARISH_CONFIRMATION],
        }),
    },
    {
      label: 'Add 1: confirmed break below $99.50 at 09:50 ET.',
      atMs: atEtMinute(590),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(590),
          price: 99.3,
          level: LEVELS.floorAdd1,
          confirmations: [bearishAt(99.3)],
        }),
    },
    {
      label: 'Add 2: confirmed break below $98.80 at 09:55 ET.',
      atMs: atEtMinute(595),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(595),
          price: 98.6,
          level: LEVELS.floorAdd2,
          confirmations: [bearishAt(98.6)],
        }),
    },
    {
      label: 'Add 3: confirmed break below $98.10 at 09:59 ET; refused by the 2-add limit.',
      atMs: atEtMinute(599),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(599),
          price: 97.9,
          level: LEVELS.floorAdd3,
          confirmations: [bearishAt(97.9)],
        }),
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'ADD', 'NO_TRADE'],
    position: 'SHORT',
    refusalReasonCodes: ['ADD_LIMIT_EXCEEDED'],
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// SHARED RISK / EXIT RULES
// ─────────────────────────────────────────────────────────────────────────────

/** Scenario 13 — the one-shot +4R and +10R milestones on a single Volcano LONG. */
export const profitTargetsScenario: Scenario = {
  id: 'shared-profit-targets-4r-10r',
  name: 'Profit targets +4R then +10R (SIMULATION)',
  description:
    'A 50-share Volcano LONG takes 50% (25 shares) at +4R and 50% of the remainder (13 shares) at ' +
    '+10R, leaving 12 shares open. R is the configured $10 base risk, not a per-lot sum.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Open the 50-share Volcano LONG at $100.30.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
    {
      label: '+4R: $40 open P&L at $101.10 closes 25 of 50 shares.',
      atMs: atEtMinute(601),
      run: (engine, ctx) => {
        engine.onPrice({ symbol: ctx.symbol, price: 101.1, atMs: atEtMinute(601) });
      },
    },
    {
      label: '+10R: $100 open P&L at $104.30 closes 13 of the remaining 25 shares.',
      atMs: atEtMinute(602),
      run: (engine, ctx) => {
        engine.onPrice({ symbol: ctx.symbol, price: 104.3, atMs: atEtMinute(602) });
      },
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'TAKE_PROFIT_4R', 'TAKE_PROFIT_10R'],
    position: 'LONG',
  },
};

/** Scenario 14 — the VWAP trail tightens a LONG stop but can never loosen it. */
export const vwapTrailMonotonicScenario: Scenario = {
  id: 'shared-vwap-trail-monotonic',
  name: 'VWAP trail never loosens (SIMULATION)',
  description:
    'A VWAP of $100.60 with ATR $0.20 tightens the LONG stop from $100.09 to $100.39. A later VWAP ' +
    'of $100.20 would imply a looser stop, so the stop stays at $100.39 instead of loosening.',
  setup: (ctx) => {
    ctx.bars.push(...baselineBars(REGULAR_OPEN_ET, WARMUP_BARS));
    ctx.levels.push(LEVELS.volcano100);
  },
  steps: [
    {
      label: 'Open the Volcano LONG at $100.30 with its $100.09 stop.',
      atMs: atEtMinute(600),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(600),
          price: 100.3,
          level: LEVELS.volcano100,
          confirmations: [BULLISH_CONFIRMATION],
        }),
    },
    {
      label: 'VWAP $100.60 tightens the stop to $100.39.',
      atMs: atEtMinute(601),
      run: (engine, ctx) => {
        engine.onPrice({
          symbol: ctx.symbol,
          price: 100.6,
          vwap: 100.6,
          atr: ATR,
          atMs: atEtMinute(601),
        });
      },
    },
    {
      label: 'VWAP $100.20 implies a looser stop; the stop stays at $100.39 (no loosening).',
      atMs: atEtMinute(602),
      run: (engine, ctx) => {
        engine.onPrice({
          symbol: ctx.symbol,
          price: 100.5,
          vwap: 100.2,
          atr: ATR,
          atMs: atEtMinute(602),
        });
      },
    },
  ],
  expected: { eventKinds: ['ENTRY', 'STOP_TRAILED'], position: 'LONG' },
};

/** Scenario 15 — the VWAP merge collapses a Hammer's two stop groups into one. */
export const vwapMergeScenario: Scenario = {
  id: 'shared-vwap-stop-merge',
  name: 'VWAP stop merge (SIMULATION)',
  description:
    'A Hammer SHORT carries two 25-share stops at $100.01 and $100.52. A VWAP of $99.50 with ATR ' +
    '$0.20 trails both to $99.71 and merges them into one 50-share stop at $99.71.',
  setup: (ctx) => {
    ctx.bars.push(
      ...hammerBars({
        firstMinute: 658,
        shapes: [
          { high: 100.5, close: 100.2 },
          { high: 100.45, close: 99.8 },
        ],
        levelPrice: LEVEL_PRICE,
        interestingMinutes: interestingCandleMinutes(660),
      })
    );
    ctx.levels.push(LEVELS.hammer100);
  },
  steps: [
    {
      label: 'Open the Hammer SHORT at $99.80 with 50/50 ATR and HOD stops.',
      atMs: atEtMinute(662),
      run: (engine, ctx) =>
        evaluate(engine, ctx, {
          atMs: atEtMinute(662),
          price: 99.8,
          level: LEVELS.hammer100,
          confirmations: [BEARISH_CONFIRMATION],
        }),
    },
    {
      label: 'VWAP $99.50 with ATR $0.20 trails both legs to $99.71 and merges them.',
      atMs: atEtMinute(663),
      run: (engine, ctx) => {
        engine.onPrice({
          symbol: ctx.symbol,
          price: 99.6,
          vwap: 99.5,
          atr: ATR,
          atMs: atEtMinute(663),
        });
      },
    },
    {
      label: 'Price trades through the merged $99.71 stop; the whole 50-share position exits.',
      atMs: atEtMinute(664),
      run: (engine, ctx) => {
        engine.onPrice({ symbol: ctx.symbol, price: 99.72, atMs: atEtMinute(664) });
      },
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'STOP_TRAILED', 'STOP_MERGED', 'FULL_STOP'],
    position: 'FLAT',
  },
};

/** Every scenario added by this module, in catalog order. */
export const SETUP_SCENARIOS: readonly Scenario[] = [
  volcanoConfirmedScenario,
  volcanoNoConfirmationScenario,
  volcanoNotEligibleScenario,
  volcanoPriceFloorScenario,
  volcanoNewTradeCutoffScenario,
  volcanoManagementAfterCutoffScenario,
  hammerWindowExpiredScenario,
  hammerFailedAttemptsScenario,
  floorBreakConfirmedScenario,
  floorBreakNoConfirmationScenario,
  floorBreakCutoffScenario,
  floorBreakAddLimitScenario,
  profitTargetsScenario,
  vwapTrailMonotonicScenario,
  vwapMergeScenario,
];
