/**
 * BETA 0.1.12 — INTERACTION TEST HARNESS
 *
 * Mounts the REAL CandleChart component in a browser via Vite dev server.
 * This is the test page — Playwright drives it.
 */
import React, { useMemo, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { CandleChart } from '../src/components/charts/CandleChart';
import type { CandleBar } from '../src/types/marketData';
import type { KeyLevel } from '../src/universe/keyLevels';
import { buildVolume1mOverlay } from '../src/components/charts/volume1mOverlay';
import { etWallToMs, ET_TIME_ZONE } from '../src/indicators/session';

// Import app styles so the chart renders with correct layout (critical for inspector positioning)
import '../src/styles/terminal.css';
import '../src/styles/polish.css';
import '../src/styles/dockview.css';

// ── Generate realistic 1m candle data ──────────────────────────────────────
const REG_OPEN = etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE);
const MINUTE_MS = 60_000;

function generate1mBars(count: number): CandleBar[] {
  const bars: CandleBar[] = [];
  let price = 450;
  for (let i = 0; i < count; i++) {
    const ts = REG_OPEN + i * MINUTE_MS;
    const drift = Math.sin(i / 30) * 0.5 + (Math.random() - 0.48) * 0.3;
    const open = price;
    const close = price + drift;
    const high = Math.max(open, close) + Math.random() * 0.3;
    const low = Math.min(open, close) - Math.random() * 0.3;
    const volume = 800 + ((i * 37) % 400) + (i === 35 ? 4000 : 0) + Math.floor(Math.random() * 200);
    bars.push({
      symbol: 'SPY',
      timeframe: '1m',
      timestamp: ts,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
      source: 'test',
    });
    price = close;
  }
  return bars;
}

function generate10mBars(count: number): CandleBar[] {
  const bars: CandleBar[] = [];
  let price = 450;
  for (let i = 0; i < count; i++) {
    const ts = REG_OPEN + i * 10 * MINUTE_MS;
    const drift = Math.sin(i / 10) * 0.15 + (Math.random() - 0.49) * 0.1;
    const open = price;
    const close = price + drift;
    const high = Math.max(open, close) + Math.random() * 0.15;
    const low = Math.min(open, close) - Math.random() * 0.15;
    const volume = 5000 + ((i * 97) % 3000) + Math.floor(Math.random() * 2000);
    bars.push({
      symbol: 'SPY',
      timeframe: '10m',
      timestamp: ts,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
      source: 'test',
    });
    price = close;
  }
  return bars;
}

function generateDailyBars(count: number): CandleBar[] {
  const bars: CandleBar[] = [];
  let price = 452;
  for (let i = 0; i < count; i++) {
    const ts = REG_OPEN + i * 24 * 60 * MINUTE_MS;
    const drift = Math.sin(i / 20) * 0.2 + (Math.random() - 0.49) * 0.15;
    const open = price;
    const close = price + drift;
    const high = Math.max(open, close) + Math.random() * 0.2;
    const low = Math.min(open, close) - Math.random() * 0.2;
    const volume = 500000 + ((i * 1979) % 300000) + Math.floor(Math.random() * 200000);
    bars.push({
      symbol: 'SPY',
      timeframe: 'D',
      timestamp: ts,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
      source: 'test',
    });
    price = close;
  }
  return bars;
}

// ── Key levels ─────────────────────────────────────────────────────────────
function generateKeyLevels(): KeyLevel[] {
  return [
    {
      id: 'kl-resistance',
      symbol: 'SPY',
      price: 452.5,
      label: 'Resistance',
      enabled: true,
      armed: true,
      direction: 'LONG',
      setupPermission: ['momentum'],
      source: 'manual',
      createdAt: Date.now(),
    },
    {
      id: 'kl-support',
      symbol: 'SPY',
      price: 447.0,
      label: 'Support',
      enabled: true,
      armed: false,
      direction: 'SHORT',
      setupPermission: ['momentum'],
      source: 'manual',
      createdAt: Date.now(),
    },
    // Level at very high price → renders at TOP of chart (under inspector)
    {
      id: 'kl-top',
      symbol: 'SPY',
      price: 480.0,
      label: 'Top Level',
      enabled: true,
      armed: false,
      direction: 'LONG',
      setupPermission: ['momentum'],
      source: 'manual',
      createdAt: Date.now(),
    },
  ];
}

// ── Main test component ───────────────────────────────────────────────────
function TestHarness() {
  const [timeframe, setTimeframe] = useState<'1m' | '10m' | 'D'>('1m');
  const [selectedLevelId, setSelectedLevelId] = useState<string | null>('kl-resistance');
  const [selectedLevelOwner, setSelectedLevelOwner] = useState<string | null>('1 MINUTE');
  const [levelPrices, setLevelPrices] = useState<Record<string, number>>({
    'kl-resistance': 452.5,
    'kl-support': 447.0,
    'kl-top': 480.0,
  });
  const [commitLog, setCommitLog] = useState<string[]>([]);
  const [viewState, setViewState] = useState<{ count: number; start: number | null } | null>(null);
  const [renderCount, setRenderCount] = useState(0);
  const renderCountRef = useRef(0);

  // Count renders without causing infinite loops
  React.useEffect(() => {
    renderCountRef.current += 1;
    setRenderCount(renderCountRef.current);
  }, [timeframe, selectedLevelId, selectedLevelOwner, levelPrices]);

  const bars = useMemo(() => {
    if (timeframe === '1m') return generate1mBars(390);
    if (timeframe === '10m') return generate10mBars(200);
    return generateDailyBars(120);
  }, [timeframe]);

  const volumeOverlay = useMemo(() => {
    if (timeframe !== '1m') return null;
    return buildVolume1mOverlay(bars, { live: { prints: [], nowMs: 0 } });
  }, [timeframe, bars]);

  const keyLevels = useMemo(
    () => generateKeyLevels().map((l) => ({ ...l, price: levelPrices[l.id] ?? l.price })),
    [levelPrices]
  );

  const handleUpdateLevelPrice = useCallback((levelId: string, price: number) => {
    setLevelPrices((prev) => ({ ...prev, [levelId]: price }));
    setCommitLog((prev) => [...prev.slice(-19), `COMMIT ${levelId} → ${price}`]);
  }, []);

  const handleSelectLevel = useCallback((levelId: string | null, owner: string) => {
    setSelectedLevelId(levelId);
    setSelectedLevelOwner(owner);
  }, []);

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: '#0f172a', fontFamily: 'monospace' }}>
      {/* Toolbar */}
      <div style={{ display: 'flex', gap: '8px', padding: '8px', background: '#1e293b', borderBottom: '1px solid #334155' }}>
        {(['1m', '10m', 'D'] as const).map((tf) => (
          <button
            key={tf}
            data-testid={`tf-${tf}`}
            onClick={() => setTimeframe(tf)}
            style={{
              padding: '4px 12px',
              background: timeframe === tf ? '#0ea5e9' : '#334155',
              color: timeframe === tf ? '#000' : '#e2e8f0',
              border: 'none',
              borderRadius: 4,
              cursor: 'pointer',
              fontWeight: timeframe === tf ? 'bold' : 'normal',
            }}
          >
            {tf === '1m' ? '1 MIN' : tf === '10m' ? '10 MIN' : 'DAILY'}
          </button>
        ))}
        <span style={{ color: '#94a3b8', marginLeft: 'auto', fontSize: 12 }}>
          Renders: {renderCount}
        </span>
      </div>

      {/* Chart */}
      <div
        data-testid="chart-container"
        style={{ flex: 1, position: 'relative', minHeight: 0 }}
      >
        <CandleChart
          bars={bars}
          symbol="SPY"
          label={timeframe === '1m' ? '1 MINUTE' : timeframe === '10m' ? '10 MINUTE' : 'DAILY'}
          maxCandles={timeframe === '1m' ? 120 : timeframe === '10m' ? 80 : 60}
          keyLevels={keyLevels}
          indicatorOverlay={{
            vwapPoints: [],
            vwapValue: bars.length > 0 ? bars[bars.length - 1]!.close : null,
            vwapEnabled: true,
            showVwap: true,
            atrValue: null,
            atrEnabled: false,
            showAtr: false,
            showVmom: timeframe === '1m',
            showRvol: false,
          }}
          volumeOverlay={volumeOverlay}
          shadePremarket={false}
          hlineActive={false}
          selectedLevelId={selectedLevelId}
          selectedLevelOwner={selectedLevelOwner}
          onSelectLevel={handleSelectLevel}
          onUpdateLevelPrice={handleUpdateLevelPrice}
        />
      </div>

      {/* Status bar */}
      <div style={{ padding: '4px 8px', background: '#1e293b', borderTop: '1px solid #334155', fontSize: 11, color: '#94a3b8', maxHeight: 80, overflow: 'auto' }}>
        {commitLog.length === 0 ? 'No commits yet' : commitLog.slice(-5).join(' | ')}
      </div>
    </div>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(<TestHarness />);
