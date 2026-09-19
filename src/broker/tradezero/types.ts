/**
 * Paper Party — TradeZero Backend Types (mirrors src-tauri/src/tradezero/models.rs)
 *
 * These types describe exactly what the Tauri commands return. `serde(rename_all = "camelCase")`
 * is applied in Rust, so all fields below are camelCase regardless of the TradeZero wire name.
 * Treat everything coming from the backend as untrusted data.
 */

export type TzConnectionState =
  | 'disconnected'
  | 'paper_connected'
  | 'connecting'
  | 'error'
  | 'unsafe_account';

export interface TzConnectionSnapshot {
  state: TzConnectionState;
  message?: string | null;
  accountId?: string | null;
  accountType?: string | null;
  accountStatus?: string | null;
  paperVerified: boolean;
  accountsFound: number;
  paperAccounts: number;
  liveAccounts: number;
  timestamp: string;
}

export interface TzBalance {
  accountId: string;
  accountStatus: string;
  accountType: string;
  accountValue: number;
  buyingPower: number;
  availableCash: number;
  overnightBp: number;
  sodEquity: number;
  dayPnl: number;
  dayRealized: number;
  dayUnrealized: number;
  totalUnrealized: number;
  exposure: number;
  usedLeverage: number;
  allowedLeverage: number;
  equityRatio: number;
  sharesTraded: number;
  optionCashUsed: number;
  marginDeficit: number;
  maintenanceDeficit: number;
  marginRatio: number;
  updatedAt: string;
}

export interface TzPosition {
  accountId: string;
  positionId: string;
  symbol: string;
  tradedSymbol?: string | null;
  rootSymbol?: string | null;
  securityType: string;
  side: string;
  shares: number;
  priceAvg: number;
  priceOpen: number;
  priceClose: number;
  priceStrike?: number | null;
  putCall?: string | null;
  dayOvernight: string;
  marginRequirement: number;
  maintenanceRequirement: number;
  createdDate: string;
  updatedDate: string;
}

export interface TzOrder {
  accountId: string;
  clientOrderId: string;
  canceledQuantity: number;
  executed: number;
  lastPrice: number;
  lastQuantity: number;
  lastUpdated: string;
  leavesQuantity: number;
  legCount: number;
  limitPrice: number;
  maintenanceRequirement: number;
  marginRequirement: number;
  maxDisplayQuantity: number;
  openClose: string;
  orderQuantity: number;
  orderStatus: string;
  orderType: string;
  pegDifference: number;
  priceAvg: number;
  priceStop: number;
  route: string;
  securityType: string;
  side: string;
  startTime: string;
  strikePrice: number;
  symbol: string;
  timeInForce: string;
}