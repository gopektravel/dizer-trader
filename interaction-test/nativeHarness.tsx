/**
 * NATIVE FAILURE REPRO HARNESS
 *
 * Mirrors the REAL application far more closely than the original
 * `harness.tsx`:
 *
 *   - mounts the REAL `TfChartPane` (so the real DOM, real CSS, the real
 *     `key={symbol}` remount boundary and the real "LOADING / NO DATA" early
 *     returns are all exercised, not a bare `CandleChart`)
 *   - three charts side by side in the real DAILY : 10m : 1m = 1 : 1.3 : 1.7
 *     ratio inside a 62% chart row, exactly as `defaultLayout.ts` builds them
 *   - a REAL `KeyLevelStore` + `useSyncExternalStore`, wired through the same
 *     `levelActions` object shape `DizerWorkspace` builds
 *   - workspace-level `selectedLevelId` / `selectedLevelOwner` (one editor)
 *   - a TICK control that replaces the 1m bar array with a NEW IDENTITY, which
 *     is what the 1-second provider tick does in the real app and what makes
 *     the 1m pane re-render mid-drag
 *   - a SHORT PANEL control (120px, the Dockview minimum) so inspector
 *     clipping is testable
 *   - a symbol switcher to exercise the `key={symbol}` remount
 *
 * Vite serves this at /native.html (see native.html).
 */
import React, { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { TfChartPane } from '../src/components/charts/TfChartPane';
import type { CandleBar } from '../src/types/marketData';
import { KeyLevelStore } from '../src/universe/keyLevels';
import { createMemoryKeyLevelPersistence } from '../src/universe/keyLevelPersistence';
import { createUnconfiguredChartLevel } from '../src/universe/keyLevelChartWorkflow';
import {
  setDragDiagnosticsEnabled,
  dragDiagnosticsSnapshot,
  type DragDiagnosticsSnapshot,
} from '../src/components/charts/dragDiagnostics';

// Production stylesheets — without these the overlay geometry is meaningless.
import '../src/styles/terminal.css';
import '../src/styles/polish.css';
import '../src/styles/dockview.css';

const CHART_WIDTH_WEIGHTS: Record<TfId, number> = { daily: 1.0, '10m': 1.3, '1m': 1.7 };
const CHART_TOTAL_WEIGHT = 1.0 + 1.3 + 1.7;
const CHART_ROW_SHARE = 0.62;

function bar(ts: number, price: number, tf: CandleBar['timeframe']): CandleBar {
  const open = price;
  const close = price + Math.sin(ts / 700) * 0.05;
  const high = Math.max(open, close) + 0.02;
  const low = Math.min(open, close) - 0.02;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    symbol: 'SPY',
    timeframe: tf,
    timestamp: ts,
    open: r2(open),
    high: r2(high),
    low: r2(low),
    close: r2(close),
    volume: 1000 + ((ts / 1000) % 900),
    source: 'test',
  };
}

/** Deterministic 1m series (no Math.random) — 390 bars around 450-452. */
function bars1m(count: number, seedPrice = 450): CandleBar[] {
  const out: CandleBar[] = [];
  const t0 = Date.UTC(2026, 9, 21, 13, 30);
  for (let i = 0; i < count; i++) {
    const p = seedPrice + Math.sin(i / 9) * 1.1 + Math.sin(i / 23) * 0.4;
    out.push(bar(t0 + i * 60_000, p, '1m'));
  }
  return out;
}

/** Deterministic 10m series. */
function bars10m(count: number): CandleBar[] {
  const out: CandleBar[] = [];
  const t0 = Date.UTC(2026, 9, 21, 13, 30);
  for (let i = 0; i < count; i++) {
    const p = 450 + Math.sin(i / 5) * 0.9;
    out.push(bar(t0 + i * 600_000, p, '10m'));
  }
  return out;
}

/** Deterministic DAILY series — a price range that CONTAINS the seeded levels. */
function barsDaily(count: number): CandleBar[] {
  const out: CandleBar[] = [];
  const t0 = Date.UTC(2026, 6, 1, 13, 30);
  for (let i = 0; i < count; i++) {
    const p = 452 + Math.sin(i / 4) * 3.2;
    out.push(bar(t0 + i * 86_400_000, p, 'D'));
  }
  return out;
}

type TfId = 'daily' | '10m' | '1m';

const PANELS: Array<{ id: TfId; title: string; testid: string }> = [
  { id: 'daily', title: 'DAILY', testid: 'chart-daily' },
  { id: '10m', title: '10 MINUTE', testid: 'chart-10m' },
  { id: '1m', title: '1 MINUTE', testid: 'chart-1m' },
];

/** Re-seed the store with the two starting levels (used between test groups). */
function seedLevels(store: KeyLevelStore, symbol: string) {
  for (const l of store.getKeyLevels(symbol)) store.removeKeyLevel(symbol, l.id);
  // `addKeyLevel` returns `{ ok }` without an identity and defaults a new level to ALL
  // setups. Use the same workflow the workspace uses to get the id, then narrow it to
  // HAMMER so a STRATEGY click in the suite ADDS a permission instead of toggling one off.
  const a = createUnconfiguredChartLevel(store, symbol, 450.0);
  const b = createUnconfiguredChartLevel(store, symbol, 448.0);
  if (a) store.setKeyLevelUiSetupPermission(symbol, a, ['HAMMER']);
  if (b) store.setKeyLevelUiSetupPermission(symbol, b, ['HAMMER']);
}

function NativeHarness() {
  const [symbol, setSymbol] = useState('SPY');

  // ── Workspace-level selection state (exactly like DizerWorkspace) ────────
  const [selectedLevelId, setSelectedLevelId] = useState<string | null>(null);
  const [selectedLevelOwner, setSelectedLevelOwner] = useState<string | null>(null);

  // ── A REAL key-level store ──────────────────────────────────────────────
  const storeRef = useRef<KeyLevelStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new KeyLevelStore(createMemoryKeyLevelPersistence(null));
    // Seed two levels on the seeded symbol so there is something to interact with.
    storeRef.current.addKeyLevel('SPY', 450.0);
    storeRef.current.addKeyLevel('SPY', 448.0);
    // Give them setup permissions so ARM is enabled (mirrors a configured level).
    for (const l of storeRef.current.getKeyLevels('SPY')) {
      storeRef.current.setKeyLevelUiSetupPermission('SPY', l.id, ['HAMMER']);
    }
  }
  const store = storeRef.current;

  const levels = useSyncExternalStore(
    useCallback((onChange: () => void) => store.subscribe(onChange), [store]),
    useCallback(() => store.getKeyLevels(symbol), [store, symbol])
  );

  // ── levelActions, same shape DizerWorkspace builds ───────────────────────
  // Wrapped so the test can prove whether the click reached the store at all,
  // and what the store answered. Evidence for the native delete failure.
  const levelActions = useMemo(() => {
    const rec = (name: string, fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => {
      let res: unknown = null;
      try {
        res = fn(...a);
      } catch (e) {
        rec0([`ERROR ${name}: ${String(e)}`]);
        throw e;
      }
      const detail = res && typeof res === 'object' && 'ok' in (res as object)
        ? JSON.stringify(res)
        : typeof res === 'string' ? res : 'returned';
      rec0([`${name}(${String(a[0])}${a.length > 1 ? ', ' + String(a[1]) : ''}) -> ${detail}`]);
      return res;
    };
    const rec0 = (lines: string[]) => {
      const w = window as unknown as { __nativeLog?: string[] };
      w.__nativeLog = [...(w.__nativeLog ?? []), ...lines].slice(-40);
    };
    return {
      // EXACTLY the workspace path: creates one unconfigured level and returns its ID.
      // The ID is what lets the chart complete H-LINE (select it + leave the tool), so a
      // harness that returned the store's `{ok}` object instead would hide D1's second half.
      create: rec('create', (price: number) => createUnconfiguredChartLevel(store, symbol, price)),
      updatePrice: rec('updatePrice', (levelId: string, price: number) =>
        store.updateKeyLevel(symbol, levelId, { price })),
      setEnabled: rec('setEnabled', (levelId: string, enabled: boolean) =>
        store.setKeyLevelEnabled(symbol, levelId, enabled)),
      setLabel: rec('setLabel', (levelId: string, label: string) => store.updateKeyLevel(symbol, levelId, { label })),
      remove: rec('remove', (levelId: string) => store.removeKeyLevel(symbol, levelId)),
      setArmed: rec('setArmed', (levelId: string, armed: boolean) => store.setKeyLevelArmed(symbol, levelId, armed)),
      setSetupPermission: rec('setSetupPermission', (levelId: string, setups: readonly string[]) =>
        store.setKeyLevelUiSetupPermission(symbol, levelId, setups as never)),
    };
  }, [store, symbol]);

  // ── Bars. A tick gives the 1m array a NEW IDENTITY (the real trigger). ───
  const [tickCount, setTickCount] = useState(0);
  const [live1m, setLive1m] = useState(true);
  const [shortPanel, setShortPanel] = useState(false);
  const [loadingBlip, setLoadingBlip] = useState(false);
  const [diagOn, setDiagOn] = useState(false);
  const [diagSnapshot, setDiagSnapshot] = useState<DragDiagnosticsSnapshot | null>(null);
  // H-LINE is workspace state in the real app (`DizerWorkspace.hlineActive`), so it must be
  // workspace state here too: the chart only OWNS the gesture, the toolbar owns the mode.
  const [hlineActive, setHlineActive] = useState(false);

  const bars1mMemo = useMemo(() => bars1m(390), []);
  // On every tick the 1m array gets a NEW identity AND the last bar's close
  // moves — exactly what a 1-second provider tick does to a live 1m candle.
  const bars1mLive = useMemo(() => {
    const base = bars1m(390);
    if (!live1m) return base;
    const drift = tickCount * 0.01;
    const last = base[base.length - 1];
    const moved: CandleBar = { ...last, close: Math.round((last.close + drift) * 100) / 100 };
    return [...base.slice(0, base.length - 1), moved];
  }, [bars1mMemo, tickCount, live1m]);

  const bars10mMemo = useMemo(() => bars10m(200), []);
  const barsDailyMemo = useMemo(() => barsDaily(120), []);

  // DAILY candles: the harness exposes a control that updates the CURRENT
  // daily bar, to test whether the chart reflects it.
  const [dailyTick, setDailyTick] = useState(0);
  const barsDailyLive = useMemo(() => {
    const base = barsDaily(120);
    if (dailyTick === 0) return base;
    const last = base[base.length - 1];
    const moved: CandleBar = {
      ...last,
      close: Math.round((last.close + dailyTick * 0.5) * 100) / 100,
      high: Math.round((last.high + Math.max(0, dailyTick * 0.5)) * 100) / 100,
    };
    return [...base.slice(0, base.length - 1), moved];
  }, [barsDailyMemo, dailyTick]);

  const onSelectLevel = useCallback((levelId: string | null, owner: string) => {
    setSelectedLevelId(levelId);
    setSelectedLevelOwner(levelId ? owner : null);
  }, []);

  // A symbol change must drop the editor, and (via key={symbol}) remounts the charts.
  const changeSymbol = (next: string) => {
    setSelectedLevelId(null);
    setSelectedLevelOwner(null);
    setSymbol(next);
  };

  const overlayBase = {
    vwapPoints: [],
    vwapValue: null,
    vwapEnabled: false,
    showVwap: false,
    atrValue: null,
    atrEnabled: false,
    showAtr: false,
    showVmom: false,
    showRvol: false,
  };

  const rowHeight = shortPanel ? 120 : Math.round(window.innerHeight * CHART_ROW_SHARE);

  const levelProps = {
    keyLevels: levels,
    hlineActive,
    onCreateLevel: levelActions.create,
    onUpdateLevelPrice: levelActions.updatePrice,
    onSetLevelEnabled: levelActions.setEnabled,
    onSetLevelLabel: levelActions.setLabel,
    onDeleteLevel: levelActions.remove,
    setHlineActive,
    onSetArmed: levelActions.setArmed,
    onSetSetupPermission: levelActions.setSetupPermission,
    selectedLevelId,
    selectedLevelOwner,
    onSelectLevel,
  };

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--bg-root, #0b0c11)' }}>
      {/* ── Harness controls ───────────────────────────────────────────── */}
      <div data-testid="controls" style={{ display: 'flex', gap: 6, padding: 6, background: '#1e293b', fontSize: 11, flexWrap: 'wrap' }}>
        <span style={{ color: '#94a3b8', alignSelf: 'center' }}>NATIVE REPRO</span>
        <button data-testid="tick" onClick={() => setTickCount((c) => c + 1)}>TICK 1m ({tickCount})</button>
        <button data-testid="daily-tick" onClick={() => setDailyTick((c) => c + 1)}>TICK DAILY ({dailyTick})</button>
        <button data-testid="toggle-short" onClick={() => setShortPanel((s) => !s)}>
          {shortPanel ? 'PANEL: 120px' : 'PANEL: roomy'}
        </button>
        <button data-testid="toggle-live" onClick={() => setLive1m((l) => !l)}>
          1m live: {live1m ? 'ON' : 'OFF'}
        </button>
        <button data-testid="toggle-hline" onClick={() => setHlineActive((h) => !h)}>
          H-LINE: {hlineActive ? 'ON' : 'OFF'}
        </button>
        <button data-testid="blip-loading" onClick={() => {
          setLoadingBlip(true);
          window.setTimeout(() => setLoadingBlip(false), 250);
        }}>
          BLIP loading 250ms
        </button>
        <button data-testid="switch-symbol" onClick={() => changeSymbol(symbol === 'SPY' ? 'QQQ' : 'SPY')}>
          SWITCH → {symbol === 'SPY' ? 'QQQ' : 'SPY'} (now {symbol})
        </button>
        <span data-testid="state" style={{ color: '#94a3b8', alignSelf: 'center' }}>
          sel={selectedLevelId ?? '-'} owner={selectedLevelOwner ?? '-'} levels={levels.length} tick={tickCount} dTick={dailyTick} hline={hlineActive ? 'ON' : 'OFF'}
        </span>
        <button
          data-testid="toggle-diag"
          onClick={() => {
            const next = !diagOn;
            setDiagOn(next);
            setDragDiagnosticsEnabled(next);
          }}
        >
          DIAGNOSTICS: {diagOn ? 'ON' : 'OFF'}
        </button>
        <button data-testid="diag-read" onClick={() => setDiagSnapshot(dragDiagnosticsSnapshot())}>
          READ DIAG
        </button>
        <button
          data-testid="reset-levels"
          onClick={() => {
            seedLevels(storeRef.current, symbol);
            setSelectedLevelId(null);
            setSelectedLevelOwner(null);
          }}
        >
          RESET LEVELS
        </button>
      </div>

      {/* ── The real chart row: DAILY : 10m : 1m at 1 : 1.3 : 1.7 ───────── */}
      <div
        data-testid="chart-row"
        style={{ display: 'flex', height: rowHeight, minHeight: 0, width: '100%' }}
      >
        {PANELS.map((p) => {
          const weight = CHART_WIDTH_WEIGHTS[p.id];
          const bars = p.id === '1m' ? bars1mLive : p.id === '10m' ? bars10mMemo : barsDailyLive;
          // Explicit percentage widths. A flex-basis of 0 with `min-width: 0` is not
          // enough here: the SVG carries its measured `width` attribute, so the flex
          // item's auto min-size grows to the full row and the other two collapse.
          return (
            <div
              key={p.id}
              data-testid={p.testid}
              style={{
                width: `${(weight / CHART_TOTAL_WEIGHT) * 100}%`,
                height: '100%',
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              }}
            >
              <div className="dvp-panel" style={{ flex: '1 1 auto', width: '100%', minWidth: 0 }}>
                <TfChartPane
                  title={p.title}
                  symbol={symbol}
                  loading={loadingBlip}
                  bars={bars}
                  supplyItem={null}
                  maxCandles={p.id === '1m' ? 120 : p.id === '10m' ? 80 : 60}
                  indicatorOverlay={overlayBase}
                  {...levelProps}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Status area for direct store evidence ───────────────────────── */}
      <div data-testid="store-evidence" style={{ padding: '4px 8px', background: '#0f172a', color: '#94a3b8', fontSize: 11, overflow: 'auto', flex: 1 }}>
        {`store levels for ${symbol}: `}
        {levels.length === 0 ? '(none)' : levels.map((l) => `${l.id}@${l.price}${l.armed ? '·ARMED' : ''}${l.setupPermission?.length ? `·SETUP[${l.setupPermission.join('+')}]` : ''}`).join(', ')}
        <div data-testid="action-log" style={{ color: '#f59e0b', whiteSpace: 'pre-wrap' }}>
          {((window as unknown as { __nativeLog?: string[] }).__nativeLog ?? []).join('\n')}
        </div>
        <div data-testid="diag-log" style={{ color: '#38bdf8', whiteSpace: 'pre-wrap', fontSize: 10 }}>
          {diagSnapshot
            ? diagSnapshot.events.map((e) => `${e.kind}: ${e.detail}`).join('\n')
            : '(diagnostics not read)'}
        </div>
        <div data-testid="diag-meta" style={{ display: 'none' }}>
          {diagSnapshot
            ? `enabled=${diagSnapshot.enabled} mounts=${diagSnapshot.chartMounts} unmounts=${diagSnapshot.chartUnmounts} events=${diagSnapshot.events.length}`
            : 'none'}
        </div>
      </div>
    </div>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(<NativeHarness />);
