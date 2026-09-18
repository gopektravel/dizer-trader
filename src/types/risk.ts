/**
 * Paper Party — Risk Engine Types
 * Rules and parameters governing account protection, position sizing, and live safeguard locks.
 */

export interface RiskParameters {
  /** Configured 1R dollar risk per trade (e.g., $100) */
  defaultOneRAmount: number;
  /** Maximum allowable loss for the trading day before lock */
  maxDayLoss: number;
  /** Maximum single position dollar allocation */
  maxPositionValue: number;
  /** Maximum share quantity allowed per single order */
  maxSharesPerOrder: number;
  /** Allow live money trading - MUST be false in Paper mode */
  allowLiveTrading: boolean;
}

export interface SizingCalculationRequest {
  entryPrice: number;
  stopPrice: number;
  oneRAmount?: number;
  maxRiskPercentOfEquity?: number;
  accountEquity?: number;
}

export interface SizingCalculationResult {
  recommendedShares: number;
  riskPerShare: number;
  totalRiskAmount: number;
  totalPositionValue: number;
  rMultipleRisk: number;
  isValid: boolean;
  validationMessage?: string;
}

export interface PreTradeRiskCheck {
  passed: boolean;
  blockReason?: string;
  warningMessage?: string;
  currentDayLoss: number;
  maxDayLoss: number;
  requestedOrderValue: number;
}
