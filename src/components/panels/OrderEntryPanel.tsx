/**
 * Paper Party — Order Entry & Fast Trading Controls
 * 
 * High-density day trading ticket inspired by Sterling Pro & DAS Trader:
 * - Direct BUY and SHORT execution buttons
 * - Instant position reduction controls: CLOSE 50%, FLATTEN 100%
 * - Risk-based 1R share calculation from Stop Distance
 * - Limit, Stop, TIF inputs
 * - Synthetic OCO & TP toggles (placeholders)
 */

import React, { useState } from 'react';
import {
  Calculator,
  Compass,
  Zap,
} from 'lucide-react';
import { RiskEngine } from '../../engine/risk/RiskEngine';

interface OrderEntryPanelProps {
  symbol: string;
  currentPrice: number;
  riskEngine: RiskEngine;
}

export const OrderEntryPanel: React.FC<OrderEntryPanelProps> = ({
  symbol,
  currentPrice,
  riskEngine,
}) => {
  const [shares, setShares] = useState<number>(100);
  const [orderType, setOrderType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [limitPrice, setLimitPrice] = useState<number>(Number(currentPrice.toFixed(2)));
  const [stopPrice, setStopPrice] = useState<number>(Number((currentPrice * 0.98).toFixed(2)));
  const [tif, setTif] = useState<'DAY' | 'GTC' | 'IOC'>('DAY');
  const [oneRAmount, setOneRAmount] = useState<number>(100.0);
  const [enableOCO, setEnableOCO] = useState<boolean>(false);
  const [autoTP50, setAutoTP50] = useState<boolean>(true);

  // Synchronize limit/stop when symbol changes if needed
  React.useEffect(() => {
    setLimitPrice(Number(currentPrice.toFixed(2)));
    setStopPrice(Number((currentPrice * 0.98).toFixed(2)));
  }, [symbol, currentPrice]);

  // Dynamic 1R Calculation
  const sizingResult = riskEngine.calculatePositionSize({
    entryPrice: limitPrice > 0 ? limitPrice : currentPrice,
    stopPrice,
    oneRAmount,
  });

  const applyCalculatedShares = () => {
    if (sizingResult.recommendedShares > 0) {
      setShares(sizingResult.recommendedShares);
    }
  };

  return (
    <div className="panel" style={{ flex: 1, minHeight: '340px' }}>
      <div className="panel-header">
        <div className="title font-mono">
          <Zap size={13} style={{ color: 'var(--color-cyan)' }} />
          <span>ORDER ENTRY — {symbol}</span>
        </div>
        <span className="font-mono" style={{ fontSize: '10px', color: 'var(--color-paper)' }}>
          PAPER STANDBY
        </span>
      </div>

      <div className="panel-body">
        {/* Primary Action Buttons: BUY and SHORT */}
        <div className="action-btn-row">
          <button
            type="button"
            className="trading-btn buy"
            title="Non-functional placeholder — Broker disarmed"
          >
            <span>BUY {shares}</span>
            <span className="sub-text">
              {orderType} @ {orderType === 'LIMIT' ? `$${limitPrice.toFixed(2)}` : 'MKT'}
            </span>
          </button>

          <button
            type="button"
            className="trading-btn short"
            title="Non-functional placeholder — Broker disarmed"
          >
            <span>SHORT {shares}</span>
            <span className="sub-text">
              {orderType} @ {orderType === 'LIMIT' ? `$${limitPrice.toFixed(2)}` : 'MKT'}
            </span>
          </button>
        </div>

        {/* Rapid Position Management Controls */}
        <div className="fast-adjust-row">
          <button
            type="button"
            className="adjust-btn"
            title="Scale out half active position (disarmed)"
          >
            CLOSE 50%
          </button>
          <button
            type="button"
            className="adjust-btn flatten"
            title="Immediate flatten entire position & cancel orders (disarmed)"
          >
            FLATTEN 100%
          </button>
          <button
            type="button"
            className="adjust-btn"
            title="Double current position (disarmed)"
          >
            DOUBLE POS
          </button>
        </div>

        {/* Quantity Selection */}
        <div className="input-row">
          <label>SHARES:</label>
          <input
            type="number"
            value={shares}
            min={1}
            step={10}
            onChange={(e) => setShares(Math.max(1, parseInt(e.target.value) || 1))}
          />
        </div>

        {/* Quick Quantity Chips */}
        <div className="quick-qty-chips">
          {[100, 200, 500, 1000].map((q) => (
            <button
              key={q}
              type="button"
              className="qty-chip"
              onClick={() => setShares(q)}
            >
              {q}
            </button>
          ))}
          <button
            type="button"
            className="qty-chip"
            style={{ color: 'var(--color-cyan)', fontWeight: 700 }}
            onClick={applyCalculatedShares}
            title="Auto-calculate 1R shares from stop distance"
          >
            1R: {sizingResult.recommendedShares}
          </button>
        </div>

        {/* Order Type & Pricing */}
        <div className="input-row">
          <label>ORDER TYPE:</label>
          <select
            value={orderType}
            onChange={(e) => setOrderType(e.target.value as 'LIMIT' | 'MARKET')}
          >
            <option value="LIMIT">LIMIT</option>
            <option value="MARKET">MARKET</option>
          </select>
        </div>

        {orderType === 'LIMIT' && (
          <div className="input-row">
            <label>LIMIT PRICE:</label>
            <input
              type="number"
              step="0.01"
              value={limitPrice}
              onChange={(e) => setLimitPrice(parseFloat(e.target.value) || 0)}
            />
          </div>
        )}

        {/* Stop Loss Price */}
        <div className="input-row">
          <label>STOP LOSS:</label>
          <input
            type="number"
            step="0.01"
            value={stopPrice}
            onChange={(e) => setStopPrice(parseFloat(e.target.value) || 0)}
          />
        </div>

        {/* Time In Force */}
        <div className="input-row">
          <label>TIME IN FORCE:</label>
          <select value={tif} onChange={(e) => setTif(e.target.value as 'DAY' | 'GTC' | 'IOC')}>
            <option value="DAY">DAY (Standard Session)</option>
            <option value="GTC">GTC (Good-Til-Canceled)</option>
            <option value="IOC">IOC (Immediate-Or-Cancel)</option>
          </select>
        </div>

        {/* Automated Order Management (OCO & TP) */}
        <div
          style={{
            marginTop: '8px',
            paddingTop: '6px',
            borderTop: '1px solid var(--border-dim)',
            fontSize: '10px',
            fontFamily: 'var(--font-mono)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
            <span style={{ color: 'var(--text-secondary)' }}>SYNTHETIC OCO BRACKET:</span>
            <label style={{ cursor: 'pointer', color: enableOCO ? 'var(--color-cyan)' : 'var(--text-muted)' }}>
              <input
                type="checkbox"
                checked={enableOCO}
                onChange={(e) => setEnableOCO(e.target.checked)}
                style={{ marginRight: '4px' }}
              />
              {enableOCO ? 'ENABLED' : 'DISABLED'}
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
            <span style={{ color: 'var(--text-secondary)' }}>AUTO TP (SCALE 50% @ 2R):</span>
            <label style={{ cursor: 'pointer', color: autoTP50 ? 'var(--color-green)' : 'var(--text-muted)' }}>
              <input
                type="checkbox"
                checked={autoTP50}
                onChange={(e) => setAutoTP50(e.target.checked)}
                style={{ marginRight: '4px' }}
              />
              {autoTP50 ? 'ACTIVE' : 'OFF'}
            </label>
          </div>
        </div>

        {/* 1R Risk Sizing Calculator Box */}
        <div className="risk-calc-box">
          <div className="risk-calc-title">
            <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <Calculator size={11} />
              <span>1R SIZING CALCULATOR</span>
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
              <span>$</span>
              <input
                type="number"
                value={oneRAmount}
                onChange={(e) => setOneRAmount(Math.max(10, parseFloat(e.target.value) || 10))}
                style={{
                  width: '50px',
                  background: 'var(--bg-subpanel)',
                  border: '1px solid var(--border-dim)',
                  color: 'var(--color-cyan)',
                  fontWeight: 700,
                  fontSize: '10px',
                  padding: '1px 3px',
                  textAlign: 'right',
                }}
              />
              <span>1R</span>
            </div>
          </div>

          <div className="risk-calc-stat">
            <span>Stop Distance:</span>
            <span>${sizingResult.riskPerShare.toFixed(2)}/share</span>
          </div>
          <div className="risk-calc-stat">
            <span>Calculated Sizing:</span>
            <span style={{ color: 'var(--color-cyan)', fontWeight: 700 }}>
              {sizingResult.recommendedShares} shares
            </span>
          </div>
          <div className="risk-calc-stat">
            <span>Estimated Position:</span>
            <span>${sizingResult.totalPositionValue.toLocaleString()}</span>
          </div>
        </div>

        {/* Safeguard Disclaimer Notice */}
        <div className="disclaimer-banner font-mono">
          <Compass size={11} style={{ float: 'left', marginRight: '5px', marginTop: '2px' }} />
          <span>
            CONTROLS DISARMED: Initial foundation standby mode. TradeZero paper connectivity pending API keys.
          </span>
        </div>
      </div>
    </div>
  );
};
