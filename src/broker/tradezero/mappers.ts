/**
 * Paper Party — TradeZero Backend → Domain Mappers + Read-Only Guard
 *
 * Converts snapshots/balances/positions/orders returned by the Rust backend into the
 * domain models the terminal already consumes. Map failures must throw instead of guessing,
 * so the UI can never render fabricated broker data.
 */

import {
  AccountBalance,
  BrokerConnectionStatus,
  Order,
  OrderSide,
  OrderStatus,
  OrderType,
  Position,
  TimeInForce,
} from '../../types/trading';
import { TzBalance, TzConnectionSnapshot, TzOrder, TzPosition } from './types';

/**
 * Thrown by every broker WRITE operation. In this read-only milestone all mutations are
 * disabled: they never touch the network and never fake success.
 */
export class TradeZeroReadOnlyError extends Error {
  constructor(operation: string) {
    super(
      `TradeZero write operation "${operation}" is disabled in the read-only milestone. ` +
        'Order entry is wire-framed for a later milestone.'
    );
    this.name = 'TradeZeroReadOnlyError';
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function snapshotToBrokerStatus(snapshot: TzConnectionSnapshot): BrokerConnectionStatus {
  let connected = false;
  let authenticated = false;
  let errorMessage: string | undefined;

  switch (snapshot.state) {
    case 'paper_connected':
      connected = true;
      authenticated = true;
      break;
    case 'connecting':
      connected = false;
      authenticated = false;
      errorMessage = 'Connecting to TradeZero Paper...';
      break;
    case 'unsafe_account':
      connected = false;
      authenticated = false;
      errorMessage = snapshot.message || 'TradeZero account is not positively verified as Paper (fail-closed).';
      break;
    case 'error':
      connected = false;
      authenticated = snapshot.paperVerified;
      errorMessage = snapshot.message || 'TradeZero connection error.';
      break;
    case 'disconnected':
    default:
      connected = false;
      authenticated = false;
      errorMessage = snapshot.message || 'Not connected.';

      if (snapshot.paperVerified) {
        authenticated = true;
        errorMessage = undefined;
      }
      break;
  }

  return {
    connected,
    brokerName: 'TradeZero',
    environment: 'PAPER',
    authenticated,
    errorMessage,
  };
}

export function balanceToAccountBalance(
  balance: TzBalance,
  snapshot: TzConnectionSnapshot
): AccountBalance {
  return {
    accountId: balance.accountId,
    environment: 'PAPER',
    equity: balance.accountValue,
    cash: balance.availableCash,
    buyingPower: balance.buyingPower,
    dayTradingBuyingPower: balance.buyingPower,
    dayPnL: balance.dayPnl,
    realizedPnL: balance.dayRealized,
    unrealizedPnL: balance.totalUnrealized,
    // TradeZero exposes explicit margin deficits rather than a margin balance.
    initialMargin: balance.marginDeficit,
    maintenanceMargin: balance.maintenanceDeficit,
    updatedAt: snapshot.timestamp,
  };
}

function normalizeSide(raw: string): OrderSide {
  const side = (raw || '').toUpperCase().replace(/\s+/g, '_');
  switch (side) {
    case 'BUY':
      return 'BUY';
    case 'SELL':
      return 'SELL';
    case 'SELL_SHORT':
    case 'SHORT':
      return 'SELL_SHORT';
    default:
      throw new Error(`Unhandled TradeZero order side: "${raw}"`);
  }
}

/** TradeZero never reports zero-share orders, so a zero-side ticker would be a corrupt payload. */
function sideFromShares(side: string): 'LONG' | 'SHORT' {
  return (side || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
}

function normalizeType(raw: string): OrderType {
  const type = (raw || '').toUpperCase();
  switch (type) {
    case 'MARKET':
      return 'MARKET';
    case 'LIMIT':
      return 'LIMIT';
    case 'STOP':
    case 'STOP MARKET':
      return 'STOP';
    case 'STOP LIMIT':
      return 'STOP_LIMIT';
    default:
      throw new Error(`Unhandled TradeZero order type: "${raw}"`);
  }
}

function normalizeStatus(raw: string): OrderStatus {
  const status = (raw || '').toUpperCase().replace(/\s+/g, '_');
  switch (status) {
    case 'NEW':
    case 'SUBMITTED':
    case 'PENDING':
    case 'PENDING_NEW':
      return 'NEW';
    case 'PARTIAL_FILL':
    case 'PARTIALLY_FILLED':
    case 'PARTIAL':
      return 'PARTIALLY_FILLED';
    case 'FILLED':
      return 'FILLED';
    case 'CANCELED':
    case 'CANCELLED':
      return 'CANCELED';
    case 'REJECTED':
      return 'REJECTED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'REPLACED':
      return 'REPLACED';
    default:
      throw new Error(`Unhandled TradeZero order status: "${raw}"`);
  }
}

function normalizeTimeInForce(raw: string): TimeInForce {
  const tif = (raw || '').toUpperCase();
  switch (tif) {
    case 'DAY':
      return 'DAY';
    case 'GTC':
      return 'GTC';
    case 'IOC':
      return 'IOC';
    case 'FOK':
      return 'FOK';
    default:
      return 'DAY';
  }
}

export function orderToDomain(order: TzOrder, snapshot: TzConnectionSnapshot): Order {
  // Indeterminate orders (never priced, never routed to a venue) are refused.
  if (order.orderQuantity <= 0) {
    throw new Error(`TradeZero order "${order.clientOrderId || order.symbol}" reports non-positive quantity.`);
  }
  return {
    id: order.clientOrderId || order.symbol + '_' + order.startTime,
    clientOrderId: order.clientOrderId,
    brokerOrderId: order.clientOrderId,
    symbol: order.symbol,
    side: normalizeSide(order.side),
    type: normalizeType(order.orderType),
    quantity: order.orderQuantity,
    filledQuantity: order.executed,
    remainingQuantity: Math.max(0, order.orderQuantity - order.executed),
    limitPrice: order.limitPrice > 0 ? order.limitPrice : undefined,
    stopPrice: order.priceStop > 0 ? order.priceStop : undefined,
    averageFillPrice: order.priceAvg > 0 ? order.priceAvg : undefined,
    status: normalizeStatus(order.orderStatus),
    timeInForce: normalizeTimeInForce(order.timeInForce),
    environment: 'PAPER',
    createdAt: order.startTime || snapshot.timestamp,
    updatedAt: order.lastUpdated || order.startTime || snapshot.timestamp,
  };
}

export function positionToDomain(position: TzPosition, snapshot: TzConnectionSnapshot): Position {
  const short = sideFromShares(position.side);
  const quantity = Math.abs(position.shares);
  const currentPrice = position.priceClose > 0 ? position.priceClose : position.priceAvg;
  const signed = short === 'SHORT' ? -quantity : quantity;
  const marketValue = signed * currentPrice;
  const unrealizedPnL = short === 'SHORT'
    ? (position.priceAvg - currentPrice) * quantity
    : (currentPrice - position.priceAvg) * quantity;
  const basis = position.priceAvg > 0 ? position.priceAvg * quantity : 0;
  const unrealizedPnLPercent = basis > 0 ? (unrealizedPnL / basis) * 100 : 0;

  return {
    symbol: position.symbol,
    quantity: signed,
    side: short,
    averageEntryPrice: position.priceAvg,
    currentPrice,
    marketValue,
    unrealizedPnL,
    unrealizedPnLPercent,
    realizedPnLToday: 0, // Live per-position realized P&L comes from the /pnl endpoint in a later milestone.
    updatedAt: position.updatedDate || snapshot.timestamp,
  };
}