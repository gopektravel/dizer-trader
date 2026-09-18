/**
 * Paper Party — TradeZero Broker Adapter (Abstraction Stub)
 * 
 * Target: TradeZero Paper Trading API.
 * 
 * Architectural notes:
 * - TradeZero is treated strictly as an execution & order routing broker.
 * - Market data is decoupled into an independent MarketDataProvider.
 * - Authoritative position and order reconciliation comes directly from TradeZero responses.
 * - This stub lays out connection lifecycles, authentication schemas, and strict paper-trading guards.
 */

import { BrokerAdapter, ConnectionChangeCallback, ExecutionCallback, OrderUpdateCallback, PositionUpdateCallback } from '../BrokerAdapter';
import {
  AccountBalance,
  BrokerConnectionStatus,
  Environment,
  NewOrderRequest,
  Order,
  Position,
} from '../../types/trading';

export interface TradeZeroCredentials {
  apiKey: string;
  apiSecret: string;
  accountId: string;
  baseUrl: string;
}

export class TradeZeroBrokerAdapter implements BrokerAdapter {
  public readonly name = 'TradeZero';
  public readonly environment: Environment = 'PAPER';

  private credentials: TradeZeroCredentials;
  private status: BrokerConnectionStatus = {
    connected: false,
    brokerName: 'TradeZero',
    environment: 'PAPER',
    authenticated: false,
    latencyMs: 0,
    errorMessage: 'TradeZero Paper Adapter in standby. Credentials not yet configured.',
  };

  private orderUpdateListeners = new Set<OrderUpdateCallback>();
  private executionListeners = new Set<ExecutionCallback>();
  private positionListeners = new Set<PositionUpdateCallback>();
  private connectionListeners = new Set<ConnectionChangeCallback>();

  constructor(credentials?: Partial<TradeZeroCredentials>) {
    this.credentials = {
      apiKey: credentials?.apiKey || '',
      apiSecret: credentials?.apiSecret || '',
      accountId: credentials?.accountId || '',
      baseUrl: credentials?.baseUrl || 'https://paper-api.tradezero.co',
    };
  }

  public async connect(): Promise<void> {
    // In this first scaffolding task, do not connect real API credentials.
    if (!this.credentials.apiKey || !this.credentials.apiSecret) {
      this.status = {
        ...this.status,
        connected: false,
        authenticated: false,
        errorMessage: 'API credentials pending configuration via local settings / environment.',
      };
      this.notifyConnectionChange();
      return;
    }

    // Future TradeZero OAuth / token exchange & WebSocket connection logic goes here.
    this.status = {
      ...this.status,
      connected: true,
      authenticated: true,
      errorMessage: undefined,
    };
    this.notifyConnectionChange();
  }

  public async disconnect(): Promise<void> {
    this.status = {
      ...this.status,
      connected: false,
      authenticated: false,
    };
    this.notifyConnectionChange();
  }

  public getStatus(): BrokerConnectionStatus {
    return { ...this.status };
  }

  public async getAccount(): Promise<AccountBalance> {
    // Authoritative broker balance fetch (stub)
    return {
      accountId: this.credentials.accountId || 'TZ-PAPER-DEMO',
      environment: 'PAPER',
      equity: 30000.0,
      cash: 30000.0,
      buyingPower: 120000.0, // Standard 4:1 day trading leverage in paper
      dayTradingBuyingPower: 120000.0,
      dayPnL: 0.0,
      realizedPnL: 0.0,
      unrealizedPnL: 0.0,
      initialMargin: 0.0,
      maintenanceMargin: 0.0,
      updatedAt: new Date().toISOString(),
    };
  }

  public async getPositions(): Promise<Position[]> {
    // Authoritative positions fetch (stub)
    return [];
  }

  public async getOpenOrders(): Promise<Order[]> {
    // Authoritative open orders fetch (stub)
    return [];
  }

  public async submitOrder(request: NewOrderRequest): Promise<Order> {
    // Hard safeguard: Verify environment is strictly PAPER
    if (this.environment !== 'PAPER') {
      throw new Error('[CRITICAL] Live trading attempted on Paper Broker Adapter. Blocked.');
    }

    const orderId = `tz_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const clientOrderId = request.clientOrderId || `co_${Date.now()}`;

    const newOrder: Order = {
      id: orderId,
      clientOrderId,
      brokerOrderId: undefined,
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      quantity: request.quantity,
      filledQuantity: 0,
      remainingQuantity: request.quantity,
      limitPrice: request.limitPrice,
      stopPrice: request.stopPrice,
      status: 'PENDING_NEW',
      timeInForce: request.timeInForce || 'DAY',
      environment: 'PAPER',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // Notice: We do NOT fake a fill here. The broker is authoritative.
    this.notifyOrderUpdate(newOrder);
    return newOrder;
  }

  public async cancelOrder(orderId: string): Promise<boolean> {
    console.info(`[TradeZero Adapter] Requesting cancellation for order: ${orderId}`);
    return true;
  }

  public async modifyOrder(
    orderId: string,
    changes: Partial<Pick<Order, 'quantity' | 'limitPrice' | 'stopPrice'>>
  ): Promise<Order> {
    console.info(`[TradeZero Adapter] Requesting modification for order: ${orderId}`, changes);
    throw new Error('Modify order not yet implemented in initial foundation.');
  }

  // Event subscription management
  public onOrderUpdate(callback: OrderUpdateCallback): () => void {
    this.orderUpdateListeners.add(callback);
    return () => this.orderUpdateListeners.delete(callback);
  }

  public onExecutionReport(callback: ExecutionCallback): () => void {
    this.executionListeners.add(callback);
    return () => this.executionListeners.delete(callback);
  }

  public onPositionUpdate(callback: PositionUpdateCallback): () => void {
    this.positionListeners.add(callback);
    return () => this.positionListeners.delete(callback);
  }

  public onConnectionChange(callback: ConnectionChangeCallback): () => void {
    this.connectionListeners.add(callback);
    return () => this.connectionListeners.delete(callback);
  }

  private notifyConnectionChange(): void {
    const status = this.getStatus();
    this.connectionListeners.forEach((listener) => listener(status));
  }

  private notifyOrderUpdate(order: Order): void {
    this.orderUpdateListeners.forEach((listener) => listener(order));
  }
}
