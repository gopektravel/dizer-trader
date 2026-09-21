/**
 * Paper Party — Level 1 Quote Tape (M5)
 *
 * Full-width top tape: last price / change vs. previous close, bid/ask with sizes,
 * spread, day high/low, volume — all from the normalized `Level1Quote`. Honest
 * states: waiting for a symbol, loading, or UNAVAILABLE when no supplier delivers
 * quotes for this symbol.
 */

import React from 'react';
import type { CapabilitySupply, Level1Quote } from '../../types/marketData';
import { CapabilityPill } from './CapabilityPill';

interface Level1QuotePanelProps {
  symbol: string;
  loading: boolean;
  quote: Level1Quote | null;
  supplyItem: CapabilitySupply | null;
}

export const Level1QuotePanel: React.FC<Level1QuotePanelProps> = ({
  symbol,
  loading,
  quote,
  supplyItem,
}) => {
  const last =
    quote && symbol ? quote.last : null;
  const prevClose = quote && symbol ? quote.previousClose : null;
  const direction = last !== null && prevClose !== null ? Math.sign(last - prevClose) : 0;
  const lastColor =
    direction > 0
      ? 'var(--color-green)'
      : direction < 0
        ? 'var(--color-red)'
        : 'var(--text-primary)';

  return (
    <div className="l1-tape panel">
      <div className="l1-tape-inner">
        <div className="l1-symbol font-mono">
          {symbol || '—'}
        </div>

        <div className="l1-cell l1-last">
          <span className="l1-label">LAST</span>
          <span className="l1-value l1-last-value font-mono" style={{ color: lastColor }}>
            {last !== null ? formatPrice(last) : (loading ? '…' : '--')}
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">CHG</span>
          <span
            className="l1-value font-mono"
            style={{ color: direction > 0 ? 'var(--color-green)' : direction < 0 ? 'var(--color-red)' : 'var(--text-primary)' }}
          >
            {quote && symbol ? `${direction > 0 ? '+' : ''}${quote.changeAmount.toFixed(2)}` : '--'}
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">%</span>
          <span
            className="l1-value font-mono"
            style={{ color: direction > 0 ? 'var(--color-green)' : direction < 0 ? 'var(--color-red)' : 'var(--text-primary)' }}
          >
            {quote && symbol ? `${direction > 0 ? '+' : ''}${quote.changePercent.toFixed(2)}%` : '--'}
          </span>
        </div>

        <div className="l1-cell l1-bidask">
          <span className="l1-label">BID</span>
          <span className="l1-value font-mono l1-bid">
            {quote && symbol ? formatPrice(quote.bid) : '--'}
            <span className="l1-size"> x{quote && symbol ? quote.bidSize.toLocaleString() : '–'}</span>
          </span>
        </div>

        <div className="l1-cell l1-bidask">
          <span className="l1-label">ASK</span>
          <span className="l1-value font-mono l1-ask">
            {quote && symbol ? formatPrice(quote.ask) : '--'}
            <span className="l1-size"> x{quote && symbol ? quote.askSize.toLocaleString() : '–'}</span>
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">SPRD</span>
          <span className="l1-value font-mono">
            {quote && symbol ? quote.spread.toFixed(2) : '--'}
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">HIGH</span>
          <span className="l1-value font-mono" style={{ color: 'var(--color-green)' }}>
            {quote && symbol ? formatPrice(quote.dayHigh) : '--'}
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">LOW</span>
          <span className="l1-value font-mono" style={{ color: 'var(--color-red)' }}>
            {quote && symbol ? formatPrice(quote.dayLow) : '--'}
          </span>
        </div>

        <div className="l1-cell">
          <span className="l1-label">VOL</span>
          <span className="l1-value font-mono">
            {quote && symbol ? (quote.volumeToday ?? 0).toLocaleString() : '--'}
          </span>
        </div>

        <div className="l1-pill">
          {symbol ? <CapabilityPill item={supplyItem} /> : null}
        </div>
      </div>
    </div>
  );
};

function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '--';
  if (price >= 1000) return price.toFixed(0);
  if (price >= 100) return price.toFixed(2);
  return price.toFixed(3);
}