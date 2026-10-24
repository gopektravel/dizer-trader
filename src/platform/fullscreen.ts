/**
 * Paper Party — real window fullscreen (Tauri / WebView2)
 *
 * This is TRUE fullscreen, not maximized: it asks the OS window to drop its chrome and
 * cover the screen. It is deliberately NOT a custom title bar — the window keeps its native
 * frame in windowed mode, and fullscreen simply hides it, so there is no unsafe bespoke
 * chrome to maintain.
 *
 * The key decision is pure and unit-tested (`fullscreenKeyAction`); the hook only wires it
 * to the Tauri window API and keeps the React-visible state in sync.
 *
 * F11 TOGGLES. ESCAPE EXITS — but only when the key was not already consumed by something
 * with a stronger claim on it (the ticker overlay cancels on Escape and calls
 * `preventDefault`, so Escape closes the overlay and does NOT also leave fullscreen).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { rtLog } from '../market-data/rtLog';

export type FullscreenKeyAction = 'toggle' | 'exit' | 'ignore';

export interface FullscreenKeyInput {
  readonly key: string;
  readonly isFullscreen: boolean;
  /** True when a higher-priority handler already consumed the event. */
  readonly defaultPrevented: boolean;
  /** True when focus is in a text field, where F11/Escape belong to the field's context. */
  readonly editableTarget: boolean;
}

/** The single key decision. `ignore` means: do not preventDefault, do not touch the window. */
export function fullscreenKeyAction(input: FullscreenKeyInput): FullscreenKeyAction {
  if (input.defaultPrevented) return 'ignore';
  if (input.editableTarget) return 'ignore';
  if (input.key === 'F11') return 'toggle';
  if (input.key === 'Escape' && input.isFullscreen) return 'exit';
  return 'ignore';
}

/** Is this renderer running inside the Tauri shell? */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * The outcome of one `setFullscreen` attempt, as a pure value.
 *
 * On success the confirmed state is the requested one. On ANY rejection the confirmed state
 * is `null` — meaning "keep whatever we had" — so a denied call can never flip the UI into a
 * false fullscreen indicator. The error text is returned so the caller can log it instead of
 * swallowing it (the 0.1.3 defect).
 */
export interface FullscreenApplyOutcome {
  /** Next confirmed state, or null to keep the current state (rejected/unavailable). */
  next: boolean | null;
  /** Error message when the call failed, else null. */
  error: string | null;
}

export function fullscreenApplyOutcome(requested: boolean, error: unknown): FullscreenApplyOutcome {
  if (error === null || error === undefined) return { next: requested, error: null };
  return { next: null, error: error instanceof Error ? error.message : String(error) };
}

/** Normalize a fullscreen flag reported by the window; null when it is not a boolean. */
export function fullscreenStateFromWindow(reported: boolean | null | undefined): boolean | null {
  return typeof reported === 'boolean' ? reported : null;
}

/** True when the event target is a text field, where F11/Escape/arrows belong to the field. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  const el = target as { isContentEditable?: boolean; tagName?: string };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select';
}

/** What the hook hands back to the workspace: the state plus the SAME toggle the hotkey uses. */
export interface FullscreenController {
  isFullscreen: boolean;
  /** Toggle fullscreen from UI (toolbar button). Shares one code path with F11. */
  toggleFullscreen: () => void;
  /** Error message from the last failed attempt, or null. Visible feedback for the user. */
  error: string | null;
}

/**
 * Wire F11 / Escape AND a programmatic toggle to the real Tauri window.
 *
 * In a plain browser (or under test) the window API is absent and the hook is inert — it
 * never throws and never pretends to have changed anything.
 *
 * FAILURES ARE LOGGED, NOT SWALLOWED. The 0.1.3 native F11 failure was a silently-caught
 * ACL denial: `setFullscreen` needs `core:window:allow-set-fullscreen`, which the default
 * capability set does not grant. The permission is now declared (see
 * `src-tauri/capabilities/default.json`); if the call still fails for any reason, `rtLog`
 * records it so the cause is visible instead of invisible.
 */
export function useFullscreenHotkeys(): FullscreenController {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = isFullscreen;
  /**
   * The last state the WINDOW confirmed (not the optimistic UI state). A failed optimistic
   * attempt reverts the UI to this, so the indicator never stays wrong after a rejected call.
   */
  const confirmedRef = useRef(false);
  /** True while a setFullscreen IPC call is in flight, so a rapid double-press cannot race. */
  const inFlightRef = useRef(false);

  const apply = useCallback(async (next: boolean) => {
    if (!isTauri()) return;
    // Ignore a second request while one is in flight. Without this a fast F11-F11 can issue
    // setFullscreen(true) and setFullscreen(false) concurrently, and whichever resolves LAST
    // wins on the window — which may not be the one the user last asked for.
    if (inFlightRef.current) return;
    inFlightRef.current = true;

    // OPTIMISTIC: show the requested state immediately so the toggle feels instant. The
    // window call below confirms or reverts it.
    setIsFullscreen(next);
    rtLog('fullscreen.attempt', `setFullscreen requested=${next}`);

    let outcome: FullscreenApplyOutcome;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().setFullscreen(next);
      outcome = fullscreenApplyOutcome(next, null);
      rtLog('fullscreen.success', `setFullscreen(${next}) resolved`);
    } catch (err) {
      outcome = fullscreenApplyOutcome(next, err);
    } finally {
      inFlightRef.current = false;
    }

    if (outcome.error !== null) {
      // Revert the optimistic state to the last confirmed value — never leave a false
      // fullscreen indicator on screen.
      setIsFullscreen(confirmedRef.current);
      rtLog('boundary-fullscreen.error', `setFullscreen(${next}) failed: ${outcome.error}`);
      rtLog('fullscreen.error', `setFullscreen(${next}) failed: ${outcome.error}`);
      setError(outcome.error);
    } else {
      confirmedRef.current = next;
      setIsFullscreen(next);
      setError(null);
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    void apply(!fullscreenRef.current);
  }, [apply]);

  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const current = fullscreenStateFromWindow(await win.isFullscreen());
        if (!disposed && current !== null) {
          confirmedRef.current = current;
          setIsFullscreen(current);
        }
        // Keep in sync when the user leaves fullscreen by another route (OS shortcut).
        const un = await win.onResized(async () => {
          try {
            const now = fullscreenStateFromWindow(await win.isFullscreen());
            if (!disposed && now !== null) {
              confirmedRef.current = now;
              setIsFullscreen(now);
            }
          } catch (err) {
            rtLog('boundary-fullscreen.sync_error', String(err));
          }
        });
        if (disposed) un();
        else unlisten = un;
      } catch (err) {
        rtLog('boundary-fullscreen.init_error', String(err));
      }
    })();

    const onKeyDown = (event: KeyboardEvent) => {
      const action = fullscreenKeyAction({
        key: event.key,
        isFullscreen: fullscreenRef.current,
        defaultPrevented: event.defaultPrevented,
        editableTarget: isEditableTarget(event.target),
      });
      rtLog('fullscreen.key', `key=${event.key} action=${action} fs=${fullscreenRef.current}`);
      if (action === 'ignore') return;
      event.preventDefault();
      event.stopPropagation();
      void apply(action === 'toggle' ? !fullscreenRef.current : false);
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      disposed = true;
      document.removeEventListener('keydown', onKeyDown, true);
      if (unlisten) unlisten();
    };
  }, [apply]);

  return { isFullscreen, toggleFullscreen, error };
}
