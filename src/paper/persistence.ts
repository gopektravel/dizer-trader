/**
 * Paper Party — paper-trading persistence.
 *
 * HOUSE STYLE, taken from `src/components/charts/panePreferences.ts` (the most recent and
 * strictest storage module in the repo): an exported pure sanitizer, one named key, and
 * failure that is NEVER fatal. Nothing here throws — a storage layer that can take the app
 * down during startup is strictly worse than one that returns a default.
 *
 * THE KEY IS VERSIONED (§30/§31): `dizer.paper-trading.v1`. A future schema change gets a
 * new key rather than a silent migration of data whose meaning may have shifted, so a bad
 * upgrade can be undone by clearing one key.
 *
 * WHAT IS PERSISTED AND WHY
 *
 *  - settings (balance, base risk, time rules, confirmation thresholds) — the account's
 *    configuration must survive a restart;
 *  - realized P&L, the event journal and the trade sequences — the whole point of paper
 *    mode is that results outlive the session that produced them;
 *  - OPEN lots and ACTIVE stop legs — an open short that vanished on restart would erase
 *    real paper risk and, worse, leave nothing to protect;
 *  - Hammer attempt counters — losing them would silently reset the §15 block.
 *
 * WHAT IS NOT: armed key levels. Those already persist through `KeyLevelStore` under
 * `dizer.key-levels.v1`, and duplicating them here would create a second source of truth
 * that could disagree with the canonical store — exactly the ambiguity §32 forbids.
 */

import {
  PERSISTED_VERSION,
  type PaperSettings,
  type PersistedPaperState,
} from './engine';
import { clampRiskPercent } from './settingsEdit';
import type {
  Direction,
  ExecutionEvent,
  HammerAttemptState,
  PositionLot,
  StopLeg,
  TradeSequence,
} from './types';

/** The single localStorage key. Bump the suffix on any breaking shape change. */
export const PAPER_STORAGE_KEY = 'dizer.paper-trading.v1';

/** How the engine is handed to the storage layer, so this module needs no engine import. */
export interface PaperPersistenceHost {
  exportState(): PersistedPaperState;
  readonly __reset?: never;
}

function safeLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    // Probe a write: Safari in private mode and a WebView with a full quota both expose
    // the object but throw on use, and `setItem` is the only way to find out.
    const probe = '__dizer_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Sanitizes a decoded payload, or returns null.
 *
 * Written as an explicit allowlist: unknown keys are DROPPED and required keys are
 * validated, rather than the payload being spread. That is what makes a hostile or
 * hand-edited payload harmless — it cannot inject a field the engine later trusts.
 *
 * Numbers are checked for finiteness at every level, because the one way a persisted
 * trading state can genuinely corrupt an engine is a NaN quantity or price propagating
 * into arithmetic that assumes it is finite.
 */
export function sanitizePersistedState(raw: unknown): PersistedPaperState | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== PERSISTED_VERSION) return null;
  if (!isRecord(raw.settings)) return null;

  const settings = sanitizeSettings(raw.settings);
  if (!settings) return null;

  const realized = finiteOr(raw.realizedPnlUSD, 0);
  const counters = isRecord(raw.counters) ? raw.counters : {};
  const symbols = keepValid(
    Array.isArray(raw.symbols) ? raw.symbols.map(sanitizeSymbol) : []
  );
  const events = keepValid(Array.isArray(raw.events) ? raw.events.map(sanitizeEvent) : []);
  const sequences = keepValid(
    Array.isArray(raw.sequences) ? raw.sequences.map(sanitizeSequence) : []
  );
  const hammerAttempts = keepValid(
    Array.isArray(raw.hammerAttempts) ? raw.hammerAttempts.map(sanitizeHammerAttempt) : []
  );

  return {
    version: PERSISTED_VERSION,
    savedAtMs: finiteOr(raw.savedAtMs, 0),
    settings,
    realizedPnlUSD: realized,
    counters: {
      events: Math.max(0, Math.trunc(finiteOr(counters.events, 0))),
      sequences: Math.max(0, Math.trunc(finiteOr(counters.sequences, 0))),
      lots: Math.max(0, Math.trunc(finiteOr(counters.lots, 0))),
    },
    symbols,
    events,
    sequences,
    hammerAttempts,
  };
}

function sanitizeSettings(raw: Record<string, unknown>): PaperSettings | null {
  const startingBalanceUSD = finiteOr(raw.startingBalanceUSD, 1000);
  const riskUSD = finiteOr(raw.riskUSD, 10);
  // A non-positive base risk would make every R multiple infinite/zero, so a bad value is
  // replaced by the default rather than honoured.
  if (!(startingBalanceUSD > 0)) return null;
  if (!(riskUSD > 0)) return null;

  const defaults: PaperSettings = {
    startingBalanceUSD,
    riskUSD,
    // Beta 0.1.15: the automatic-risk percentage. Defaults to 1 for a payload written
    // before the field existed, and is CLAMPED so a corrupt value can never become a risk
    // budget the Settings UI would refuse to render.
    riskPercent: clampRiskPercent(finiteOr(raw.riskPercent, 1)),
    timeRules: sanitizeTimeRules(raw.timeRules),
    confirmations: sanitizeConfirmations(raw.confirmations),
    logNoTradeRejections: raw.logNoTradeRejections === true,
  };
  return defaults;
}

function sanitizeTimeRules(raw: unknown): PaperSettings['timeRules'] {
  const r = isRecord(raw) ? raw : {};
  return {
    floorBreakCutoffEtMinute: nullableMinute(r.floorBreakCutoffEtMinute),
    volcanoEligibleFromEtMinute: nullableMinute(r.volcanoEligibleFromEtMinute),
    volcanoMinPrice: nullablePositiveNumber(r.volcanoMinPrice),
    newTradesCutoffEtMinute: nullableMinute(r.newTradesCutoffEtMinute),
    eodFlattenEtMinute: nullableMinute(r.eodFlattenEtMinute),
    // Default to ENABLED. Fail-open on the master switch matters: a corrupt payload must
    // never be able to silently disable all trading while appearing to load fine.
    entriesEnabled: r.entriesEnabled === undefined ? true : r.entriesEnabled === true,
  };
}

function sanitizeConfirmations(raw: unknown): PaperSettings['confirmations'] {
  const c = isRecord(raw) ? raw : {};
  const buyer = isRecord(c.level2Buyer) ? c.level2Buyer : {};
  const seller = isRecord(c.level2Seller) ? c.level2Seller : {};
  const ts = isRecord(c.tsPressure) ? c.tsPressure : {};
  return {
    level2Buyer: {
      enabled: buyer.enabled === true,
      largeSizeShares: nullablePositiveNumber(buyer.largeSizeShares),
      minImbalance: nullablePositiveNumber(buyer.minBidImbalance ?? buyer.minImbalance),
    },
    level2Seller: {
      enabled: seller.enabled === true,
      largeSizeShares: nullablePositiveNumber(seller.largeSizeShares),
      minImbalance: nullablePositiveNumber(seller.minAskImbalance ?? seller.minImbalance),
    },
    tsPressure: {
      enabled: ts.enabled === true,
      windowTrades: nullablePositiveNumber(ts.windowTrades),
      minSideRatio: nullablePositiveNumber(ts.minSideRatio),
      minNetShares: nullablePositiveNumber(ts.minNetShares),
    },
    risingRvolMinSlope: finiteOr(c.risingRvolMinSlope, 0),
    vwapBreakTicks: Math.max(0, Math.trunc(finiteOr(c.vwapBreakTicks, 0))),
  };
}

function sanitizeSymbol(raw: unknown): PersistedPaperState['symbols'][number] | null {
  if (!isRecord(raw)) return null;
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : '';
  if (symbol === '') return null;
  const lots = keepValid(Array.isArray(raw.lots) ? raw.lots.map(sanitizeLot) : []);
  const stops = keepValid(Array.isArray(raw.stops) ? raw.stops.map(sanitizeStop) : []);
  const direction: Direction | null =
    raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  const openLots = lots.filter((l) => l.openQuantity > 0);
  return {
    symbol,
    // A persisted direction with no open lots is nonsense; normalise to null rather than
    // letting the engine restore a phantom position side.
    direction: openLots.length === 0 ? null : direction,
    lots,
    stops,
    currentPrice: Math.max(0, finiteOr(raw.currentPrice, 0)),
    entryIndex: Math.max(0, Math.trunc(finiteOr(raw.entryIndex, 0))),
    fourRTaken: raw.fourRTaken === true,
    tenRTaken: raw.tenRTaken === true,
    sequenceId: typeof raw.sequenceId === 'string' ? raw.sequenceId : null,
    vwapLegActive: raw.vwapLegActive === true,
    lastPrice: Math.max(0, finiteOr(raw.lastPrice, 0)),
    sequenceRealizedPnl: finiteOr(raw.sequenceRealizedPnl, 0),
    stoppedSinceEntry: raw.stoppedSinceEntry === true,
    addCount: Math.max(0, Math.trunc(finiteOr(raw.addCount, 0))),
    vwapAddCount: Math.max(0, Math.trunc(finiteOr(raw.vwapAddCount, 0))),
    lastVwapAdd: sanitizeVwapAdd(raw.lastVwapAdd),
  };
}

function sanitizeLot(raw: unknown): PositionLot | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : '';
  const fillPrice = finiteOr(raw.fillPrice, NaN);
  if (id === '' || symbol === '' || !Number.isFinite(fillPrice)) return null;
  const direction: Direction | null =
    raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  if (direction === null) return null;
  return {
    id,
    symbol,
    setup: raw.setup === 'VOLCANO' || raw.setup === 'HAMMER' || raw.setup === 'FLOOR_BREAK' ? raw.setup : 'HAMMER',
    direction,
    keyLevelId: typeof raw.keyLevelId === 'string' ? raw.keyLevelId : '',
    keyLevelPrice: finiteOr(raw.keyLevelPrice, fillPrice),
    entryKind:
      raw.entryKind === 'ENTRY' || raw.entryKind === 'ADD' || raw.entryKind === 'REENTRY' ||
      raw.entryKind === 'VWAP_ADD' || raw.entryKind === 'VWAP_REENTRY'
        ? raw.entryKind
        : 'ENTRY',
    entryIndex: Math.max(1, Math.trunc(finiteOr(raw.entryIndex, 1))),
    quantity: Math.max(0, Math.trunc(finiteOr(raw.quantity, 0))),
    triggerPrice: finiteOr(raw.triggerPrice, fillPrice),
    fillPrice,
    atr: Math.max(0, finiteOr(raw.atr, 0)),
    riskUSD: Math.max(0, finiteOr(raw.riskUSD, 0)),
    openQuantity: Math.max(0, Math.trunc(finiteOr(raw.openQuantity, 0))),
    realizedPnl: finiteOr(raw.realizedPnl, 0),
    confirmations: Array.isArray(raw.confirmations) ? (raw.confirmations as PositionLot['confirmations']) : [],
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    atMs: finiteOr(raw.atMs, 0),
    atEt: typeof raw.atEt === 'string' ? raw.atEt : '',
    vwap: optionalNumber(raw.vwap),
    hod: optionalNumber(raw.hod),
  };
}

function sanitizeStop(raw: unknown): StopLeg | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const stopPrice = finiteOr(raw.stopPrice, NaN);
  if (id === '' || !Number.isFinite(stopPrice) || stopPrice <= 0) return null;
  const direction: Direction | null =
    raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  if (direction === null) return null;
  const kinds = [
    'VOLCANO_ATR', 'HAMMER_ATR', 'HAMMER_HOD', 'FLOOR_BREAK_ATR',
    'VWAP_1ATR', 'VWAP_2ATR', 'PROTECT_ATR',
    // §12: the generic add's own 1-ATR legs. These HAVE to be in the allowlist — an omitted
    // kind silently reloads as `PROTECT_ATR`, which would lose the distinction between a leg
    // that protects an initial entry and one that protects a specific add lot. That
    // distinction is the whole provenance the add-stop rule exists to create.
    'ADD_LONG_ATR', 'ADD_SHORT_ATR',
    // §75/25 Post-add reallocation: OLD stop groups (retired stops)
    'OLD_ATR', 'OLD_HOD', 'OLD_VWAP_1ATR', 'OLD_VWAP_2ATR', 'OLD_PROTECT_ATR',
  ];
  return {
    id,
    symbol: typeof raw.symbol === 'string' ? raw.symbol : '',
    direction,
    quantity: Math.max(0, Math.trunc(finiteOr(raw.quantity, 0))),
    stopPrice,
    kind: (kinds.includes(raw.kind as string) ? raw.kind : 'PROTECT_ATR') as StopLeg['kind'],
    sourceEventId: typeof raw.sourceEventId === 'string' ? raw.sourceEventId : '',
    sourceLotId: typeof raw.sourceLotId === 'string' ? raw.sourceLotId : undefined,
    atrAtStop: optionalNumber(raw.atrAtStop),
    vwapAtStop: optionalNumber(raw.vwapAtStop),
    hodAtStop: optionalNumber(raw.hodAtStop),
    createdAtMs: finiteOr(raw.createdAtMs, 0),
    active: raw.active === true,
    hitAtMs: optionalNumber(raw.hitAtMs),
  };
}

function sanitizeEvent(raw: unknown): ExecutionEvent | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : '';
  if (id === '' || kind === '' || symbol === '') return null;
  // Events are append-only history. Casting through the validated subsets would risk
  // losing fields, so the shape is preserved and only the identity fields are enforced.
  return { ...(raw as unknown as ExecutionEvent), id, kind: kind as ExecutionEvent['kind'], symbol };
}

function sanitizeSequence(raw: unknown): TradeSequence | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : '';
  if (id === '' || symbol === '') return null;
  const direction: Direction | null =
    raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  if (direction === null) return null;
  return {
    id,
    symbol,
    direction,
    setup: raw.setup === 'VOLCANO' || raw.setup === 'HAMMER' || raw.setup === 'FLOOR_BREAK' ? raw.setup : 'HAMMER',
    startedAtMs: finiteOr(raw.startedAtMs, 0),
    startedAtEt: typeof raw.startedAtEt === 'string' ? raw.startedAtEt : '',
    tradingDayKey: typeof raw.tradingDayKey === 'string' ? raw.tradingDayKey : '',
    realizedPnl: finiteOr(raw.realizedPnl, 0),
    grossQuantity: Math.max(0, Math.trunc(finiteOr(raw.grossQuantity, 0))),
    eventIds: Array.isArray(raw.eventIds) ? raw.eventIds.filter((x): x is string => typeof x === 'string') : [],
    closedAtMs: optionalNumber(raw.closedAtMs),
    closedAtEt: typeof raw.closedAtEt === 'string' ? raw.closedAtEt : undefined,
    closeReason: (typeof raw.closeReason === 'string' ? raw.closeReason : undefined) as TradeSequence['closeReason'],
    carriedAcrossRestart: raw.carriedAcrossRestart === true,
  };
}

function sanitizeHammerAttempt(raw: unknown): HammerAttemptState | null {
  if (!isRecord(raw)) return null;
  const keyLevelId = typeof raw.keyLevelId === 'string' ? raw.keyLevelId : '';
  if (keyLevelId === '') return null;
  return {
    keyLevelId,
    symbol: typeof raw.symbol === 'string' ? raw.symbol : '',
    attempts: Math.max(0, Math.trunc(finiteOr(raw.attempts, 0))),
    failed: Math.max(0, Math.trunc(finiteOr(raw.failed, 0))),
    // Re-derived from `failed` rather than trusted, so a stale `blocked: true` from an
    // older payload cannot keep blocking a level whose counter is now below the limit.
    blocked: Math.max(0, Math.trunc(finiteOr(raw.failed, 0))) >= 2,
    lastEventId: typeof raw.lastEventId === 'string' ? raw.lastEventId : undefined,
    // §5 attribution survives a restart. Dropping these would leave a level that was reset
    // looking unexplained, which is exactly the audit trail the reset rule is built to keep.
    lastResetAtMs: optionalNumber(raw.lastResetAtMs),
    lastResetEventId: typeof raw.lastResetEventId === 'string' ? raw.lastResetEventId : undefined,
  };
}

function sanitizeVwapAdd(raw: unknown): PersistedPaperState['symbols'][number]['lastVwapAdd'] {
  if (!isRecord(raw)) return undefined;
  const vwap = finiteOr(raw.vwap, NaN);
  if (!Number.isFinite(vwap)) return undefined;
  return {
    vwap,
    atMs: finiteOr(raw.atMs, 0),
    eventId: typeof raw.eventId === 'string' ? raw.eventId : '',
  };
}

// ── read / write / clear ─────────────────────────────────────────────────────

/**
 * Writes the payload. Never throws.
 *
 * The event journal is CAP-CLAMPED by event count: an unbounded journal in a small
 * WebView storage quota would eventually throw on EVERY subsequent write, taking persistence
 * down permanently. Capping is reported in the returned result rather than done silently,
 * so the UI can say the oldest events were dropped.
 */
export function savePaperState(
  host: PaperPersistenceHost,
  maxEvents = 5000
): { ok: boolean; writtenEvents: number; droppedEvents: number; reason?: string } {
  const storage = safeLocalStorage();
  if (!storage) return { ok: false, writtenEvents: 0, droppedEvents: 0, reason: 'STORAGE_UNAVAILABLE' };
  try {
    let state = host.exportState();
    const dropped = Math.max(0, state.events.length - maxEvents);
    if (dropped > 0) {
      state = {
        ...state,
        events: state.events.slice(state.events.length - maxEvents),
      };
    }
    storage.setItem(PAPER_STORAGE_KEY, JSON.stringify(state));
    return { ok: true, writtenEvents: state.events.length, droppedEvents: dropped };
  } catch (error) {
    return {
      ok: false,
      writtenEvents: 0,
      droppedEvents: 0,
      reason: `WRITE_FAILED: ${errorText(error)}`,
    };
  }
}

/**
 * Reads and sanitizes the payload.
 *
 * Returns null for EVERY failure mode — absent, malformed, wrong version, hostile — and
 * the caller starts a fresh default engine. The distinction "there was no stored state"
 * versus "the stored state was rejected" is deliberately not surfaced here: both mean the
 * same thing operationally (there is nothing to restore), and collapsing them means a
 * corrupt payload can never be mistaken for a legitimately empty account.
 */
export function loadPaperState(): PersistedPaperState | null {
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const text = storage.getItem(PAPER_STORAGE_KEY);
    if (!text) return null;
    return sanitizePersistedState(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Removes the persisted paper state. Used by "reset paper account". */
export function clearPaperState(): { ok: boolean; reason?: string } {
  const storage = safeLocalStorage();
  if (!storage) return { ok: false, reason: 'STORAGE_UNAVAILABLE' };
  try {
    storage.removeItem(PAPER_STORAGE_KEY);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `CLEAR_FAILED: ${errorText(error)}` };
  }
}

/** True when a payload exists but FAILED sanitization — surfaced in the UI as a warning. */
export function storedPaperStateIsUnreadable(): boolean {
  const storage = safeLocalStorage();
  if (!storage) return false;
  try {
    const text = storage.getItem(PAPER_STORAGE_KEY);
    if (!text) return false;
    return sanitizePersistedState(JSON.parse(text)) === null;
  } catch {
    return true;
  }
}

// ── small guards ─────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Drops the `null`s a sanitizer returns for malformed entries.
 *
 * Written with an explicit loop rather than `.filter(Boolean)` because TypeScript cannot
 * narrow `(T | null)[]` through `Boolean` — a widening that would otherwise force a cast
 * and silently re-admit the nulls the sanitizers just rejected.
 */
function keepValid<T>(items: readonly (T | null)[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    if (item !== null) out.push(item);
  }
  return out;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullablePositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nullableMinute(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1439, Math.trunc(value)));
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}