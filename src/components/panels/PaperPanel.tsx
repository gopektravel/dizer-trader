import React, { useState } from 'react';
import { usePaperSnapshot, usePaperTradingStore } from '../../paper/store';
import { lotOpenPnL, lotOpenR } from './paperDisplayMath';

export interface PaperPanelProps {
  selectedSymbol?: string;
  selectedSymbolWatching?: boolean;
}

const money = (value: number) => `$${value.toFixed(2)}`;
const price = (value: number) => value.toFixed(2);
const pnlMoney = (value: number) => `${value >= 0 ? '+' : ''}$${Math.abs(value).toFixed(2)}`;
const rMultiple = (value: number, riskUSD: number) => `${riskUSD > 0 ? (value / riskUSD).toFixed(2) : '—'}R`;

export const PaperPanel: React.FC<PaperPanelProps> = ({
  selectedSymbol = '',
  selectedSymbolWatching = false,
}) => {
  const store = usePaperTradingStore();
  const snapshot = usePaperSnapshot();
  const [flattenScope, setFlattenScope] = useState<'all' | 'ticker'>('all');
  const [showDetails, setShowDetails] = useState(false);

  const selectedPosition = snapshot.positions.find((position) => position.symbol === selectedSymbol) ?? null;
  const displayedPosition = selectedPosition ?? snapshot.positions[0] ?? null;
  const canFlatten = flattenScope === 'all'
    ? snapshot.openPositionCount > 0
    : selectedPosition !== null;

  const handleFlatten = () => {
    if (!canFlatten) return;
    if (flattenScope === 'ticker' && selectedSymbol) {
      store.engine.flattenSymbol(selectedSymbol, Date.now(), 'Paper panel manual flatten');
    } else {
      store.engine.flattenAll(Date.now(), 'Paper panel manual flatten all');
    }
  };

  const lifecycle = displayedPosition
    ? 'MANAGING'
    : selectedSymbolWatching
      ? 'WATCHING'
      : snapshot.events.some((event) => event.kind.includes('EXIT') || event.kind.includes('FLATTEN'))
        ? 'EXITED'
        : 'DISARMED';

  const firstLot = displayedPosition?.lots[0] ?? null;
  // §1: the trade's R denominator is the DYNAMIC 1R, not the legacy fixed `settings.riskUSD`.
  const riskUSD = snapshot.currentRUSD;

  const row = (label: string, value: React.ReactNode, tone?: 'up' | 'down' | 'flat' | 'muted') => (
    <>
      <div style={{ opacity: 0.6, fontSize: '9px' }}>{label}</div>
      <div style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: tone === 'up' ? 'var(--color-green)' : tone === 'down' ? 'var(--color-red)' : tone === 'flat' ? 'var(--color-cyan)' : 'inherit' }}>
        {value}
      </div>
    </>
  );

  // FLAT STATE - show only account summary
  if (!displayedPosition) {
    return (
      <div className="panel paper-panel" style={{ padding: '8px 10px', height: '100%', overflow: 'auto' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '11px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 800, letterSpacing: '0.08em' }}>
              PAPER TRADING · INTERNAL
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
            <div><div style={{ opacity: 0.6, fontSize: '9px' }}>BALANCE</div><div style={{ fontFamily: 'var(--font-mono)', fontSize: '14px' }}>{money(snapshot.settings.startingBalanceUSD + snapshot.realizedPnlUSD)}</div></div>
            <div><div style={{ opacity: 0.6, fontSize: '9px' }}>EQUITY</div><div style={{ fontFamily: 'var(--font-mono)', fontSize: '14px' }}>{money(snapshot.equityUSD)}</div></div>
            <div><div style={{ opacity: 0.6, fontSize: '9px' }}>REALIZED P&L</div><div style={{ fontFamily: 'var(--font-mono)', fontSize: '14px', color: snapshot.realizedPnlUSD >= 0 ? 'var(--color-green)' : 'var(--color-red)' }}>{pnlMoney(snapshot.realizedPnlUSD)}</div></div>
            <div style={{ gridColumn: '1 / -1' }}>
              <div style={{ opacity: 0.6, fontSize: '9px' }}>RISK BUDGET</div>
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: '14px', fontWeight: 600 }}>
                BALANCE {money(snapshot.accountBalanceUSD)} · 1R {money(snapshot.currentRUSD)} · 4R {money(4 * snapshot.currentRUSD)}
              </div>
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px', opacity: 0.5 }}>
            <div style={{ fontSize: '11px', textAlign: 'center', color: 'var(--text-muted)' }}>
              NO OPEN POSITION
            </div>
            <div style={{ fontSize: '9px', textAlign: 'center', marginTop: '4px', color: 'var(--text-muted)' }}>
              {selectedSymbolWatching ? `Watching ${selectedSymbol} — armed levels will trigger entries` : 'Type a ticker and arm key levels to begin'}
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px' }}>
            <div style={{ opacity: 0.6, marginBottom: '4px', fontSize: '9px', letterSpacing: '0.04em' }}>RECENT EVENTS</div>
            {snapshot.events.slice(-8).reverse().length ? snapshot.events.slice(-8).reverse().map((event) => (
              <div key={event.id} title={event.reason} style={{ font: '9px var(--font-mono)', marginBottom: 2 }}>
                {event.atEt} · {event.symbol} · {event.kind} · {event.reasonCode}
              </div>
            )) : <div style={{ fontSize: '9px', opacity: 0.5 }}>No events yet</div>}
          </div>

          {snapshot.events.length > 0 && (
            <button
              onClick={() => setShowDetails(!showDetails)}
              style={{
                marginTop: '8px',
                padding: '4px 8px',
                fontSize: '9px',
                fontFamily: 'var(--font-mono)',
                background: 'transparent',
                border: '1px solid var(--border-dim)',
                borderRadius: '2px',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              {showDetails ? 'HIDE' : 'SHOW'} EVENT DETAILS ({snapshot.events.length})
            </button>
          )}

          {showDetails && snapshot.events.length > 0 && (
            <div style={{ marginTop: '8px', maxHeight: '200px', overflow: 'auto', border: '1px solid var(--border-dim)', borderRadius: '2px', padding: '4px' }}>
              {snapshot.events.slice().reverse().map((event) => (
                <div key={event.id} style={{ font: '9px var(--font-mono)', marginBottom: 4, padding: '4px', background: 'var(--bg-input, #0e1017)', borderRadius: '2px' }}>
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '2px' }}>
                    <span style={{ color: 'var(--color-cyan)' }}>{event.atEt}</span>
                    <span style={{ fontWeight: 700 }}>{event.symbol}</span>
                    <span style={{ color: 'var(--text-muted)' }}>{event.kind}</span>
                  </div>
                  <div style={{ fontSize: '8px', opacity: 0.7 }}>{event.reason}</div>
                  {event.reasonCode && <div style={{ fontSize: '8px', opacity: 0.5 }}>Code: {event.reasonCode}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // IN POSITION STATE - show position details
  const openPnL = displayedPosition.openPnL;
  const openR = displayedPosition.openR;
  const isLong = displayedPosition.direction === 'LONG';

  return (
    <div className="panel paper-panel" style={{ padding: '8px 10px', height: '100%', overflow: 'auto' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '11px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 800, letterSpacing: '0.08em' }}>
            PAPER TRADING · INTERNAL
          </div>
          <button
            onClick={handleFlatten}
            disabled={!canFlatten}
            className="paper-flatten"
            style={{
              padding: '2px 6px',
              background: canFlatten ? 'rgba(255,59,48,0.18)' : 'transparent',
              color: canFlatten ? 'var(--color-red)' : 'var(--text-muted)',
              border: `1px solid ${canFlatten ? 'rgba(255,59,48,0.55)' : 'var(--border-dim)'}`,
              borderRadius: '2px',
              cursor: canFlatten ? 'pointer' : 'not-allowed',
              font: '700 8px var(--font-mono)',
              letterSpacing: '0.04em',
            }}
            title={canFlatten ? 'Flatten internal paper position(s); no broker call' : 'No paper position to flatten'}
          >
            FLATTEN PAPER POSITION
          </button>
        </div>

        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', opacity: canFlatten ? 1 : 0.5 }}>
          <label><input type="radio" name="flatten-scope" checked={flattenScope === 'all'} onChange={() => setFlattenScope('all')} /> ALL</label>
          <label title={selectedSymbol || 'No selected ticker'}>
            <input type="radio" name="flatten-scope" checked={flattenScope === 'ticker'} onChange={() => setFlattenScope('ticker')} /> TICKER
          </label>
        </div>

        <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
          <div><div style={{ opacity: 0.6, fontSize: '9px' }}>BALANCE</div><div style={{ fontFamily: 'var(--font-mono)' }}>{money(snapshot.settings.startingBalanceUSD + snapshot.realizedPnlUSD)}</div></div>
          <div><div style={{ opacity: 0.6, fontSize: '9px' }}>EQUITY</div><div style={{ fontFamily: 'var(--font-mono)' }}>{money(snapshot.equityUSD)}</div></div>
          <div><div style={{ opacity: 0.6, fontSize: '9px' }}>REALIZED P&L</div><div style={{ fontFamily: 'var(--font-mono)', color: snapshot.realizedPnlUSD >= 0 ? 'var(--color-green)' : 'var(--color-red)' }}>{pnlMoney(snapshot.realizedPnlUSD)}</div></div>
          <div style={{ gridColumn: '1 / -1' }}>
            <div style={{ opacity: 0.6, fontSize: '9px' }}>RISK BUDGET</div>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', fontWeight: 600 }}>
              BALANCE {money(snapshot.accountBalanceUSD)} · 1R {money(snapshot.currentRUSD)} · 4R {money(4 * snapshot.currentRUSD)}
            </div>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
            <div style={{ opacity: 0.6, fontSize: '9px', letterSpacing: '0.04em' }}>OPEN POSITION</div>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, color: isLong ? 'var(--color-green)' : 'var(--color-red)' }}>
              {isLong ? 'LONG' : 'SHORT'} · {displayedPosition.symbol}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px' }}>
            {row('Quantity', displayedPosition.quantity)}
            {row('Avg Entry', price(displayedPosition.averageEntry))}
            {row('Current Price', price(displayedPosition.currentPrice))}
            {row('Unrealized P&L', pnlMoney(openPnL), openPnL >= 0 ? 'up' : 'down')}
            {row('Unrealized R', rMultiple(openPnL, riskUSD), openR >= 0 ? 'up' : 'down')}
            {row('Setup', displayedPosition.setup ?? '—')}
            {row('Source Level', firstLot ? `${firstLot.keyLevelId} @ ${price(firstLot.keyLevelPrice)}` : '—')}
            {row('ATR Captured', firstLot ? price(firstLot.atr) : '—')}
            {row('Lifecycle', lifecycle)}
            {row('4R Target', displayedPosition.fourRTaken ? 'TAKEN' : 'PENDING')}
            {row('10R Target', displayedPosition.tenRTaken ? 'TAKEN' : 'PENDING')}
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px' }}>
          <div style={{ opacity: 0.6, marginBottom: '4px', fontSize: '9px', letterSpacing: '0.04em' }}>STOP LEGS</div>
          {displayedPosition.stops.length ? displayedPosition.stops.map((stop) => (
            <div key={stop.id} style={{ font: '9px var(--font-mono)', marginBottom: 2, display: 'flex', gap: '8px', alignItems: 'center' }}>
              <span style={{ textTransform: 'uppercase', fontSize: '8px', opacity: 0.7 }}>{stop.kind}</span>
              <span style={{ fontFamily: 'var(--font-mono)' }}>{stop.quantity} @ {price(stop.stopPrice)}</span>
              <span style={{ color: stop.active ? 'var(--color-cyan)' : 'var(--text-muted)', fontSize: '8px' }}>
                {stop.active ? 'ACTIVE' : 'INACTIVE'}
              </span>
              {stop.hitAtMs && (
                <span style={{ fontSize: '8px', opacity: 0.5 }}>hit {new Date(stop.hitAtMs).toLocaleTimeString()}</span>
              )}
            </div>
          )) : <div style={{ fontSize: '9px', opacity: 0.5 }}>No stop legs</div>}
        </div>

        <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px' }}>
          <div style={{ opacity: 0.6, marginBottom: '4px', fontSize: '9px', letterSpacing: '0.04em' }}>INDIVIDUAL LOTS</div>
          {displayedPosition.lots.length ? displayedPosition.lots.filter(l => l.openQuantity > 0).map((lot) => (
            <div key={lot.id} style={{ font: '9px var(--font-mono)', marginBottom: 4, padding: '4px', background: 'var(--bg-input, #0e1017)', borderRadius: '2px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '2px' }}>
                <span>{lot.setup} {lot.entryKind}</span>
                <span style={{ color: lot.direction === 'LONG' ? 'var(--color-green)' : 'var(--color-red)' }}>{lot.direction}</span>
              </div>
              <div style={{ display: 'flex', gap: '12px', fontSize: '8px', opacity: 0.8 }}>
                <span>Shares: {lot.openQuantity} / {lot.quantity}</span>
                <span>Entry: {price(lot.fillPrice)}</span>
                <span>ATR: {price(lot.atr)}</span>
                <span>P&L: {pnlMoney(lotOpenPnL(lot, displayedPosition.currentPrice))}</span>
                <span title={`Lot sizing budget ${money(lot.riskUSD)} (the 1R snapshot at this entry)`}>
                  R: {riskUSD > 0 ? `${lotOpenR(lot, displayedPosition.currentPrice, riskUSD).toFixed(2)}R` : '—'}
                </span>
              </div>
              {lot.confirmations && lot.confirmations.length > 0 && (
                <div style={{ marginTop: '2px', fontSize: '8px', opacity: 0.6 }}>
                  Confirmations: {lot.confirmations.map(c => c.id).join(', ')}
                </div>
              )}
            </div>
          )) : <div style={{ fontSize: '9px', opacity: 0.5 }}>No open lots</div>}
        </div>

        <div style={{ borderTop: '1px solid var(--border-dim)', paddingTop: '6px' }}>
          <div style={{ opacity: 0.6, marginBottom: '4px', fontSize: '9px', letterSpacing: '0.04em' }}>RECENT EVENTS</div>
          {snapshot.events.slice(-8).reverse().length ? snapshot.events.slice(-8).reverse().map((event) => (
            <div key={event.id} title={event.reason} style={{ font: '9px var(--font-mono)', marginBottom: 2 }}>
              {event.atEt} · {event.symbol} · {event.kind} · {event.reasonCode}
            </div>
          )) : <div style={{ fontSize: '9px', opacity: 0.5 }}>No events yet</div>}
        </div>

        <button
          onClick={() => setShowDetails(!showDetails)}
          style={{
            marginTop: '8px',
            padding: '4px 8px',
            fontSize: '9px',
            fontFamily: 'var(--font-mono)',
            background: 'transparent',
            border: '1px solid var(--border-dim)',
            borderRadius: '2px',
            color: 'var(--text-secondary)',
            cursor: 'pointer',
          }}
        >
          {showDetails ? 'HIDE' : 'SHOW'} EVENT DETAILS ({snapshot.events.length})
        </button>

        {showDetails && snapshot.events.length > 0 && (
          <div style={{ marginTop: '8px', maxHeight: '200px', overflow: 'auto', border: '1px solid var(--border-dim)', borderRadius: '2px', padding: '4px' }}>
            {snapshot.events.slice().reverse().map((event) => (
              <div key={event.id} style={{ font: '9px var(--font-mono)', marginBottom: 4, padding: '4px', background: 'var(--bg-input, #0e1017)', borderRadius: '2px' }}>
                <div style={{ display: 'flex', gap: '8px', marginBottom: '2px' }}>
                  <span style={{ color: 'var(--color-cyan)' }}>{event.atEt}</span>
                  <span style={{ fontWeight: 700 }}>{event.symbol}</span>
                  <span style={{ color: 'var(--text-muted)' }}>{event.kind}</span>
                </div>
                <div style={{ fontSize: '8px', opacity: 0.7 }}>{event.reason}</div>
                {event.reasonCode && <div style={{ fontSize: '8px', opacity: 0.5 }}>Code: {event.reasonCode}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};