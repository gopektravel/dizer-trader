/**
 * Paper Party — chart empty/error state tests
 *
 * The rule these lock down: the pane must never claim a reason it does not have.
 * An error is shown with the provider's own words; a genuine empty is shown as an
 * empty; and when nobody said anything, the detail is null rather than a guess.
 */

import { describe, expect, it } from 'vitest';
import type { CapabilitySupply } from '../../../types/marketData';
import { chartEmptyState, loadingDetail } from '../chartEmptyState';

const CAP = 'streamingBars' as CapabilitySupply['capability'];

const supply = (over: Partial<CapabilitySupply> = {}): CapabilitySupply => ({
  capability: CAP,
  supplier: 'Moomoo/OpenD',
  connected: true,
  quality: 'DELAYED',
  stale: false,
  ...over,
});

describe('an error is an ERROR, and it quotes the provider', () => {
  it('surfaces the provider message verbatim', () => {
    const state = chartEmptyState('AAPL', false, supply({ errorMessage: 'feedEligibility is not defined' }));
    expect(state.text).toBe('ERROR');
    expect(state.tone).toBe('red');
    expect(state.detail).toBe('feedEligibility is not defined');
  });

  it('outranks UNAVAILABLE, because a failed request is a more specific truth', () => {
    const state = chartEmptyState('AAPL', false, supply({ quality: 'UNAVAILABLE', errorMessage: 'rpc_timeout' }));
    expect(state.text).toBe('ERROR');
    expect(state.detail).toBe('rpc_timeout');
  });

  it('outranks LOADING', () => {
    const state = chartEmptyState('AAPL', true, supply({ errorMessage: 'rpc_timeout proto=3006' }));
    expect(state.text).toBe('ERROR');
  });

  it('collapses a multi-line provider message to one line rather than truncating it mid-word', () => {
    const state = chartEmptyState('AAPL', false, supply({ errorMessage: '  rpc_timeout\n  proto=3006  ' }));
    expect(state.detail).toBe('rpc_timeout proto=3006');
  });
});

describe('UNAVAILABLE means no supplier exists — not that one failed', () => {
  it('reports UNAVAILABLE when there is no supply record at all', () => {
    const state = chartEmptyState('AAPL', false, null);
    expect(state.text).toBe('UNAVAILABLE');
    expect(state.detail).toBeNull();
  });

  it('names the supplier that is known not to offer the capability', () => {
    const state = chartEmptyState('AAPL', false, supply({ supplier: 'Webull', quality: 'UNAVAILABLE' }));
    expect(state.text).toBe('UNAVAILABLE');
    expect(state.detail).toBe('Webull does not supply this capability.');
  });
});

describe('a genuine empty is NO DATA and is not blamed on anyone', () => {
  it('says NO DATA for an emptyResolved capability', () => {
    const state = chartEmptyState('AAPL', false, supply({ emptyResolved: true }));
    expect(state.text).toBe('NO DATA');
    expect(state.tone).toBe('muted');
    expect(state.detail).toBe('Moomoo/OpenD has no AAPL data.');
  });

  it('prefers the provider note over our own phrasing', () => {
    const state = chartEmptyState('AMD', false, supply({ emptyResolved: true, note: 'no entitlement for US equities' }));
    expect(state.detail).toBe('no entitlement for US equities');
  });
});

describe('STALE is distinct from empty', () => {
  it('reports STALE when data went quiet', () => {
    const state = chartEmptyState('AAPL', false, supply({ stale: true }));
    expect(state.text).toBe('STALE');
    expect(state.detail).toBe('No data from Moomoo/OpenD recently.');
  });
});

describe('LOADING only when nothing is wrong', () => {
  it('reports LOADING with the supplier it is waiting on', () => {
    const state = chartEmptyState('AAPL', true, supply());
    expect(state.text).toBe('LOADING…');
    expect(state.tone).toBe('cyan');
    expect(state.detail).toBe('Waiting for Moomoo/OpenD…');
  });

  it('has no detail when there is no supplier to name', () => {
    expect(loadingDetail(null)).toBeNull();
    expect(loadingDetail(supply({ supplier: null }))).toBeNull();
  });
});

describe('we never invent a reason', () => {
  it('gives no detail for a connected-but-unexplained first paint', () => {
    const state = chartEmptyState('AAPL', false, supply({ supplier: null }));
    expect(state.text).toBe('NO DATA');
    expect(state.detail).toBeNull();
  });

  it('treats an empty or whitespace-only error message as no error at all', () => {
    const state = chartEmptyState('AAPL', false, supply({ errorMessage: '   ', emptyResolved: true }));
    expect(state.text).toBe('NO DATA');
  });
});

describe('no symbol is a prompt, not a failure', () => {
  it('says what it is waiting for and never shows red', () => {
    for (const symbol of ['', '   ']) {
      const state = chartEmptyState(symbol, false, supply({ errorMessage: 'boom' }));
      expect(state.text).toBe('WAITING FOR SYMBOL');
      expect(state.tone).toBe('muted');
    }
  });

  it('points at the workspace ticker entry rather than a top bar that no longer exists', () => {
    const state = chartEmptyState('', false, null);
    expect(state.detail).toBe('Type a ticker on any chart, or press Ctrl+K.');
  });
});
