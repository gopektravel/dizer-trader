import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Hammer02Runner,
  DEFAULT_HAMMER02_PARAMS,
  FOUR_ATR_MULTIPLE,
  summarizeHammer02Step,
  type Hammer02Marker,
  type Hammer02Params,
  type Hammer02Position,
  type Hammer02RiskView,
  type Hammer02Status,
  type Hammer02StepView,
  type Hammer02StopRow,
} from '../../scenario/hammer02';
import type { CandleBar } from '../../types/marketData';

const SIM = 'SIMULATION · isolated · real engine · no live providers';

/** Short names for the planned steps, shown as chips BEFORE anything runs. */
const STEP_CHIPS = ['ENTRY', 'DRIFT', 'REVERSAL', 'STOP 1', 'FLAT'];

/** Format a number for display. Always returns a glyph, never `undefined`. */
function fmt(n: number | undefined, d = 2): string {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(d) : '—';
}

function signed(n: number | undefined, d = 2): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;
}

function usd(n: number | undefined, d = 2): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return `$${Math.abs(n).toFixed(d)}`;
}

function stopLabel(kind: string): string {
  return kind === 'HAMMER_ATR' ? 'ATR +1×' : kind === 'HAMMER_HOD' ? 'HOD +2 ticks' : kind;
}

// ── Status presentation ───────────────────────────────────────────────────────

interface StatusSkin {
  readonly fg: string;
  readonly bg: string;
  readonly border: string;
  readonly label: string;
}

const STATUS_SKIN: Record<Hammer02Status, StatusSkin> = {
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
  markers: readonly Hammer02Marker[];
  levelPrice: number;
  entryPrice: number | null;
  stopRows: readonly Hammer02StopRow[];
  account: Hammer02RiskView;
  position: Hammer02Position | null;
}

const Chart: React.FC<ChartProps> = ({
  width,
  height,
  bars,
  visibleBarCount,
  markers,
  levelPrice,
  entryPrice,
  stopRows,
  account,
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
  prices.push(levelPrice);
  if (entryPrice !== null) prices.push(entryPrice);
  if (position) { prices.push(position.averageEntry, position.currentPrice); }
  for (const m of markers) prices.push(m.price);
  for (const s of stopRows) prices.push(s.price);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const pad = (maxP - minP) * 0.1 || 0.5;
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
      <line data-testid="lab-level-line" x1={PAD_L} y1={yOf(levelPrice)} x2={W - PAD_R} y2={yOf(levelPrice)} stroke="#ffb300" strokeWidth={1.2} strokeDasharray="6 4" />
      <text x={PAD_L + 4} y={yOf(levelPrice) - 5} fill="#ffb300" fontSize={11} fontFamily="var(--font-mono, monospace)">LEVEL {fmt(levelPrice)}</text>

      {/* entry fill */}
      {entryPrice !== null && (
        <>
          <line data-testid="lab-entry-line" x1={PAD_L} y1={yOf(entryPrice)} x2={W - PAD_R} y2={yOf(entryPrice)} stroke="var(--text-secondary, #9aa1b8)" strokeWidth={1} strokeDasharray="2 4" />
          <text x={W - PAD_R - 4} y={yOf(entryPrice) + 12} fill="var(--text-secondary, #9aa1b8)" fontSize={10} textAnchor="end" fontFamily="var(--font-mono, monospace)">
            ENTRY {fmt(entryPrice)}
          </text>
        </>
      )}

      {/* BOTH protective stop legs stay drawn after FLAT; hit legs are dimmed and labelled */}
      {stopRows.map((s) => (
        <g key={s.kind} data-testid={`lab-stop-line-${s.kind}`}>
          <line
            x1={PAD_L}
            y1={yOf(s.price)}
            x2={W - PAD_R}
            y2={yOf(s.price)}
            stroke="var(--color-red, #ff3b30)"
            strokeWidth={s.hit ? 1.6 : 1.1}
            strokeDasharray={s.hit ? undefined : '1 4'}
            opacity={s.hit ? 0.95 : 0.75}
          />
          <text x={PAD_L + 4} y={yOf(s.price) - 4} fill="var(--color-red, #ff3b30)" fontSize={10} fontFamily="var(--font-mono, monospace)" opacity={s.hit ? 1 : 0.85}>
            {stopLabel(s.kind)} {fmt(s.price)} × {s.quantity}{s.hit ? ' · HIT' : ''}
          </text>
        </g>
      ))}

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
          m.kind === 'ENTRY' ? 'var(--color-green, #00c853)' : m.kind === 'PARTIAL_STOP' ? '#ffb300' : 'var(--color-red, #ff3b30)';
        const glyph =
          m.kind === 'ENTRY' ? (
            <polygon points={`${x},${y - 9} ${x - 7},${y + 3} ${x + 7},${y + 3}`} fill={color} />
          ) : m.kind === 'PARTIAL_STOP' ? (
            <circle cx={x} cy={y} r={6} fill="none" stroke={color} strokeWidth={2.4} />
          ) : (
            <>
              <line x1={x - 7} y1={y - 7} x2={x + 7} y2={y + 7} stroke={color} strokeWidth={2.4} />
              <line x1={x - 7} y1={y + 7} x2={x + 7} y2={y - 7} stroke={color} strokeWidth={2.4} />
            </>
          );
        return (
          <g key={`m${i}`} data-testid={`lab-marker-${m.kind}`}>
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
              {m.kind === 'ENTRY' ? 'ENTRY' : m.kind === 'PARTIAL_STOP' ? 'STOP 1' : 'FLAT'}
            </text>
          </g>
        );
      })}

      {/* FLAT badge — only once the engine really has no position left */}
      {account.isFlat && account.originalQuantity > 0 && (
        <g data-testid="lab-chart-flat">
          <rect x={W - PAD_R - 76} y={PAD_T + 6} width={70} height={22} rx={3} fill="rgba(255,59,48,0.16)" stroke="rgba(255,59,48,0.6)" />
          <text x={W - PAD_R - 41} y={PAD_T + 21} fill="var(--color-red, #ff3b30)" fontSize={12} fontWeight={800} textAnchor="middle" fontFamily="var(--font-mono, monospace)">
            FLAT
          </text>
        </g>
      )}

      {/* caption / legend */}
      <text x={PAD_L} y={H - 7} fill="var(--text-muted, #5e657d)" fontSize={10} fontFamily="var(--font-mono, monospace)">
        {visible.length} of {bars.length} candles revealed · amber = key level · red = both protective stops ·
        green = entry · {SIM}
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

const rowLabel: React.CSSProperties = { color: 'var(--text-muted, #5e657d)' };

// ── Main panel ────────────────────────────────────────────────────────────────

export const Hammer02LabPanel: React.FC = () => {
  const [params, setParams] = useState<Hammer02Params>(DEFAULT_HAMMER02_PARAMS);
  const [runner, setRunner] = useState<Hammer02Runner>(() => new Hammer02Runner(DEFAULT_HAMMER02_PARAMS));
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

  // Apply param edits -> rebuild the engine with those settings (real calculations change).
  const applyParams = useCallback((next: Hammer02Params) => {
    setParams(next);
    const r = new Hammer02Runner(next);
    setRunner(r);
    stopTimer();
    force();
  }, [stopTimer, force]);

  const updateParam = useCallback((key: keyof Hammer02Params, value: string) => {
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
  const entryAtr = runner.getEntryAtr();
  const account = runner.getAccount();
  const entryFill = runner.getEntryFill();
  const realized = runner.getRealizedPnL();
  const originalQty = runner.getOriginalQuantity();
  const position = view.position;
  const markers = view.markers;
  const planned = runner.getStepLabels();
  const chips = STEP_CHIPS.slice(0, planned.length);
  const executed = runner.completedSteps;
  const stepViews = runner.getStepViews();
  const latest: Hammer02StepView | undefined = stepViews[stepViews.length - 1];
  const summary = latest ? summarizeHammer02Step(latest) : null;
  const finished = executed >= runner.totalPlannedSteps;
  const fourAtrTarget = runner.getFourAtrTargetPrice();

  // `tick` is intentionally read here to force re-render after runner mutations.
  void tick;

  return (
    <div
      data-testid="hammer02-lab"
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
          SCENARIO LAB · HAMMER 02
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
            HAMMER SHORT → NO TAKE PROFIT → BOTH PROTECTIVE STOPS → FLAT
          </span>
          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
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
          A valid Hammer short opens from the key level (the entry is <b>not</b> an add). Price drifts
          slightly in our favour — never anywhere near +{FOUR_ATR_MULTIPLE} ATR, so <b>no take-profit is
          taken</b> — then reverses. The engine's own <b>two protective stop legs</b> (half at entry + 1
          ATR, half at HOD + 2 ticks) fire in order on separate prints; each fills at its own stop price,
          no stop is merged or moved, and the second closes the remainder to <b>FLAT</b> at a realized
          loss. Adds stay 0/2. <b>Planned risk</b> (the sizing budget) and <b>actual initial stop risk</b>{' '}
          (what the two legs really risk) are shown separately, and R is the configured{' '}
          <b>riskUSD</b> — a {FOUR_ATR_MULTIPLE} ATR price move is <b>not</b> {FOUR_ATR_MULTIPLE}R.
        </div>
        <div style={{ fontSize: 11, lineHeight: 1.45, color: 'var(--text-muted, #5e657d)', marginTop: 4 }}>
          <b>Gap-fill policy (engine, unchanged):</b> a triggered leg fills at its own stop price even when
          the observed print has gapped past it, and the event states the gap. This replay prints exactly
          at each stop, so no gap occurs here; there is no slippage model.
        </div>
      </div>

      {/* ── Chart + position ───────────────────────────────────────────── */}
      <div style={{ display: 'flex', gap: 10, flex: '1 1 0%', minHeight: 420, marginBottom: 8 }}>
        <div ref={chartBoxRef} style={{ flex: '1 1 0%', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
          <Chart
            width={chartBox.w}
            height={chartBox.h}
            bars={bars}
            visibleBarCount={view.visibleBarCount}
            markers={markers}
            levelPrice={levelPrice}
            entryPrice={entryFill}
            stopRows={account.stopRows}
            account={account}
            position={position}
          />
        </div>

        <div data-testid="lab-position" style={{ ...cardStyle, width: 320, flex: '0 0 320px', overflow: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <div style={sectionLabel}>POSITION (SIMULATION)</div>
            <span
              data-testid="lab-flat"
              style={{
                marginLeft: 'auto',
                fontSize: 10,
                fontWeight: 800,
                letterSpacing: '0.08em',
                color: account.isFlat ? 'var(--color-red, #ff3b30)' : 'var(--color-green, #00c853)',
              }}
            >
              {account.originalQuantity === 0 ? 'NO TRADE' : account.isFlat ? 'FLAT' : 'OPEN'}
            </span>
          </div>

          <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--color-red, #ff3b30)', marginBottom: 6 }}>
            {position ? (
              <>
                {position.direction} · <span data-testid="lab-qty">{position.quantity}</span> sh
                <span style={{ color: 'var(--text-muted, #5e657d)', fontWeight: 400, fontSize: 12 }}> of {position.originalQuantity}</span>
              </>
            ) : (
              <>
                FLAT · <span data-testid="lab-qty">0</span> sh
                {originalQty > 0 && <span style={{ color: 'var(--text-muted, #5e657d)', fontWeight: 400, fontSize: 12 }}> of {originalQty}</span>}
              </>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', rowGap: 2, fontSize: 12, alignItems: 'center' }}>
            <span style={rowLabel}>Entry fill</span>
            <span>{fmt(entryFill ?? undefined)}</span>
            <span style={rowLabel}>Entry ATR (locked)</span>
            <span data-testid="lab-entry-atr">{fmt(entryAtr)}</span>
            <span style={rowLabel}>Initial quantity</span>
            <span data-testid="lab-original-qty">{originalQty} sh</span>
            <span style={rowLabel}>Current quantity</span>
            <span style={{ fontWeight: 700 }} data-testid="lab-qty-current">{account.currentQuantity} sh</span>
            <span style={rowLabel}>Open P&amp;L</span>
            <span style={{ color: (position?.openPnL ?? 0) >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
              {position ? `${(position.openPnL >= 0 ? '+' : '−') + usd(position.openPnL)} · ${signed(position.openR)}R` : '—'}
            </span>
            <span style={rowLabel}>Realized P&amp;L</span>
            <span data-testid="lab-realized" style={{ color: realized >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)', fontWeight: 700 }}>
              {realized >= 0 ? '+' : '−'}{usd(realized)}
            </span>
            <span style={rowLabel}>Realized R</span>
            <span data-testid="lab-realized-r" style={{ color: realized >= 0 ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
              {signed(account.realizedR, 4)}R
            </span>
            <span style={rowLabel}>R denominator</span>
            <span data-testid="lab-r-denominator">{usd(account.rDenominatorUSD)}</span>
            <span style={rowLabel}>Add count</span>
            <span style={{ color: '#ffb300', fontWeight: 800 }}>{account.addCount}/2</span>
          </div>

          <div style={{ ...sectionLabel, marginTop: 9 }}>RISK (ALL ENGINE-DERIVED)</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', rowGap: 2, fontSize: 12, alignItems: 'center' }}>
            <span style={rowLabel}>Planned risk (sizing budget)</span>
            <span data-testid="lab-planned-risk">{usd(account.plannedRiskUSD)}</span>
            <span style={rowLabel}>Actual initial stop risk</span>
            <span data-testid="lab-initial-stop-risk" style={{ fontWeight: 700 }}>{usd(account.initialStopRiskUSD)}</span>
            <span style={rowLabel}>Remaining risk (entry→stop)</span>
            <span data-testid="lab-remaining-risk">{usd(account.remainingStopRiskUSD)}</span>
            <span style={rowLabel}>+{FOUR_ATR_MULTIPLE} ATR move would be</span>
            <span style={{ color: 'var(--text-secondary, #9aa1b8)' }}>{usd(account.fourAtrMoveUSD)}</span>
            <span style={rowLabel}>+{FOUR_ATR_MULTIPLE} ATR price (never reached)</span>
            <span style={{ color: 'var(--text-muted, #5e657d)' }}>{fmt(fourAtrTarget)}</span>
          </div>
          {account.plannedRiskUSD > 0 && account.initialStopRiskUSD > 0 && (
            <div style={{ fontSize: 11, lineHeight: 1.45, color: 'var(--text-muted, #5e657d)', marginTop: 4 }}>
              The two stop legs risk <b>{(account.initialStopRiskUSD / account.plannedRiskUSD).toFixed(2)}×</b> the
              entry sizing budget. R is the configured {usd(account.rDenominatorUSD)}, not the sizing budget and
              not {FOUR_ATR_MULTIPLE} ATR.
            </div>
          )}

          <div style={{ ...sectionLabel, marginTop: 9 }}>PROTECTIVE STOPS</div>
          <div data-testid="lab-stops" style={{ display: 'grid', gridTemplateColumns: '1fr auto', rowGap: 3, fontSize: 12 }}>
            {account.stopRows.length === 0 ? (
              <span style={{ color: 'var(--text-muted, #5e657d)', gridColumn: '1 / span 2' }}>not built yet</span>
            ) : (
              account.stopRows.map((s) => (
                <React.Fragment key={s.kind}>
                  <span style={{ color: s.hit ? 'var(--color-red, #ff3b30)' : 'var(--text-secondary, #9aa1b8)' }}>
                    {stopLabel(s.kind)}
                  </span>
                  <span style={{ textAlign: 'right' }}>
                    {fmt(s.price)} × {s.quantity} sh{' '}
                    <span style={{ color: s.hit ? 'var(--color-red, #ff3b30)' : 'var(--text-muted, #5e657d)', fontWeight: s.hit ? 700 : 400 }}>
                      {s.hit ? `HIT ${fmt(s.fillPrice)}` : 'open'}
                    </span>
                  </span>
                </React.Fragment>
              ))
            )}
          </div>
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
          {`adds ${account.addCount}/2`}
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
            {status === 'PASS' && 'Two engine stop legs fired in order, no take-profit, no adds, FLAT with the loss reconciled, and R measured against the configured riskUSD.'}
            {status === 'FAIL' && 'At least one executed check does not match the rule — see the assertions below.'}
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
                  ['riskUSD', 'Fixed risk budget $ (R)', 0],
                  ['levelPrice', 'Key level', 2],
                  ['entryPrice', 'Entry price (below level)', 2],
                  ['atr', 'ATR (14)', 2],
                ] as [keyof Hammer02Params, string, number][]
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
            <div style={{ fontSize: 11, color: 'var(--text-muted, #5e657d)', marginTop: 6, lineHeight: 1.5 }}>
              <b>Precedence (unchanged engine rules):</b> <code>riskPercent</code> sizes the <b>initial</b> entry
              (auto budget = percent × equity). <code>riskUSD</code> is the <b>R denominator</b> and the add
              budget — it does not resize the first entry. The initial entry is <b>not</b> notional-capped; the
              engine records the notional vs cash as an observation only. The per-entry budget / 1× cash / 4R
              caps exist on the DOUBLE and VWAP add paths. Keeping <code>riskUSD</code> above ~$12.50 keeps the
              engine's automatic 4R target inert; if an edit makes it fire during the drift, the lab reports
              that as a failed “no profit-taking” assertion rather than hiding it.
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
            const sum = summarizeHammer02Step(s);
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
                  {' · '}realized {signed(s.account.realizedPnL)} ({signed(s.account.realizedR, 4)}R)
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
