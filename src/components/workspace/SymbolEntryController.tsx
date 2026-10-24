/**
 * Paper Party — workspace-level ticker entry controller
 *
 * WHY THIS LIVES AT THE WORKSPACE AND NOT IN A CHART.
 *
 * The previous design attached the ticker keyboard listener inside `CandleChart`. But a
 * chart with no symbol selected never mounts `CandleChart` — `TfChartPane` returns its
 * `WAITING FOR SYMBOL` state first — so in the very state where the user most needs to
 * type a ticker, no listener existed at all and typing did nothing. That is the reported
 * failure.
 *
 * This controller is mounted ONCE by `DizerWorkspace`, which is always present. It owns:
 *   - the document keydown listener (open on a letter, or on Ctrl/Cmd+K from anywhere),
 *   - the overlay's state and position,
 *   - the Enter → `onSelectSymbol` hand-off.
 *
 * STATE IS HELD IN A REF AS WELL AS REACT STATE, AND THE REF IS UPDATED SYNCHRONOUSLY.
 * A keydown handler that read `useState` values would see a STALE value for every keystroke
 * that arrives before React re-renders (which is normal for fast typing, and guaranteed for
 * a paste-like burst). The ref is the handler's source of truth; the React state exists only
 * to render the card.
 *
 * The key decision itself is pure and lives in `symbolEntryKeys.ts`; the overlay is a dumb
 * presentational card. This file is only the wiring.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { SymbolEntryOverlay } from '../charts/SymbolEntryOverlay';
import {
  appendToSymbol,
  backspaceSymbol,
  isEditableTarget,
  symbolEntryKeyAction,
} from '../charts/symbolEntryKeys';
import { isValidSymbol, normalizeSymbol } from '../../universe/TickerUniverseStore';

interface SymbolEntryControllerProps {
  /** Activate the ticker for display (quotes, bars, L1/live). */
  onSelectSymbol: (symbol: string) => void;
}

interface SymbolEntryUi {
  active: boolean;
  input: string;
  position: { x: number; y: number } | null;
}

const CLOSED: SymbolEntryUi = { active: false, input: '', position: null };

/** Clamp a fixed-position card so it never leaves the viewport. */
function clampPosition(x: number, y: number): { x: number; y: number } {
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight;
  const w = 176;
  const h = 84;
  return {
    x: Math.max(8, Math.min(x, vw - w - 8)),
    y: Math.max(8, Math.min(y, vh - h - 8)),
  };
}

export const SymbolEntryController: React.FC<SymbolEntryControllerProps> = ({ onSelectSymbol }) => {
  const [ui, setUi] = useState<SymbolEntryUi>(CLOSED);
  const uiRef = useRef<SymbolEntryUi>(CLOSED);

  /** Update the ref FIRST (so the very next keystroke sees it), then the render state. */
  const commit = useCallback((next: SymbolEntryUi) => {
    uiRef.current = next;
    setUi(next);
  }, []);

  // Last known pointer position, so the overlay appears where the user is looking.
  const pointerRef = useRef<{ x: number; y: number }>({ x: 240, y: 120 });
  // Keep the callback fresh without re-registering the listener.
  const onSelectRef = useRef(onSelectSymbol);
  onSelectRef.current = onSelectSymbol;

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const current = uiRef.current;
      const action = symbolEntryKeyAction({
        key: event.key,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        active: current.active,
        current: current.input,
        editableTarget: isEditableTarget(event.target),
      });

      if (action.type === 'ignore') return;

      event.preventDefault();
      event.stopPropagation();

      switch (action.type) {
        case 'open': {
          const base = action.viaShortcut
            ? { x: window.innerWidth / 2, y: window.innerHeight / 3 }
            : pointerRef.current;
          commit({ active: true, input: action.initial, position: clampPosition(base.x - 8, base.y + 14) });
          break;
        }
        case 'append':
          commit({ ...current, input: appendToSymbol(current.input, action.char) });
          break;
        case 'backspace':
          commit({ ...current, input: backspaceSymbol(current.input) });
          break;
        case 'cancel':
          commit(CLOSED);
          break;
        case 'submit': {
          const normalized = normalizeSymbol(action.value);
          if (normalized && isValidSymbol(normalized)) {
            onSelectRef.current(normalized);
          }
          commit(CLOSED);
          break;
        }
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [commit]);

  return (
    <SymbolEntryOverlay
      input={ui.input}
      position={ui.active ? ui.position : null}
      hint={ui.active && ui.input === '' ? 'TYPE A TICKER · ESC cancel' : undefined}
    />
  );
};
