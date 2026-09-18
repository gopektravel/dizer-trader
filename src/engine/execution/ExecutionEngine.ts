/**
 * Paper Party — Trading & Execution Engine
 * 
 * Coordinates order lifecycle between UI actions, Pre-Trade Risk Engine, and Broker Adapters.
 * 
 * Core Architectural Rule:
 * The broker is the single authoritative source of truth for positions, orders, and fills.
 * Orders are never treated as filled upon submission. State updates only upon receiving
 * authoritative broker events (ExecutionReports and OrderUpdates).
 */

import { BrokerAdapter } from '../../broker/BrokerAdapter';
import { RiskEngine } from '../risk/RiskEngine';
import {
  AccountBalance,
  ExecutionReport,
  NewOrderRequest,
  Order,
  Position,
} from '../../types/trading';

export interface ExecutionEngineOptions {
  broker: BrokerAdapter;
  riskEngine: RiskEngine;
}

export class ExecutionEngine {
  private broker: BrokerAdapter;
  private riskEngine: RiskEngine;

  private openOrders = new Map<string, Order>();
  private positions = new Map<string, Position>();
  private executionHistory: ExecutionReport[] = [];
  private orderHistory: Order[] = [];

  constructor(options: ExecutionEngineOptions) {
    this.broker = options.broker;
    this.riskEngine = options.riskEngine;

    this.registerBrokerListeners();
  }

  private registerBrokerListeners(): void {
    // 1. Authoritative order updates from broker
    this.broker.onOrderUpdate((order) => {
      this.handleOrderUpdate(order);
    });

    // 2. Authoritative fill reports from broker
    this.broker.onExecutionReport((report) => {
      this.handleExecutionReport(report);
    });

    // 3. Authoritative position updates
    this.broker.onPositionUpdate((positions) => {
      this.syncPositions(positions);
    });
  }

  /**
   * Submits an order after pre-trade risk evaluation.
   */
  public async submitOrder(request: NewOrderRequest): Promise<Order> {
    // Step 1: Pre-trade risk evaluation
    const riskCheck = this.riskEngine.evaluatePreTradeRisk(request);
    if (!riskCheck.passed) {
      throw new Error(`Order blocked by Risk Engine: ${riskCheck.blockReason}`);
    }

    // Step 2: Route order through broker adapter
    try {
      const order = await this.broker.submitOrder(request);
      this.openOrders.set(order.id, order);
      return order;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown execution error';
      console.error(`[ExecutionEngine] Order submission rejected: ${message}`);
      throw err;
    }
  }

  /**
   * Cancels an order with broker confirmation.
   */
  public async cancelOrder(orderId: string): Promise<boolean> {
    return this.broker.cancelOrder(orderId);
  }

  /**
   * Cancels all active orders (e.g. panic flatten or EOD flatten).
   */
  public async cancelAllOpenOrders(): Promise<void> {
    const orders = Array.from(this.openOrders.values());
    for (const order of orders) {
      try {
        await this.broker.cancelOrder(order.id);
      } catch (err) {
        console.error(`[ExecutionEngine] Failed to cancel order ${order.id}:`, err);
      }
    }
  }

  /**
   * Refreshes authoritative state directly from broker.
   */
  public async reconcileState(): Promise<void> {
    try {
      const [remotePositions, remoteOrders] = await Promise.all([
        this.broker.getPositions(),
        this.broker.getOpenOrders(),
      ]);

      this.syncPositions(remotePositions);

      this.openOrders.clear();
      for (const order of remoteOrders) {
        this.openOrders.set(order.id, order);
      }
    } catch (err) {
      console.error('[ExecutionEngine] State reconciliation failed:', err);
    }
  }

  public getOpenOrders(): Order[] {
    return Array.from(this.openOrders.values());
  }

  public getPositions(): Position[] {
    return Array.from(this.positions.values());
  }

  public getExecutionHistory(): ExecutionReport[] {
    return [...this.executionHistory];
  }

  public async getAccountBalance(): Promise<AccountBalance> {
    return this.broker.getAccount();
  }

  private handleOrderUpdate(order: Order): void {
    if (
      order.status === 'FILLED' ||
      order.status === 'CANCELED' ||
      order.status === 'REJECTED' ||
      order.status === 'EXPIRED'
    ) {
      this.openOrders.delete(order.id);
      this.orderHistory.push(order);
    } else {
      this.openOrders.set(order.id, order);
    }
  }

  private handleExecutionReport(report: ExecutionReport): void {
    // Avoid duplicates
    if (this.executionHistory.some((e) => e.executionId === report.executionId)) {
      console.warn(`[ExecutionEngine] Duplicate execution report received: ${report.executionId}`);
      return;
    }

    this.executionHistory.push(report);
  }

  private syncPositions(positions: Position[]): void {
    this.positions.clear();
    for (const pos of positions) {
      if (pos.quantity !== 0) {
        this.positions.set(pos.symbol, pos);
      }
    }
  }
}
