/**
 * Paper Party — Level 1 Quote Panel
 *
 * Displays top-of-book market data from the Alpaca backend:
 * - Real-time Bid / Ask prices and sizes (normalized to shares)
 * - Spread in dollar cents
 * - Day range visual meter with HOD / LOD boundaries
 * - Prior close, net change, and percentage
 */

import React from 'react';
import { Layers } from 'lucide-react';
import { Level1Quote } from '../../types/marketData';

interface QuotePanelProps {
  quote: Level1Quote | null;
  live?: boolean;
  feed?: string;
}

export const QuotePanel: React.FC<QuotePanelProps> = ({ quote, live = false, feed = 'IEX' }) => {
  if (!quote) {
    return (
      <div className="panel" style={{ height: 'auto', minHeight: '190px' }}>
        <div className="panel-header">
          <div className="title font-mono">
            <Layers size={13} style={{ color: 'var(--color-cyan)' }} />
            <span>LEVEL 1 QUOTE — …</span>
          </div>
          <span className="font-mono" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
            {feed} / BBO
          </span>
          {!live ? (
            <span
              title="Waiting for the first Alpaca quote event"
              className="status-pill font-mono"
              style={{ fontSize: '9px', color: 'var(--color-paper)', padding: '1px 6px' }}
            >
              STANDBY
            </span>
          ) : null}
        </div>
        <div className="panel-body" style={{ padding: '8px', color: 'var(--text-muted)' }}>
          Waiting for Alpaca data… configure ALPACA_API_KEY / ALPACA_SECRET_KEY in .env.
        </div>
      </div>
    );
  }

  const isPositive = quote.changeAmount >= 0;
  const spreadCents = (quote.spread * 100).toFixed(0);

  // Day range calculation percentage
  const rangeSpan = Math.max(0.01, quote.dayHigh - quote.dayLow);
  const currentPos = Math.min(100, Math.max(0, ((quote.last - quote.dayLow) / rangeSpan) * 100));

  return (
    <div className="panel" style={{ height: 'auto', minHeight: '190px' }}>
      <div className="panel-header">
        <div className="title font-mono">
          <Layers size={13} style={{ color: 'var(--color-cyan)' }} />
          <span>LEVEL 1 QUOTE — {quote.symbol}</span>
        </div>
        <span className="font-mono" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
          {feed} / BBO
        </span>
        {live ? (
          <span
            title="Live Level 1 quote streamed by the Alpaca backend"
            className="status-pill font-mono"
            style={{ fontSize: '9px', color: 'var(--color-green)', padding: '1px 6px' }}
          >
            LIVE
          </span>
        ) : (
          <span
            title="Waiting for Alpaca connectivity"
            className="status-pill font-mono"
            style={{ fontSize: '9px', color: 'var(--color-paper)', padding: '1px 6px' }}
          >
            STANDBY
          </span>
        )}
      </div>

      <div className="panel-body" style={{ padding: '8px' }}>
        {/* Bid / Ask Price & Size Grid */}
        <div className="quote-grid">
          {/* Bid Box */}
          <div className="quote-box bid">
            <div className="label">BID</div>
            <div className="price font-mono">${quote.bid.toFixed(2)}</div>
            <div className="size font-mono">{quote.bidSize.toLocaleString()} shares</div>
          </div>

          {/* Ask Box */}
          <div className="quote-box ask">
            <div className="label">ASK</div>
            <div className="price font-mono">${quote.ask.toFixed(2)}</div>
            <div className="size font-mono">{quote.askSize.toLocaleString()} shares</div>
          </div>
        </div>

        {/* Spread Bar */}
        <div className="spread-bar">
          <span style={{ color: 'var(--text-secondary)' }}>SPREAD</span>
          <span style={{ color: '#ffffff', fontWeight: 700 }}>
            ${quote.spread.toFixed(2)} ({spreadCents}¢)
          </span>
          <span className={isPositive ? 'positive' : 'negative'} style={{ fontWeight: 700 }}>
            {isPositive ? '+' : ''}{quote.changeAmount.toFixed(2)} ({quote.changePercent.toFixed(2)}%)
          </span>
        </div>

        {/* Intraday Range Meter */}
        <div style={{ margin: '4px 0 8px 0' }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '9px',
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-muted)',
              marginBottom: '3px',
            }}
          >
            <span>L: ${quote.dayLow.toFixed(2)}</span>
            <span style={{ color: 'var(--text-primary)', fontWeight: 700 }}>${quote.last.toFixed(2)}</span>
            <span>H: ${quote.dayHigh.toFixed(2)}</span>
          </div>

          <div
            style={{
              height: '4px',
              background: 'var(--bg-input)',
              borderRadius: '2px',
              position: 'relative',
              overflow: 'hidden',
              border: '1px solid var(--border-dim)',
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: `${currentPos}%`,
                background: isPositive ? 'var(--color-green)' : 'var(--color-red)',
                opacity: 0.6,
              }}
            />
          </div>
        </div>

        {/* Additional Level 1 Statistics */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '4px',
            fontSize: '10px',
            fontFamily: 'var(--font-mono)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)' }}>
            <span>OPEN:</span>
            <span style={{ color: 'var(--text-primary)' }}>${quote.dayOpen.toFixed(2)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)' }}>
            <span>PREV CLOSE:</span>
            <span style={{ color: 'var(--text-primary)' }}>${quote.previousClose.toFixed(2)}</span>
          </div>
        </div>
      </div>
    </div>
  );
};