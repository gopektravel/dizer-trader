import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CandleChart } from '../charts/CandleChart';
import { SPY_REAL_BARS } from '../charts/volumeFixtures';
import { OfflineSessionPlayer, REPLAY_LABEL, type ReplayLevelSpec } from '../../replay/offlineSessionReplay';
import type { KeyLevel } from '../../universe/keyLevels';
import type { KeyLevelSetupId } from '../../universe/keyLevelSetupPermission';

const SPEEDS = [1, 5, 20, 60] as const;

function formatEt(ts: number): string {
  return new Date(ts).toLocaleString('en-US', {
    timeZone: 'America/New_York',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * Historical session replay lab — ISOLATED, SIMULATION ONLY.
 *
 * Steps the REAL `PaperExecutionEngine` through a genuine historical 1-minute session
 * (390 real SPY bars), one closed bar per STEP, with play / pause / speed, live chart
 * progression and full trade-event inspection. No providers, no paper store, no
 * persistence. The engine sees only bars revealed so far — no future access.
 */
export const ReplayLabPanel: React.FC = () => {
  const [levelPrice, setLevelPrice] = useState('770.00');
  const [setup, setSetup] = useState<KeyLevelSetupId>('VOLCANO');
  const [direction, setDirection] = useState<'LONG' | 'SHORT'>('LONG');
  const [speed, setSpeed] = useState<number>(5);
  const [playing, setPlaying] = useState(false);
  const [version, setVersion] = useState(0);
  const playerRef = useRef<OfflineSessionPlayer | null>(null);
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const levelSpec = useMemo<ReplayLevelSpec>(() => {
    const price = Number(levelPrice);
    return {
      price: Number.isFinite(price) ? price : 772.3,
      direction,
      setupPermission: [setup],
      label: `replay ${setup} @ ${levelPrice}`,
    };
  }, [levelPrice, direction, setup]);

  // Default scenario (S1 audit fix): Volcano LONG @ 770.00 on the bundled session
  // genuinely fires (ENTRY → ADD → +4R → stopout → re-entries). Rejections are logged
  // (logNoTradeRejections) so a quiet stretch shows WHY nothing fired instead of
  // an empty panel. Display-layer choice only — no rule change.
  const ensurePlayer = useCallback((): OfflineSessionPlayer => {
    if (!playerRef.current) {
      playerRef.current = new OfflineSessionPlayer({
        symbol: 'SPY',
        bars: SPY_REAL_BARS,
        levels: [levelSpec],
        settings: { logNoTradeRejections: true },
      });
    }
    return playerRef.current;
  }, [levelSpec]);

  const arm = useCallback(() => {
    playerRef.current = new OfflineSessionPlayer({
      symbol: 'SPY',
      bars: SPY_REAL_BARS,
      levels: [levelSpec],
      settings: { logNoTradeRejections: true },
    });
    setPlaying(false);
    setVersion((v) => v + 1);
  }, [levelSpec]);

  // ARM on first mount so the panel is never empty.
  useEffect(() => {
    arm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const player = ensurePlayer();
  void version;

  const advance = useCallback(
    (count: number) => {
      const p = ensurePlayer();
      for (let i = 0; i < count && !p.done; i += 1) p.step();
      setVersion((v) => v + 1);
      if (p.done) setPlaying(false);
    },
    [ensurePlayer]
  );

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => advance(speedRef.current), 250);
    return () => window.clearInterval(timer);
  }, [playing, advance]);

  const displayLevels = useMemo<KeyLevel[]>(
    () => [
      {
        id: 'replay-lab-1',
        symbol: 'SPY',
        price: levelSpec.price,
        label: levelSpec.label,
        enabled: true,
        source: 'manual',
        armed: true,
        monitoring: true,
        direction: levelSpec.direction ?? 'BOTH',
        setupPermission: [...(levelSpec.setupPermission ?? [])],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [levelSpec]
  );

  const steps = player.completedSteps;
  const events = player.allEvents;
  const position = player.getPosition();
  const lastStep = steps[steps.length - 1] ?? null;
  const signals = steps.filter((s) => s.signalKind !== null);

  return (
    <div
      data-testid="replay-lab"
      style={{
        padding: '10px 12px',
        fontFamily: 'var(--font-mono, monospace)',
        fontSize: 12,
        height: '100%',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        gap: 8,
        background: 'var(--bg-base, #0b0d13)',
        color: 'var(--text-primary, #e6e8f0)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 800, letterSpacing: '0.08em', fontSize: 15, color: '#ffb300' }}>
          SESSION REPLAY · SIMULATED
        </span>
        <span style={{ fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>{REPLAY_LABEL}</span>
        <span data-testid="replay-progress" style={{ marginLeft: 'auto', fontSize: 12 }}>
          BAR {player.cursor}/{player.total}
          {lastStep ? ` · ${formatEt(lastStep.barTimestamp)} ET · $${lastStep.close.toFixed(2)}` : ''}
        </span>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ fontSize: 10 }}>
          LEVEL PRICE
          <input
            data-testid="replay-level-price"
            value={levelPrice}
            onChange={(e) => setLevelPrice(e.target.value)}
            style={{ display: 'block', width: 90, fontFamily: 'inherit', fontSize: 12, padding: '4px 6px', background: 'var(--bg-input, #0e1017)', color: 'inherit', border: '1px solid var(--border-dim, #232838)', borderRadius: 3 }}
          />
        </label>
        <label style={{ fontSize: 10 }}>
          SETUP
          <select
            data-testid="replay-setup"
            value={setup}
            onChange={(e) => setSetup(e.target.value as KeyLevelSetupId)}
            style={{ display: 'block', fontFamily: 'inherit', fontSize: 12, padding: '4px 6px', background: 'var(--bg-input, #0e1017)', color: 'inherit', border: '1px solid var(--border-dim, #232838)', borderRadius: 3 }}
          >
            <option value="VOLCANO">VOLCANO</option>
            <option value="HAMMER">HAMMER</option>
            <option value="FLOOR_BREAK">FLOOR_BREAK</option>
          </select>
        </label>
        <label style={{ fontSize: 10 }}>
          DIRECTION
          <select
            data-testid="replay-direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value as 'LONG' | 'SHORT')}
            style={{ display: 'block', fontFamily: 'inherit', fontSize: 12, padding: '4px 6px', background: 'var(--bg-input, #0e1017)', color: 'inherit', border: '1px solid var(--border-dim, #232838)', borderRadius: 3 }}
          >
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </select>
        </label>
        <button data-testid="replay-arm" onClick={arm} style={btnStyle(true)}>
          ARM & RESET
        </button>
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <button data-testid="replay-step" onClick={() => advance(1)} disabled={player.done} style={btnStyle(true, player.done)}>
          STEP
        </button>
        <button data-testid="replay-runall" onClick={() => advance(player.total)} disabled={player.done} style={btnStyle(false, player.done)}>
          RUN ALL
        </button>
        <button
          data-testid="replay-play"
          onClick={() => (player.done ? arm() : setPlaying((p) => !p))}
          style={btnStyle()}
        >
          {playing ? 'PAUSE' : player.done ? 'REPLAY' : 'PLAY'}
        </button>
        <label style={{ fontSize: 10 }}>
          SPEED
          <select
            data-testid="replay-speed"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            style={{ display: 'block', fontFamily: 'inherit', fontSize: 12, padding: '4px 6px', background: 'var(--bg-input, #0e1017)', color: 'inherit', border: '1px solid var(--border-dim, #232838)', borderRadius: 3 }}
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s} bars/tick
              </option>
            ))}
          </select>
        </label>
        <span style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)' }}>
          POS: {position.direction ?? 'FLAT'}{position.direction ? ` ${position.openQty} sh` : ''} · SIGNALS: {signals.length} · EVENTS: {events.length}
        </span>
      </div>

      <div data-testid="replay-verdict" style={{ fontSize: 11, lineHeight: 1.6, padding: '6px 8px', background: 'var(--bg-panel, #11131a)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 4 }}>
        <span style={{ fontWeight: 800 }}>LAST VERDICT{lastStep ? ` · ${formatEt(lastStep.barTimestamp)} ET · $${lastStep.close.toFixed(2)}` : ''}: </span>
        {!lastStep ? (
          <span style={{ color: 'var(--text-muted, #5e657d)' }}>press STEP to evaluate the first bar</span>
        ) : lastStep.signalKind ? (
          <span style={{ color: '#ffb300' }}>{lastStep.signalKind} → {lastStep.eventKinds.join(' → ') || '(no events)'}</span>
        ) : (
          <span style={{ color: 'var(--text-secondary, #9aa1b8)' }}>
            no signal{lastStep.rejectionCodes.length > 0 ? ` — refused: ${lastStep.rejectionCodes.join(', ')}` : ' (no armed level evaluated this bar)'} · {lastStep.eventKinds.join(' → ') || 'no events'}
          </span>
        )}
      </div>

      <div style={{ flex: '0 0 320px', minHeight: 320, border: '1px solid var(--border-dim, #1e2230)', borderRadius: 4, overflow: 'hidden' }}>
        <CandleChart bars={player.revealedBars} symbol="SPY" label="REPLAY" keyLevels={displayLevels} />
      </div>

      <div data-testid="replay-events" style={{ fontSize: 11, lineHeight: 1.6 }}>
        <div style={{ fontWeight: 800, marginBottom: 4 }}>TRADE EVENTS ({events.length})</div>
        {(() => {
          const counts = new Map<string, number>();
          for (const e of events) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
          const order = ['ENTRY', 'ADD', 'REENTRY', 'VWAP_ADD', 'TAKE_PROFIT_4R', 'TAKE_PROFIT_10R', 'PARTIAL_STOP', 'FULL_STOP', 'EOD_FLATTEN', 'REVERSAL', 'NO_TRADE'];
          const shown = order.filter((k) => counts.has(k)).map((k) => `${k}:${counts.get(k)}`);
          return (
            <div data-testid="replay-event-summary" style={{ marginBottom: 6, color: 'var(--text-secondary, #9aa1b8)' }}>
              session fills — {shown.length > 0 ? shown.join(' · ') : '(none yet)'}
            </div>
          );
        })()}
        {events.length === 0 && <div style={{ color: 'var(--text-muted, #5e657d)' }}>(none yet — STEP or PLAY the session)</div>}
        {[...events].slice(-30).reverse().map((e, i) => (
          <div key={`${e.id ?? i}-${i}`} style={{ marginBottom: 2 }}>
            <span style={{ color: '#ffb300' }}>{e.kind}</span>{' '}
            <span style={{ color: 'var(--text-secondary, #9aa1b8)' }}>
              {e.quantity != null ? `${e.quantity} sh` : ''}{e.fillPrice != null ? ` @ $${e.fillPrice.toFixed(2)}` : ''}{e.reasonCode ? ` · ${e.reasonCode}` : ''}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

const btnStyle = (primary = false, disabled = false): React.CSSProperties => ({
  fontSize: 10,
  fontFamily: 'var(--font-mono, monospace)',
  padding: '4px 10px',
  cursor: disabled ? 'not-allowed' : 'pointer',
  background: primary && !disabled ? 'rgba(255,179,0,0.15)' : 'var(--bg-input, #0e1017)',
  border: `1px solid ${primary && !disabled ? 'rgba(255,179,0,0.5)' : 'var(--border-dim, #232838)'}`,
  borderRadius: 3,
  color: disabled ? 'var(--text-muted, #5e657d)' : primary ? '#ffb300' : 'var(--text-secondary, #9aa1b8)',
  opacity: disabled ? 0.5 : 1,
});
