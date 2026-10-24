/**
 * Paper Party — active-symbol chip (presentational)
 *
 * Requirement: the charts, LEVEL 2, TIME & SALES and the RADAR selection must make it
 * visually obvious — SUBTLY — that they all refer to the same active symbol, without
 * stamping a giant ticker label onto every surface.
 *
 * The way to do that is repetition at a glance, not volume: the SAME chip, with the SAME
 * weight, next to each surface's own title. A trader then reads "DAILY · AAPL",
 * "LEVEL 2 · AAPL", "TIME & SALES · AAPL" and "RADAR · AAPL" as one fact stated four
 * times, instead of four facts that happen to involve a ticker.
 *
 * Deliberately NOT the biggest element in any panel: the timeframe/panel name keeps the
 * dominant weight, and the chip is a compact mono label in the accent colour.
 */

import React from 'react';

export const SymbolChip: React.FC<{
  symbol: string;
  /** `md` for panel headers, `sm` for dense contexts such as table rows. */
  size?: 'sm' | 'md';
  title?: string;
}> = ({ symbol, size = 'md', title }) => {
  if (symbol === '') {
    return (
      <span className={`sym-chip sym-chip-${size} sym-chip-none`} title="No symbol is selected.">
        NO SYMBOL
      </span>
    );
  }
  return (
    <span className={`sym-chip sym-chip-${size}`} title={title ?? `Active symbol: ${symbol}`}>
      {symbol}
    </span>
  );
};