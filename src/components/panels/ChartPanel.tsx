/**
 * Paper Party — Chart Panel
 *
 * High-density candlestick charting workspace fed by real Alpaca bars:
 * - Split views for 1-minute and 5-minute timeframes
 * - Top statistical ribbon displaying VWAP, RVOL, ATR, HOD, LOD, and cumulative Volume
 * - Vector-rendered candlesticks with volume histogram, HOD/LOD guides, and VWAP line
 */

import React from 'react';
import { BarChart2, TrendingUp } from 'lucide-react';
import { CandleBar } from '../../types/marketData';
import { ActiveTickerStats } from '../../types/indicators';

interface ChartStats extends ActiveTickerStats {
  lastPrice: number;
}

interface ChartPanelProps {
  symbol: string;
  live?: boolean;
  feed?: string;
  stats: ActiveTickerStats | null;
  oneMinuteBars: CandleBar[];
  fiveMinuteBars: CandleBar[];
}

const VIEW_W = 500;
const VIEW_H = 240;
const PRICE_TOP = 20;
const PRICE_BOTTOM = 200;
const VOL_BOTTOM = 240;

interface Plot {
  openY: number;
  closeY: number;
  highY: number;
  lowY: number;
  x: number;
  gap: boolean;
}

function buildPlot(bars: CandleBar[], maxCandles: number): { plot: Plot[]; min: number; max: number; maxVolume: number } {
  if (bars.length === 0) return { plot: [], min: 0, max: 0, maxVolume: 0 };
  const recent = bars.slice(-maxCandles);
  let min = Infinity;
  let max = -Infinity;
  let maxVolume = 0;
  for (const b of recent) {
    if (b.low < min) min = b.low;
    if (b.high > max) max = b.high;
    if (b.volume > maxVolume) maxVolume = b.volume;
  }
  const span = max - min;
  const pad = span > 0 ? span * 0.06 : 0.5;
  const lo = min - pad;
  const hi = max + pad;

  const y = (price: number) => PRICE_TOP + ((hi - price) / (hi - lo)) * (PRICE_BOTTOM - PRICE_TOP);
  const step = VIEW_W / (recent.length + 1);

  const plot: Plot[] = recent.map((b, idx) => ({
    openY: y(b.open),
    closeY: y(b.close),
    highY: y(b.high),
    lowY: y(b.low),
    x: step * (idx + 0.5),
    gap: b.close >= b.open,
  }));

  return { plot, min, max, maxVolume };
}

function PriceLabel({ price }: { price: number }) {
  return (
    <text x={VIEW_W - 4} fill="var(--text-muted)" fontSize="8" fontFamily="monospace" textAnchor="end">
      {price >= 1000 ? price.toFixed(0) : price.toFixed(1)}
    </text>
  );
}

function CandleChart({
  bars,
  color,
}: {
  bars: CandleBar[];
  color: string;
}) {
  const { plot, min, max, maxVolume } = buildPlot(bars, 90);
  if (plot.length === 0) {
    return (
      <div className="chart-svg-wrap">
        <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'var(--text-muted)', fontSize: '11px' }}>
          Waiting for Alpaca bars…
        </div>
      </div>
    );
  }

  const volY = (volume: number) => VOL_BOTTOM - (maxVolume > 0 ? (volume / maxVolume) * 34 : 4);
  const priceTicks = [
    min + (max - min) * 0.5,
    min + (max - min) * 0.35,
    min + (max - min) * 0.25,
    min + (max - min) * 0.65,
  ];
  const tickY = (p: number) => PRICE_TOP + ((max - p) / (max - min || 1)) * (PRICE_BOTTOM - PRICE_TOP);

  return (
    <div className="chart-svg-wrap">
      <svg width="100%" height="100%" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none">
        {priceTicks.map((p, i) => (
          <g key={i}>
            <line x1="0" y1={tickY(p)} x2={VIEW_W} y2={tickY(p)} stroke="#181c28" strokeDasharray="3 3" />
            <PriceLabel price={p} />
          </g>
        ))}

        {plot.map((c, idx) => (
          <g key={idx}>
            <line
              x1={c.x}
              y1={c.highY}
              x2={c.x}
              y2={c.lowY}
              stroke={c.gap ? 'var(--color-green)' : 'var(--color-red)'}
              strokeWidth="1.2"
            />
            <rect
              x={c.x - 3.5}
              y={Math.min(c.openY, c.closeY)}
              width="7"
              height={Math.max(1.5, Math.abs(c.closeY - c.openY))}
              fill={c.gap ? 'var(--color-green)' : 'var(--color-red)'}
            />
            <rect
              x={c.x - 3}
              y={volY(bars[bars.length - plot.length + idx].volume)}
              width="6"
              height={VOL_BOTTOM - volY(bars[bars.length - plot.length + idx].volume)}
              fill={c.gap ? 'rgba(0, 200, 83, 0.35)' : 'rgba(255, 59, 48, 0.35)'}
            />
          </g>
        ))}
      </svg>
      <span
        style={{
          position: 'absolute',
          right: '8px',
          bottom: '6px',
          fontSize: '9px',
          fontFamily: 'var(--font-mono)',
          color: 'var(--text-muted)',
        }}
      >
        {color}
      </span>
    </div>
  );
}

export const ChartPanel: React.FC<ChartPanelProps> = ({
  symbol,
  live = false,
  stats,
  oneMinuteBars,
  fiveMinuteBars,
}) => {
  const displayStats: ChartStats | null = stats
    ? {
        ...stats,
        lastPrice:
          oneMinuteBars.length > 0 ? oneMinuteBars[oneMinuteBars.length - 1].close : 0,
      }
    : null;

  const fmt = (value: number | null | undefined, decimals: number, prefix = '') =>
    value === null || value === undefined || !Number.isFinite(value)
      ? '--'
      : `${prefix}${value.toFixed(decimals)}`;

  return (
    <div className="panel" style={{ flex: 1 }}>
      {/* Top Statistical Indicator Ribbon */}
      <div className="stats-ribbon">
        {live ? (
          <span
            title="Real-time Alpaca feed"
            className="status-pill font-mono"
            style={{ fontSize: '9px', color: 'var(--color-green)', padding: '1px 6px' }}
          >
            LIVE
          </span>
        ) : (
          <span
            title="Alpaca backend in standby"
            className="status-pill font-mono"
            style={{ fontSize: '9px', color: 'var(--color-paper)', padding: '1px 6px' }}
          >
            STANDBY
          </span>
        )}
        <div className="stat-item">
          <span className="stat-label">SYM:</span>
          <span className="stat-value" style={{ color: 'var(--color-cyan)', fontWeight: 800 }}>
            {symbol}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">LAST:</span>
          <span className="stat-value font-mono">${fmt(displayStats?.lastPrice, 2)}</span>
        </div>
        <div className="stat-item">
          <span className="stat-label">VWAP:</span>
          <span className="stat-value font-mono" style={{ color: '#f59e0b' }}>
            ${fmt(displayStats?.vwap, 2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">RVOL:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-green)' }}>
            {displayStats?.rvol !== null && displayStats?.rvol !== undefined
              ? `${displayStats.rvol.toFixed(2)}x`
              : 'N/A'}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">ATR (14):</span>
          <span className="stat-value font-mono">${fmt(displayStats?.atr, 2)}</span>
        </div>
        <div className="stat-item">
          <span className="stat-label">HOD:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-green)' }}>
            ${fmt(displayStats?.hod, 2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">LOD:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-red)' }}>
            ${fmt(displayStats?.lod, 2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">VOL:</span>
          <span className="stat-value font-mono">
            {displayStats ? displayStats.totalVolume.toLocaleString() : '--'}
          </span>
        </div>
      </div>

      {/* Dual Timeframe Chart Split */}
      <div className="chart-container">
        {/* 1-Minute Chart */}
        <div className="chart-pane">
          <div className="chart-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
              <TrendingUp size={12} style={{ color: 'var(--color-cyan)' }} />
              <span style={{ fontWeight: 700 }}>{symbol} — 1 MINUTE</span>
            </div>
            <span style={{ color: 'var(--text-muted)' }}>INTRADAY TAPE</span>
          </div>
          <CandleChart bars={oneMinuteBars} color="1m" />
        </div>

        {/* 5-Minute Chart */}
        <div className="chart-pane">
          <div className="chart-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
              <BarChart2 size={12} style={{ color: 'var(--color-cyan)' }} />
              <span style={{ fontWeight: 700 }}>{symbol} — 5 MINUTE</span>
            </div>
            <span style={{ color: 'var(--text-muted)' }}>MACRO CONTEXT</span>
          </div>
          <CandleChart bars={fiveMinuteBars} color="5m" />
        </div>
      </div>
    </div>
  );
};