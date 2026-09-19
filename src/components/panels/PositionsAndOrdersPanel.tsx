/**
 * Paper Party — Positions, Orders & Account Dock Panel
 * 
 * Bottom multi-tab terminal dock:
 * - Active Positions (Quantity, Side, Entry, Mark, Unrealized & Realized P&L)
 * - Open / Pending Orders (Status, Limits, Stops, Time)
 * - Account & Margin (Day Trading Buying Power, Cash, Equity, Day P&L, Max Loss Guard)
 * - System Audit & Reconciliation Log
 */

import React, { useState } from 'react';
import {
  DollarSign,
  FileText,
  List,
  Shield,
  TrendingUp,
} from 'lucide-react';
import { AccountBalance, Order, Position } from '../../types/trading';

interface PositionsAndOrdersPanelProps {
  positions: Position[];
  orders: Order[];
  account: AccountBalance;
  logs: Array<{ timestamp: string; category: string; message: string }>;
  demoMode?: boolean;
  brokerMessage?: string;
}

export const PositionsAndOrdersPanel: React.FC<PositionsAndOrdersPanelProps> = ({
  positions,
  orders,
  account,
  logs,
  demoMode = true,
  brokerMessage,
}) => {
  const [activeTab, setActiveTab] = useState<'positions' | 'orders' | 'account' | 'logs'>('positions');

  return (
    <div className="bottom-panel">
      {/* Dock Tab Bar */}
      <div className="tab-bar">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'positions' ? 'active' : ''}`}
          onClick={() => setActiveTab('positions')}
        >
          <TrendingUp size={12} />
          <span>POSITIONS ({positions.length})</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'orders' ? 'active' : ''}`}
          onClick={() => setActiveTab('orders')}
        >
          <List size={12} />
          <span>OPEN ORDERS ({orders.length})</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'account' ? 'active' : ''}`}
          onClick={() => setActiveTab('account')}
        >
          <DollarSign size={12} />
          <span>ACCOUNT & RISK</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => setActiveTab('logs')}
        >
          <FileText size={12} />
          <span>SYSTEM LOGS ({logs.length})</span>
        </button>

        {demoMode ? (
          <span
            title="Real broker data requires a verified TradeZero Paper connection"
            className="status-pill font-mono"
            style={{ marginLeft: 'auto', color: 'var(--color-paper)', fontSize: '10px' }}
          >
            DEMO DATA MODE
          </span>
        ) : (
          <span
            className="status-pill font-mono"
            style={{ marginLeft: 'auto', color: 'var(--color-green)', fontSize: '10px' }}
          >
            LIVE PAPER DATA (READ-ONLY)
          </span>
        )}
      </div>

      {demoMode && brokerMessage ? (
        <div
          title="TradeZero backend message"
          style={{
            padding: '4px 12px',
            fontSize: '11px',
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
            borderBottom: '1px solid var(--border-dim)',
          }}
        >
          BROKER: {brokerMessage}
        </div>
      ) : null}

      {/* Dock Tab Content */}
      <div style={{ flex: 1, overflow: 'auto' }}>
        {activeTab === 'positions' && (
          <table className="terminal-table">
            <thead>
              <tr>
                <th>SYMBOL</th>
                <th>SIDE</th>
                <th>SHARES</th>
                <th>AVG ENTRY</th>
                <th>MARK</th>
                <th>UNREALIZED P&L ($)</th>
                <th>UNREALIZED P&L (%)</th>
                <th>REALIZED TODAY</th>
                <th>ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {positions.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px' }}>
                    {demoMode
                      ? 'NO DATA — DEMO MODE (connect to TradeZero Paper for real positions)'
                      : 'NO OPEN POSITIONS'}
                  </td>
                </tr>
              ) : (
                positions.map((pos) => {
                  const isPositive = pos.unrealizedPnL >= 0;
                  return (
                    <tr key={pos.symbol}>
                      <td style={{ fontWeight: 800 }}>{pos.symbol}</td>
                      <td>
                        <span className={pos.side === 'LONG' ? 'badge-long' : 'badge-short'}>
                          {pos.side}
                        </span>
                      </td>
                      <td>{pos.quantity}</td>
                      <td>${pos.averageEntryPrice.toFixed(2)}</td>
                      <td>${pos.currentPrice.toFixed(2)}</td>
                      <td className={isPositive ? 'positive' : 'negative'} style={{ fontWeight: 700 }}>
                        {isPositive ? '+' : ''}${pos.unrealizedPnL.toFixed(2)}
                      </td>
                      <td className={isPositive ? 'positive' : 'negative'}>
                        {isPositive ? '+' : ''}{pos.unrealizedPnLPercent.toFixed(2)}%
                      </td>
                      <td>${pos.realizedPnLToday.toFixed(2)}</td>
                      <td>
                        <button
                          type="button"
                          className="adjust-btn"
                          style={{ padding: '2px 5px', marginRight: '4px' }}
                        >
                          50%
                        </button>
                        <button
                          type="button"
                          className="adjust-btn flatten"
                          style={{ padding: '2px 5px' }}
                        >
                          FLATTEN
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {activeTab === 'orders' && (
          <table className="terminal-table">
            <thead>
              <tr>
                <th>ORDER ID</th>
                <th>SYMBOL</th>
                <th>SIDE</th>
                <th>TYPE</th>
                <th>QUANTITY</th>
                <th>LIMIT</th>
                <th>STOP</th>
                <th>STATUS</th>
                <th>TIME</th>
                <th>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={10} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px' }}>
                    {demoMode
                      ? 'NO DATA — DEMO MODE (connect to TradeZero Paper for real working orders)'
                      : 'NO WORKING ORDERS'}
                  </td>
                </tr>
              ) : (
                orders.map((ord) => (
                  <tr key={ord.id}>
                    <td>{ord.id}</td>
                    <td style={{ fontWeight: 700 }}>{ord.symbol}</td>
                    <td>
                      <span className={ord.side === 'BUY' ? 'badge-long' : 'badge-short'}>
                        {ord.side}
                      </span>
                    </td>
                    <td>{ord.type}</td>
                    <td>{ord.quantity}</td>
                    <td>{ord.limitPrice ? `$${ord.limitPrice.toFixed(2)}` : '—'}</td>
                    <td>{ord.stopPrice ? `$${ord.stopPrice.toFixed(2)}` : '—'}</td>
                    <td>{ord.status}</td>
                    <td>{new Date(ord.createdAt).toLocaleTimeString()}</td>
                    <td>
                      <button
                        type="button"
                        className="adjust-btn"
                        style={{ padding: '2px 6px', color: 'var(--color-red)', opacity: 0.5 }}
                        title="Read-only milestone — order cancellation disabled"
                      >
                        CANCEL
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {activeTab === 'account' && (
          <div style={{ padding: '16px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
            <div className="risk-calc-box">
              <span className="stat-label">ACCOUNT ENVIRONMENT:</span>
              <div style={{ color: demoMode ? 'var(--color-paper)' : 'var(--color-green)', fontWeight: 800, fontSize: '13px', marginTop: '4px' }}>
                {demoMode ? 'TRADEZERO PAPER — DEMO VALUES' : 'TRADEZERO PAPER — VERIFIED (READ-ONLY)'}
              </div>
            </div>

            <div className="risk-calc-box">
              <span className="stat-label">ACCOUNT ID:</span>
              <div className="font-mono" style={{ fontSize: '14px', fontWeight: 800, marginTop: '4px' }}>
                {account.accountId}
              </div>
            </div>

            <div className="risk-calc-box">
              <span className="stat-label">TOTAL EQUITY:</span>
              <div className="font-mono" style={{ fontSize: '16px', fontWeight: 800, marginTop: '4px' }}>
                ${account.equity.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
            </div>

            <div className="risk-calc-box">
              <span className="stat-label">DAY TRADING BUYING POWER (4:1):</span>
              <div className="font-mono" style={{ fontSize: '16px', fontWeight: 800, color: 'var(--color-green)', marginTop: '4px' }}>
                ${account.dayTradingBuyingPower.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
            </div>

            <div className="risk-calc-box">
              <span className="stat-label">TODAY'S REALIZED P&L:</span>
              <div className="font-mono" style={{ fontSize: '16px', fontWeight: 800, marginTop: '4px' }}>
                ${account.dayPnL.toFixed(2)}
              </div>
            </div>

            <div className="risk-calc-box">
              <span className="stat-label">CASH:</span>
              <div className="font-mono" style={{ fontSize: '14px', fontWeight: 700, marginTop: '4px' }}>
                ${account.cash.toLocaleString('en-US', { minimumFractionDigits: 2 })}
              </div>
            </div>

            <div className="risk-calc-box" style={{ borderLeft: '3px solid var(--color-paper)' }}>
              <span className="stat-label" style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <Shield size={12} />
                <span>MAX DAY LOSS GUARD:</span>
              </span>
              <div className="font-mono" style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                $0.00 / $500.00 Limit (0% utilized)
              </div>
            </div>

            <div className="risk-calc-box" style={{ borderLeft: '3px solid var(--color-red)' }}>
              <span className="stat-label">WRITE OPERATIONS:</span>
              <div className="font-mono" style={{ fontSize: '12px', color: 'var(--color-red)', fontWeight: 700, marginTop: '4px' }}>
                DISABLED (READ-ONLY MILESTONE)
              </div>
            </div>
          </div>
        )}

        {activeTab === 'logs' && (
          <table className="terminal-table">
            <thead>
              <tr>
                <th style={{ width: '150px' }}>TIMESTAMP</th>
                <th style={{ width: '130px' }}>SUBSYSTEM</th>
                <th>MESSAGE</th>
              </tr>
            </thead>
            <tbody>
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={3} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px' }}>
                    LOGS EMPTY
                  </td>
                </tr>
              ) : (
                logs.map((log, idx) => (
                  <tr key={idx}>
                    <td style={{ color: 'var(--text-muted)' }}>{log.timestamp}</td>
                    <td style={{ color: 'var(--color-cyan)', fontWeight: 600 }}>{log.category}</td>
                    <td>{log.message}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
