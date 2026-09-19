/**
 * Paper Party — TradeZero Broker Adapter (Tauri Backend Client)
 *
 * Broker secrets are NEVER present in this module or anywhere else in the frontend bundle.
 * All authenticated TradeZero HTTP traffic happens in the Rust backend (src-tauri/src/tradezero),
 * whose `tz_*` commands are invoked here.
 *
 * Read-only milestone: every command is a GET. submitOrder / cancelOrder / modifyOrder throw
 * TradeZeroReadOnlyError — they never fake success.
 *
 * STATUS: IMPLEMENTED AND LOCALLY VALIDATED BUT NOT YET TESTED AGAINST A REAL TRADEZERO PAPER
 * ACCOUNT. Real TradeZero authentication is postponed; this adapter is not production-verified.
 */

import {
  BrokerAdapter,
  ConnectionChangeCallback,
  ExecutionCallback,
  OrderUpdateCallback,
  PositionUpdateCallback,
} from '../BrokerAdapter';
import {
  AccountBalance,
  BrokerConnectionStatus,
  Environment,
  NewOrderRequest,
  Order,
  Position,
} from '../../types/trading';
import { TzBalance, TzConnectionSnapshot, TzPosition, TzOrder } from './types';
import {
  balanceToAccountBalance,
  isTauriRuntime,
  orderToDomain,
  positionToDomain,
  snapshotToBrokerStatus,
  TradeZeroReadOnlyError,
} from './mappers';

interface TauriInvoke {
  <T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

// The bridge module is only reachable inside the Tauri webview; we never call `invoke`
// when running outside the Tauri shell (see isTauriRuntime guard in connect()).
import { invoke } from '@tauri-apps/api/core';
const tauriInvoke = (cmd: string, args?: Record<string, unknown>): Promise<unknown> =>
  invoke(cmd, args);

export class TradeZeroBrokerAdapter implements BrokerAdapter {
  public readonly name = 'TradeZero';
  public readonly environment: Environment = 'PAPER';

  private readonly invoke: TauriInvoke | null = isTauriRuntime() ? (tauriInvoke as TauriInvoke) : null;
  private status: BrokerConnectionStatus = {
    connected: false,
    brokerName: 'TradeZero',
    environment: 'PAPER',
    authenticated: false,
    errorMessage: 'TradeZero Paper backend not reachable (run this terminal inside the Tauri shell).',
  };

  private connectionListeners = new Set<ConnectionChangeCallback>();
  private orderUpdateListeners = new Set<OrderUpdateCallback>();
  private executionListeners = new Set<ExecutionCallback>();
  private positionListeners = new Set<PositionUpdateCallback>();

  private lastSnapshot: TzConnectionSnapshot | null = null;
  private lastBalance: AccountBalance | null = null;
  private lastPositions: Position[] = [];
  private lastOrders: Order[] = [];

  private applySnapshot(snapshot: TzConnectionSnapshot): void {
    this.lastSnapshot = snapshot;
    this.status = snapshotToBrokerStatus(snapshot);
    this.notifyConnectionChange();
  }

  public async connect(): Promise<void> {
    if (!this.invoke) {
      this.applySnapshot({
        state: 'error',
        message: 'Tauri bridge unavailable. Run this terminal via `npm run tauri dev` to reach the Rust backend.',
        paperVerified: false,
        accountsFound: 0,
        paperAccounts: 0,
        liveAccounts: 0,
        timestamp: new Date().toISOString(),
      });
      return;
    }
    this.applySnapshot({
      state: 'connecting',
      paperVerified: false,
      accountsFound: 0,
      paperAccounts: 0,
      liveAccounts: 0,
      timestamp: new Date().toISOString(),
    });
    const snapshot = await this.invoke<TzConnectionSnapshot>('tz_connect');
    this.applySnapshot(snapshot);
  }

  public async disconnect(): Promise<void> {
    if (!this.invoke) {
      this.status = { ...this.status, connected: false, authenticated: false };
      this.notifyConnectionChange();
      return;
    }
    const snapshot = await this.invoke<TzConnectionSnapshot>('tz_disconnect');
    this.applySnapshot(snapshot);
  }

  public getStatus(): BrokerConnectionStatus {
    return { ...this.status };
  }

  public async getAccount(): Promise<AccountBalance> {
    if (!this.invoke) {
      throw new Error('TradeZero backend unreachable (not running in Tauri).');
    }
    // Refresh the snapshot first so the returned balance metadata is current.
    const snapshot = await this.invoke<TzConnectionSnapshot>('tz_connection_state');
    const balance = await this.invoke<TzBalance>('tz_get_balance');
    if (!balance.accountId) {
      throw new Error('TradeZero returned an account balance without an account id.');
    }
    this.lastBalance = balanceToAccountBalance(balance, snapshot);
    return this.lastBalance;
  }

  public async getPositions(): Promise<Position[]> {
    if (!this.invoke) {
      return [];
    }
    const snapshot = await this.invoke<TzConnectionSnapshot>('tz_connection_state');
    if (!snapshot.paperVerified) {
      return [];
    }
    const positions = await this.invoke<TzPosition[]>('tz_get_positions');
    this.lastPositions = (positions || []).map((p) => positionToDomain(p, snapshot));
    this.notifyPositionChange();
    return this.lastPositions;
  }

  public async getOpenOrders(): Promise<Order[]> {
    if (!this.invoke) {
      return [];
    }
    const snapshot = await this.invoke<TzConnectionSnapshot>('tz_connection_state');
    if (!snapshot.paperVerified) {
      return [];
    }
    const orders = await this.invoke<TzOrder[]>('tz_get_orders');
    this.lastOrders = (orders || []).map((o) => orderToDomain(o, snapshot));
    this.notifyOrderUpdateList();
    return this.lastOrders;
  }

  public async submitOrder(request: NewOrderRequest): Promise<Order> {
    // Read-only milestone hard guard: never fake a submission, never reach a venue.
    console.warn('[TradeZero Adapter] Order submission blocked (read-only milestone).', request.symbol, request.side, request.quantity);
    throw new TradeZeroReadOnlyError('submitOrder');
  }

  public async cancelOrder(orderId: string): Promise<boolean> {
    console.warn('[TradeZero Adapter] Order cancellation blocked (read-only milestone).', orderId);
    throw new TradeZeroReadOnlyError('cancelOrder');
  }

  public async modifyOrder(
    orderId: string,
    changes: Partial<Pick<Order, 'quantity' | 'limitPrice' | 'stopPrice'>>
  ): Promise<Order> {
    console.warn('[TradeZero Adapter] Order modification blocked (read-only milestone).', orderId, changes);
    throw new TradeZeroReadOnlyError('modifyOrder');
  }

  /** Cached values from the last successful backend reads (no network call). */
  public getLastSnapshot(): TzConnectionSnapshot | null {
    return this.lastSnapshot;
  }

  public getLastBalance(): AccountBalance | null {
    return this.lastBalance;
  }

  public getLastPositions(): Position[] {
    return [...this.lastPositions];
  }

  public getLastOrders(): Order[] {
    return [...this.lastOrders];
  }

  // Event subscription management
  public onConnectionChange(callback: ConnectionChangeCallback): () => void {
    this.connectionListeners.add(callback);
    return () => this.connectionListeners.delete(callback);
  }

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

  private notifyConnectionChange(): void {
    const status = this.getStatus();
    this.connectionListeners.forEach((listener) => listener(status));
  }

  private notifyOrderUpdateList(): void {
    this.lastOrders.forEach((order) => this.orderUpdateListeners.forEach((listener) => listener(order)));
  }

  private notifyPositionChange(): void {
    this.positionListeners.forEach((listener) => listener(this.lastPositions));
  }
}