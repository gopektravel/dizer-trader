/**
 * Paper Party — Chart Panel
 * 
 * High-density candlestick charting workspace:
 * - Split views for 1-minute and 5-minute timeframes
 * - Top statistical ribbon displaying VWAP, RVOL, ATR, HOD, LOD, and cumulative Volume
 * - Vector-rendered technical candlesticks with volume histogram and VWAP overlay
 */

import React from 'react';
import { BarChart2, TrendingUp } from 'lucide-react';

interface ChartPanelProps {
  symbol: string;
  demoMode?: boolean;
  stats: {
    vwap: number;
    rvol: number;
    atr: number;
    hod: number;
    lod: number;
    volume: number;
    lastPrice: number;
  };
}

export const ChartPanel: React.FC<ChartPanelProps> = ({ symbol, stats, demoMode = true }) => {
  return (
    <div className="panel" style={{ flex: 1 }}>
      {/* Top Statistical Indicator Ribbon */}
      <div className="stats-ribbon">
        {demoMode ? (
          <span
            title="Placeholder chart — real market data arrives in the market-data milestone"
            className="status-pill font-mono"
            style={{ fontSize: '9px', color: 'var(--color-paper)', padding: '1px 6px' }}
          >
            DEMO CHART
          </span>
        ) : null}
        <div className="stat-item">
          <span className="stat-label">SYM:</span>
          <span className="stat-value" style={{ color: 'var(--color-cyan)', fontWeight: 800 }}>
            {symbol}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">LAST:</span>
          <span className="stat-value font-mono">${stats.lastPrice.toFixed(2)}</span>
        </div>
        <div className="stat-item">
          <span className="stat-label">VWAP:</span>
          <span className="stat-value font-mono" style={{ color: '#f59e0b' }}>
            ${stats.vwap.toFixed(2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">RVOL:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-green)' }}>
            {stats.rvol.toFixed(2)}x
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">ATR (14):</span>
          <span className="stat-value font-mono">${stats.atr.toFixed(2)}</span>
        </div>
        <div className="stat-item">
          <span className="stat-label">HOD:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-green)' }}>
            ${stats.hod.toFixed(2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">LOD:</span>
          <span className="stat-value font-mono" style={{ color: 'var(--color-red)' }}>
            ${stats.lod.toFixed(2)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">VOL:</span>
          <span className="stat-value font-mono">{stats.volume.toLocaleString()}</span>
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

          <div className="chart-svg-wrap">
            <svg width="100%" height="100%" viewBox="0 0 500 240" preserveAspectRatio="none">
              {/* Horizontal Gridlines */}
              <line x1="0" y1="40" x2="500" y2="40" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="90" x2="500" y2="90" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="140" x2="500" y2="140" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="190" x2="500" y2="190" stroke="#181c28" strokeDasharray="3 3" />

              {/* HOD Reference Line */}
              <line x1="0" y1="35" x2="500" y2="35" stroke="rgba(0, 200, 83, 0.4)" strokeDasharray="4 2" />
              <text x="440" y="32" fill="var(--color-green)" fontSize="9" fontFamily="monospace">HOD {stats.hod}</text>

              {/* LOD Reference Line */}
              <line x1="0" y1="205" x2="500" y2="205" stroke="rgba(255, 59, 48, 0.4)" strokeDasharray="4 2" />
              <text x="440" y="217" fill="var(--color-red)" fontSize="9" fontFamily="monospace">LOD {stats.lod}</text>

              {/* VWAP Curved Trend Line */}
              <path
                d="M 10 135 Q 120 120 220 115 T 350 110 T 490 108"
                fill="none"
                stroke="#f59e0b"
                strokeWidth="1.5"
                strokeDasharray="2 1"
              />

              {/* Stylized Candlesticks (1-minute pace) */}
              {[
                { x: 25, o: 140, c: 125, h: 120, l: 145, g: true },
                { x: 55, o: 125, c: 110, h: 105, l: 130, g: true },
                { x: 85, o: 110, c: 118, h: 105, l: 122, g: false },
                { x: 115, o: 118, c: 95, h: 90, l: 120, g: true },
                { x: 145, o: 95, c: 80, h: 75, l: 100, g: true },
                { x: 175, o: 80, c: 88, h: 78, l: 92, g: false },
                { x: 205, o: 88, c: 70, h: 65, l: 90, g: true },
                { x: 235, o: 70, c: 78, h: 68, l: 82, g: false },
                { x: 265, o: 78, c: 62, h: 58, l: 82, g: true },
                { x: 295, o: 62, c: 55, h: 50, l: 68, g: true },
                { x: 325, o: 55, c: 64, h: 52, l: 70, g: false },
                { x: 355, o: 64, c: 58, h: 55, l: 68, g: true },
                { x: 385, o: 58, c: 48, h: 42, l: 62, g: true },
                { x: 415, o: 48, c: 52, h: 45, l: 56, g: false },
                { x: 445, o: 52, c: 40, h: 36, l: 55, g: true },
                { x: 475, o: 40, c: 45, h: 38, l: 48, g: false },
              ].map((c, idx) => (
                <g key={idx}>
                  {/* Wick */}
                  <line
                    x1={c.x}
                    y1={c.h}
                    x2={c.x}
                    y2={c.l}
                    stroke={c.g ? 'var(--color-green)' : 'var(--color-red)'}
                    strokeWidth="1.2"
                  />
                  {/* Body */}
                  <rect
                    x={c.x - 5}
                    y={Math.min(c.o, c.c)}
                    width="10"
                    height={Math.max(3, Math.abs(c.c - c.o))}
                    fill={c.g ? 'var(--color-green)' : 'var(--color-red)'}
                  />
                  {/* Volume Bar Bottom */}
                  <rect
                    x={c.x - 4}
                    y={240 - (c.g ? 25 : 15)}
                    width="8"
                    height={c.g ? 25 : 15}
                    fill={c.g ? 'rgba(0, 200, 83, 0.35)' : 'rgba(255, 59, 48, 0.35)'}
                  />
                </g>
              ))}
            </svg>
          </div>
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

          <div className="chart-svg-wrap">
            <svg width="100%" height="100%" viewBox="0 0 500 240" preserveAspectRatio="none">
              {/* Horizontal Gridlines */}
              <line x1="0" y1="40" x2="500" y2="40" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="90" x2="500" y2="90" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="140" x2="500" y2="140" stroke="#181c28" strokeDasharray="3 3" />
              <line x1="0" y1="190" x2="500" y2="190" stroke="#181c28" strokeDasharray="3 3" />

              {/* VWAP Line */}
              <path
                d="M 10 150 Q 160 130 300 118 T 490 110"
                fill="none"
                stroke="#f59e0b"
                strokeWidth="1.5"
                strokeDasharray="2 1"
              />

              {/* 5-min consolidated candlesticks */}
              {[
                { x: 45, o: 160, c: 130, h: 120, l: 165, g: true },
                { x: 105, o: 130, c: 98, h: 90, l: 135, g: true },
                { x: 165, o: 98, c: 80, h: 75, l: 105, g: true },
                { x: 225, o: 80, c: 88, h: 76, l: 94, g: false },
                { x: 285, o: 88, c: 60, h: 55, l: 92, g: true },
                { x: 345, o: 60, c: 68, h: 54, l: 72, g: false },
                { x: 405, o: 68, c: 45, h: 40, l: 70, g: true },
                { x: 465, o: 45, c: 42, h: 36, l: 50, g: true },
              ].map((c, idx) => (
                <g key={idx}>
                  <line
                    x1={c.x}
                    y1={c.h}
                    x2={c.x}
                    y2={c.l}
                    stroke={c.g ? 'var(--color-green)' : 'var(--color-red)'}
                    strokeWidth="1.5"
                  />
                  <rect
                    x={c.x - 8}
                    y={Math.min(c.o, c.c)}
                    width="16"
                    height={Math.max(4, Math.abs(c.c - c.o))}
                    fill={c.g ? 'var(--color-green)' : 'var(--color-red)'}
                  />
                  {/* Volume Bar Bottom */}
                  <rect
                    x={c.x - 7}
                    y={240 - (c.g ? 35 : 18)}
                    width="14"
                    height={c.g ? 35 : 18}
                    fill={c.g ? 'rgba(0, 200, 83, 0.35)' : 'rgba(255, 59, 48, 0.35)'}
                  />
                </g>
              ))}
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
};
