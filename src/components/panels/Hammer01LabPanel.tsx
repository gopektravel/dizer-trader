import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Hammer01Runner,
  DEFAULT_HAMMER01_PARAMS,
  summarizeHammer01Step,
  type Hammer01Marker,
  type Hammer01Params,
  type Hammer01Position,
  type Hammer01Status,
  type Hammer01StepView,
} from '../../scenario/hammer01';
import type { CandleBar } from '../../types/marketData';

const SIM = 'SIMULATION · isolated · real engine · no live providers';

/** Short names for the planned steps, shown as chips BEFORE anything runs. */
const STEP_CHIPS = ['ENTRY', 'NO EXIT', 'TP 50%', 'REVERSAL', 'STOP 1', 'STOPPED'];

/** Format a number for display. Always returns a glyph, never `undefined`. */
function fmt(n: number | undefined, d = 2): string {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d) : '—';
}

function signed(n: number | undefined, d = 2): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;
}

// ── Status presentation ───────────────────────────────────────────────────────

interface StatusSkin {
  readonly fg: string;
  readonly bg: string;
  readonly border: string;
  readonly label: string;
}

const STATUS_SKIN: Record<Hammer01Status, StatusSkin> = {
  NOT_RUN: { fg: 'var(--text-secondary, #9aa1b8)', bg: 'rgba(154,161,184,0.08)', border: 'var(--border-mid, #2b3145)', label: 'NOT RUN' },
  IN_PROGRESS: { fg: '#ffb300', bg: 'rgba(255,179,0,0.10)', border: 'rgba(255,179,0,0.45)', label: 'IN PROGRESS' },
  PASS: { fg: 'var(--color-green, #00c853)', bg: 'var(--color-green-bg, rgba(0,200,83,0.12))', border: 'var(--color-green-border, rgba(0,200,83,0.35))', label: 'PASS' },
  FAIL: { fg: 'var(--color-red, #ff3b30)', bg: 'var(--color-red-bg, rgba(255,59,48,0.12))', border: 'var(--color-red-border, rgba(255,59,48,0.35))', label: 'FAIL' },
};

// ── Candlestick chart (SVG, sized to fill its container) ──────────────────────

interface ChartProps {
  width: number;
  height: number;
  bars: readonly CandleBar[];
  visibleBarCount: number;
  markers: readonly Hammer01Marker[];
  levelPrice: number;
  targetPrice: number;
  stopLines: readonly { readonly stopPrice: number; readonly active: boolean }[];
  averageEntry: number | null;
  position: Hammer01Position | null;
}

const Chart: React.FC<ChartProps> = ({
  width,
  height,
  bars,
  visibleBarCount,
  markers,
  levelPrice,
  targetPrice,
  stopLines,
  averageEntry,
  position,
}) => {
  const W = Math.max(320, Math.round(width));
  const H = Math.max(200, Math.round(height));
  const PAD_L = 10;
  const PAD_R = 66;
  const PAD_T = 16;
  const PAD_B = 24;
  const VOL_H = Math.max(26, Math.min(64, Math.round(H * 0.16)));
  const priceH = Math.max(60, H - PAD_T - PAD_B - VOL_H - 8);
  const volTop = PAD_T + priceH + 8;
  const innerW = W - PAD_L - PAD_R;

  const visible = bars.slice(0, visibleBarCount);

  if (visible.length === 0) {
    return (
      <svg
        data-testid="lab-chart"
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        style={{ display: 'block', background: 'var(--bg-panel, #11131a)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 4 }}
      >
        <text x={W / 2} y={H / 2 - 10} fill="var(--text-secondary, #9aa1b8)" fontSize={15} textAnchor="middle" fontFamily="var(--font-mono, monospace)" fontWeight={700}>
          CANDLESTICK PLAYBACK — waiting for the first step
        </text>
        <text x={W / 2} y={H / 2 + 14} fill="var(--text-muted, #5e657d)" fontSize={12} textAnchor="middle" fontFamily="var(--font-mono, monospace)">
          Press STEP to reveal the rejection candle and open the Hammer short.
        </text>
        <text x={W / 2} y={H / 2 + 34} fill="var(--text-muted, #5e657d)" fontSize={11} textAnchor="middle" fontFamily="var(--font-mono, monospace)">
          0 of {bars.length} candles · {SIM}
        </text>
      </svg>
    );
  }

  const prices: number[] = [];
  for (const b of visible) { prices.push(b.high, b.low); }
  prices.push(levelPrice, targetPrice);
  if (averageEntry !== null) prices.push(averageEntry);
  if (position) { prices.push(position.averageEntry, position.currentPrice); }
  for (const m of markers) prices.push(m.price);
  for (const s of stopLines) prices.push(s.stopPrice);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const pad = (maxP - minP) * 0.08 || 0.5;
  const lo = minP - pad;
  const hi = maxP + pad;
  const range = hi - lo || 1;

  const n = visible.length;
  const slotW = innerW / n;
  const candleW = Math.max(3, slotW * 0.62);
  const xOf = (i: number) => PAD_L + (i + 0.5) * slotW;
  const yOf = (price: number) => PAD_T + (1 - (price - lo) / range) * priceH;

  const maxVol = Math.max(1, ...visible.map((b) => b.volume || 0));

  const gridCount = 5;
  const gridLines: { y: number; price: number }[] = [];
  for (let i = 0; i <= gridCount; i++) {
    const price = lo + (range * i) / gridCount;
    gridLines.push({ y: yOf(price), price });
  }

  return (
    <svg
      data-testid="lab-chart"
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      style={{ display: 'block', background: 'var(--bg-panel, #11131a)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 4 }}
    >
      {/* price grid + right-hand axis */}
      {gridLines.map((g, i) => (
        <g key={i}>
          <line x1={PAD_L} y1={g.y} x2={W - PAD_R} y2={g.y} stroke="var(--border-dim, #1e2230)" strokeWidth={1} />
          <text x={W - PAD_R + 6} y={g.y + 4} fill="var(--text-muted, #5e657d)" fontSize={11} fontFamily="var(--font-mono, monospace)">{fmt(g.price)}</text>
        </g>
      ))}

      {/* volume */}
      {visible.map((b, i) => {
        const x = xOf(i);
        const volH = (b.volume / maxVol) * VOL_H * 0.92;
        const y = volTop + (VOL_H - volH);
        return <rect key={`v${i}`} x={x - candleW / 2} y={y} width={candleW} height={Math.max(1, volH)} fill="rgba(90,120,200,0.35)" />;
      })}

      {/* key level */}
      <line x1={PAD_L} y1={yOf(levelPrice)} x2={W - PAD_R} y2={yOf(levelPrice)} stroke="#ffb300" strokeWidth={1.2} strokeDasharray="6 4" />
      <text x={PAD_L + 4} y={yOf(levelPrice) - 5} fill="#ffb300" fontSize={11} fontFamily="var(--font-mono, monospace)">LEVEL {fmt(levelPrice)}</text>

      {/* +4 ATR take-profit target — the price the 50% close waits for */}
      <line x1={PAD_L} y1={yOf(targetPrice)} x2={W - PAD_R} y2={yOf(targetPrice)} stroke="var(--color-green, #00c853)" strokeWidth={1.4} strokeDasharray="8 4" />
      <text x={PAD_L + 4} y={yOf(targetPrice) + 14} fill="var(--color-green, #00c853)" fontSize={11} fontWeight={700} fontFamily="var(--font-mono, monospace)">
        +4 ATR TP {fmt(targetPrice)}
      </text>

      {/* average entry */}
      {averageEntry !== null && (
        <line x1={PAD_L} y1={yOf(averageEntry)} x2={W - PAD_R} y2={yOf(averageEntry)} stroke="var(--text-secondary, #9aa1b8)" strokeWidth={1} strokeDasharray="2 4" />
      )}

      {/* protective stop legs (survive the FLAT so the final chart shows what ended the trade) */}
      {stopLines.map((s, i) => (
        <g key={`stop${i}`}>
          <line x1={PAD_L} y1={yOf(s.stopPrice)} x2={W - PAD_R} y2={yOf(s.stopPrice)} stroke="var(--color-red, #ff3b30)" strokeWidth={1} strokeDasharray="1 4" opacity={0.8} />
        </g>
      ))}
      {stopLines.length > 0 && (
        <text x={W - PAD_R - 4} y={yOf(stopLines[0].stopPrice) - 4} fill="var(--color-red, #ff3b30)" fontSize={10} textAnchor="end" fontFamily="var(--font-mono, monospace)">
          STOP {fmt(stopLines[0].stopPrice)}
        </text>
      )}

      {/* candles */}
      {visible.map((b, i) => {
        const x = xOf(i);
        const up = b.close >= b.open;
        const color = up ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)';
        const top = Math.max(b.open, b.close);
        const bot = Math.min(b.open, b.close);
        return (
          <g key={`c${i}`}>
            <line x1={x} y1={yOf(b.high)} x2={x} y2={yOf(b.low)} stroke={color} strokeWidth={1.2} />
            <rect x={x - candleW / 2} y={yOf(top)} width={candleW} height={Math.max(1.5, yOf(bot) - yOf(top))} fill={color} stroke={color} />
          </g>
        );
      })}

      {/* trade markers — labels alternate above/below so the tight cluster stays readable */}
      {markers.map((m, i) => {
        const x = m.barIndex < visible.length ? xOf(m.barIndex) : xOf(n - 1);
        const y = yOf(m.price);
        const above = i % 2 === 0;
        const labelY = above ? y - 13 : y + 26;
        const color =
          m.kind === 'ENTRY' ? 'var(--color-green, #00c853)' : m.kind === 'TP50' ? '#ffb300' : 'var(--color-red, #ff3b30)';
        const glyph =
          m.kind === 'ENTRY' ? (
            <polygon points={`${x},${y - 9} ${x - 7},${y + 3} ${x + 7},${y + 3}`} fill={color} />
          ) : m.kind === 'TP50' ? (
            <circle cx={x} cy={y} r={6} fill={color} />
          ) : (
            <>
              <line x1={x - 7} y1={y - 7} x2={x + 7} y2={y + 7} stroke={color} strokeWidth={2.4} />
              <line x1={x - 7} y1={y + 7} x2={x + 7} y2={y - 7} stroke={color} strokeWidth={2.4} />
            </>
          );
        return (
          <g key={`m${i}`}>
            {glyph}
            <text
              x={x}
              y={labelY}
              fill={color}
              fontSize={11}
              fontWeight={700}
              textAnchor="middle"
              fontFamily="var(--font-mono, monospace)"
            >
              {m.kind === 'ENTRY' ? 'ENTRY' : m.kind === 'TP50' ? 'TP 50%' : 'STOP'}
            </text>
          </g>
        );
      })}

      {/* caption / legend */}
      <text x={PAD_L} y={H - 7} fill="var(--text-muted, #5e657d)" fontSize={10} fontFamily="var(--font-mono, monospace)">
        {visible.length} of {bars.length} candles revealed · amber = key level · green = +4 ATR target ·
        red = stops · gray = avg entry · {SIM}
      </text>
    </svg>
  );
};

// ── Shared small styles ───────────────────────────────────────────────────────

const cardStyle: React.CSSProperties = {
  background: 'var(--bg-panel, #11131a)',
  border: '1px solid var(--border-dim, #1e2230)',
  borderRadius: 4,
  padding: '8px 10px',
};

const sectionLabel: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.1em',
  color: 'var(--text-muted, #5e657d)',
  marginBottom: 5,
};

const btn = (primary = false, disabled = false): React.CSSProperties => ({
  fontSize: 13,
  fontWeight: 700,
  letterSpacing: '0.05em',
  fontFamily: 'var(--font-mono, monospace)',
  padding: '8px 18px',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.45 : 1,
  background: primary ? 'rgba(255,179,0,0.16)' : 'var(--bg-input, #0e1017)',
  border: `1px solid ${primary ? 'rgba(255,179,0,0.6)' : 'var(--border-mid, #2b3145)'}`,
  borderRadius: 4,
  color: primary ? '#ffb300' : 'var(--text-primary, #e6e8f0)',
});

// ── Main panel ────────────────────────────────────────────────────────────────

export const Hammer01LabPanel: React.FC = () => {
  const [params, setParams] = useState<Hammer01Params>(DEFAULT_HAMMER01_PARAMS);
  const [runner, setRunner] = useState<Hammer01Runner>(() => new Hammer01Runner(DEFAULT_HAMMER01_PARAMS, Date.now()));
  const [tick, setTick] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(700);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [checksOpen, setChecksOpen] = useState(false);
  const playRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chartBoxRef = useRef<HTMLDivElement>(null);
  const [chartBox, setChartBox] = useState({ w: 960, h: 360 });

  const force = useCallback(() => setTick((t) => t + 1), []);

  const stopTimer = useCallback(() => {
    if (playRef.current) { clearInterval(playRef.current); playRef.current = null; }
    setPlaying(false);
  }, []);

  const reset = useCallback(() => {
    runner.restart();
    stopTimer();
    force();
  }, [runner, stopTimer, force]);

  const step = useCallback(() => {
    runner.step();
    force();
  }, [runner, force]);

  const runAll = useCallback(() => {
    runner.runAll();
    stopTimer();
    force();
  }, [runner, stopTimer, force]);

  const startTimer = useCallback(() => {
    if (playRef.current) { clearInterval(playRef.current); playRef.current = null; }
    setPlaying(true);
    playRef.current = setInterval(() => {
      if (runner.currentStep >= runner.totalSteps) {
        if (playRef.current) { clearInterval(playRef.current); playRef.current = null; }
        setPlaying(false);
        force();
        return;
      }
      runner.step();
      force();
    }, speed);
  }, [runner, speed, force]);

  const togglePlay = useCallback(() => {
    if (playing) stopTimer();
    else startTimer();
  }, [playing, stopTimer, startTimer]);

  const replay = useCallback(() => {
    runner.restart();
    force();
    startTimer();
  }, [runner, force, startTimer]);

  // cleanup on unmount
  useEffect(() => stopTimer, [stopTimer]);

  // Measure the chart area so the SVG always fills the available width and height.
  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el) return;
    const apply = () => {
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w <= 0 || h <= 0) return;
      setChartBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    apply();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', apply);
      return () => window.removeEventListener('resize', apply);
    }
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Apply param edits -> rebuild engine (real calculations change).
  const applyParams = useCallback((next: Hammer01Params) => {
    setParams(next);
    const r = new Hammer01Runner(next, Date.now());
    setRunner(r);
    stopTimer();
    force();
  }, [stopTimer, force]);

  const updateParam = useCallback((key: keyof Hammer01Params, value: string) => {
    const num = parseFloat(value);
    if (!Number.isFinite(num)) return;
    applyParams({ ...params, [key]: num });
  }, [params, applyParams]);

  const view = runner.currentView();
  const result = runner.result();
  const status = result.status;
  const skin = STATUS_SKIN[status];
  const bars = runner.getBars();
  const levelPrice = runner.getLevelPrice();
  const targetPrice = runner.getTargetPrice();
  const entryAtr = runner.getEntryAtr();
  const stopLines = runner.getStopLines();
  const realized = runner.getRealizedPnL();
  const originalQty = runner.getOriginalQuantity();
  const position = view.position;
  const markers = view.markers;
  const planned = runner.getStepLabels();
  const chips = STEP_CHIPS.slice(0, planned.length);
  const executed = runner.completedSteps;
  const stepViews = runner.getStepViews();
  const latest: Hammer01StepView | undefined = stepViews[stepViews.length - 1];
  const summary = latest ? summarizeHammer01Step(latest) : null;
  const averageEntry = position ? position.averageEntry : originalQty > 0 ? markers.find((m) => m.kind === 'ENTRY')?.price ?? null : null;
  const finished = executed >= runner.totalPlannedSteps;

  // `tick` is intentionally read here to force re-render after runner mutations.
  void tick;

  return (
    <div
      data-testid="hammer01-lab"
      style={{
        padding: '10px 12px',
        fontFamily: 'var(--font-mono, monospace)',
        fontSize: 12,
        height: '100%',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        overflowX: 'hidden',
        background: 'var(--bg-base, #0b0d13)',
        color: 'var(--text-primary, #e6e8f0)',
      }}
    >
      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flex: '0 0 auto', marginBottom: 8 }}>
        <span style={{ fontWeight: 800, letterSpacing: '0.08em', fontSize: 15, color: '#ffb300' }}>
          SCENARIO LAB · HAMMER 01
        </span>
        <span style={{ fontSize: 10, letterSpacing: '0.06em', color: 'var(--text-muted, #5e657d)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 3, padding: '2px 6px' }}>
          {SIM}
        </span>
        <span
          data-testid="lab-status"
          style={{
            marginLeft: 'auto',
            fontSize: 13,
            fontWeight: 800,
            letterSpacing: '0.08em',
            padding: '4px 12px',
            borderRadius: 3,
            color: skin.fg,
            background: skin.bg,
            border: `1px solid ${skin.border}`,
          }}
        >
          {skin.label}
        </span>
        <span style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)' }}>
          STEP {executed}/{runner.totalPlannedSteps}
        </span>
      </div>

      {/* ── Scenario information ───────────────────────────────────────── */}
      <div style={{ ...cardStyle, flex: '0 0 auto', marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 800, letterSpacing: '0.04em', color: 'var(--text-primary, #e6e8f0)' }}>
            HAMMER SHORT → 50% TAKE PROFIT AT +4 ATR → REMAINDER STOPPED
          </span>
          <span style={{ display: 'flex', gap: 6 }}>
            {chips.map((c, i) => {
              const done = i < executed;
              const next = i === executed;
              return (
                <span
                  key={c}
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.05em',
                    padding: '2px 8px',
                    borderRadius: 10,
                    color: done ? 'var(--color-green, #00c853)' : next ? '#ffb300' : 'var(--text-muted, #5e657d)',
                    background: done ? 'var(--color-green-bg, rgba(0,200,83,0.12))' : next ? 'rgba(255,179,0,0.12)' : 'transparent',
                    border: `1px solid ${done ? 'var(--color-green-border, rgba(0,200,83,0.35))' : next ? 'rgba(255,179,0,0.45)' : 'var(--border-dim, #1e2230)'}`,
                  }}
                >
                  {i + 1}. {c}
                </span>
              );
            })}
          </span>
        </div>
        <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary, #9aa1b8)', marginTop: 5 }}>
          A Hammer short opens from the key level (the entry is <b>not</b> an add). The +4 ATR target is
          locked from the <b>entry-time ATR snapshot</b> — never re-read from later candles — and is a
          <b> price</b> rule, not automatically 4R: with these settings it is worth about 0.8R. When price
          touches it, exactly <b>50% of the original position</b> is closed through the engine's own
          partial-close action, the original stop prices are preserved (no breakeven move), and the
          remainder stays open until the reversal crosses the protective stop and closes it to
          <b> FLAT</b>. No adds, doubles or VWAP adds occur — the counter stays 0/2. Every number below
          comes from a real, isolated <code>PaperExecutionEngine</code>.
        </div>
      </div>

      {/* ── Chart + position ───────────────────────────────────────────── */}
      <div style={{ display: 'flex', gap: 10, flex: '1 1 0%', minHeight: 260, marginBottom: 8 }}>
        <div ref={chartBoxRef} style={{ flex: '1 1 0%', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
          <Chart
            width={chartBox.w}
            height={chartBox.h}
            bars={bars}
            visibleBarCount={view.visibleBarCount}
            markers={markers}
            levelPrice={levelPrice}
            targetPrice={targetPrice}
            stopLines={stopLines}
            averageEntry={averageEntry}
            position={position}
          />
        </div>

        <div data-testid="lab-position" style={{ ...cardStyle, width: 274, flex: '0 0 274px', overflow: 'auto' }}>
          <div style={sectionLabel}>POSITION (SIMULATION)</div>
          {position ? (
            <>
              <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--color-red, #ff3b30)', marginBottom: 6 }}>
                {position.direction} · {position.quantity} sh
                {position.originalQuantity > 0 && position.quantity !== position.originalQuantity && (
                  <span style={{ color: 'var(--text-muted, #5e657d)', fontWeight: 400, fontSize: 12 }}>
                    {' '}of {position.originalQuantity}
                  </span>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', rowGap: 2, fontSize: 12, alignItems: 'center' }}>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Entry price</span>
                <span>{fmt(position.averageEntry)}</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Current price</span>
                <span>{fmt(position.currentPrice)}</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Original quantity</span>
                <span>{position.originalQuantity} sh</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Current quantity</span>
                <span style={{ fontWeight: 700 }}>{position.quantity} sh</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Entry ATR (locked)</span>
                <span>{fmt(position.entryAtr)}</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>+4 ATR target</span>
                <span style={{ color: 'var(--color-green, #00c853)', fontWeight: 700 }}>{fmt(position.targetPrice)}</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Target hit</span>
                <span style={{ color: position.targetHit ? 'var(--color-green, #00c853)' : 'var(--text-muted, #5e657d)' }}>
                  {position.targetHit ? 'YES (50% closed)' : 'no'}
                </span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Open P&amp;L</span>
                <span style={{ color: position.openPnL >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
                  {position.openPnL >= 0 ? '+' : '−'}${fmt(Math.abs(position.openPnL))} · {signed(position.openR)}R
                </span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Realized P&amp;L</span>
                <span style={{ color: realized >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
                  {realized >= 0 ? '+' : '−'}${fmt(Math.abs(realized))}
                </span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Lots</span>
                <span>{position.lotCount}</span>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Add count</span>
                <span style={{ color: '#ffb300', fontWeight: 800 }}>{position.addCount}/2</span>
              </div>
              <div style={{ ...sectionLabel, marginTop: 8 }}>CURRENT STOPS</div>
              {position.stops.filter((s) => s.active).length > 0 ? (
                position.stops.filter((s) => s.active).map((s, i) => (
                  <div key={i} style={{ fontSize: 12, display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--text-muted, #5e657d)' }}>{s.kind}</span>
                    <span>{fmt(s.stopPrice)} × {s.quantity}</span>
                  </div>
                ))
              ) : (
                <div style={{ fontSize: 12, color: 'var(--text-muted, #5e657d)' }}>none</div>
              )}
            </>
          ) : (
            <div style={{ fontSize: 13, color: 'var(--text-muted, #5e657d)', lineHeight: 1.6 }}>
              {originalQty > 0 ? 'FLAT — trade finished.' : 'FLAT — no open position yet.'}
              <div style={{ fontSize: 12, marginTop: 6 }}>Original quantity&nbsp;&nbsp;{originalQty} sh</div>
              <div style={{ fontSize: 12 }}>Current quantity&nbsp;&nbsp;0 sh</div>
              <div style={{ fontSize: 12 }}>Entry ATR (locked)&nbsp;&nbsp;{fmt(entryAtr)}</div>
              <div style={{ fontSize: 12, color: 'var(--color-green, #00c853)' }}>+4 ATR target&nbsp;&nbsp;{fmt(targetPrice)}</div>
              <div style={{ fontSize: 12 }}>
                Realized P&amp;L&nbsp;&nbsp;
                <span style={{ color: realized >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
                  {realized >= 0 ? '+' : '−'}${fmt(Math.abs(realized))}
                </span>
              </div>
              <div style={{ fontSize: 12, color: '#ffb300', fontWeight: 800, marginTop: 6 }}>Add count&nbsp;&nbsp;0/2</div>
            </div>
          )}
        </div>
      </div>

      {/* ── Playback controls ──────────────────────────────────────────── */}
      <div
        style={{
          display: 'flex',
          gap: 10,
          alignItems: 'center',
          flexWrap: 'wrap',
          flex: '0 0 auto',
          padding: '8px 10px',
          marginBottom: 8,
          background: 'var(--bg-panel, #11131a)',
          border: '1px solid var(--border-dim, #1e2230)',
          borderRadius: 4,
        }}
      >
        <button data-testid="lab-step" onClick={step} disabled={finished} style={btn(true, finished)}>STEP</button>
        <button data-testid="lab-play" onClick={togglePlay} disabled={playing || finished} style={btn(false, playing || finished)}>PLAY</button>
        <button data-testid="lab-pause" onClick={stopTimer} disabled={!playing} style={btn(false, !playing)}>PAUSE</button>
        <button data-testid="lab-runall" onClick={runAll} disabled={finished} style={btn(false, finished)}>RUN ALL</button>
        <button data-testid="lab-reset" onClick={reset} style={btn()}>RESET</button>
        <button data-testid="lab-replay" onClick={replay} style={btn()}>REPLAY</button>

        <label style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)', display: 'flex', alignItems: 'center', gap: 6 }}>
          speed
          <select
            data-testid="lab-speed"
            value={speed}
            onChange={(e) => setSpeed(parseInt(e.target.value, 10))}
            style={{
              fontSize: 13,
              padding: '6px 8px',
              fontFamily: 'var(--font-mono, monospace)',
              background: 'var(--bg-input, #0e1017)',
              border: '1px solid var(--border-mid, #2b3145)',
              borderRadius: 4,
              color: 'var(--text-primary, #e6e8f0)',
              cursor: 'pointer',
            }}
          >
            <option value={1200}>slow</option>
            <option value={700}>medium</option>
            <option value={300}>fast</option>
          </select>
        </label>

        <div style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)', flex: '1 1 240px', minWidth: 180 }}>
          {view.label}
        </div>

        <div
          data-testid="lab-addcount"
          style={{
            marginLeft: 'auto',
            fontSize: 24,
            fontWeight: 800,
            letterSpacing: '0.04em',
            color: '#ffb300',
            whiteSpace: 'nowrap',
          }}
        >
          {`adds ${position?.addCount ?? view.addCount ?? 0}/2`}
        </div>
      </div>

      {/* ── Engine decision + expected-vs-actual verdict ───────────────── */}
      <div
        data-testid="lab-checks"
        style={{
          flex: '0 0 auto',
          marginBottom: 8,
          padding: '8px 10px',
          border: `1px solid ${skin.border}`,
          borderRadius: 4,
          background: skin.bg,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 4 }}>
          <span style={{ fontSize: 15, fontWeight: 800, letterSpacing: '0.06em', color: skin.fg }}>{skin.label}</span>
          <span style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)' }}>
            {status === 'NOT_RUN' && 'The scenario has not been executed yet.'}
            {status === 'IN_PROGRESS' && `${executed} of ${runner.totalPlannedSteps} steps executed — not a verdict yet.`}
            {status === 'PASS' && 'All executed checks match the rule: half exits exactly at the +4 ATR target, stops unchanged, remainder stopped to FLAT, adds 0/2.'}
            {status === 'FAIL' && 'At least one executed check does not match the rule.'}
          </span>
        </div>

        {status === 'NOT_RUN' && (
          <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-muted, #5e657d)' }}>
            Press <b>STEP</b> to execute the entry, or <b>RUN ALL</b> to execute the whole trade.
            Expected-vs-actual checks only appear once the related step has actually run, so nothing
            here can report a failure for work that has not happened.
          </div>
        )}

        {summary && status !== 'NOT_RUN' && (
          <div style={{ marginTop: 4 }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)' }}>
              Step {summary.index + 1} of {runner.totalPlannedSteps} — {summary.label}
            </div>
            <div
              style={{
                fontSize: 14,
                fontWeight: 700,
                marginTop: 2,
                color: summary.outcome === 'REFUSED' ? 'var(--color-red, #ff3b30)' : 'var(--color-green, #00c853)',
              }}
            >
              {summary.headline}
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary, #9aa1b8)', marginTop: 2 }}>
              {summary.explanation}
            </div>
            <details style={{ marginTop: 4 }}>
              <summary style={{ fontSize: 11, cursor: 'pointer', color: 'var(--text-muted, #5e657d)' }}>
                technical details
              </summary>
              <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)', marginTop: 2 }}>
                code: {summary.code ?? '—'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)' }}>
                engine reason: {summary.raw ?? '—'}
              </div>
            </details>
          </div>
        )}

        {result.checks.length > 0 && (
          <details
            open={checksOpen}
            onToggle={(e) => setChecksOpen((e.currentTarget as HTMLDetailsElement).open)}
            style={{ marginTop: 6 }}
            data-testid="lab-assertions"
          >
            <summary style={{ fontSize: 11, cursor: 'pointer', color: 'var(--text-muted, #5e657d)' }}>
              technical assertions ({result.checks.filter((c) => c.pass).length}/{result.checks.length} passing)
            </summary>
            <div style={{ marginTop: 4, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', columnGap: 18, rowGap: 2 }}>
              {result.checks.map((c, i) => (
                <div key={i} style={{ fontSize: 12, color: c.pass ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
                  {c.pass ? '✓' : '✗'} {c.name} — {c.detail}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>

      {/* ── Advanced editable inputs (collapsible) ─────────────────────── */}
      <div style={{ flex: '0 0 auto', marginBottom: 8, border: '1px solid var(--border-dim, #1e2230)', borderRadius: 4, background: 'var(--bg-panel, #11131a)' }}>
        <button
          data-testid="lab-inputs-toggle"
          onClick={() => setAdvancedOpen((o) => !o)}
          aria-expanded={advancedOpen}
          style={{
            width: '100%',
            textAlign: 'left',
            fontSize: 12,
            fontWeight: 700,
            letterSpacing: '0.06em',
            fontFamily: 'var(--font-mono, monospace)',
            padding: '7px 10px',
            cursor: 'pointer',
            background: 'transparent',
            border: 'none',
            borderRadius: 4,
            color: advancedOpen ? '#ffb300' : 'var(--text-secondary, #9aa1b8)',
          }}
        >
          {advancedOpen ? '▾' : '▸'} ADVANCED · EDITABLE INPUTS
          <span style={{ fontWeight: 400, color: 'var(--text-muted, #5e657d)', marginLeft: 8 }}>
            — each value changes the real engine calculation (editing resets the run)
          </span>
        </button>
        {advancedOpen && (
          <div style={{ padding: '0 10px 9px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
              {(
                [
                  ['startingBalanceUSD', 'Starting equity $', 0],
                  ['riskPercent', 'Risk per entry %', 4],
                  ['riskUSD', 'R-target budget $', 0],
                  ['levelPrice', 'Key level', 2],
                  ['entryPrice', 'Entry price', 2],
                  ['atr', 'ATR (14)', 2],
                ] as [keyof Hammer01Params, string, number][]
              ).map(([key, label, decimals]) => (
                <label key={key} style={{ fontSize: 11, display: 'block' }}>
                  <span style={{ color: 'var(--text-muted, #5e657d)' }}>{label}</span>
                  <input
                    type="number"
                    step="any"
                    data-testid={`lab-param-${key}`}
                    value={params[key]}
                    onChange={(e) => updateParam(key, e.target.value)}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      fontSize: 13,
                      marginTop: 2,
                      fontFamily: 'var(--font-mono, monospace)',
                      background: 'var(--bg-input, #0e1017)',
                      border: '1px solid var(--border-mid, #2b3145)',
                      borderRadius: 3,
                      color: 'var(--text-primary, #e6e8f0)',
                      padding: '5px 6px',
                    }}
                  />
                  <span style={{ color: 'var(--text-muted, #5e657d)', fontSize: 10 }}>
                    {decimals > 0 ? `(${decimals} dp)` : ''}
                  </span>
                </label>
              ))}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)', marginTop: 6 }}>
              The +4 ATR target, the stop prices and the drift/reversal candles are <b>derived</b> —
              the target from the locked entry ATR, the stops from the engine's own Hammer stop legs.
              They are deliberately not editable, so the target can never drift away from its rule.
            </div>
          </div>
        )}
      </div>

      {/* ── Event timeline (below the chart) ───────────────────────────── */}
      <div style={{ flex: '0 1 auto', minHeight: 0, maxHeight: 180, overflowY: 'auto', paddingRight: 2 }} data-testid="lab-timeline">
        <div style={{ ...sectionLabel, position: 'sticky', top: 0, background: 'var(--bg-base, #0b0d13)', zIndex: 1 }}>
          EVENT TIMELINE
        </div>
        {stepViews.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted, #5e657d)', paddingBottom: 4 }}>
            No events yet — press STEP. Each executed action is listed here in plain language.
          </div>
        ) : (
          stepViews.map((s) => {
            const sum = summarizeHammer01Step(s);
            return (
              <div
                key={s.index}
                style={{
                  marginBottom: 6,
                  paddingLeft: 9,
                  borderLeft: `2px solid ${sum.outcome === 'REFUSED' ? 'var(--color-red, #ff3b30)' : sum.outcome === 'ACCEPTED' ? 'var(--color-green, #00c853)' : 'var(--border-mid, #2b3145)'}`,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 700 }}>
                  {s.index + 1}. {s.label}
                </div>
                <div style={{ fontSize: 12, color: sum.outcome === 'REFUSED' ? 'var(--color-red, #ff3b30)' : 'var(--color-green, #00c853)' }}>
                  {sum.headline}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary, #9aa1b8)', lineHeight: 1.45 }}>
                  {sum.explanation}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)' }}>
                  pos: {s.position ? `${s.position.direction} ${s.position.quantity} sh @ ${fmt(s.position.averageEntry)}` : 'FLAT'}
                  {' · '}adds {s.addCount}/2
                  {' · '}candles {s.visibleBarCount}/{bars.length}
                </div>
                <details style={{ marginTop: 2 }}>
                  <summary style={{ fontSize: 10, cursor: 'pointer', color: 'var(--text-muted, #5e657d)' }}>
                    technical details
                  </summary>
                  <div style={{ fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>
                    events: {s.events.map((e) => `${e.kind}${e.reasonCode ? `(${e.reasonCode})` : ''}`).join(', ') || '(none)'}
                  </div>
                  {s.events.map((e, i) => (
                    <div key={i} style={{ fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>
                      {e.kind} · {e.reasonCode}: {e.reason}
                    </div>
                  ))}
                </details>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
