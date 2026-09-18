/**
 * Paper Party — Core Trading Types
 * Shared domain models for orders, positions, balances, and execution lifecycle.
 */

export type Environment = 'PAPER' | 'LIVE';

export type OrderSide = 'BUY' | 'SELL' | 'SELL_SHORT';

export type OrderType = 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT';

export type TimeInForce = 'DAY' | 'GTC' | 'IOC' | 'FOK';

export type OrderStatus =
  | 'PENDING_NEW'
  | 'NEW'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'REPLACED';

export interface Order {
  id: string;
  clientOrderId: string;
  brokerOrderId?: string;
  symbol: string;
  side: OrderSide;
  type: OrderType;
  quantity: number;
  filledQuantity: number;
  remainingQuantity: number;
  limitPrice?: number;
  stopPrice?: number;
  averageFillPrice?: number;
  status: OrderStatus;
  timeInForce: TimeInForce;
  environment: Environment;
  createdAt: string; // ISO 8601
  updatedAt: string;
  statusReason?: string;
}

export interface NewOrderRequest {
  symbol: string;
  side: OrderSide;
  type: OrderType;
  quantity: number;
  limitPrice?: number;
  stopPrice?: number;
  timeInForce?: TimeInForce;
  clientOrderId?: string;
}

export interface ExecutionReport {
  executionId: string;
  orderId: string;
  brokerOrderId: string;
  symbol: string;
  side: OrderSide;
  lastQuantity: number;
  lastPrice: number;
  cumulativeQuantity: number;
  averagePrice: number;
  remainingQuantity: number;
  status: OrderStatus;
  timestamp: string;
  fee?: number;
}

export interface Position {
  symbol: string;
  quantity: number; // positive for LONG, negative for SHORT
  side: 'LONG' | 'SHORT';
  averageEntryPrice: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPnL: number;
  unrealizedPnLPercent: number;
  realizedPnLToday: number;
  updatedAt: string;
}

export interface AccountBalance {
  accountId: string;
  environment: Environment;
  equity: number;
  cash: number;
  buyingPower: number;
  dayTradingBuyingPower: number;
  dayPnL: number;
  realizedPnL: number;
  unrealizedPnL: number;
  initialMargin: number;
  maintenanceMargin: number;
  updatedAt: string;
}

export interface BrokerConnectionStatus {
  connected: boolean;
  brokerName: string;
  environment: Environment;
  latencyMs?: number;
  authenticated: boolean;
  lastHeartbeat?: string;
  errorMessage?: string;
}
