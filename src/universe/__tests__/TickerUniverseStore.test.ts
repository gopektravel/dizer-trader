/**
 * M6 — TickerUniverseStore domain tests.
 *
 * Focused on the M6 contract: add/remove/duplicate tickers, symbol normalization,
 * monitored/armed invariant (armed ⇒ monitored, enforced on toggle AND reload),
 * key level add/edit/enable/remove with strict price validation, immutable snapshots,
 * and persistence round-trip + corrupt-payload recovery.
 */

import { describe, expect, it } from 'vitest';
import { TickerUniverseStore } from '../TickerUniverseStore';
import { createMemoryUniversePersistence } from '../persistence';

describe('ticker management', () => {
  it('adds a normalized ticker — monitored by default, never armed', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    expect(store.addTicker(' aapl ').ok).toBe(true);
    const entry = store.getTicker('AAPL');
    expect(entry?.symbol).toBe('AAPL');
    expect(entry?.monitored).toBe(true);
    expect(entry?.armed).toBe(false);
  });

  it('rejects invalid and duplicate symbols without mutating', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    expect(store.addTicker('AAPL$$')).toEqual({ ok: false, reason: 'INVALID_SYMBOL' });
    expect(store.addTicker('')).toEqual({ ok: false, reason: 'INVALID_SYMBOL' });
    expect(store.addTicker('A.VERY.LONG.SYMBOL.NAME')).toEqual({
      ok: false,
      reason: 'INVALID_SYMBOL',
    });
    expect(store.addTicker('AAPL').ok).toBe(true);
    expect(store.addTicker('aapl')).toEqual({ ok: false, reason: 'DUPLICATE_SYMBOL' });
    expect(store.getSnapshot().tickers).toHaveLength(1);
  });

  it('removes a ticker and reports NOT_FOUND otherwise', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    expect(store.removeTicker('MSFT')).toEqual({ ok: false, reason: 'NOT_FOUND' });
    expect(store.removeTicker('AAPL').ok).toBe(true);
    expect(store.getSnapshot().tickers).toHaveLength(0);
  });
});

describe('monitored / armed invariant', () => {
  it('disabling monitoring also disarms (armed ⇒ monitored)', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.setArmed('AAPL', true);
    expect(store.getTicker('AAPL')?.armed).toBe(true);

    store.setMonitored('AAPL', false);
    const entry = store.getTicker('AAPL');
    expect(entry?.monitored).toBe(false);
    expect(entry?.armed).toBe(false);
  });

  it('arming always re-enables monitoring', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.setMonitored('AAPL', false);
    expect(store.getTicker('AAPL')?.monitored).toBe(false);

    store.setArmed('AAPL', true);
    const entry = store.getTicker('AAPL');
    expect(entry?.armed).toBe(true);
    expect(entry?.monitored).toBe(true);
  });

  it('hasTicker/getMonitoredSymbols/getArmedSymbols mirror the flags', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.addTicker('MSFT');
    store.setArmed('MSFT', true);
    expect(store.getMonitoredSymbols().sort()).toEqual(['AAPL', 'MSFT']);
    expect(store.getArmedSymbols()).toEqual(['MSFT']);
    expect(store.hasTicker('MSFT')).toBe(true);
    expect(store.hasTicker('TSLA')).toBe(false);
  });

  it('disableTicker drops monitoring + arming in one step', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.setArmed('AAPL', true);
    expect(store.disableTicker('AAPL').ok).toBe(true);
    expect(store.getTicker('AAPL')).toMatchObject({ monitored: false, armed: false });
  });
});

describe('key levels', () => {
  it('adds a level and never silently modifies the user price', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    expect(store.addKeyLevel('AAPL', 187.65, 'prior vwap').ok).toBe(true);
    const level = store.getTicker('AAPL')?.keyLevels[0];
    expect(level?.price).toBe(187.65);
    expect(level?.label).toBe('prior vwap');
    expect(level?.enabled).toBe(true);
    expect(level?.id).toBeTruthy();
  });

  it('rejects non-positive / non-finite prices and overlong labels', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    expect(store.addKeyLevel('AAPL', 0)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', -1)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', NaN)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', Infinity)).toEqual({ ok: false, reason: 'INVALID_PRICE' });
    expect(store.addKeyLevel('AAPL', 5, 'x'.repeat(49))).toEqual({
      ok: false,
      reason: 'INVALID_LABEL',
    });
    expect(store.getTicker('AAPL')?.keyLevels).toHaveLength(0);
  });

  it('edits price/label, toggles enabled, and removes a level', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.addKeyLevel('AAPL', 100, 'a');
    const id = store.getTicker('AAPL')!.keyLevels[0].id;

    expect(store.updateKeyLevel('AAPL', id, { price: 101.5 }).ok).toBe(true);
    expect(store.updateKeyLevel('AAPL', id, { label: '' }).ok).toBe(true);
    expect(store.getTicker('AAPL')?.keyLevels[0]).toMatchObject({ price: 101.5, label: undefined });

    expect(store.setKeyLevelEnabled('AAPL', id, false).ok).toBe(true);
    expect(store.getTicker('AAPL')?.keyLevels[0].enabled).toBe(false);

    expect(store.removeKeyLevel('AAPL', 'missing-id')).toEqual({
      ok: false,
      reason: 'INVALID_KEY_LEVEL',
    });
    expect(store.removeKeyLevel('AAPL', id).ok).toBe(true);
    expect(store.getTicker('AAPL')?.keyLevels).toHaveLength(0);
  });

  it('allows multiple levels per ticker and rejects edits to unknown tickers', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    store.addTicker('AAPL');
    store.addKeyLevel('AAPL', 100);
    store.addKeyLevel('AAPL', 200);
    expect(store.getTicker('AAPL')?.keyLevels).toHaveLength(2);
    expect(store.addKeyLevel('MSFT', 10)).toEqual({ ok: false, reason: 'NOT_FOUND' });
    expect(store.updateKeyLevel('MSFT', 'x', { price: 1 })).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
  });
});

describe('snapshot immutability + subscription', () => {
  it('emits a fresh snapshot reference on every mutation', () => {
    const store = new TickerUniverseStore(createMemoryUniversePersistence());
    const seen: number[] = [];
    const unsubscribe = store.subscribe((snapshot) => seen.push(snapshot.tickers.length));

    store.addTicker('AAPL');
    store.setArmed('AAPL', true);
    store.addKeyLevel('AAPL', 5);
    store.removeTicker('AAPL');

    expect(seen).toEqual([1, 1, 1, 0]);
    unsubscribe();
    store.addTicker('MSFT');
    expect(seen).toEqual([1, 1, 1, 0]);
  });
});

describe('persistence', () => {
  it('round-trips tickers, flags, and key levels across store instances', () => {
    const persistence = createMemoryUniversePersistence();
    const store = new TickerUniverseStore(persistence);
    store.addTicker('AAPL');
    store.addTicker('MSFT');
    store.setArmed('MSFT', true);
    store.setMonitored('AAPL', false);
    store.addKeyLevel('MSFT', 345.2, 'sup');

    const reloaded = new TickerUniverseStore(persistence);
    expect(reloaded.getSnapshot().tickers).toHaveLength(2);
    expect(reloaded.getTicker('MSFT')).toMatchObject({
      monitored: true,
      armed: true,
    });
    expect(reloaded.getTicker('MSFT')?.keyLevels).toHaveLength(1);
    expect(reloaded.getTicker('MSFT')?.keyLevels[0].price).toBe(345.2);
    expect(reloaded.getTicker('AAPL')).toMatchObject({ monitored: false, armed: false });
  });

  it('enforces armed ⇒ monitored on reload (defensive sanitize)', () => {
    // Payload claims armed=true with monitored=false — the invariant must win.
    const corruptPayload = JSON.stringify({
      version: 1,
      tickers: [
        {
          symbol: 'TSLA',
          monitored: false,
          armed: true,
          createdAt: 1,
          updatedAt: 1,
          keyLevels: [],
        },
      ],
    });
    const reloaded = new TickerUniverseStore(createMemoryUniversePersistence(corruptPayload));
    expect(reloaded.getTicker('TSLA')).toMatchObject({ monitored: false, armed: false });
  });

  it('recovers to an empty universe on corrupt/malformed payloads', () => {
    expect(
      new TickerUniverseStore(createMemoryUniversePersistence('{ not json ]')).getSnapshot()
        .tickers
    ).toHaveLength(0);
    expect(
      new TickerUniverseStore(createMemoryUniversePersistence('{"version":1}')).getSnapshot()
        .tickers
    ).toHaveLength(0);
    expect(
      new TickerUniverseStore(createMemoryUniversePersistence('')).getSnapshot().tickers
    ).toHaveLength(0);
    expect(new TickerUniverseStore(createMemoryUniversePersistence(null)).getSnapshot().tickers).toHaveLength(0);
  });

  it('drops malformed persisted entries but keeps valid ones', () => {
    const partialPayload = JSON.stringify({
      version: 1,
      tickers: [
        { symbol: 'AAPL', monitored: true },
        {
          symbol: 'MSFT',
          monitored: true,
          armed: false,
          createdAt: 1,
          updatedAt: 1,
          keyLevels: [],
        },
      ],
    });
    const reloaded = new TickerUniverseStore(createMemoryUniversePersistence(partialPayload));
    expect(reloaded.getSnapshot().tickers.map((t) => t.symbol)).toEqual(['MSFT']);
  });
});