/**
 * Paper Party — Terminal Header
 * 
 * Top control bar with prominent PAPER TRADING banner, active symbol switcher,
 * live market clock, broker/data status indicators, and EOD auto-flatten status.
 */

import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Radio,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { TzConnectionSnapshot } from '../../broker/tradezero/types';

interface TerminalHeaderProps {
  activeSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  brokerSnapshot: TzConnectionSnapshot | null;
  onReconnectBroker: () => void;
  marketData: {
    name: string;
    connected: boolean;
    dataQuality: 'REALTIME' | 'DELAYED' | 'DISCONNECTED';
    sessionPhase?: 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';
    errorMessage?: string;
    warningMessage?: string;
  };
  eodArmed: boolean;
  onToggleEodArmed: () => void;
}

const QUICK_SYMBOLS = ['NVDA', 'TSLA', 'AAPL', 'AMD', 'SPY', 'QQQ'];

const SESSION_PHASE_LABEL: Record<string, { label: string; color: string }> = {
  REGULAR: { label: 'REGULAR HOURS', color: 'var(--color-green)' },
  PRE_MARKET: { label: 'PRE-MARKET', color: 'var(--color-paper)' },
  AFTER_HOURS: { label: 'AFTER HOURS', color: 'var(--color-cyan)' },
  CLOSED: { label: 'MARKET CLOSED', color: 'var(--text-muted)' },
};

const BROKER_BADGE: Record<
  string,
  { label: string; cls: string; dot: string; reconnect: boolean }
> = {
  disconnected: { label: 'TZ: DISCONNECTED', cls: 'status-pill font-mono', dot: 'standby', reconnect: true },
  connecting: { label: 'TZ: CONNECTING…', cls: 'status-pill font-mono', dot: 'standby', reconnect: false },
  paper_connected: { label: 'TZ: PAPER CONNECTED', cls: 'status-pill font-mono', dot: 'online', reconnect: false },
  error: { label: 'TZ: ERROR', cls: 'status-pill font-mono', dot: 'standby', reconnect: true },
  unsafe_account: { label: 'TZ: UNSAFE ACCOUNT', cls: 'status-pill font-mono', dot: 'standby', reconnect: true },
};

export const TerminalHeader: React.FC<TerminalHeaderProps> = ({
  activeSymbol,
  onSelectSymbol,
  brokerSnapshot,
  onReconnectBroker,
  marketData,
  eodArmed,
  onToggleEodArmed,
}) => {
  const [clock, setClock] = useState<string>('');
  const [inputVal, setInputVal] = useState<string>(activeSymbol);

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setClock(
        now.toLocaleTimeString('en-US', {
          timeZone: 'America/New_York',
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }) + ' EST'
      );
    };

    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    setInputVal(activeSymbol);
  }, [activeSymbol]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (inputVal.trim()) {
      onSelectSymbol(inputVal.trim().toUpperCase());
    }
  };

  const badge = BROKER_BADGE[brokerSnapshot?.state || 'disconnected'];
  const brokerMessage = brokerSnapshot?.message || 'Broker backend not yet queried.';

  // Fail-safe: the backend only emits the four known phases, but an unknown value must
  // never take the render path down (it would unmount the whole terminal).
  const sessionLabel =
    SESSION_PHASE_LABEL[marketData.sessionPhase ?? 'CLOSED'] ?? SESSION_PHASE_LABEL.CLOSED;

  return (
    <header className="terminal-header">
      {/* Left: Branding & Prominent PAPER Indicator */}
      <div className="header-left">
        <div className="brand-badge">
          <Activity className="logo-icon" size={16} />
          <span>PAPER PARTY</span>
        </div>

        {/* Unmissable Paper Trading Indicator */}
        <div className="paper-indicator-badge" title="Safe Simulation Mode — No real money or live broker connections active">
          <span className="pulse-dot" />
          <span>PAPER TRADING</span>
        </div>

        {/* Ticker Switcher */}
        <form onSubmit={handleSubmit} className="ticker-switcher">
          <input
            type="text"
            className="ticker-input"
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value.toUpperCase())}
            maxLength={6}
            placeholder="SYM"
            spellCheck={false}
          />
        </form>

        <div style={{ display: 'flex', gap: '3px' }}>
          {QUICK_SYMBOLS.map((sym) => (
            <button
              key={sym}
              type="button"
              className={`quick-ticker-btn ${activeSymbol === sym ? 'active' : ''}`}
              onClick={() => onSelectSymbol(sym)}
            >
              {sym}
            </button>
          ))}
        </div>
      </div>

      {/* Center: Market Clock & Session State */}
      <div className="header-center">
        <div className="status-pill font-mono">
          <Clock size={12} style={{ color: 'var(--color-cyan)' }} />
          <span>{clock || '--:--:-- EST'}</span>
          <span style={{ color: 'var(--text-muted)' }}>|</span>
          <span style={{ color: sessionLabel.color, fontWeight: 700 }}>
            {sessionLabel.label}
          </span>
        </div>
      </div>

      {/* Right: Subsystems & Auto-Flatten Guard */}
      <div className="header-right">
        {/* EOD Auto-Flatten Status */}
        <button
          type="button"
          onClick={onToggleEodArmed}
          className="status-pill font-mono"
          style={{
            cursor: 'pointer',
            borderColor: eodArmed ? 'rgba(245, 158, 11, 0.4)' : 'var(--border-dim)',
            color: eodArmed ? 'var(--color-paper)' : 'var(--text-muted)',
          }}
          title="Click to toggle EOD Auto-Flatten (15:55 EST)"
        >
          <ShieldAlert size={12} />
          <span>AUTO-FLATTEN 15:55: {eodArmed ? 'ARMED' : 'DISARMED'}</span>
        </button>

        {/* Broker Connection Status */}
        <div
          className={badge.cls}
          title={brokerMessage}
          style={{ maxWidth: '260px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          <span className={`status-dot ${badge.dot}`} />
          <span>{badge.label}</span>
          {brokerSnapshot?.paperVerified && brokerSnapshot.accountId ? (
            <span style={{ color: 'var(--text-muted)' }}> · {brokerSnapshot.accountId}</span>
          ) : null}
          {badge.reconnect ? (
            <button
              type="button"
              onClick={onReconnectBroker}
              className="adjust-btn"
              title="Reconnect to TradeZero Paper"
              style={{ padding: '1px 6px', marginLeft: '6px' }}
            >
              <RefreshCw size={11} /> RECONNECT
            </button>
          ) : null}
        </div>

        {/* Market Data Connection Status */}
        <div
          className="status-pill font-mono"
          title={
            marketData.errorMessage ||
            marketData.warningMessage ||
            (marketData.connected ? `Streaming ${marketData.name} live feed.` : `${marketData.name} feed in standby.`)
          }
        >
          <Radio
            size={12}
            style={{
              color: marketData.connected
                ? 'var(--color-green)'
                : marketData.errorMessage
                  ? 'var(--color-red)'
                  : 'var(--color-paper)',
            }}
          />
          <span>
            {marketData.name}: {marketData.connected ? 'STREAMING' : marketData.errorMessage ? 'ERROR' : 'STANDBY'}
          </span>
        </div>

        {/* Warning Icon reminder */}
        <div title="Initial Foundation — Real credentials disarmed" style={{ color: 'var(--text-muted)', display: 'flex' }}>
          <AlertTriangle size={14} />
        </div>
      </div>
    </header>
  );
};
