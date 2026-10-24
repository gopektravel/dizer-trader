/**
 * Paper Party — R definition, position sizing, tick size and share allocation.
 *
 * FOUR THINGS THAT ARE EASY TO GET WRONG AND ARE THEREFORE PINNED HERE.
 *
 * 1. R IS DYNAMIC AND DERIVED FROM THE REALIZED BALANCE. IT IS NOT MULTIPLIED BY ENTRY COUNT.
 *    Three separate 1R entries do NOT make 1R = 3× that. The brief is explicit that 4R stays
 *    4 × 1R and 10R stays 10 × 1R regardless of how many adds are open, so R is one scalar —
 *    `currentRUSD = max(10, accountBalance * 0.01)`, where `accountBalance = startingBalanceUSD
 *    + realizedPnLUSD` (UNREALIZED EXCLUDED) — used by targets, open R and realised R. It is NOT
 *    the per-entry sizing budget: the engine sizes each entry from `currentRUSD` and
 *    `lot.riskUSD` / the ENTRY event's `riskUSD` record THAT snapshot. Historical events keep the
 *    R they were journalled with; nothing is rewritten in place.
 *
 * 2. SHARES = floor(currentRUSD / effectiveSizingATR), WHERE
 *    `effectiveSizingATR = min(observedATR, 0.50)`.
 *    The $0.50 is a SIZING CAP ONLY: it is never a stop distance and never an ATR eligibility
 *    ceiling. Observed ATR is recorded on the lot UNCHANGED (a lot sized at $0.50 with observed
 *    ATR $0.80 still records $0.80 for the modeled-risk ledger and for its stop distance).
 *    `Math.floor` and not `Math.round`: rounding up would risk MORE than the budget, and a
 *    risk engine that quietly risks more than it was told to is worse than one that risks
 *    slightly less. A budget too small for one share refuses the entry (zero shares).
 *
 *    IMPORTANT CONSEQUENCE, measured rather than assumed: sizing is against 1 ATR, but a
 *    Hammer's actual stop structure can be WIDER than 1 ATR (the HOD leg), so the initial
 *    dollar loss at the configured stops can EXCEED the budget. The engine deliberately does
 *    not re-size to the stop structure; that would be a different strategy.
 *
 * 3. ATR IS CAPTURED AT THE MOMENT OF THE ENTRY AND STORED ON THE LOT. Nothing re-reads
 *    it later. A position opened at ATR 0.25 stays 40 shares when ATR becomes 2.00.
 *
 * 4. EVERY SHARE IS ALWAYS ACCOUNTED FOR. Stop allocations use largest-remainder, so the
 *    parts sum to EXACTLY the open quantity — never one share lost to rounding, never one
 *    duplicated. This is what makes test AE (`sum(active legs) <= open qty`) provable
 *    rather than approximately true.
 *
 * Pure module. No React, no Tauri, no clock, no market data.
 */

import type { Direction } from './types';

/**
 * §2: the ATR used for SHARE SIZING ONLY, capped at $0.50.
 *
 * A SIZING CAP, NOT AN ELIGIBILITY CEILING AND NOT A STOP DISTANCE. An observed ATR of $0.80
 * still sizes at $0.50 and still places its 1-ATR stop $0.80 from the fill. Non-finite or
 * non-positive ATR is returned UNCHANGED (as `0`/NaN) so `sizeEntry` refuses rather than
 * substituting a fabricated volatility.
 */
export const SIZING_ATR_CAP = 0.5;

/** §2: `min(observedATR, 0.50)`, for SIZING only. Never used for stop distances. */
export function effectiveSizingAtr(observedAtr: number): number {
  if (!Number.isFinite(observedAtr) || observedAtr <= 0) return observedAtr;
  return Math.min(observedAtr, SIZING_ATR_CAP);
}

/**
 * §1: the canonical account balance, EXCLUDING unrealized P&L.
 *
 * `startingBalanceUSD + realizedPnLUSD`. Deliberately NOT mark-to-market equity: a 1R that
 * grew because an open position is up would size the NEXT entry off money that has not been
 * booked.
 */
export function accountBalance(startingBalanceUSD: number, realizedPnlUSD: number): number {
  const start = Number.isFinite(startingBalanceUSD) ? startingBalanceUSD : 0;
  const realized = Number.isFinite(realizedPnlUSD) ? realizedPnlUSD : 0;
  return start + realized;
}

/**
 * §1: the dynamic 1R. `max(10, accountBalance * riskPercent)`.
 *
 * `riskPercent` is expressed as a decimal (1 = 1%, 0.01 = 0.01%). The $10 floor means a small
 * or drawn-down account never trades a sub-$10 R, which matches the brief's table
 * ($500 → $10, $1,000 → $10, $5,000 → $50, $10,000 → $100 at 1%). The floor is applied
 * AFTER the percentage, on the dollar amount, exactly as specified.
 */
export function currentRUsd(startingBalanceUSD: number, realizedPnlUSD: number, riskPercent = 1): number {
  const balance = accountBalance(startingBalanceUSD, realizedPnlUSD);
  const percent = Number.isFinite(riskPercent) && riskPercent > 0 ? riskPercent : 1;
  return Math.max(10, balance * (percent / 100));
}

/**
 * Minimum price increment for a US-listed equity.
 *
 * §9 requires "the correct tick size for the instrument". No tick-size helper existed in the
 * codebase (audited: no `tickSize` symbol anywhere), so this is introduced here with the
 * SEC Rule 610 minimum-quote rule as its stated basis: securities priced at or above $1
 * quote in $0.01 increments; below $1 they quote in $0.0001 increments.
 *
 * Exported and documented rather than inlined, because a wrong tick size silently moves
 * every HOD stop by 100x on a sub-dollar ticker.
 */
export function tickSizeFor(price: number): number {
  if (!Number.isFinite(price)) return 0.01;
  return price >= 1 ? 0.01 : 0.0001;
}

/** Rounds `price` to the nearest valid tick for that price's magnitude. */
export function roundToTick(price: number): number {
  const tick = tickSizeFor(price);
  // Rounding through a scaled integer avoids binary-float drift (0.1 + 0.2 style errors).
  const scaled = Math.round(price / tick);
  return Number((scaled * tick).toFixed(tick === 0.01 ? 2 : 4));
}

/**
 * Rounds UP to a tick. Stops must sit at or beyond the invalidation price, never inside
 * it, so a stop is always rounded away from the position rather than toward it.
 *
 * `direction` decides which way is "away": a long stop is BELOW entry so it rounds down, a
 * short stop is ABOVE entry so it rounds up.
 */
export function roundStopToTick(price: number, direction: Direction): number {
  const tick = tickSizeFor(price);
  const scaled = Math.round(price / tick);
  // Guard against a rounding error that lands the stop one tick INSIDE the invalidation.
  const away = direction === 'LONG' ? scaled - 1 : scaled + 1;
  const rounded = Number((away * tick).toFixed(tick === 0.01 ? 2 : 4));
  return direction === 'LONG' ? Math.min(rounded, price) : Math.max(rounded, price);
}

/** Offsets a price by whole ticks. Used for the Hammer HOD stop (`HOD + 2 ticks`). */
export function addTicks(price: number, ticks: number, direction: Direction): number {
  const tick = tickSizeFor(price);
  const scaled = Math.round(price / tick) + (direction === 'LONG' ? -ticks : ticks);
  return Number((scaled * tick).toFixed(tick === 0.01 ? 2 : 4));
}

/**
 * The result of sizing one entry.
 *
 * `atr` is the OBSERVED ATR echoed back so the caller records exactly what the market showed.
 * `sizingAtr` is the CAPPED value (`min(atr, 0.50)`) actually divided by — present separately so
 * a reader can see the cap was applied without losing the observed volatility. `riskPerShare` is
 * the OBSERVED ATR (1-ATR stop distance), and `totalRiskUSD` is the modelled risk against it.
 *
 * `configuredRiskUSD` is the historical field name for the SIZING BUDGET passed in — now the
 * dynamic `currentRUSD`, not a fixed `settings.riskUSD`.
 */
export interface SizingResult {
  readonly shares: number;
  readonly riskPerShare: number;
  readonly configuredRiskUSD: number;
  /** shares * observed ATR. Can be < the budget because of the floor. */
  readonly totalRiskUSD: number;
  /** The OBSERVED ATR at entry. Never capped here — this is what the lot records. */
  readonly atr: number;
  /** The ATR actually used to size: `min(observedAtr, 0.50)`. Equals `atr` when under the cap. */
  readonly sizingAtr: number;
  /** False when size is 0 or inputs were unusable. */
  readonly ok: boolean;
  readonly reasonCode?: string;
  readonly reason: string;
}

/**
 * Sizes ONE entry at 1 effective-sizing-ATR of the current 1R. Every full-size entry and every
 * add uses this. The passed budget is the DYNAMIC `currentRUSD` (§1), not a fixed setting: R is a
 * live scalar, but it is never multiplied by the number of entries nor redefined by an add.
 *
 * §2: the ATR is capped at $0.50 FOR SIZING ONLY. The cap is applied HERE so no caller can
 * accidentally size from an uncapped ATR; the observed (uncapped) ATR is what the caller records
 * on the lot and what every stop distance uses. The `SizingResult.atr` echoes the OBSERVED ATR
 * the caller passed, while `sizingAtr` echoes the capped value actually divided by.
 *
 * Refuses rather than guessing: a non-positive or non-finite ATR means sizing is unknown,
 * and an unknown size is not a reason to trade a guessed number of shares.
 */
export function sizeEntry(configuredRiskUSD: number, atr: number): SizingResult {
  if (!Number.isFinite(configuredRiskUSD) || configuredRiskUSD <= 0) {
    return {
      shares: 0,
      riskPerShare: 0,
      configuredRiskUSD: 0,
      totalRiskUSD: 0,
      atr,
      sizingAtr: atr,
      ok: false,
      reasonCode: 'RISK_NOT_CONFIGURED',
      reason: 'Configured dollar risk must be a positive finite number.',
    };
  }
  if (!Number.isFinite(atr) || atr <= 0) {
    return {
      shares: 0,
      riskPerShare: 0,
      configuredRiskUSD,
      totalRiskUSD: 0,
      atr,
      sizingAtr: atr,
      ok: false,
      reasonCode: 'ATR_UNAVAILABLE',
      reason: 'ATR(14) is unavailable, so position size is unknown. Refusing to guess.',
    };
  }
  // §2: the $0.50 sizing cap. `riskPerShare` records the CAPPED value actually used to size;
  // `atr` (the observed value) is preserved for the lot, the modeled-risk ledger and the stops.
  const sizingAtr = effectiveSizingAtr(atr);
  const shares = Math.floor(configuredRiskUSD / sizingAtr);
  const totalRiskUSD = shares * atr;
  if (shares <= 0) {
    return {
      shares: 0,
      riskPerShare: atr,
      configuredRiskUSD,
      totalRiskUSD: 0,
      atr,
      sizingAtr,
      ok: false,
      reasonCode: 'SIZE_ROUNDS_TO_ZERO',
      reason: `Configured risk $${configuredRiskUSD.toFixed(2)} is smaller than one share at sizing ATR $${sizingAtr.toFixed(4)} (observed $${atr.toFixed(4)}).`,
    };
  }
  return {
    shares,
    riskPerShare: atr,
    configuredRiskUSD,
    totalRiskUSD,
    atr,
    sizingAtr,
    ok: true,
    reason: `floor($${configuredRiskUSD.toFixed(2)} / $${sizingAtr.toFixed(4)}) = ${shares} shares risking $${totalRiskUSD.toFixed(2)} modelled (observed ATR $${atr.toFixed(4)}${sizingAtr !== atr ? `, capped to $${sizingAtr.toFixed(2)} for sizing` : ''}).`,
  };
}

/**
 * The R MULTIPLE of a ticker open P&L. 1.0 means the position is up exactly one
 * configured base risk.
 *
 * This is a DIVISION BY A CONSTANT, never a multiplication by entry count. That is the whole
 * of §2 and test J: with risk $10, a combined position of three $10-risk entries that is up
 * $40 is 4.0R, and one that is up $100 is 10.0R, no matter how many lots are open.
 */
export function rMultiple(openPnLUSD: number, configuredRiskUSD: number): number {
  if (!Number.isFinite(configuredRiskUSD) || configuredRiskUSD <= 0) return 0;
  if (!Number.isFinite(openPnLUSD)) return 0;
  return openPnLUSD / configuredRiskUSD;
}

/** Converts an R multiple back to dollars using the CONSTANT base risk. */
export function dollarsForR(r: number, configuredRiskUSD: number): number {
  return r * configuredRiskUSD;
}

/**
 * Splits `total` shares across `weights`, guaranteeing the parts sum to EXACTLY `total`.
 *
 * LARGEST-REMAINDER (Hamilton) apportionment. Plain `Math.floor(weight * total)` loses
 * shares — three 37.5% halves of 100 shares floor to 37+37+26 = 100 only by luck, and
 * floor 50% of 101 gives 50+50 = 100, one share short of the position it is protecting.
 * That unaccounted share is precisely the failure §17 and test T forbid.
 *
 * Remainders are distributed largest-first, ties broken by LOWER INDEX, so the same inputs
 * always produce the same split on every machine. Determinism is not cosmetic here: the
 * journal records the resulting prices, so a non-deterministic split would make two
 * identical runs produce two different histories.
 *
 * Non-finite or negative weights are treated as zero; a non-positive total returns all
 * zeros rather than negatives.
 */
export function allocateShares(total: number, weights: readonly number[]): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (!Number.isFinite(total) || total <= 0) return new Array<number>(count).fill(0);

  const safe = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = safe.reduce((a, b) => a + b, 0);
  if (weightSum <= 0) return new Array<number>(count).fill(0);

  const exact = safe.map((w) => (w / weightSum) * total);
  const out = exact.map((v) => Math.floor(v));

  let remainder = total - out.reduce((a, b) => a + b, 0);
  // Largest fractional part first; index breaks ties so the result is stable.
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  for (let k = 0; k < order.length && remainder > 0; k += 1) {
    out[order[k].i] += 1;
    remainder -= 1;
  }
  return out;
}

/** The Hammer initial-stop split (§9): half at entry+1ATR, half at HOD+2 ticks. */
export const HAMMER_STOP_WEIGHTS: readonly number[] = [0.5, 0.5];

/**
 * The VWAP protection split (§17): 37.5% at VWAP+1ATR, 37.5% at VWAP+2ATR, and 25% that
 * KEEPS ITS ORIGINAL STOP.
 *
 * The trailing 0.25 is the load-bearing part. A secondary entry changes protection for part
 * of the position, not all of it — moving the original stop onto VWAP would silently widen
 * risk on the shares that were already protected, which is the opposite of the intent.
 */
export const VWAP_STOP_WEIGHTS: readonly number[] = [0.375, 0.375, 0.25];

/**
 * The GENERIC SECONDARY-ENTRY SPLIT, as data rather than control flow (§19).
 *
 * 75% of a secondary position moves onto the NEW protection concept; 25% KEEPS its original
 * stop. The same idea §17 applies to VWAP, kept as a separate named pair because the two rules
 * are specified separately and could legitimately diverge.
 *
 * NOT used by the generic ADD stop (`buildAddStop`): §12 gives every add its OWN 1-ATR stop on
 * its own lot and touches no existing leg. This split governs only the SECONDARY-ENTRY pattern,
 * where part of an EXISTING position is deliberately re-protected.
 *
 * DERIVED FROM `VWAP_STOP_WEIGHTS` RATHER THAN DECLARED ALONGSIDE IT, because §17's split IS
 * this split, and two independently written `0.75` literals are exactly how one share of a
 * structure ends up with two owners that disagree. Deriving them keeps the named constants
 * readable at the call sites that care about the concept while leaving a single source of
 * truth for the numbers.
 */
export const SECONDARY_NEW_SHARE = 1 - VWAP_STOP_WEIGHTS[2];
export const SECONDARY_ORIGINAL_SHARE = VWAP_STOP_WEIGHTS[2];

/** Combined open P&L of a set of lots at a price, in dollars. */
export function openPnL(
  lots: readonly { direction: Direction; quantity: number; fillPrice: number; openQuantity?: number }[],
  price: number
): number {
  let total = 0;
  for (const lot of lots) {
    const qty = lot.openQuantity ?? lot.quantity;
    if (qty <= 0) continue;
    const perShare = lot.direction === 'LONG' ? price - lot.fillPrice : lot.fillPrice - price;
    total += perShare * qty;
  }
  return total;
}

/** Quantity-weighted average entry across the open lots of one direction. */
export function averageEntry(
  lots: readonly { quantity: number; fillPrice: number }[]
): number {
  let qty = 0;
  let notional = 0;
  for (const lot of lots) {
    if (lot.quantity <= 0) continue;
    qty += lot.quantity;
    notional += lot.quantity * lot.fillPrice;
  }
  if (qty === 0) return 0;
  return notional / qty;
}