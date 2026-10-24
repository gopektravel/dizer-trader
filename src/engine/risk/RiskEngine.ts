/**
 * Paper Party — Risk Engine
 * 
 * Enforces pre-trade risk checks, calculates 1R position sizing based on stop distance,
 * and maintains hard safeguards against accidental live trading.
 */

import {
  PreTradeRiskCheck,
  RiskParameters,
  SizingCalculationRequest,
  SizingCalculationResult,
} from '../../types/risk';
import { NewOrderRequest } from '../../types/trading';

export class RiskEngine {
  private params: RiskParameters;
  private currentDayRealizedLoss: number = 0;

  constructor(params: RiskParameters) {
    this.params = { ...params };
  }

  public updateParameters(newParams: Partial<RiskParameters>): void {
    // Live trading cannot be enabled in this foundation
    this.params = {
      ...this.params,
      ...newParams,
      allowLiveTrading: false,
    };
  }

  public getParameters(): RiskParameters {
    return { ...this.params };
  }

  /**
   * Calculates recommended share size based on configured 1R dollar risk and stop distance.
   * Formula: Shares = (1R Dollar Risk) / |Entry Price - Stop Price|
   */
  public calculatePositionSize(request: SizingCalculationRequest): SizingCalculationResult {
    const { entryPrice, stopPrice } = request;
    const oneRAmount = request.oneRAmount || this.params.defaultOneRAmount;

    if (entryPrice <= 0 || stopPrice <= 0) {
      return {
        recommendedShares: 0,
        riskPerShare: 0,
        totalRiskAmount: 0,
        totalPositionValue: 0,
        rMultipleRisk: 1,
        isValid: false,
        validationMessage: 'Entry price and stop price must be positive numbers.',
      };
    }

    const riskPerShare = Math.abs(entryPrice - stopPrice);
    if (riskPerShare === 0) {
      return {
        recommendedShares: 0,
        riskPerShare: 0,
        totalRiskAmount: 0,
        totalPositionValue: 0,
        rMultipleRisk: 1,
        isValid: false,
        validationMessage: 'Stop price cannot be identical to entry price.',
      };
    }

    let calculatedShares = Math.floor(oneRAmount / riskPerShare);

    // Apply upper bounds
    if (calculatedShares > this.params.maxSharesPerOrder) {
      calculatedShares = this.params.maxSharesPerOrder;
    }

    const totalPositionValue = calculatedShares * entryPrice;
    if (totalPositionValue > this.params.maxPositionValue) {
      calculatedShares = Math.floor(this.params.maxPositionValue / entryPrice);
    }

    const totalRiskAmount = calculatedShares * riskPerShare;

    return {
      recommendedShares: Math.max(0, calculatedShares),
      riskPerShare: Number(riskPerShare.toFixed(2)),
      totalRiskAmount: Number(totalRiskAmount.toFixed(2)),
      totalPositionValue: Number((calculatedShares * entryPrice).toFixed(2)),
      rMultipleRisk: 1.0,
      isValid: calculatedShares > 0,
      validationMessage: calculatedShares > 0 ? undefined : 'Calculated position size is 0 shares.',
    };
  }

  /**
   * Evaluates an incoming order before it is dispatched to the broker adapter.
   */
  public evaluatePreTradeRisk(order: NewOrderRequest): PreTradeRiskCheck {
    const estimatedPrice = order.limitPrice || 100.0;
    const orderValue = order.quantity * estimatedPrice;

    // Check 1: Live-order safeguard
    if (this.params.allowLiveTrading) {
      return {
        passed: false,
        blockReason: '[SAFEGUARD] Live money trading is strictly locked in Dizer Trader.',
        currentDayLoss: this.currentDayRealizedLoss,
        maxDayLoss: this.params.maxDayLoss,
        requestedOrderValue: orderValue,
      };
    }

    // Check 2: Max daily loss limit
    if (this.currentDayRealizedLoss >= this.params.maxDayLoss) {
      return {
        passed: false,
        blockReason: `Max daily loss limit ($${this.params.maxDayLoss}) reached. New orders blocked.`,
        currentDayLoss: this.currentDayRealizedLoss,
        maxDayLoss: this.params.maxDayLoss,
        requestedOrderValue: orderValue,
      };
    }

    // Check 3: Max shares per order
    if (order.quantity > this.params.maxSharesPerOrder) {
      return {
        passed: false,
        blockReason: `Order quantity (${order.quantity}) exceeds max shares limit (${this.params.maxSharesPerOrder}).`,
        currentDayLoss: this.currentDayRealizedLoss,
        maxDayLoss: this.params.maxDayLoss,
        requestedOrderValue: orderValue,
      };
    }

    return {
      passed: true,
      currentDayLoss: this.currentDayRealizedLoss,
      maxDayLoss: this.params.maxDayLoss,
      requestedOrderValue: orderValue,
    };
  }

  public recordDayLoss(lossAmount: number): void {
    this.currentDayRealizedLoss = Math.max(0, this.currentDayRealizedLoss + lossAmount);
  }
}
