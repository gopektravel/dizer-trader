/// <reference types="node" />
/**
 * PHASE 4 (Beta 0.1.15) — Paper trade CSV export.
 *
 * The CSV is built from the ENGINE JOURNAL (`ExecutionEvent`), which the brief designed to
 * be the journal row, the debug row and the export row at once. These pin the columns, the
 * side derivation, the realized-P&L delta, and the honesty rule: a field the engine does not
 * record is an EMPTY cell, never an invented zero.
 */
import { describe, expect, it } from 'vitest';
import {
  TRADE_CSV_HEADER,
  buildTradesCsv,
  countableTrades,
  tradeSideOf,
  type TradableEvent,
} from '../exportCsv';

const base = {
  id: 'evt-000001',
  kind: 'ENTRY',
  symbol: 'NVDA',
  atMs: 1_700_000_000_000,
  atEt: '09:31:00',
} as const;

function fill(over: Partial<TradableEvent> = {}): TradableEvent {
  return { ...base, quantity: 10, fillPrice: 99.5, ...over };
}

describe('buildTradesCsv', () => {
  it('emits the stable header first', () => {
    const csv = buildTradesCsv([]);
    expect(csv.split('\r\n')[0]).toBe(TRADE_CSV_HEADER.join(','));
  });

  it('turns a LONG entry into a BUY row at the fill price', () => {
    const csv = buildTradesCsv([fill({ direction: 'LONG', lotId: 'lot-000001' })]);
    const row = csv.split('\r\n')[1].split(',');
    expect(row[0]).toBe('09:31:00');
    expect(row[1]).toBe('1700000000000');
    expect(row[2]).toBe('NVDA');
    expect(row[3]).toBe('BUY');
    expect(row[4]).toBe('10');
    expect(row[5]).toBe('99.5');
    expect(row[6]).toBe(''); // fees — not modelled
    expect(row[8]).toBe('evt-000001'); // order/event id
    expect(row[9]).toBe('lot-000001'); // trade/lot id
    expect(row[10]).toBe('ENTRY');
  });

  it('mirrors the side for a SHORT entry (SELL) and its exit (BUY)', () => {
    expect(tradeSideOf(fill({ direction: 'SHORT', kind: 'ENTRY' }))).toBe('SELL');
    expect(tradeSideOf(fill({ direction: 'SHORT', kind: 'FULL_STOP' }))).toBe('BUY');
    expect(tradeSideOf(fill({ direction: 'LONG', kind: 'TAKE_PROFIT_4R' }))).toBe('SELL');
  });

  it('reports an exit realized P&L as the before/after DELTA', () => {
    const csv = buildTradesCsv([
      fill({ kind: 'FULL_STOP', direction: 'LONG', realizedPnLBefore: 0, realizedPnLAfter: 40 }),
      fill({ id: 'evt-000003', kind: 'FULL_STOP', direction: 'LONG', realizedPnLBefore: 40, realizedPnLAfter: 25.5 }),
    ]);
    const rows = csv.split('\r\n');
    expect(rows[1].split(',')[7]).toBe('40');
    expect(rows[2].split(',')[7]).toBe('-14.5');
  });

  it('leaves realized P&L empty on an entry (nothing realized)', () => {
    const csv = buildTradesCsv([fill({ kind: 'ENTRY' })]);
    expect(csv.split('\r\n')[1].split(',')[7]).toBe('');
  });

  it('skips non-fill events such as NO_TRADE', () => {
    const csv = buildTradesCsv([
      { ...base, id: 'evt-000009', kind: 'NO_TRADE' },
      fill({ id: 'evt-000010' }),
    ]);
    const rows = csv.split('\r\n').filter((r) => r !== '');
    expect(rows).toHaveLength(2); // header + the one real fill
    expect(rows[1]).toContain('evt-000010');
  });

  it('quotes a cell that contains a comma', () => {
    const csv = buildTradesCsv([fill({ setup: 'HAMMER,CUSTOM' })]);
    const line = csv.split('\r\n')[1];
    expect(line).toContain('"HAMMER,CUSTOM"');
  });
});

describe('countableTrades', () => {
  it('counts fills only', () => {
    expect(countableTrades([fill(), { ...base, id: 'x', kind: 'NO_TRADE' }])).toBe(1);
    expect(countableTrades([])).toBe(0);
  });
});
