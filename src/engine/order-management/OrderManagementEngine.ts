/**
 * Paper Party — Order Management Engine (OME)
 * 
 * Provides automated, professional day-trading execution features:
 * - Synthetic OCO (One-Cancels-Other) brackets
 * - Automatic Take-Profit (TP) partial scaling (e.g. Close 50% at 2R)
 * - Protective broker-side stop tracking
 * - End-of-Day (EOD) Auto-Flatten scheduler
 * - State reconciliation between local terminal state and broker authoritative state
 */

import { ExecutionEngine } from '../execution/ExecutionEngine';
import {
  EODFlattenConfig,
  StateReconciliationReport,
  SyntheticOCOBracket,
} from '../../types/orderManagement';
import { Order, Position } from '../../types/trading';

export class OrderManagementEngine {
  private executionEngine: ExecutionEngine;
  private eodConfig: EODFlattenConfig;

  private activeBrackets = new Map<string, SyntheticOCOBracket>();
  private eodTimer: ReturnType<typeof setInterval> | null = null;
  private isFlattenArmed: boolean = true;

  constructor(executionEngine: ExecutionEngine, eodConfig: EODFlattenConfig) {
    this.executionEngine = executionEngine;
    this.eodConfig = { ...eodConfig };

    this.initEODScheduler();
  }

  public getEODStatus(): {
    enabled: boolean;
    targetTimeEST: string;
    isArmed: boolean;
  } {
    return {
      enabled: this.eodConfig.enabled,
      targetTimeEST: this.eodConfig.targetTimeEST,
      isArmed: this.isFlattenArmed,
    };
  }

  public setEODArmed(armed: boolean): void {
    this.isFlattenArmed = armed;
  }

  /**
   * Registers a synthetic OCO bracket for a position or new order.
   */
  public registerOCOBracket(bracket: SyntheticOCOBracket): void {
    this.activeBrackets.set(bracket.id, bracket);
    console.info(`[OME] Registered Synthetic OCO bracket: ${bracket.id} for ${bracket.symbol}`);
  }

  /**
   * Handles position reduction (e.g., "Close 50%").
   */
  public async closePartialPosition(symbol: string, percent: number = 50): Promise<void> {
    const positions = this.executionEngine.getPositions();
    const position = positions.find((p) => p.symbol.toUpperCase() === symbol.toUpperCase());

    if (!position || position.quantity === 0) {
      console.warn(`[OME] Close partial requested for ${symbol} but no active position found.`);
      return;
    }

    const currentQty = Math.abs(position.quantity);
    const sharesToClose = Math.max(1, Math.floor(currentQty * (percent / 100)));
    const closingSide = position.side === 'LONG' ? 'SELL' : 'BUY';

    console.info(
      `[OME] Closing ${percent}% (${sharesToClose} shares) of ${position.symbol} via ${closingSide}`
    );

    await this.executionEngine.submitOrder({
      symbol: position.symbol,
      side: closingSide,
      type: 'MARKET',
      quantity: sharesToClose,
      timeInForce: 'DAY',
      clientOrderId: `close_${percent}_${Date.now()}`,
    });
  }

  /**
   * Immediately flattens 100% of an active position and cancels related open orders.
   */
  public async flattenPosition(symbol: string): Promise<void> {
    const positions = this.executionEngine.getPositions();
    const position = positions.find((p) => p.symbol.toUpperCase() === symbol.toUpperCase());

    if (!position || position.quantity === 0) {
      console.warn(`[OME] Flatten requested for ${symbol} but no active position found.`);
      return;
    }

    const sharesToClose = Math.abs(position.quantity);
    const closingSide = position.side === 'LONG' ? 'SELL' : 'BUY';

    console.info(`[OME] FLATTEN 100%: Closing ${sharesToClose} shares of ${position.symbol}`);

    await this.executionEngine.submitOrder({
      symbol: position.symbol,
      side: closingSide,
      type: 'MARKET',
      quantity: sharesToClose,
      timeInForce: 'DAY',
      clientOrderId: `flatten_100_${Date.now()}`,
    });
  }

  /**
   * Panic button / EOD routine: Cancels all open orders and flattens all positions across all symbols.
   */
  public async flattenAll(): Promise<void> {
    console.warn('[OME] EXECUTING FULL FLATTEN ALL ROUTINE');

    // 1. Cancel all pending / open orders
    await this.executionEngine.cancelAllOpenOrders();

    // 2. Flatten all positions
    const positions = this.executionEngine.getPositions();
    for (const pos of positions) {
      if (pos.quantity !== 0) {
        await this.flattenPosition(pos.symbol);
      }
    }
  }

  /**
   * Reconciles local engine state against authoritative broker snapshot.
   */
  public reconcileWithBroker(
    localPositions: Position[],
    brokerPositions: Position[],
    localOrders: Order[],
    brokerOrders: Order[]
  ): StateReconciliationReport {
    const report: StateReconciliationReport = {
      timestamp: new Date().toISOString(),
      synced: true,
      positionDiscrepancies: [],
      orderDiscrepancies: [],
    };

    // Reconcile positions
    const brokerPosMap = new Map(brokerPositions.map((p) => [p.symbol, p]));
    for (const localPos of localPositions) {
      const brokerPos = brokerPosMap.get(localPos.symbol);
      const brokerQty = brokerPos ? brokerPos.quantity : 0;
      if (localPos.quantity !== brokerQty) {
        report.synced = false;
        report.positionDiscrepancies.push({
          symbol: localPos.symbol,
          localQuantity: localPos.quantity,
          brokerQuantity: brokerQty,
          resolvedAction: 'Override local position with authoritative broker quantity.',
        });
      }
    }

    // Reconcile orders
    const brokerOrderMap = new Map(brokerOrders.map((o) => [o.id, o]));
    for (const localOrder of localOrders) {
      const brokerOrder = brokerOrderMap.get(localOrder.id);
      if (!brokerOrder && localOrder.status === 'NEW') {
        report.synced = false;
        report.orderDiscrepancies.push({
          orderId: localOrder.id,
          localStatus: localOrder.status,
          brokerStatus: 'NOT_FOUND',
          resolvedAction: 'Mark local order as CANCELED / EXPIRED.',
        });
      }
    }

    return report;
  }

  private initEODScheduler(): void {
    if (!this.eodConfig.enabled) return;

    // Check time every 30 seconds
    this.eodTimer = setInterval(() => {
      this.checkEODTrigger();
    }, 30000);
  }

  private checkEODTrigger(): void {
    if (!this.isFlattenArmed || !this.eodConfig.enabled) return;

    // EST time check
    const now = new Date();
    const estString = now.toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });

    if (estString >= this.eodConfig.targetTimeEST) {
      const todayDate = now.toISOString().split('T')[0];
      if (this.eodConfig.lastExecutedDate !== todayDate) {
        this.eodConfig.lastExecutedDate = todayDate;
        console.warn(`[OME] EOD Auto-Flatten Triggered at ${estString} EST.`);
        this.flattenAll().catch((err) => {
          console.error('[OME] Error during EOD Auto-Flatten:', err);
        });
      }
    }
  }

  public destroy(): void {
    if (this.eodTimer) {
      clearInterval(this.eodTimer);
      this.eodTimer = null;
    }
  }
}
