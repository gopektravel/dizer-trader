/**
 * Panel empty states — regression cover.
 *
 * Two properties are pinned:
 *
 *  1. NO REPEATED PROMPT. The ticker bar at the top of the window is the one place that
 *     says "type a ticker". Panels that have no symbol selected say what they are waiting
 *     for and nothing else.
 *  2. GENUINE ERRORS ARE NOT CAMOUFLAGED. waiting / loading / unavailable / stale-ish /
 *     error / no-data are six different facts, and a real ERROR keeps the provider's own
 *     message rather than being collapsed into a generic empty state.
 */

import { describe, expect, it } from 'vitest';
import { panelEmptyState } from '../panelEmptyState';
import type { CapabilitySupply } from '../../../types/marketData';

function supply(partial: Partial<CapabilitySupply> = {}): CapabilitySupply {
  return {
    capability: 'depth',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

const noSymbol = { hasSymbol: false, loading: false, hasData: false, supplyItem: null };

describe('panelEmptyState — no symbol selected', () => {
  it('states the absence plainly and points at the workspace ticker entry', () => {
    const book = panelEmptyState('book', noSymbol);
    // The header symbol chip was removed (interface cleanup pass), so this is the only
    // place the absence is stated — and it must not read as "data is on its way".
    expect(book.text).toBe('NO SYMBOL');
    expect(book.tone).toBe('muted');
    expect(book.detail).toContain('Ctrl+K');
    expect(`${book.text} ${book.detail}`.toUpperCase()).not.toContain('ENTER SYMBOL');

    expect(panelEmptyState('prints', noSymbol).text).toBe('NO SYMBOL');
  });

  it('does not blame the feed when the user simply has not chosen a symbol', () => {
    // An errorMessage present while nothing is selected must still not surface as ERROR.
    const state = panelEmptyState('book', { ...noSymbol, supplyItem: supply({ errorMessage: 'boom' }) });
    expect(state.state).toBe('NO_SYMBOL');
    expect(state.tone).not.toBe('red');
  });
});

describe('panelEmptyState — a symbol is selected', () => {
  const base = { hasSymbol: true, loading: false, hasData: false, supplyItem: null as CapabilitySupply | null };

  it('never shows an empty state over real content', () => {
    expect(panelEmptyState('book', { ...base, hasData: true }).state).toBe('NONE');
    expect(panelEmptyState('prints', { ...base, hasData: true }).state).toBe('NONE');
  });

  it('shows LOADING while a connected feed has not delivered yet', () => {
    const state = panelEmptyState('prints', { ...base, loading: true, supplyItem: supply({ capability: 'trades' }) });
    expect(state.state).toBe('LOADING');
    expect(state.text).toBe('LOADING…');
    expect(state.tone).toBe('cyan');
    expect(state.detail).toContain('Moomoo/OpenD');
  });

  it('shows a red UNAVAILABLE when no connected provider supplies the capability', () => {
    for (const item of [
      null,
      supply({ supplier: null, quality: 'UNAVAILABLE', connected: false }),
      supply({ connected: false }),
    ]) {
      const state = panelEmptyState('book', { ...base, supplyItem: item });
      expect(state.state).toBe('UNAVAILABLE');
      expect(state.tone).toBe('red');
    }
  });

  it('keeps a genuine error red and quotes the provider verbatim', () => {
    const state = panelEmptyState('book', {
      ...base,
      supplyItem: supply({ errorMessage: 'depth subscribe failed: rpc_timeout' }),
    });
    expect(state.state).toBe('ERROR');
    expect(state.tone).toBe('red');
    expect(state.detail).toBe('depth subscribe failed: rpc_timeout');
  });

  it('distinguishes a provider that legitimately resolved empty from a failure', () => {
    const state = panelEmptyState('prints', {
      ...base,
      supplyItem: supply({ capability: 'trades', emptyResolved: true }),
    });
    expect(state.state).toBe('EMPTY');
    expect(state.text).toBe('NO DATA');
    expect(state.tone).toBe('muted');
    expect(state.detail).toContain('Moomoo/OpenD');
  });

  it('waits quietly when connected, not empty, not errored', () => {
    expect(panelEmptyState('book', { ...base, supplyItem: supply() }).state).toBe('WAITING');
    expect(panelEmptyState('prints', { ...base, supplyItem: supply({ capability: 'trades' }) }).text).toBe(
      'WAITING FOR PRINTS'
    );
  });
});

describe('panelEmptyState — the two panels keep their own noun', () => {
  it('never collapses to one shared generic string', () => {
    const item = supply();
    expect(panelEmptyState('book', { hasSymbol: true, loading: false, hasData: false, supplyItem: item }).text).toBe(
      'WAITING FOR BOOK'
    );
    expect(
      panelEmptyState('prints', { hasSymbol: true, loading: false, hasData: false, supplyItem: item }).text
    ).toBe('WAITING FOR PRINTS');
  });
});