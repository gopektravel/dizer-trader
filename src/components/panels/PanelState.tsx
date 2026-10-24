/**
 * Paper Party — shared quiet panel state (presentational, non-React-logic)
 *
 * One small centered block used by LEVEL 2, TIME & SALES and the charts whenever there
 * is nothing real to draw. It renders whatever `panelEmptyState` decided, so the wording
 * and the honesty rules live in a testable pure module rather than in JSX.
 *
 * Deliberately QUIET: 10px muted text, one optional 9px detail line, no icon, no panel-
 * filling banner. An empty panel is a normal condition, not an alarm — and a real ERROR
 * is still rendered in the error tone with the provider's own message beside it, so a
 * failure is never camouflaged by the quiet treatment.
 */

import React from 'react';
import type { EmptyTone } from './panelEmptyState';

export const PanelState: React.FC<{
  tone: EmptyTone;
  text: string;
  detail?: string | null;
  /** Smallest quiet variant, for panels with very little room. */
  compact?: boolean;
}> = ({ tone, text, detail, compact = false }) => {
  const color =
    tone === 'cyan'
      ? 'var(--color-cyan)'
      : tone === 'red'
        ? 'var(--color-red)'
        : 'var(--text-muted)';
  return (
    <div className="panel-state" role="status" aria-live="polite">
      <span className={`panel-state-text${compact ? ' compact' : ''}`} style={{ color }}>
        {text}
      </span>
      {detail ? (
        <span className="panel-state-detail" title={detail}>
          {detail}
        </span>
      ) : null}
    </div>
  );
};