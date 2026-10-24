/**
 * Paper Party — trade export (pure, no DOM).
 *
 * PHASE 4 of the 0.1.15 improvement session: the Paper Trading settings panel must be able
 * to export the paper trade history as CSV.
 *
 * WHY THIS READS EVENTS, NOT UI STATE
 *
 * The engine's `ExecutionEvent` journal IS the export row: §29 of the brief designed it so
 * that "the journal row, the debug row and the export row" are one shape, so the CSV and the
 * on-screen journal can never disagree. A filled event carries `symbol`, `direction`,
 * `quantity` and `fillPrice`; its identity fields are `id` (the order/event id) and `lotId`
 * (the trade/lot id). Nothing is invented: a field the engine does not record is emitted as
 * an EMPTY cell, never as a plausible-looking zero.
 *
 * FEES: this engine does not model commissions, so there is nothing to report. The `fees`
 * column is emitted EMPTY for a stable schema (a spreadsheet import keeps its columns) — an
 * empty cell is honest; a `0.00` would assert a fact the engine never computed.
 */

/** The event kinds that represent an actual FILL (they carry a quantity and a price). */
const ENTRY_KINDS: ReadonlySet<string> = new Set([
  'ENTRY',
  'ADD',
  'REENTRY',
  'VWAP_ADD',
  'VWAP_REENTRY',
]);

/** One row of the CSV, in column order. */
export const TRADE_CSV_HEADER: readonly string[] = [
  'timestamp_et',
  'timestamp_ms',
  'symbol',
  'side',
  'quantity',
  'price',
  'fees',
  'realized_pnl_usd',
  'order_id',
  'trade_id',
  'kind',
  'setup',
];

/** Minimal shape this module needs from an event, so it stays decoupled from the engine. */
export interface TradableEvent {
  readonly id: string;
  readonly sequence?: number;
  readonly kind: string;
  readonly symbol: string;
  readonly atMs: number;
  readonly atEt: string;
  readonly direction?: 'LONG' | 'SHORT';
  readonly quantity?: number;
  readonly fillPrice?: number;
  readonly lotId?: string;
  readonly setup?: string;
  readonly realizedPnLBefore?: number;
  readonly realizedPnLAfter?: number;
}

/** True when the event is a fill and therefore belongs in the trade export. */
export function isTradableEvent(event: TradableEvent): boolean {
  return typeof event.quantity === 'number' && typeof event.fillPrice === 'number';
}

/**
 * The BUY/SELL side of a fill.
 *
 * An entry (or add) opens in the direction's own sense; every exit closes it, so it is the
 * opposite side. Deriving the side from the KIND rather than storing a second field means
 * the export and the journal can never disagree about which way a fill went.
 */
export function tradeSideOf(event: TradableEvent): 'BUY' | 'SELL' {
  const direction = event.direction ?? 'LONG';
  const entry = ENTRY_KINDS.has(event.kind);
  // For a LONG: entry = BUY, exit = SELL. For a SHORT it is the mirror image.
  const longIsBuy = entry;
  if (direction === 'LONG') return longIsBuy ? 'BUY' : 'SELL';
  return longIsBuy ? 'SELL' : 'BUY';
}

/**
 * This event's realized P&L, when the engine recorded one.
 *
 * The engine journals `realizedPnLBefore`/`realizedPnLAfter` around each event, so an exit's
 * own realized P&L is the DELTA. `null` (an empty CSV cell) when neither is present — an
 * entry, for example, realizes nothing.
 */
export function realizedPnlOf(event: TradableEvent): number | null {
  const after = event.realizedPnLAfter;
  const before = event.realizedPnLBefore;
  if (typeof after === 'number' && typeof before === 'number') {
    return Math.round((after - before) * 100) / 100;
  }
  if (typeof after === 'number') return after;
  return null;
}

/** RFC-4180 cell quoting: quote when the value holds a comma, quote, CR or LF. */
function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function numberCell(value: number | undefined | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

/**
 * Builds the CSV text for the journal's fills, oldest first.
 *
 * `snapshot.events` is already in chronological order (the engine appends), so the export is
 * deterministic and matches the on-screen journal.
 */
export function buildTradesCsv(events: readonly TradableEvent[]): string {
  const lines: string[] = [TRADE_CSV_HEADER.join(',')];
  for (const event of events) {
    if (!isTradableEvent(event)) continue;
    const realized = realizedPnlOf(event);
    lines.push(
      [
        csvCell(event.atEt),
        numberCell(event.atMs),
        csvCell(event.symbol),
        tradeSideOf(event),
        numberCell(event.quantity),
        numberCell(event.fillPrice),
        '', // fees — not modelled by this engine; see the module note.
        realized === null ? '' : numberCell(realized),
        csvCell(event.id),
        csvCell(event.lotId ?? ''),
        csvCell(event.kind),
        csvCell(event.setup ?? ''),
      ].join(',')
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/** The number of fills a snapshot would export. Drives whether EXPORT is enabled. */
export function countableTrades(events: readonly TradableEvent[]): number {
  let count = 0;
  for (const event of events) if (isTradableEvent(event)) count += 1;
  return count;
}
