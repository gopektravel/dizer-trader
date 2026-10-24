/**
 * Paper Party — Settings-edit rules (pure, no React, no DOM, no clock).
 *
 * PHASE 4 of the 0.1.15 improvement session: the Paper Trading settings must be editable
 * from the Settings panel, and a change that alters existing paper state must be CONFIRMED
 * before it is applied. The confirmation rule and the input parsing live here — as pure
 * functions — so the decision is unit-testable without mounting the panel or faking a
 * `window.confirm`.
 *
 * WHAT A STARTING-BALANCE CHANGE ACTUALLY DOES (this is the fact the confirm prompt states):
 *
 *   - It changes `equity = startingBalance + realizedPnl + unrealized`.
 *   - It therefore changes the 1%-of-equity AUTOMATIC risk budget for FUTURE entries.
 *   - It does NOT touch any open position, any stop leg, any event, or any realized P&L.
 *
 * So the change is only "risky" once the account has activity worth protecting. With none,
 * there is nothing to confirm and the edit applies immediately.
 */

/** The smallest configurable automatic-risk percentage. One basis point. */
export const MIN_RISK_PERCENT = 0.01;

/** The largest configurable automatic-risk percentage. A guard against a typo like "1000". */
export const MAX_RISK_PERCENT = 100;

/**
 * Clamps a risk percentage into the supported range.
 *
 * A non-finite input falls back to the historical default (1%), never to 0: a risk budget of
 * zero would silently refuse every entry, which is a worse failure than a mildly wrong one.
 */
export function clampRiskPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(MAX_RISK_PERCENT, Math.max(MIN_RISK_PERCENT, value));
}

/**
 * Parses a starting-balance field. Returns `null` when the text is not a positive finite
 * amount, so the caller can refuse the edit rather than writing a nonsense balance.
 *
 * Accepts the shapes a person actually types: `1000`, `1,000.50`, `$1000`, ` 250 `.
 */
export function parseMoneyInput(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (cleaned === '') return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Parses a risk-percentage field. `null` when the text is not a positive finite percentage
 * within `(0, 100]`.
 */
export function parsePercentInput(raw: string): number | null {
  const cleaned = raw.replace(/[%\s]/g, '');
  if (cleaned === '') return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_RISK_PERCENT) return null;
  return Math.round(value * 100) / 100;
}

/**
 * True when changing the starting balance must be confirmed first.
 *
 * "Existing paper state" means any of: an open position, a non-zero realized P&L, or at
 * least one recorded fill. Before any of those exist there is nothing to protect, so the
 * edit is applied without a prompt.
 */
export function needsStartingBalanceConfirmation(
  realizedPnlUSD: number,
  openPositionCount: number,
  tradeCount: number
): boolean {
  if (openPositionCount > 0) return true;
  if (tradeCount > 0) return true;
  return Number.isFinite(realizedPnlUSD) && realizedPnlUSD !== 0;
}
