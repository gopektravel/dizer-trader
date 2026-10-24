/**
 * Paper Party — TRADING-WORKSPACE ERROR BOUNDARY.
 *
 * WHY THIS EXISTS (Beta 0.1.28 audit, finding D1)
 *
 * Before this file, `src/` contained ZERO matches for `ErrorBoundary`, `componentDidCatch` or
 * `getDerivedStateFromError`. React only recovers from a render error at the nearest error
 * boundary, so any thrown render left a trader staring at a white screen — with a paper
 * position open and its stop legs living only in JavaScript memory that just died.
 *
 * WHAT IT GUARANTEES
 *
 *  1. A component crash never becomes a white screen. The tree below is replaced by a recovery
 *     screen that states what happened and how to get back.
 *  2. Paper state is FLUSHED to storage before the screen is shown, so the position that was
 *     open survives the crash that took the UI down.
 *  3. NOTHING is ever silently reset. Positions, orders, key levels, indicators, layouts and
 *     settings are never cleared from here — there is deliberately no call to `resetAccount`,
 *     `clearPaperState`, `localStorage.clear` or any equivalent. Recovery means "reload the UI",
 *     not "forget the account".
 *  4. Recovery cannot create a SECOND running terminal: it uses an in-place
 *     `window.location.reload()` of this same window, and a second process is separately
 *     prevented by `tauri-plugin-single-instance` (`src-tauri/src/lib.rs`).
 *
 * The `flushPaperState` seam is a prop so a test can assert the flush happened (and that no
 * reset did) without touching real storage; production never passes it.
 */
import React from 'react';
import { PaperTradingStore } from '../paper/store';

export interface BoundaryFlushOutcome {
  /** True when the paper state was written to storage successfully. */
  readonly ok: boolean;
  /** Human sentence for the recovery screen — never silently swallowed. */
  readonly detail: string;
}

export interface TradingErrorBoundaryProps {
  readonly children?: React.ReactNode;
  /** Test seam. Defaults to flushing the real app-wide paper store. */
  readonly flushPaperState?: () => BoundaryFlushOutcome;
  /** Test seam: injects the clock used in the recovery copy. */
  readonly now?: () => number;
}

interface TradingErrorBoundaryState {
  readonly error: Error | null;
  readonly componentStack: string | null;
  readonly flush: BoundaryFlushOutcome | null;
}

/**
 * Default flush: write the engine's current state IMMEDIATELY, bypassing the 400ms debounce,
 * because a crash will not wait for it to elapse.
 */
function defaultFlush(): BoundaryFlushOutcome {
  try {
    PaperTradingStore.get().flush();
    return { ok: true, detail: 'Paper account state was written to storage.' };
  } catch (err) {
    // A failure here must still leave the trader informed rather than optimistically claiming
    // their position was saved.
    return {
      ok: false,
      detail: `Paper account state could NOT be written (${err instanceof Error ? err.message : String(err)}). The position may not survive a reload.`,
    };
  }
}

export class TradingErrorBoundary extends React.PureComponent<
  TradingErrorBoundaryProps,
  TradingErrorBoundaryState
> {
  state: TradingErrorBoundaryState = {
    error: null,
    componentStack: null,
    flush: null,
  };

  /** React calls this FIRST, during the throw, so the fallback can render. */
  static getDerivedStateFromError(error: Error): Partial<TradingErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    // Flush BEFORE anything else: the UI is about to be replaced, and the open position must be
    // on disk before this React tree is torn down.
    const flush = (this.props.flushPaperState ?? defaultFlush)();
    // eslint-disable-next-line no-console -- a swallowed render error is exactly the failure
    // mode this component was added to eliminate; it must be visible in the console too.
    console.error('[DizerTrader] render error captured by the trading error boundary:', error, errorInfo);
    this.setState({ componentStack: errorInfo.componentStack ?? null, flush });
  }

  /** Re-arms the boundary to try rendering the children again. */
  private readonly retry = (): void => {
    this.setState({ error: null, componentStack: null, flush: null });
  };

  /** In-place reload: same window, same process, no second terminal instance. */
  private readonly reload = (): void => {
    try {
      window.location.reload();
    } catch (err) {
      console.error('[DizerTrader] reload failed:', err);
    }
  };

  render(): React.ReactNode {
    const { error, componentStack, flush } = this.state;
    if (error === null) return this.props.children;

    const detail = flush
      ? flush.detail
      : 'Paper state flush status is unknown — it was attempted before this screen rendered.';

    return (
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="Dizer Trader recovery screen"
        data-testid="trading-error-boundary"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 10_000,
          background: 'var(--bg-base, #0b0d13)',
          color: 'var(--text-primary, #e6e9ef)',
          fontFamily: 'var(--font-mono, monospace)',
          overflow: 'auto',
          padding: '32px 24px',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'center',
        }}
      >
        <div style={{ width: '100%', maxWidth: 860 }}>
          <h1 style={{ fontSize: 18, margin: '0 0 4px', letterSpacing: '0.06em' }}>
            DIZER TRADER — RECOVERY SCREEN
          </h1>
          <p style={{ fontSize: 12, color: 'var(--text-muted, #8b93a7)', margin: '0 0 20px' }}>
            A component failed while rendering. The application did not white-screen, and nothing
            was reset.
          </p>

          <div
            style={{
              border: '1px solid rgba(255,80,80,0.45)',
              background: 'rgba(255,80,80,0.10)',
              borderRadius: 4,
              padding: '12px 14px',
              marginBottom: 16,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>ERROR</div>
            <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {error.name}: {error.message}
            </div>
          </div>

          <div
            style={{
              border: '1px solid var(--border-dim, #232838)',
              background: 'var(--bg-input, #0e1017)',
              borderRadius: 4,
              padding: '12px 14px',
              marginBottom: 16,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>STATE PRESERVATION</div>
            <div style={{ fontSize: 12, marginBottom: 8 }}>{detail}</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted, #8b93a7)' }}>
              Positions, orders, key levels, indicators, layouts and settings were NOT reset.
              Reload restores them from storage.
            </div>
          </div>

          {componentStack ? (
            <details style={{ marginBottom: 20 }}>
              <summary style={{ fontSize: 12, cursor: 'pointer', marginBottom: 6 }}>
                Component stack
              </summary>
              <pre
                data-testid="trading-error-stack"
                style={{
                  fontSize: 11,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  color: 'var(--text-muted, #8b93a7)',
                  maxHeight: 260,
                  overflow: 'auto',
                  margin: 0,
                }}
              >
                {componentStack}
              </pre>
            </details>
          ) : null}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button
              onClick={this.reload}
              data-testid="trading-error-reload"
              style={{
                fontSize: 12,
                fontFamily: 'var(--font-mono, monospace)',
                padding: '8px 16px',
                cursor: 'pointer',
                background: 'rgba(255,179,0,0.14)',
                border: '1px solid rgba(255,179,0,0.5)',
                borderRadius: 3,
                color: '#ffb300',
              }}
            >
              RELOAD APPLICATION
            </button>
            <button
              onClick={this.retry}
              data-testid="trading-error-retry"
              style={{
                fontSize: 12,
                fontFamily: 'var(--font-mono, monospace)',
                padding: '8px 16px',
                cursor: 'pointer',
                background: 'var(--bg-input, #0e1017)',
                border: '1px solid var(--border-dim, #232838)',
                borderRadius: 3,
                color: 'var(--text-muted, #8b93a7)',
              }}
            >
              TRY AGAIN
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export default TradingErrorBoundary;
