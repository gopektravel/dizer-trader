/**
 * Checkpoint E — Ticker bar honesty semantics.
 *
 * The ticker bar must never imply more than the normalized state supports:
 *  - a connected socket alone is NEVER green/LIVE,
 *  - a supplier-less or non-REALTIME capability is never LIVE,
 *  - STALE / NO DATA / ERROR surface honestly,
 *  - the aggregate DATA dot degrades to the worst real state.
 *
 * These are pure derivations over the EXISTING `CapabilitySupply` shape, so they are
 * tested directly without mounting React (no store, no manager, no browser).
 */

import { describe, expect, it } from 'vitest';
import type { CapabilitySupply } from '../../../types/marketData';
import { dataHealthTone, supplyStateLabel, supplyTone } from '../TickerBar';

function supply(partial: Partial<CapabilitySupply>): CapabilitySupply {
  return {
    capability: 'quotes',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

describe('TickerBar supply tone (never green from connection alone)', () => {
  it('is LIVE only when connected, delivered, and fresh', () => {
    expect(supplyTone(supply({}))).toBe('live');
  });

  it('is not LIVE when connected but disconnected/stale/empty/errored', () => {
    expect(supplyTone(supply({ connected: false }))).toBe('off');
    expect(supplyTone(supply({ stale: true }))).toBe('stale');
    expect(supplyTone(supply({ emptyResolved: true }))).toBe('stale');
    expect(supplyTone(supply({ errorMessage: 'request failed' }))).toBe('error');
  });

  it('is unavailable (off) when no supplier holds the capability', () => {
    expect(supplyTone(supply({ supplier: null, quality: 'UNAVAILABLE', connected: false }))).toBe('off');
    expect(supplyTone(null)).toBe('off');
    expect(supplyTone(undefined)).toBe('off');
  });

  it('does not treat DELAYED as live', () => {
    // A delayed-but-connected supplier is not real-time; tone must not be LIVE.
    expect(supplyTone(supply({ quality: 'DELAYED' }))).not.toBe('live');
  });
});

describe('TickerBar supply state labels', () => {
  it('maps the real state honestly', () => {
    expect(supplyStateLabel(supply({}))).toBe('LIVE');
    expect(supplyStateLabel(supply({ stale: true }))).toBe('STALE');
    expect(supplyStateLabel(supply({ emptyResolved: true }))).toBe('NO DATA');
    expect(supplyStateLabel(supply({ errorMessage: 'boom' }))).toBe('ERROR');
    expect(supplyStateLabel(supply({ supplier: null, quality: 'UNAVAILABLE', connected: false }))).toBe('UNAVAILABLE');
    expect(supplyStateLabel(null)).toBe('LOADING');
  });
});

describe('TickerBar DATA aggregate dot', () => {
  const live = { item: supply({}) };
  const stale = { item: supply({ stale: true }) };
  const off = { item: supply({ supplier: null, quality: 'UNAVAILABLE', connected: false }) };
  const err = { item: supply({ errorMessage: 'boom' }) };

  it('is LIVE only when every core capability is genuinely live', () => {
    expect(dataHealthTone([live, live, live, live])).toBe('live');
  });

  it('degrades to stale when some capabilities are live and others are not', () => {
    expect(dataHealthTone([live, stale, off, off])).toBe('stale');
  });

  it('surfaces ERROR above everything else', () => {
    expect(dataHealthTone([live, err, off, off])).toBe('error');
  });

  it('is off when nothing is live or stale', () => {
    expect(dataHealthTone([off, off, off, off])).toBe('off');
  });
});
