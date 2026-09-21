/**
 * Paper Party — Candle Chart (memoized SVG)
 *
 * Dense candlestick + volume renderer with real pixel layout (ResizeObserver-measured,
 * no viewBox distortion). Receives ONLY already-normalized real CandleBars from the
 * workspace data hook; it never fetches or synthesizes anything.
 */

import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CandleBar } from '../../types/marketData';

interface CandleChartProps {
  bars: CandleBar[];
  maxCandles?: number;
}

interface Size {
  width: number;
  height: number;
}

function useElementSize<T extends HTMLElement>(): [React.RefObject<T | null>, Size] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () =>
      setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

interface Plot {
  x: number;
  candleW: number;
  openY: number;
  closeY: number;
  highY: number;
  lowY: number;
  up: boolean;
  volume: number;
}

const CHART_TOP = 6;
const VOLUME_HEIGHT = 18;
const RIGHT_LABEL_W = 52;
const LEFT_PAD = 4;

const GREEN = 'var(--color-green, #00c853)';
const RED = 'var(--color-red, #ff3b30)';
const GRID = 'rgba(59, 68, 94, 0.35)';

export const CandleChart: React.FC<CandleChartProps> = React.memo(
  ({ bars, maxCandles = 130 }) => {
    const [ref, { width, height }] = useElementSize<HTMLDivElement>();
    const clipId = useId();
    const recent = useMemo(() => bars.slice(-maxCandles), [bars, maxCandles]);

    const plot = useMemo<{ points: Plot[]; min: number; max: number; maxVolume: number }>(() => {
      if (recent.length === 0) return { points: [], min: 0, max: 0, maxVolume: 0 };
      let min = Infinity;
      let max = -Infinity;
      let maxVolume = 0;
      for (const b of recent) {
        if (b.low < min) min = b.low;
        if (b.high > max) max = b.high;
        if (b.volume > maxVolume) maxVolume = b.volume;
      }
      return { points: recent.map(() => ({}) as Plot), min, max, maxVolume };
    }, [recent]);

    const rendered = useMemo(() => {
      if (!width || !height || plot.points.length === 0) return [] as Plot[];
      const { min, max, maxVolume } = plot;
      const n = recent.length;
      const priceH = height - CHART_TOP - VOLUME_HEIGHT - 4;
      const span = max - min;
      const pad = span > 0 ? span * 0.07 : 1;
      const lo = min - pad;
      const hi = max + pad;
      const plotW = width - LEFT_PAD - RIGHT_LABEL_W;
      const step = plotW / n;
      const candleW = Math.max(1.5, Math.min(9, step * 0.7));
      const y = (price: number) =>
        CHART_TOP + ((hi - price) / (hi - lo)) * priceH;
      return recent.map((b, idx) => ({
        x: LEFT_PAD + step * (idx + 0.5),
        candleW,
        openY: y(b.open),
        closeY: y(b.close),
        highY: y(b.high),
        lowY: y(b.low),
        up: b.close >= b.open,
        volume: VOLUME_HEIGHT * (maxVolume > 0 ? b.volume / maxVolume : 1),
      }));
    }, [width, height, plot, recent]);

    if (recent.length === 0) {
      return (
        <div className="chart-svg-wrap">
          <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'var(--text-muted)', fontSize: '11px', fontFamily: 'var(--font-mono)' }}>
            NO DATA YET
          </div>
        </div>
      );
    }

    const last = recent[recent.length - 1];
    const lastY = rendered.length > 0 ? rendered[rendered.length - 1].closeY : undefined;
    const gridStep = 5;
    const gridValues: number[] = [];
    for (let i = 0; i <= gridStep; i++) gridValues.push(i / gridStep);

    return (
      <div ref={ref} className="chart-svg-wrap" style={{ width: '100%', height: '100%' }}>
        {width > 0 && height > 0 && (
          <svg width={width} height={height} style={{ display: 'block' }}>
            <defs>
              <clipPath id={clipId}>
                <rect x={LEFT_PAD} y={CHART_TOP} width={width - LEFT_PAD - RIGHT_LABEL_W} height={height - CHART_TOP - VOLUME_HEIGHT - 4} />
              </clipPath>
            </defs>

            {gridValues.map((t) => {
              const y = CHART_TOP + t * (height - CHART_TOP - VOLUME_HEIGHT - 4);
              const price = plot.max - t * (plot.max - plot.min);
              return (
                <g key={t}>
                  <line x1={LEFT_PAD} y1={y} x2={width - RIGHT_LABEL_W} y2={y} stroke={GRID} strokeDasharray="3 3" />
                  <text x={width - RIGHT_LABEL_W + 4} y={y + 3} fill="var(--text-muted)" fontSize="8.5" fontFamily="var(--font-mono)">
                    {formatPrice(price)}
                  </text>
                </g>
              );
            })}

            {lastY !== undefined && (
              <line
                x1={LEFT_PAD}
                y1={lastY}
                x2={width - RIGHT_LABEL_W - 2}
                y2={lastY}
                stroke={last.close >= last.open ? GREEN : RED}
                strokeWidth="1"
                strokeDasharray="4 2"
              />
            )}

            <g clipPath={`url(#${clipId})`}>
              {rendered.map((c, idx) => (
                <g key={idx}>
                  <line x1={c.x} y1={c.highY} x2={c.x} y2={c.lowY} stroke={c.up ? GREEN : RED} strokeWidth="1" />
                  <rect
                    x={c.x - c.candleW / 2}
                    y={Math.min(c.openY, c.closeY)}
                    width={c.candleW}
                    height={Math.max(1, Math.abs(c.closeY - c.openY))}
                    fill={c.up ? GREEN : RED}
                  />
                </g>
              ))}
            </g>

            <g>
              {rendered.map((c, idx) => (
                <rect
                  key={`v${idx}`}
                  x={c.x - c.candleW / 2}
                  y={height - 4 - c.volume}
                  width={c.candleW}
                  height={c.volume}
                  fill={c.up ? 'rgba(0,200,83,0.4)' : 'rgba(255,59,48,0.4)'}
                />
              ))}
            </g>

            {lastY !== undefined && (
              <g>
                <rect x={width - RIGHT_LABEL_W} y={lastY - 8} width={RIGHT_LABEL_W - 4} height={12} rx={2} fill="var(--bg-input, #0e1017)" stroke={last.close >= last.open ? GREEN : RED} />
                <text x={width - RIGHT_LABEL_W + (RIGHT_LABEL_W - 4) / 2} y={lastY + 2} textAnchor="middle" fill={last.close >= last.open ? GREEN : RED} fontSize="9" fontFamily="var(--font-mono)" fontWeight={700}>
                  {formatPrice(last.close)}
                </text>
              </g>
            )}
          </svg>
        )}
      </div>
    );
  }
);

function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '--';
  if (price >= 1000) return price.toFixed(0);
  if (price >= 100) return price.toFixed(1);
  return price.toFixed(2);
}

CandleChart.displayName = 'CandleChart';