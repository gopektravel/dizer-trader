/**
 * Paper Party — MANUAL HISTORICAL BACKFILL SHORTCUT (pure, non-React)
 *
 *   Ctrl + B   -> retry the historical candle backfill for the ACTIVE symbol
 *
 * Why this decision lives in its own module (the same reason `symbolEntryKeys` and
 * `chartNavigation` do): the rule "which key, under which modifiers, in which focus context"
 * must be unit-testable without a DOM, and the shortcut must be provably non-conflicting.
 *
 * CONFLICT AUDIT (requirement: never silently override an existing binding)
 *  - Ctrl+K  ticker entry            (`symbolEntryKeyAction`)      — untouched, and this
 *    module never claims `b` with Ctrl+K's modifiers.
 *  - Alt+B   paper BUY/SHORT evaluate (`Terminal` paper hotkeys)   — Alt is REFUSED here,
 *    so `Alt+B` keeps reaching the paper engine.
 *  - Ctrl++ / Ctrl+- / arrows          (`chartNavAction`)           — only `b` is claimed.
 *  - F11 / Escape fullscreen, `+ - = 0` chart price zoom           — never touched.
 * Nothing else in the workspace claimed `Ctrl+B` when this binding was introduced, which is
 * asserted by `backfillKeys.test.ts` (source scan) and by the refusal rules below.
 *
 * REFUSAL RULES (mirrored from the established decisions, so no existing handler is hijacked):
 *  1. A consumed event (`defaultPrevented`) is never re-interpreted.
 *  2. An EDITABLE target wins: while focus is in an `<input>`, `<textarea>`, `<select>` or a
 *     `contenteditable`, `Ctrl+B` stays with that field (bold, in a rich-text editor) and can
 *     never yank a backfill out from under somebody typing a note.
 *  3. Meta (Cmd) and Alt are refused — they belong to the OS/browser and to the paper hotkeys.
 *  4. Shift is refused: `Ctrl+Shift+B` is the browser's "bookmark all tabs"-style combo and is
 *     deliberately left alone rather than half-claimed.
 *  5. Only the exact `b`/`B` key qualifies; every other Ctrl combo is left to its own handler
 *     (which is precisely how `Ctrl+K` keeps working).
 */

/** The one keyboard command this module owns. */
export type BackfillKeyAction = 'requestBackfill';

export interface BackfillKeyInput {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** True when a higher-priority handler already consumed the event. */
  defaultPrevented: boolean;
  /** True when focus is in a text field, where the shortcut belongs to the field. */
  editableTarget: boolean;
}

/** The bare key this shortcut binds, exported so tests can assert the binding is singular. */
export const BACKFILL_KEY = 'b';

/**
 * The single key decision. `null` means "not ours" — every refusal above is explicit so a
 * future handler can never be shadowed by accident.
 */
export function backfillKeyAction(input: BackfillKeyInput): BackfillKeyAction | null {
  if (input.defaultPrevented) return null;
  if (input.editableTarget) return null;
  if (input.metaKey || input.altKey || input.shiftKey) return null;
  if (!input.ctrlKey) return null;
  return input.key.toLowerCase() === BACKFILL_KEY ? 'requestBackfill' : null;
}
