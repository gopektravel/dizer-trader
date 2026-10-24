/**
 * Paper Party — STRATEGY DESIRED SIZE vs BROKER EXECUTABLE SIZE.
 *
 * ── THE TWO CONCEPTS, AND WHY THEY ARE IN SEPARATE FILES ────────────────────────
 *
 *   STRATEGY DESIRED SIZE   what the strategy asks for. §3: `floor(baseRiskUSD / ATR)`.
 *                           This is a function of risk and volatility alone.
 *
 *   BROKER EXECUTABLE SIZE  what the execution environment would actually let the order be.
 *                           Alpaca and TradeZero enforce DIFFERENT buying-power and margin
 *                           models, and which one applies depends on the execution
 *                           configuration. That configuration is not chosen yet.
 *
 * Collapsing the two is how a paper account silently becomes a leverage simulator. §14 says
 * explicitly: do NOT treat the $1,000 starting cash as unlimited buying power, and do NOT
 * invent the multiplier.
 *
 * ── WHAT THIS MODULE THEREFORE DOES, AND DOES NOT, DO ───────────────────────────
 *
 * It does NOT invent a multiplier. There is no 2x, no 4x, no 6x, no "cash plus margin" model,
 * and no default. `BuyingPowerPolicy.status` is a single value —
 * `UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT` — because the real answer belongs to the
 * execution configuration and to the broker, and neither has been decided.
 *
 * It DOES keep the boundary real and observable:
 *
 *   - `resolveExecutableSize` returns the DESIRED size unchanged, flagged `constrained: false`
 *     with a reason code saying why nothing was applied;
 *   - it REPORTS the notional the position would consume and whether that exceeds the
 *     account's starting cash, so "unlimited buying power" is at least never invisible;
 *   - the flag it returns is an OBSERVATION, never a refusal. Nothing here blocks a trade.
 *
 * ── HOW TO CLOSE IT ────────────────────────────────────────────────────────────
 *
 * 1. Choose the execution configuration and the broker it implies.
 * 2. Replace `BuyingPowerPolicy` with the real model and give it a number that came from that
 *    broker's documentation, not from this file.
 * 3. Have `resolveExecutableSize` return `executableShares < desiredShares` and
 *    `constrained: true` in exactly the cases that broker would refuse or trim.
 * 4. Keep the two outputs separate in the event journal, so a paper result can be re-read
 *    under the real constraint later without re-running it.
 */

import type { SizingResult } from './sizing';

/**
 * The buying-power model is an EXTERNAL EXECUTION CONSTRAINT that has not been decided.
 *
 * Named as a distinct literal rather than `null` so it is greppable: a reader can search the
 * whole repository for this token and find every place that is waiting on the answer.
 */
export const BUYING_POWER_MODEL_STATUS = 'UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT' as const;

export type BuyingPowerModelStatus = typeof BUYING_POWER_MODEL_STATUS;

/**
 * The buying-power / margin policy the paper account operates under.
 *
 * `multiplier` is `null` and is TYPED as `null`. That is deliberate: a non-null number here
 * would be an invented multiplier, and the type itself refuses to accept one. When the real
 * broker model is specified, this field becomes `number` in the same commit that supplies the
 * broker's actual figure — so the number cannot arrive without its source.
 */
export interface BuyingPowerPolicy {
  readonly status: BuyingPowerModelStatus;
  /** Always `null` today. See the module header. */
  readonly multiplier: null;
  /** Human-readable note, surfaced wherever the policy is shown. */
  readonly note: string;
}

/**
 * The default policy, and the ONLY policy that exists.
 *
 * `null` settings values (a null `multiplier`, no cash figure) mean "no constraint is applied",
 * which is honest: nothing is being pretended.
 */
export const DEFAULT_BUYING_POWER_POLICY: BuyingPowerPolicy = Object.freeze({
  status: BUYING_POWER_MODEL_STATUS,
  multiplier: null,
  note:
    'Buying power / margin model is UNRESOLVED_EXTERNAL_EXECUTION_CONSTRAINT. ' +
    'No multiplier is assumed (2x / 4x / 6x are all NOT applied). ' +
    'The strategy desired size is what the engine records; the executable size will be ' +
    'determined by the real execution environment once it is chosen.',
});

/** Why the executable size came out the way it did. */
export type ExecutableSizeReasonCode =
  /** The unresolved model applied nothing. The desired size stands. */
  | 'BUYING_POWER_MODEL_UNRESOLVED'
  /** The desired size was not a usable quantity to begin with. */
  | 'DESIRED_SIZE_UNUSABLE';

/** One sizing decision, with both concepts kept visible and separate. */
export interface ExecutableSize {
  /** §3: `floor(baseRiskUSD / ATR)`. What the STRATEGY wants. */
  readonly desiredShares: number;
  /**
   * What the EXECUTION ENVIRONMENT would allow. Identical to `desiredShares` today, because
   * no constraint has been specified — and deliberately NOT because cash is unlimited.
   */
  readonly executableShares: number;
  /** True only when a real, specified constraint reduced the order. Always false today. */
  readonly constrained: boolean;
  readonly reasonCode: ExecutableSizeReasonCode;
  readonly reason: string;
  /** Price the notional is measured at. */
  readonly referencePrice: number;
  /** `desiredShares * referencePrice`. What the position would consume. */
  readonly notionalUSD: number;
  /** The account's configured starting cash. */
  readonly startingCashUSD: number;
  /**
   * OBSERVATION ONLY: the notional exceeds the starting cash.
   *
   * This is reported rather than enforced. Enforcing it would be inventing a 1x margin model,
   * which is a broker decision, not a strategy decision. Surfacing it means an unbounded
   * position is at least visible in the journal instead of hidden behind a $1,000 label.
   */
  readonly exceedsStartingCash: boolean;
  /** The policy in force, echoed so the journal records which constraint was considered. */
  readonly policyStatus: BuyingPowerModelStatus;
}

/** Inputs to the strategy-vs-executable boundary. */
export interface ExecutableSizeInput {
  /** The §3 sizing result. Its `shares` is the strategy desired size. */
  readonly sizing: Pick<SizingResult, 'shares' | 'ok'>;
  /** Price the notional is measured at — the fill price, or the trigger price. */
  readonly referencePrice: number;
  /** The account's starting cash. Reported, not used as a constraint. */
  readonly startingCashUSD: number;
  readonly policy?: BuyingPowerPolicy;
}

/**
 * THE BOUNDARY. Separates what the strategy wants from what the environment would allow.
 *
 * Today it is a pure pass-through, and the honesty of that pass-through is the whole design:
 * it is labelled `constrained: false` with `BUYING_POWER_MODEL_UNRESOLVED`, so a reader can
 * never mistake "no constraint applied" for "cash is unlimited".
 *
 * It NEVER refuses. Sizing refusals belong to §3 (`sizeEntry`), which knows about risk and
 * ATR. This function knows about neither, and inventing a second refusal path would give two
 * places where a trade can vanish for reasons nobody wrote down.
 */
export function resolveExecutableSize(input: ExecutableSizeInput): ExecutableSize {
  const policy = input.policy ?? DEFAULT_BUYING_POWER_POLICY;
  const desired = input.sizing.ok && Number.isFinite(input.sizing.shares) ? input.sizing.shares : 0;
  const referencePrice = Number.isFinite(input.referencePrice) ? input.referencePrice : 0;
  const notional = desired * referencePrice;

  if (desired <= 0) {
    return {
      desiredShares: 0,
      executableShares: 0,
      constrained: false,
      reasonCode: 'DESIRED_SIZE_UNUSABLE',
      reason:
        'The strategy desired size is not usable, so no executable size was determined. ' +
        'Buying power was not the reason.',
      referencePrice,
      notionalUSD: 0,
      startingCashUSD: input.startingCashUSD,
      exceedsStartingCash: false,
      policyStatus: policy.status,
    };
  }

  return {
    desiredShares: desired,
    // No specified constraint exists, so nothing is applied. Said out loud rather than implied.
    executableShares: desired,
    constrained: false,
    reasonCode: 'BUYING_POWER_MODEL_UNRESOLVED',
    reason:
      `${desired} shares desired by the strategy; ${desired} executable because ` +
      `${policy.status} — no buying-power or margin multiplier is applied. ` +
      (notional > input.startingCashUSD
        ? `OBSERVED: $${notional.toFixed(2)} notional exceeds the $${input.startingCashUSD.toFixed(2)} starting cash. Reported, not enforced — the constraint is undecided.`
        : `Notional $${notional.toFixed(2)} is within the $${input.startingCashUSD.toFixed(2)} starting cash.`),
    referencePrice,
    notionalUSD: notional,
    startingCashUSD: input.startingCashUSD,
    exceedsStartingCash: notional > input.startingCashUSD,
    policyStatus: policy.status,
  };
}

/** Compact view for embedding in an event, so the journal keeps both numbers. */
export interface ExecutableSizeView {
  readonly desiredShares: number;
  readonly executableShares: number;
  readonly constrained: boolean;
  readonly reasonCode: ExecutableSizeReasonCode;
  readonly notionalUSD: number;
  readonly exceedsStartingCash: boolean;
  readonly policyStatus: BuyingPowerModelStatus;
}

/** The subset of `ExecutableSize` that belongs on an event. */
export function executableSizeView(result: ExecutableSize): ExecutableSizeView {
  return {
    desiredShares: result.desiredShares,
    executableShares: result.executableShares,
    constrained: result.constrained,
    reasonCode: result.reasonCode,
    notionalUSD: result.notionalUSD,
    exceedsStartingCash: result.exceedsStartingCash,
    policyStatus: result.policyStatus,
  };
}