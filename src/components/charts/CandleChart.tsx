/**
 * Paper Party — Candle Chart (memoized SVG with professional navigation)
 *
 * Dense candlestick + volume renderer with real pixel layout (ResizeObserver-measured,
 * no viewBox distortion). Receives ONLY already-normalized real CandleBars from the
 * workspace data hook; it never fetches or synthesizes anything.
 *
 * Navigation (per instance, so DAILY / 10 MINUTE / 1 MINUTE stay independent):
 *  - Mouse wheel          -> zoom in/out around the cursor (nearest candle stays put).
 *  - Click+drag horizontal -> pan backward/forward through the loaded bars.
 *  - Double-click or FIT  -> return to the latest/default (pinned live) view.
 *  - Crosshair follows the mouse, snapped to the candle under it (time + price axis).
 *  - While pinned (latest view), live bars follow normally. Once the user pans/zooms
 *    away, incoming live bars NEVER shift the inspected window; FIT / double-click /
 *    selecting a new symbol (remount) returns to live.
 */

import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CandleBar } from '../../types/marketData';
import { rtLog } from '../../market-data/rtLog';

interface CandleChartProps {
  bars: CandleBar[];
  /** Symbol owning these bars (used for identity/logging; nav resets on symbol change). */
  symbol?: string;
  /** Default visible candle count (also the reset zoom). */
  maxCandles?: number;
  /** Chart identity for the boundary-9 render log (e.g. 'DAILY', '10 MINUTE'). */
  label?: string;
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

/** View over the loaded bars. `start` is the index of the first visible bar;
 *  `start === null` means "pinned to the latest bar" (live follow). */
interface View {
  count: number;
  start: number | null;
}

interface Config {
  effCount: number;
  start: number;
  maxStart: number;
  pinned: boolean;
  window: CandleBar[];
}

const CHART_TOP = 4;
const VOLUME_HEIGHT = 18;
const AXIS_H = 15;
const RIGHT_LABEL_W = 52;
const LEFT_PAD = 4;
const MIN_COUNT = 10;

const GREEN = 'var(--color-green, #00c853)';
const RED = 'var(--color-red, #ff3b30)';
const GRID = 'rgba(59, 68, 94, 0.35)';
const GRID_V = 'rgba(59, 68, 94, 0.18)';
const CROSS = 'rgba(125, 165, 220, 0.7)';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const plotWidth = (w: number) => w - LEFT_PAD - RIGHT_LABEL_W;

function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '--';
  if (price >= 1000) return price.toFixed(0);
  if (price >= 100) return price.toFixed(1);
  return price.toFixed(2);
}

function formatTime(ts: number, label?: string): string {
  const d = new Date(ts);
  const p2 = (n: number) => String(n).padStart(2, '0');
  if (label?.toUpperCase().includes('DAILY')) {
    return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}`;
  }
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export const CandleChart: React.FC<CandleChartProps> = React.memo(
  ({ bars, symbol, maxCandles = 130, label }) => {
    const [ref, { width, height }] = useElementSize<HTMLDivElement>();
    const clipId = useId();
    const [view, setView] = useState<View>(() => ({ count: maxCandles, start: null }));
    const [crosshair, setCrosshair] = useState<{ x: number; y: number } | null>(null);
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{ active: boolean; pressX: number; startAtPress: number } | null>(null);
    const widthRef = useRef(0);
    const lenRef = useRef(0);
    const cfgRef = useRef<Config | null>(null);

    const len = bars.length;
    widthRef.current = width;
    lenRef.current = len;

    const config = useMemo<Config | null>(() => {
      if (len === 0) return null;
      const effCount = Math.max(1, Math.min(view.count, len));
      const maxStart = Math.max(0, len - effCount);
      const start =
        view.start === null
          ? maxStart
          : clamp(view.start, 0, maxStart);
      return {
        effCount,
        start,
        maxStart,
        pinned: view.start === null,
        window: bars.slice(start, start + effCount),
      };
    }, [bars, len, view]);
    cfgRef.current = config;

    const stats = useMemo(() => {
      if (!config || config.window.length === 0) return null;
      let min = Infinity;
      let max = -Infinity;
      let maxVolume = 0;
      for (const b of config.window) {
        if (b.low < min) min = b.low;
        if (b.high > max) max = b.high;
        if (b.volume > maxVolume) maxVolume = b.volume;
      }
      return { min, max, maxVolume };
    }, [config]);

    const scale = useMemo<{ lo: number; hi: number } | null>(() => {
      if (!stats || !Number.isFinite(stats.min)) return null;
      const span = stats.max - stats.min;
      const pad = span > 0 ? span * 0.07 : 1;
      return { lo: stats.min - pad, hi: stats.max + pad };
    }, [stats]);

    const reset = useCallback(() => {
      setView({ count: maxCandles, start: null });
    }, [maxCandles]);

    React.useEffect(() => {
      if (config && config.window.length > 0) {
        rtLog(
          'boundary-9.render',
          `${label ?? 'chart'} sym=${symbol ?? ''} visible=${config.effCount} start=${config.start} pinned=${config.pinned} firstTs=${config.window[0].timestamp} lastTs=${config.window[config.window.length - 1].timestamp}`
        );
      }
    }, [config]);

    const zoomAt = useCallback((px: number, deltaY: number) => {
      const cfg = cfgRef.current;
      const w = widthRef.current;
      const n = lenRef.current;
      if (!cfg || !w || n < 1) return;
      const pw = plotWidth(w);
      if (pw <= 0) return;
      const frac = clamp((px - LEFT_PAD) / pw, 0, 1);
      const abs = cfg.start + frac * cfg.effCount;
      const factor = deltaY > 0 ? 1.15 : 0.87;
      const newCount = clamp(Math.round(cfg.effCount * factor), MIN_COUNT, Math.max(MIN_COUNT, n));
      if (newCount === cfg.effCount) return;
      const maxStart = Math.max(0, n - newCount);
      const nextStart = clamp(Math.round(abs - frac * newCount), 0, maxStart);
      // If we were pinned and the anchor stays flush with the right edge, remain live.
      const start = cfg.pinned && nextStart >= maxStart ? null : nextStart;
      setView({ count: newCount, start });
    }, []);

    useLayoutEffect(() => {
      const el = ref.current;
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        zoomAt(e.clientX - rect.left, e.deltaY);
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, [ref, zoomAt]);

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const cfg = cfgRef.current;
      if (!cfg) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      dragRef.current = {
        active: true,
        pressX: e.clientX,
        startAtPress: cfg.pinned ? cfg.maxStart : cfg.start,
      };
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const rect = ref.current?.getBoundingClientRect();
      if (rect) {
        setCrosshair({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      }
      const drag = dragRef.current;
      const cfg = cfgRef.current;
      if (drag && drag.active && cfg) {
        const w = widthRef.current;
        const step = plotWidth(w) / cfg.effCount;
        const delta = Math.round((e.clientX - drag.pressX) / step);
        const nextStart = clamp(drag.startAtPress + delta, 0, cfg.maxStart);
        setView((prev) => ({ count: prev.count, start: nextStart }));
      }
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (dragRef.current?.active) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
        dragRef.current = null;
        setDragging(false);
      }
    };

    const onPointerLeave = () => setCrosshair(null);
    const onDoubleClick = () => reset();

    const plotH = Math.max(1, height - CHART_TOP - VOLUME_HEIGHT - AXIS_H - 4);
    const plotW = plotWidth(width);
    const axisY = CHART_TOP + plotH + VOLUME_HEIGHT + 3;
    const volTop = CHART_TOP + plotH + 3;

    const points = useMemo<Plot[]>(() => {
      if (!config || !scale || width <= 0 || height <= 0 || config.window.length === 0) {
        return [];
      }
      const { effCount, window } = config;
      const { lo: low, hi: high } = scale;
      const step = plotW / effCount;
      const candleW = Math.max(1.5, Math.min(9, step * 0.7));
      const y = (p: number) => CHART_TOP + ((high - p) / (high - low)) * plotH;
      const maxVol = stats?.maxVolume ?? 0;
      return window.map((b, idx) => ({
        x: LEFT_PAD + step * (idx + 0.5),
        candleW,
        openY: y(b.open),
        closeY: y(b.close),
        highY: y(b.high),
        lowY: y(b.low),
        up: b.close >= b.open,
        volume: VOLUME_HEIGHT * (maxVol > 0 ? b.volume / maxVol : 1),
      }));
    }, [config, scale, width, height, plotW, plotH, stats]);

    const cross = useMemo(() => {
      if (!crosshair || !config || !scale || !stats || width <= 0 || points.length < 1) {
        return null;
      }
      const frac = (crosshair.x - LEFT_PAD) / plotW;
      if (frac < 0 || frac > 1) return null;
      const idx = clamp(Math.round(frac * (config.effCount - 1)), 0, config.effCount - 1);
      const pt = points[idx];
      if (!pt) return null;
      const cy = clamp(crosshair.y, CHART_TOP, CHART_TOP + plotH);
      const price = scale.hi - ((cy - CHART_TOP) / plotH) * (scale.hi - scale.lo);
      return {
        cx: pt.x,
        cy,
        candle: config.window[idx],
        price,
        inRange: crosshair.x >= LEFT_PAD && crosshair.x <= LEFT_PAD + plotW,
      };
    }, [crosshair, config, scale, stats, width, plotW, plotH, points]);

    if (len === 0) {
      return (
        <div className="chart-svg-wrap">
          <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'var(--text-muted)', fontSize: '11px', fontFamily: 'var(--font-mono)' }}>
            NO DATA YET
          </div>
        </div>
      );
    }

    const last = bars[len - 1];
    const lastY = points.length > 0 ? points[points.length - 1].closeY : undefined;
    const gridStep = 5;
    const gridValues: number[] = [];
    for (let i = 0; i <= gridStep; i++) gridValues.push(i / gridStep);
    const vGrid = [0, 0.25, 0.5, 0.75, 1];

    return (
      <div
        ref={ref}
        className="chart-svg-wrap"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
        onDoubleClick={onDoubleClick}
        style={{ width: '100%', height: '100%', touchAction: 'none', userSelect: 'none', cursor: dragging ? 'grabbing' : 'grab' }}
      >
        {width > 0 && height > 0 && (
          <svg width={width} height={height} style={{ display: 'block' }}>
            <defs>
              <clipPath id={clipId}>
                <rect x={LEFT_PAD} y={CHART_TOP} width={plotW} height={axisY - CHART_TOP} />
              </clipPath>
            </defs>

            {gridValues.map((t) => {
              const y = CHART_TOP + t * plotH;
              const price = scale ? scale.hi - t * (scale.hi - scale.lo) : 0;
              return (
                <g key={t}>
                  <line x1={LEFT_PAD} y1={y} x2={LEFT_PAD + plotW} y2={y} stroke={GRID} strokeDasharray="3 3" />
                  <text x={LEFT_PAD + plotW + 4} y={y + 3} fill="var(--text-muted)" fontSize="8.5" fontFamily="var(--font-mono)">
                    {formatPrice(price)}
                  </text>
                </g>
              );
            })}

            {vGrid.map((t, i) => {
              const x = LEFT_PAD + t * plotW;
              const fracIdx = clamp(Math.round(t * ((config?.effCount ?? 1) - 1)), 0, (config?.effCount ?? 1) - 1);
              const ts = config?.window[fracIdx]?.timestamp;
              return (
                <g key={i}>
                  <line x1={x} y1={CHART_TOP} x2={x} y2={axisY} stroke={GRID_V} />
                  {ts !== undefined && (
                    <text x={x} y={height - 3} textAnchor="middle" fill="var(--text-muted)" fontSize="7.5" fontFamily="var(--font-mono)">
                      {formatTime(ts, label)}
                    </text>
                  )}
                </g>
              );
            })}

            {lastY !== undefined && (
              <line
                x1={LEFT_PAD}
                y1={lastY}
                x2={LEFT_PAD + plotW - 2}
                y2={lastY}
                stroke={last.close >= last.open ? GREEN : RED}
                strokeWidth="1"
                strokeDasharray="4 2"
              />
            )}

            <g clipPath={`url(#${clipId})`}>
              {points.map((c, idx) => (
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

            <g clipPath={`url(#${clipId})`}>
              {points.map((c, idx) => (
                <rect
                  key={`v${idx}`}
                  x={c.x - c.candleW / 2}
                  y={volTop + (VOLUME_HEIGHT - c.volume)}
                  width={c.candleW}
                  height={c.volume}
                  fill={c.up ? 'rgba(0,200,83,0.4)' : 'rgba(255,59,48,0.4)'}
                />
              ))}
            </g>

            {cross && (
              <g>
                <line x1={cross.cx} y1={CHART_TOP} x2={cross.cx} y2={axisY} stroke={CROSS} strokeWidth="1" strokeDasharray="3 3" />
                <line x1={LEFT_PAD} y1={cross.cy} x2={LEFT_PAD + plotW} y2={cross.cy} stroke={CROSS} strokeWidth="1" strokeDasharray="3 3" />
              </g>
            )}

            {lastY !== undefined && (
              <g>
                <rect x={LEFT_PAD + plotW} y={lastY - 8} width={RIGHT_LABEL_W - 4} height={12} rx={2} fill="var(--bg-input, #0e1017)" stroke={last.close >= last.open ? GREEN : RED} />
                <text x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2} y={lastY + 2} textAnchor="middle" fill={last.close >= last.open ? GREEN : RED} fontSize="9" fontFamily="var(--font-mono)" fontWeight={700}>
                  {formatPrice(last.close)}
                </text>
              </g>
            )}

            {cross && (
              <g>
                <rect x={clamp(cross.cx - 34, LEFT_PAD, LEFT_PAD + plotW - 34)} y={axisY} width={68} height={AXIS_H} rx={2} fill="var(--bg-input, #0e1017)" stroke="var(--border-dim)" />
                <text x={clamp(cross.cx, LEFT_PAD + 34, LEFT_PAD + plotW - 34)} y={axisY + AXIS_H - 4} textAnchor="middle" fill="var(--color-cyan)" fontSize="8" fontFamily="var(--font-mono)">
                  {formatTime(cross.candle.timestamp, label)}
                </text>
                <rect x={LEFT_PAD + plotW + 1} y={cross.cy - 8} width={RIGHT_LABEL_W - 5} height={14} rx={2} fill="#0b0c11" stroke={CROSS} />
                <text x={LEFT_PAD + plotW + (RIGHT_LABEL_W - 4) / 2} y={cross.cy + 3} textAnchor="middle" fill="var(--color-cyan)" fontSize="8.5" fontFamily="var(--font-mono)" fontWeight={700}>
                  {formatPrice(cross.price)}
                </text>
              </g>
            )}
          </svg>
        )}

        <div
          style={{
            position: 'absolute',
            top: 4,
            right: 4,
            display: 'flex',
            gap: 4,
            alignItems: 'center',
            zIndex: 3,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {!config?.pinned && (
            <span
              style={{
                fontSize: '8px',
                fontFamily: 'var(--font-mono)',
                letterSpacing: '0.06em',
                color: '#ffb300',
                background: 'rgba(255,179,0,0.12)',
                border: '1px solid rgba(255,179,0,0.35)',
                borderRadius: 3,
                padding: '1px 5px',
              }}
            >
              HIST
            </span>
          )}
          <button
            onClick={reset}
            title="Return to latest view (or double-click the chart)"
            style={{
              fontSize: '8.5px',
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-muted)',
              background: 'var(--bg-input, #0e1017)',
              border: '1px solid var(--border-dim)',
              borderRadius: 3,
              padding: '1px 6px',
              cursor: 'pointer',
            }}
          >
            FIT
          </button>
        </div>
      </div>
    );
  }
);

CandleChart.displayName = 'CandleChart';