/**
 * Paper Party — Automated Order Management Types
 * Definitions for synthetic OCO, automatic take-profit scaling, protective stops, and EOD auto-flatten.
 */

import { Order, OrderSide } from './trading';

export interface TakeProfitConfig {
  enabled: boolean;
  targetPrice: number;
  quantityPercent: number; // e.g. 50 for closing half position
  orderType: 'LIMIT' | 'MARKET';
}

export interface ProtectiveStopConfig {
  enabled: boolean;
  stopPrice: number;
  orderType: 'STOP' | 'STOP_LIMIT';
  limitPrice?: number;
  trailAmount?: number;
}

export interface SyntheticOCOBracket {
  id: string;
  symbol: string;
  parentOrderId?: string;
  side: OrderSide;
  initialQuantity: number;
  remainingQuantity: number;
  takeProfitOrder?: Order;
  stopLossOrder?: Order;
  status: 'ACTIVE' | 'TRIGGERED_TP' | 'TRIGGERED_SL' | 'CANCELLED';
  createdAt: string;
}

export interface EODFlattenConfig {
  enabled: boolean;
  /** Scheduled flatten time in Eastern Standard Time (HH:mm format, e.g. "15:55") */
  targetTimeEST: string;
  cancelOpenOrders: boolean;
  marketOrderSlippageTolerancePercent: number;
  lastExecutedDate?: string;
}

export interface StateReconciliationReport {
  timestamp: string;
  synced: boolean;
  positionDiscrepancies: Array<{
    symbol: string;
    localQuantity: number;
    brokerQuantity: number;
    resolvedAction: string;
  }>;
  orderDiscrepancies: Array<{
    orderId: string;
    localStatus: string;
    brokerStatus: string;
    resolvedAction: string;
  }>;
}
