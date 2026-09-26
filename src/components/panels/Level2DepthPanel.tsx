/**
 * Paper Party — Level 2 Depth (DOM) Panel (M5)
 *
 * Order-book rendering gated strictly on a REAL `Level2Depth` snapshot supplied by a
 * provider that honestly declares `depth` (Moomoo/OpenD in M5). Asks render closest-
 * first above the price strip, bids closest-first below; best ask/bid are highlighted.
 * When no L2 book exists, the panel says so honestly — it never derives a book from
 * the Level 1 tape and never pretends Webull/Alpaca supply depth.
 */

import React, { useMemo } from 'react';
import { Layers } from 'lucide-react';
import type { CapabilitySupply, Level2Depth, Level2OrderBookEntry } from '../../types/marketData';
import { CapabilityPill } from './CapabilityPill';

interface Level2DepthPanelProps {
  symbol: string;
  loading: boolean;
  depth: Level2Depth | null;
  supplyItem: CapabilitySupply | null;
}

export const Level2DepthPanel: React.FC<Level2DepthPanelProps> = ({
  symbol,
  loading,
  depth,
  supplyItem,
}) => {
  const asks = useMemo<Level2OrderBookEntry[]>(
    () => (depth ? [...depth.asks].sort((a, b) => a.price - b.price).slice(0, 12) : []),
    [depth]
  );
  const bids = useMemo<Level2OrderBookEntry[]>(
    () => (depth ? [...depth.bids].sort((a, b) => b.price - a.price).slice(0, 12) : []),
    [depth]
  );
  const bestAsk = asks.length > 0 ? asks[0].price : null;
  const bestBid = bids.length > 0 ? bids[0].price : null;

  return (
    <div className="panel l2-panel">
      <div className="panel-header">
        <div className="title">
          <Layers size={12} style={{ color: 'var(--color-cyan)' }} />
          <span>LEVEL 2 — {symbol || 'NO SYMBOL'}</span>
          <span style={{ color: 'var(--text-muted)', fontSize: '9px' }}>
            {depth && depth.source
              ? `via ${depth.source}${depth.timestamp ? ` · ${lastUpdateLabel(depth.timestamp)}` : ''}`
              : '—'}
          </span>
        </div>
        {symbol ? <CapabilityPill item={supplyItem} /> : null}
      </div>

      <div className="l2-body">
        {!symbol ? (
          <State tone="muted" text="ENTER SYMBOL" />
        ) : loading ? (
          <State tone="cyan" text="LOADING…" />
        ) : !depth ? (
          <State
            tone={
              !supplyItem || supplyItem.quality === 'UNAVAILABLE' || supplyItem.errorMessage
                ? 'red'
                : 'muted'
            }
            text={
              !supplyItem || supplyItem.quality === 'UNAVAILABLE'
                ? 'L2 UNAVAILABLE'
                : supplyItem.errorMessage
                  ? 'L2 ERROR'
                  : 'WAITING FOR BOOK'
            }
          />
        ) : depth.asks.length === 0 && depth.bids.length === 0 ? (
          <State tone="muted" text="BOOK EMPTY" />
        ) : (
          <div className="l2-book">
            <div className="l2-cols">
              <span>PRICE</span>
              <span className="l2-cols-right">SIZE</span>
              <span className="l2-cols-right">ORD</span>
            </div>

            {asks.map((entry, idx) => (
              <L2Row
                key={`a${idx}`}
                entry={entry}
                side="ask"
                best={entry.price === bestAsk}
              />
            ))}

            <div className="l2-mid">
              <span className="l2-mid-price">
                {asks.length > 0 && bids.length > 0
                  ? formatPrice((asks[0].price + bids[0].price) / 2)
                  : '--'}
              </span>
              <span className="l2-mid-spread">
                {asks.length > 0 && bids.length > 0
                  ? `SPREAD ${formatPrice(asks[0].price - bids[0].price)}`
                  : ''}
              </span>
            </div>

            {bids.map((entry, idx) => (
              <L2Row
                key={`b${idx}`}
                entry={entry}
                side="bid"
                best={entry.price === bestBid}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const L2Row: React.FC<{
  entry: Level2OrderBookEntry;
  side: 'ask' | 'bid';
  best: boolean;
}> = ({ entry, side, best }) => (
  <div className={`l2-row ${side}${best ? ' best' : ''}`}>
    <span className="l2-price">{formatPrice(entry.price)}</span>
    <span className="l2-size">{entry.size.toLocaleString()}</span>
    <span className="l2-orders">{entry.orderCount !== undefined ? entry.orderCount : '–'}</span>
  </div>
);

const State: React.FC<{ tone: 'muted' | 'cyan' | 'red'; text: string }> = ({ tone, text }) => {
  const color =
    tone === 'cyan' ? 'var(--color-cyan)' : tone === 'red' ? 'var(--color-red)' : 'var(--text-muted)';
  return (
    <div style={{ display: 'grid', placeItems: 'center', height: '100%', color, fontSize: '11px', fontFamily: 'var(--font-mono)', letterSpacing: '0.08em', padding: '0 12px', textAlign: 'center' }}>
      {text}
    </div>
  );
};

function formatPrice(p: number): string {
  if (!Number.isFinite(p)) return '--';
  if (p >= 1000) return p.toFixed(0);
  if (p >= 100) return p.toFixed(2);
  return p.toFixed(3);
}

function lastUpdateLabel(ts: number): string {
  const ageSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (ageSec < 60) return `updated ${ageSec}s ago`;
  if (ageSec < 3600) return `updated ${Math.floor(ageSec / 60)}m ago`;
  return `updated ${Math.floor(ageSec / 3600)}h ago`;
}