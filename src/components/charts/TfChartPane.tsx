/**
 * Paper Party — Timeframe Chart Pane (M5)
 *
 * Framed reusable pane for one of the three workspace charts (DAILY / 10 MINUTE /
 * 1 MINUTE). Shows an honest state (symbol prompt / loading / unavailable) and renders
 * the memoized `CandleChart` only when real bars exist.
 */

import React from 'react';
import { Activity, BarChart2, Calendar, TrendingUp } from 'lucide-react';
import type { CandleBar, CapabilitySupply } from '../../types/marketData';
import { CandleChart } from '../charts/CandleChart';
import { CapabilityPill } from '../panels/CapabilityPill';

interface TfChartPaneProps {
  /** Display title, e.g. 'DAILY', '10 MINUTE', '1 MINUTE'. */
  title: string;
  /** Honest provenance line, e.g. 'DERIVED FROM 1M' — never claims a fake feed. */
  subtitle: string;
  symbol: string;
  loading: boolean;
  bars: CandleBar[];
  supplyItem: CapabilitySupply | null;
}

const TIMEFRAME_ICON: Record<string, React.ReactNode> = {
  DAILY: <Calendar size={12} style={{ color: 'var(--color-cyan)' }} />,
  '10 MINUTE': <BarChart2 size={12} style={{ color: 'var(--color-cyan)' }} />,
  '1 MINUTE': <TrendingUp size={12} style={{ color: 'var(--color-cyan)' }} />,
};

export const TfChartPane: React.FC<TfChartPaneProps> = ({
  title,
  subtitle,
  symbol,
  loading,
  bars,
  supplyItem,
}) => (
  <div className="chart-pane">
    <div className="chart-header chart-header-ws">
      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
        {TIMEFRAME_ICON[title] ?? <Activity size={12} style={{ color: 'var(--color-cyan)' }} />}
        <span style={{ fontWeight: 700 }}>
          {symbol ? `${symbol} — ${title}` : title}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <span style={{ color: 'var(--text-muted)', fontSize: '9px' }}>{subtitle}</span>
        {symbol ? <CapabilityPill item={supplyItem} /> : null}
      </div>
    </div>
    <PaneBody symbol={symbol} title={title} loading={loading} bars={bars} supplyItem={supplyItem} />
  </div>
);

const PaneBody: React.FC<{
  symbol: string;
  title: string;
  loading: boolean;
  bars: CandleBar[];
  supplyItem: CapabilitySupply | null;
}> = ({ symbol, title, loading, bars, supplyItem }) => {
  if (!symbol) {
    return <StateOverlay tone="muted" text="ENTER SYMBOL" />;
  }
  if (loading) {
    return <StateOverlay tone="cyan" text="LOADING…" />;
  }
  if (bars.length === 0) {
    const unavailable = !supplyItem || supplyItem.quality === 'UNAVAILABLE';
    return (
      <StateOverlay
        tone={unavailable ? 'red' : 'muted'}
        text={unavailable ? 'UNAVAILABLE' : 'NO DATA'}
      />
    );
  }
  return (
    <CandleChart
      key={symbol}
      symbol={symbol}
      bars={bars}
      label={title}
    />
  );
};

const StateOverlay: React.FC<{ tone: 'muted' | 'cyan' | 'red'; text: string }> = ({ tone, text }) => {
  const color =
    tone === 'cyan'
      ? 'var(--color-cyan)'
      : tone === 'red'
        ? 'var(--color-red)'
        : 'var(--text-muted)';
  return (
    <div className="chart-svg-wrap">
      <div
        style={{
          display: 'grid',
          placeItems: 'center',
          height: '100%',
          color,
          fontSize: '11px',
          fontFamily: 'var(--font-mono)',
          letterSpacing: '0.08em',
        }}
      >
        {text}
      </div>
    </div>
  );
};