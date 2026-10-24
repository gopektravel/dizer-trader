/**
 * Paper Party — ticker-entry keyboard decision (pure, non-React)
 *
 * The ticker overlay must be openable from ANYWHERE in the workspace, including while a
 * chart is showing its empty "WAITING FOR SYMBOL" state (where `CandleChart`, and
 * therefore its old listener, is not mounted). This module is the whole key decision,
 * extracted so it is unit-testable without a DOM and so the component that wires it can be
 * a thin shell.
 *
 * TWO DELIBERATE CHOICES:
 *
 *  1. ENTRY STARTS ON A LETTER ONLY. Digits, `.` and `-` extend an entry that is already
 *     open, but they do not start one. That keeps the chart's own price-scale hotkeys
 *     (`-`, `=`, `0`, `+`) working: those are never stolen to begin a ticker.
 *
 *  2. AN EDITABLE TARGET WINS. While focus is in an `<input>`, `<textarea>`, `<select>` or
 *     a `contenteditable`, every key belongs to that field — including the shortcut — so
 *     the key-level inspector and the data drawer can never have their typing hijacked.
 */

/** A key that may START a ticker entry: a single ASCII letter. */
const STARTS_ENTRY = /^[A-Za-z]$/;

/** A key that may EXTEND an open entry: letters, digits, dot and dash (BRK.B, RDS-A). */
const EXTENDS_ENTRY = /^[A-Za-z0-9.\-]$/;

/** Max ticker length, matching the universe store's own validation bound. */
export const MAX_SYMBOL_LENGTH = 10;

export type SymbolEntryAction =
  | { type: 'open'; initial: string; viaShortcut: boolean }
  | { type: 'append'; char: string }
  | { type: 'backspace' }
  | { type: 'cancel' }
  | { type: 'submit'; value: string }
  | { type: 'ignore' };

export interface SymbolEntryKeyInput {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  /** Is the overlay currently open? */
  readonly active: boolean;
  /** Current typed text when active. */
  readonly current: string;
  /** Is the event target an input/textarea/select/contenteditable? */
  readonly editableTarget: boolean;
}

/** Is a key event's target a place where the user is legitimately typing text? */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  // Duck-typed rather than `instanceof HTMLElement`, so the same function is correct in the
  // browser AND testable without a DOM (and never throws in a server/node context).
  const el = target as { isContentEditable?: boolean; tagName?: string };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select';
}

/**
 * The single decision for a keydown. The caller applies the returned action; `ignore`
 * means the key must pass through untouched (no preventDefault, no stopPropagation).
 */
export function symbolEntryKeyAction(input: SymbolEntryKeyInput): SymbolEntryAction {
  const { key, ctrlKey, altKey, metaKey, active, current, editableTarget } = input;

  // An editable field owns every keystroke.
  if (editableTarget) return { type: 'ignore' };

  const shortcut = (ctrlKey || metaKey) && !altKey && key.toLowerCase() === 'k';
  if (shortcut) {
    return active ? { type: 'ignore' } : { type: 'open', initial: '', viaShortcut: true };
  }

  // Any other modifier combination is a system/app shortcut, never a ticker.
  if (ctrlKey || altKey || metaKey) return { type: 'ignore' };

  if (!active) {
    if (key.length === 1 && STARTS_ENTRY.test(key)) {
      return { type: 'open', initial: key.toUpperCase(), viaShortcut: false };
    }
    return { type: 'ignore' };
  }

  if (key === 'Escape') return { type: 'cancel' };
  if (key === 'Enter') return { type: 'submit', value: current.trim().toUpperCase() };
  if (key === 'Backspace') return { type: 'backspace' };
  if (key.length === 1 && EXTENDS_ENTRY.test(key)) {
    return { type: 'append', char: key.toUpperCase() };
  }
  return { type: 'ignore' };
}

/** Apply an append with the length bound, returning the next text. */
export function appendToSymbol(current: string, char: string): string {
  return (current + char).slice(0, MAX_SYMBOL_LENGTH);
}

/** Apply a backspace, returning the next text. */
export function backspaceSymbol(current: string): string {
  return current.slice(0, -1);
}
