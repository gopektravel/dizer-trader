/**
 * Pure display arithmetic for the Paper panel's per-lot rows.
 *
 * Kept out of the component so it can be unit-tested without a DOM/React harness: the previous
 * inline expression was `(lot.fillPrice - lot.fillPrice + 0) / lot.riskUSD`, which is always
 * 0.00R and made a moving lot look flat.
 *
 * R DENOMINATOR: the trade's R is the DYNAMIC 1R (`snapshot.currentRUSD`, i.e.
 * `max(10, accountBalance × 0.01)`), the same denominator the engine uses for open R and the
 * 4R/10R targets. `lot.riskUSD` is the 1R snapshot captured at that lot's ENTRY and is shown
 * separately, because R keeps moving while a position is open.
 */

export interface LotDisplayInput {
  readonly direction: 'LONG' | 'SHORT';
  readonly fillPrice: number;
  readonly openQuantity: number;
}

/** Unrealised P&L of one open lot at `currentPrice`, in dollars. */
export function lotOpenPnL(lot: LotDisplayInput, currentPrice: number): number {
  if (!Number.isFinite(currentPrice)) return 0;
  const move = lot.direction === 'LONG' ? currentPrice - lot.fillPrice : lot.fillPrice - currentPrice;
  return move * lot.openQuantity;
}

/** One lot's unrealised P&L in R, using the trade's R denominator. */
export function lotOpenR(lot: LotDisplayInput, currentPrice: number, riskUSD: number): number {
  if (!Number.isFinite(riskUSD) || riskUSD <= 0) return 0;
  return lotOpenPnL(lot, currentPrice) / riskUSD;
}
