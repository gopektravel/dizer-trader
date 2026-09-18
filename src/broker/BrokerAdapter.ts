/**
 * Paper Party — Broker Adapter Interface
 * 
 * Defines the contract that every broker implementation (TradeZero, CenterPoint, Alpaca, etc.)
 * must satisfy. Decouples the trading terminal and execution engine from specific broker APIs.
 */

import {
  AccountBalance,
  BrokerConnectionStatus,
  Environment,
  ExecutionReport,
  NewOrderRequest,
  Order,
  Position,
} from '../types/trading';

export type OrderUpdateCallback = (order: Order) => void;
export type ExecutionCallback = (report: ExecutionReport) => void;
export type PositionUpdateCallback = (positions: Position[]) => void;
export type ConnectionChangeCallback = (status: BrokerConnectionStatus) => void;

export interface BrokerAdapter {
  /** Identifier name of the broker (e.g., 'TradeZero', 'CenterPoint') */
  readonly name: string;

  /** Target environment: PAPER or LIVE */
  readonly environment: Environment;

  /**
   * Initializes session and establishes WebSocket / REST connections with the broker.
   */
  connect(): Promise<void>;

  /**
   * Gracefully tears down broker connections and active subscriptions.
   */
  disconnect(): Promise<void>;

  /**
   * Returns current connection and authentication status.
   */
  getStatus(): BrokerConnectionStatus;

  /**
   * Fetches latest account balance, buying power, and day P&L.
   * Broker is always the authoritative source.
   */
  getAccount(): Promise<AccountBalance>;

  /**
   * Fetches authoritative open positions from the broker.
   */
  getPositions(): Promise<Position[]>;

  /**
   * Fetches authoritative open/pending orders from the broker.
   */
  getOpenOrders(): Promise<Order[]>;

  /**
   * Submits a new order to the broker.
   * Note: The returned order is marked PENDING_NEW or NEW.
   * Fills are delivered asynchronously via onExecutionReport / onOrderUpdate.
   */
  submitOrder(request: NewOrderRequest): Promise<Order>;

  /**
   * Cancels an existing order by its identifier.
   */
  cancelOrder(orderId: string): Promise<boolean>;

  /**
   * Modifies an existing order (price or quantity).
   */
  modifyOrder(orderId: string, changes: Partial<Pick<Order, 'quantity' | 'limitPrice' | 'stopPrice'>>): Promise<Order>;

  // Event Listeners
  onOrderUpdate(callback: OrderUpdateCallback): () => void;
  onExecutionReport(callback: ExecutionCallback): () => void;
  onPositionUpdate(callback: PositionUpdateCallback): () => void;
  onConnectionChange(callback: ConnectionChangeCallback): () => void;
}
