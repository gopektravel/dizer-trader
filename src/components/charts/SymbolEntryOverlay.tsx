/**
 * Paper Party — Chart-focused symbol entry overlay (presentational)
 *
 * A small floating card that shows what the user is typing. It owns NO state and NO
 * keyboard listener: the workspace-level `SymbolEntryController` owns the gesture and
 * passes the current input down. Keeping it dumb is what lets the controller live at a
 * level that is ALWAYS mounted — the previous design put the listener inside
 * `CandleChart`, which is not mounted while a chart shows its empty state, so typing did
 * nothing until a ticker had already been chosen.
 */

import React from 'react';

interface SymbolEntryOverlayProps {
  /** Current typed text. Empty string renders the idle placeholder. */
  input: string;
  /** Fixed-position anchor (viewport coordinates), or null when the overlay is closed. */
  position: { x: number; y: number } | null;
  /** One-line key hint under the value. */
  hint?: string;
}

export const SymbolEntryOverlay: React.FC<SymbolEntryOverlayProps> = ({
  input,
  position,
  hint = 'ENTER load · ESC cancel · ⌫ edit',
}) => {
  if (!position) return null;

  return (
    <div
      className="symbol-entry-overlay"
      role="dialog"
      aria-label="Ticker entry"
      style={{
        position: 'fixed',
        left: position.x,
        top: position.y,
        zIndex: 10000,
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        minWidth: '148px',
        background: 'var(--bg-panel, #0f141f)',
        border: '1px solid var(--color-cyan, #38bdf8)',
        borderRadius: '4px',
        padding: '6px 10px',
        fontFamily: 'var(--font-mono)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.5)',
        pointerEvents: 'none',
      }}
    >
      <span
        style={{
          fontSize: '7.5px',
          fontWeight: 700,
          letterSpacing: '0.1em',
          color: 'var(--text-muted)',
        }}
      >
        TICKER
      </span>
      <span
        style={{
          fontSize: '18px',
          fontWeight: 700,
          letterSpacing: '0.06em',
          lineHeight: 1.1,
          color: input ? 'var(--text-primary)' : 'var(--text-muted)',
        }}
      >
        {input || '…'}
      </span>
      <span
        style={{
          fontSize: '7.5px',
          letterSpacing: '0.04em',
          color: 'var(--text-muted)',
        }}
      >
        {hint}
      </span>
    </div>
  );
};
