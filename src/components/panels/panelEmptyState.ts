/**
 * Paper Party — panel empty-state decision (pure, non-React)
 *
 * "ENTER SYMBOL" was repeated across every panel at once, so the one place that
 * genuinely tells the user what to do (the ticker input in the top bar) had six
 * shouting copies of itself competing for attention, and the panels that were merely
 * empty looked like panels that were broken.
 *
 * This module decides the quiet, context-specific state for a panel that has nothing to
 * show. Each panel keeps its OWN waiting noun, because "WAITING FOR BOOK" and "WAITING
 * FOR PRINTS" are genuinely different situations and a shared generic string would hide
 * that distinction:
 *
 *   LEVEL 2      -> WAITING FOR BOOK
 *   TIME & SALES -> WAITING FOR PRINTS
 *
 * AND THE HONEST DISTINCTIONS ARE PRESERVED. `unavailable`, `error`, `emptyResolved`
 * and "connected but not delivered yet" are four different facts and this module keeps
 * all four apart, exactly as the panels already did:
 *
 *   NO_SYMBOL     nothing selected        -> the panel stays quiet; the top bar prompts
 *   LOADING       connected, nothing yet   -> loading
 *   WAITING       connected, not delivered -> quiet wait (the common, benign case)
 *   UNAVAILABLE   no provider supplies it  -> red
 *   ERROR         the request failed       -> red, with the provider's message verbatim
 *   EMPTY         provider resolved empty  -> quiet; a real answer, not a failure
 *   NONE          nothing to render        -> caller draws real data
 *
 * A genuine error is never collapsed into a generic empty state: `ERROR` carries the
 * provider's own `errorMessage` through to the detail line.
 */

import type { CapabilitySupply } from '../../types/marketData';

/** Which panel is asking, so the waiting noun is specific. */
export type PanelKind = 'book' | 'prints';

export type PanelEmptyState =
  | 'NO_SYMBOL'
  | 'LOADING'
  | 'WAITING'
  | 'UNAVAILABLE'
  | 'ERROR'
  | 'EMPTY'
  | 'NONE';

export type EmptyTone = 'muted' | 'cyan' | 'red';

export interface PanelEmptyInput {
  /** Is a symbol selected at all? '' means no. */
  hasSymbol: boolean;
  /** Is the panel still waiting on a connected-but-silent capability? */
  loading: boolean;
  /** Does the panel already have real rows to draw? */
  hasData: boolean;
  supplyItem: CapabilitySupply | null;
}

export interface PanelEmptyResult {
  state: PanelEmptyState;
  text: string;
  /** One-line reason, provider message verbatim. Null when nothing was said. */
  detail: string | null;
  tone: EmptyTone;
}

/** The context-specific "connected but nothing yet" noun per panel. */
const WAITING_TEXT: Record<PanelKind, string> = {
  book: 'WAITING FOR BOOK',
  prints: 'WAITING FOR PRINTS',
};

/** What the panel is waiting on, for the detail line. */
const WAITING_DETAIL: Record<PanelKind, string> = {
  book: 'The depth feed is connected and has not delivered a snapshot yet.',
  prints: 'The prints feed is connected and has not delivered an execution yet.',
};

const UNAVAILABLE_DETAIL: Record<PanelKind, string> = {
  book: 'No connected provider supplies depth for this symbol.',
  prints: 'No connected provider supplies prints for this symbol.',
};

/**
 * Decide the empty state for a panel. Returns `state: 'NONE'` when the panel has real
 * content, in which case the caller renders the content and ignores text/detail/tone.
 */
export function panelEmptyState(kind: PanelKind, input: PanelEmptyInput): PanelEmptyResult {
  const { hasSymbol, loading, hasData, supplyItem } = input;

  // Real content always wins: an empty state must never be shown over real data.
  if (hasData) return none();

  if (!hasSymbol) {
    return {
      state: 'NO_SYMBOL',
      // Deliberately NOT 'ENTER SYMBOL'. The workspace owns ticker entry (type on any
      // chart, or Ctrl+K); the panel states the fact plainly and points at that. It must
      // not read as "data is on its way" — which `WAITING FOR …` would.
      text: 'NO SYMBOL',
      detail: 'No symbol is selected. Type a ticker on any chart, or press Ctrl+K.',
      tone: 'muted',
    };
  }

  if (loading) {
    return {
      state: 'LOADING',
      text: 'LOADING…',
      detail: supplyItem?.supplier ? `Waiting for first delivery from ${supplyItem.supplier}.` : null,
      tone: 'cyan',
    };
  }

  if (supplyItem?.errorMessage) {
    return {
      state: 'ERROR',
      text: 'ERROR',
      // Verbatim: the provider's own words, never a paraphrase that hides the cause.
      detail: supplyItem.errorMessage,
      tone: 'red',
    };
  }

  // A DISCONNECTED provider is not "still on its way" — nothing is coming. Only a
  // connected, healthy, non-empty-resolved capability is allowed to say WAITING.
  if (!supplyItem || !supplyItem.connected || supplyItem.quality === 'UNAVAILABLE' || supplyItem.supplier === null) {
    return {
      state: 'UNAVAILABLE',
      text: 'UNAVAILABLE',
      detail: supplyItem?.errorMessage ?? UNAVAILABLE_DETAIL[kind],
      tone: 'red',
    };
  }

  if (supplyItem.emptyResolved) {
    return {
      state: 'EMPTY',
      text: 'NO DATA',
      detail: `${supplyItem.supplier} resolved with no ${kind === 'book' ? 'depth levels' : 'prints'} for this symbol.`,
      tone: 'muted',
    };
  }

  return {
    state: 'WAITING',
    text: WAITING_TEXT[kind],
    detail: WAITING_DETAIL[kind],
    tone: 'muted',
  };
}

function none(): PanelEmptyResult {
  return { state: 'NONE', text: '', detail: null, tone: 'muted' };
}