/**
 * Paper Party — Time & Sales Panel (M5)
 *
 * Scrolling, newest-first print feed fed strictly from the manager's bounded
 * `getTradePrints()` buffer (real provider prints only — never synthesized).
 * The header shows which provider supplied the prints and an honest status pill
 * for the `trades` capability.
 */

import React, { useMemo } from 'react';
import { Activity } from 'lucide-react';
import type { CapabilitySupply, MarketDataTrade } from '../../types/marketData';
import { CapabilityPill } from './CapabilityPill';

interface TimeAndSalesPanelProps {
  symbol: string;
  loading: boolean;
  trades: MarketDataTrade[];
  supplyItem: CapabilitySupply | null;
}

const VISIBLE_PRINTS = 300;

export const TimeAndSalesPanel: React.FC<TimeAndSalesPanelProps> = ({
  symbol,
  loading,
  trades,
  supplyItem,
}) => {
  const rows = useMemo(
    () => (symbol ? trades.slice(-VISIBLE_PRINTS).reverse() : []),
    [symbol, trades]
  );

  return (
    <div className="panel tns-panel">
      <div className="panel-header">
        <div className="title">
          <Activity size={12} style={{ color: 'var(--color-cyan)' }} />
          <span>TIME &amp; SALES — {symbol || 'NO SYMBOL'}</span>
          <span style={{ color: 'var(--text-muted)', fontSize: '9px' }}>
            via {supplyItem?.supplier ?? '—'}
          </span>
        </div>
        {symbol ? <CapabilityPill item={supplyItem} /> : null}
      </div>

      <div className="tns-body">
        {!symbol ? (
          <EmptyState tone="muted" text="ENTER SYMBOL" />
        ) : loading ? (
          <EmptyState tone="cyan" text="LOADING…" />
        ) : rows.length === 0 ? (
          <EmptyState
            tone={!supplyItem || supplyItem.quality === 'UNAVAILABLE' ? 'red' : 'muted'}
            text={!supplyItem || supplyItem.quality === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'WAITING FOR PRINTS'}
          />
        ) : (
          <table className="terminal-table tns-table">
            <thead>
              <tr>
                <th style={{ width: '90px' }}>TIME</th>
                <th className="tns-right">PRICE</th>
                <th className="tns-right">SIZE</th>
                <th style={{ width: '48px' }}>EX</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((trade, idx) => (
                <tr key={idx} className="tns-row">
                  <td className="tns-time">{formatTime(trade.timestamp)}</td>
                  <td className="tns-right tns-price">{formatPrice(trade.price)}</td>
                  <td className="tns-right tns-size">{trade.size.toLocaleString()}</td>
                  <td className="tns-ex" title={exTitle(trade)}>
                    {trade.exchange ?? '--'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

const EmptyState: React.FC<{ tone: 'muted' | 'cyan' | 'red'; text: string }> = ({ tone, text }) => {
  const color =
    tone === 'cyan' ? 'var(--color-cyan)' : tone === 'red' ? 'var(--color-red)' : 'var(--text-muted)';
  return (
    <div style={{ display: 'grid', placeItems: 'center', height: '100%', color, fontSize: '11px', fontFamily: 'var(--font-mono)', letterSpacing: '0.08em' }}>
      {text}
    </div>
  );
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatPrice(p: number): string {
  if (!Number.isFinite(p)) return '--';
  if (p >= 1000) return p.toFixed(0);
  if (p >= 100) return p.toFixed(2);
  return p.toFixed(3);
}

function exTitle(trade: MarketDataTrade): string | undefined {
  const parts: string[] = [];
  if (trade.condition) parts.push(`Condition: ${trade.condition}`);
  if (trade.direction !== undefined && trade.direction !== null) {
    parts.push(`Dir: ${trade.direction}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}