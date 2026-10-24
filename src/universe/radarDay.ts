/**
 * Paper Party — RADAR trading-day membership (session-scoped, pure, non-React)
 *
 * RADAR answers "what am I watching TODAY?". This module is the membership layer that
 * makes that true, and it is deliberately SEPARATE from `TickerUniverseStore`.
 *
 * WHY IT IS NOT THE UNIVERSE STORE (architectural finding, stated because it was
 * checked before writing any code):
 *   `dizer.ticker-universe.v1` is NOT merely a list of interesting tickers. Each entry
 *   carries TRACKING state plus `keyLevels` — and the canonical KEY-LEVEL store carries
 *   each level's `armed` permission (automation permission, held per level). Expiring
 *   either would therefore destroy user configuration, so the universe is left
 *   byte-for-byte alone and RADAR membership gets its OWN key, `dizer.radar-day.v1`.
 *   The universe entry also still carries a DEPRECATED ticker-level `armed` flag, kept
 *   only so old payloads load unchanged; nothing reads it (see `types.ts`).
 *
 * THE TWO VOCABULARIES DO NOT CASCADE, AND THIS MODULE IS WHERE THAT MATTERS MOST:
 *   dropping a symbol from today's RADAR removes it from TODAY ONLY. It never untracks
 *   the ticker and never disarms, deletes or otherwise disturbs a `KeyLevel`. A new
 *   trading day starting empty is a normal outcome, not data loss.
 *
 * WHAT "TODAY" MEANS:
 *   The US TRADING DATE, computed in `America/New_York`, never the machine's local date.
 *   A trader in the Philippines crosses Philippine midnight 12 hours before New York;
 *   expiring on the computer's clock would throw away the radar at the wrong moment and
 *   would expire it again in the middle of the US session. The key is the ET calendar
 *   date; there is no holiday calendar here, so a weekend/holiday re-open simply rolls
 *   to the same ET date until the next ET calendar day (see `src/indicators/session.ts`
 *   for the session-aware clock the footer and charts use).
 *
 * EXPIRY IS SAFE BY CONSTRUCTION:
 *   - Only this one key is ever rewritten. The universe key, the key-levels key and the
 *     last-symbol key are never touched.
 *   - Rollover never deletes anything else; it only replaces THIS membership list with
 *     an empty one, which is recoverable (the trader re-adds with `+ ADD`).
 *   - `getSnapshot()` is read-only and rolls the VIEW forward without emitting, so a
 *     React render can never mutate-and-notify mid-render. The state change is committed
 *     by `rolloverIfNewTradingDay()`, which the panel calls from an effect.
 *
 * Everything is pure and synchronous so the ET/DST boundary is unit-testable without a
 * browser, a provider, or a market open (`__tests__/radarDay.test.ts`).
 */

import { isValidSymbol, normalizeSymbol } from './TickerUniverseStore';
import type { UniversePersistence } from './types';

/** Own storage key. Deliberately NOT `dizer.ticker-universe.v1`. */
export const RADAR_DAY_STORAGE_KEY = 'dizer.radar-day.v1';

/** The clock that decides which trading day RADAR belongs to. */
export const RADAR_DAY_TIME_ZONE = 'America/New_York';

export const RADAR_DAY_STATE_VERSION = 1;

export interface RadarDayState {
  /** Schema version for forward-compatible persistence. */
  version: number;
  /** US trading date (`YYYY-MM-DD`, America/New_York) this membership belongs to. */
  tradingDate: string;
  /** Insertion-ordered, de-duplicated, normalized symbols on TODAY's radar. */
  symbols: string[];
}

export type RadarDayResult =
  | { ok: true }
  | { ok: false; reason: 'INVALID_SYMBOL' | 'DUPLICATE_SYMBOL' | 'NOT_FOUND' | 'PERSISTENCE_FAILED' };

export type RadarDayListener = (state: RadarDayState) => void;

const EMPTY_SYMBOLS: readonly string[] = Object.freeze([]);

const formatterCache = new Map<string, Intl.DateTimeFormat>();

/**
 * `YYYY-MM-DD` for an instant, in the given time zone.
 *
 * Assembled from `formatToParts` rather than trusting `en-CA`'s output shape, so the
 * result is identical on every ICU build: a locale that renders `MM/DD/YYYY` would
 * otherwise silently corrupt the persisted date key.
 */
export function tradingDateKey(nowMs: number, timeZone: string = RADAR_DAY_TIME_ZONE): string {
  if (!Number.isFinite(nowMs)) throw new RangeError('tradingDateKey requires a finite timestamp');
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  let year = '';
  let month = '';
  let day = '';
  for (const part of formatter.formatToParts(new Date(nowMs))) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/** Memoized ET trading-date key. Re-computed at most once per clock second. */
let cachedSecond = Number.NaN;
let cachedKey = '';

export function currentTradingDateKey(nowMs: number = Date.now(), timeZone: string = RADAR_DAY_TIME_ZONE): string {
  const second = Math.floor(nowMs / 1000);
  if (second !== cachedSecond) {
    cachedSecond = second;
    cachedKey = tradingDateKey(nowMs, timeZone);
  }
  return cachedKey;
}

/** Test seam: forget the memoized clock so a test cannot leak into the next one. */
export function resetTradingDateKeyCache(): void {
  cachedSecond = Number.NaN;
  cachedKey = '';
}

export interface RadarDayStoreOptions {
  /** Override the clock (tests use a fixed ET instant). */
  now?: () => number;
  /** Override the time zone (tests assert the ET rule directly). */
  timeZone?: string;
}

export class RadarDayStore {
  private state: RadarDayState;
  private listeners = new Set<RadarDayListener>();
  private readonly persistence: UniversePersistence;
  private readonly now: () => number;
  private readonly timeZone: string;
  /** True when NO payload existed at all, so the caller may seed once from the universe. */
  readonly firstRun: boolean;

  constructor(persistence: UniversePersistence, options: RadarDayStoreOptions = {}) {
    this.persistence = persistence;
    this.now = options.now ?? (() => Date.now());
    this.timeZone = options.timeZone ?? RADAR_DAY_TIME_ZONE;
    const loaded = this.loadInitial();
    this.state = loaded.state;
    this.firstRun = loaded.firstRun;
  }

  // ---------------------------------------------------------------------------
  // Snapshot / subscription
  // ---------------------------------------------------------------------------

  /**
   * Immutable snapshot for the CURRENT US trading date.
   *
   * Read-only by design: if the persisted membership belongs to an earlier ET date the
   * returned list is empty (today's radar has not been built yet) but NO state is
   * mutated and NO listener fires, so calling this during render is safe. The commit
   * happens in `rolloverIfNewTradingDay()`.
   */
  getSnapshot(): RadarDayState {
    const tradingDate = this.tradingDate();
    if (tradingDate !== this.state.tradingDate) {
      return { version: RADAR_DAY_STATE_VERSION, tradingDate, symbols: [] };
    }
    return this.state;
  }

  subscribe(listener: RadarDayListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Today's membership, as a plain array. */
  getSymbols(): string[] {
    return this.getSnapshot().symbols.slice();
  }

  /** Is this symbol on today's radar? */
  has(symbol: string): boolean {
    const list = this.getSnapshot().symbols;
    const sym = normalizeSymbol(symbol);
    return list.some((entry) => entry === sym);
  }

  /** The US trading date currently in force. */
  tradingDate(): string {
    return tradingDateKey(this.now(), this.timeZone);
  }

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  /**
   * Adds the CURRENTLY SELECTED symbol to today's radar. Never arms anything, and never
   * creates a second entry for a symbol already on the list.
   */
  add(symbol: string): RadarDayResult {
    const sym = normalizeSymbol(symbol);
    if (!isValidSymbol(sym)) return { ok: false, reason: 'INVALID_SYMBOL' };
    this.syncTradingDate();
    if (this.state.symbols.some((entry) => entry === sym)) return { ok: false, reason: 'DUPLICATE_SYMBOL' };
    this.state = { ...this.state, symbols: [...this.state.symbols, sym] };
    const persisted = this.persist();
    this.emit();
    return persisted ? { ok: true } : { ok: false, reason: 'PERSISTENCE_FAILED' };
  }

  /** Removes a symbol from today's radar. Does NOT touch the universe entry. */
  remove(symbol: string): RadarDayResult {
    const sym = normalizeSymbol(symbol);
    this.syncTradingDate();
    if (!this.state.symbols.some((entry) => entry === sym)) return { ok: false, reason: 'NOT_FOUND' };
    this.state = { ...this.state, symbols: this.state.symbols.filter((entry) => entry !== sym) };
    const persisted = this.persist();
    this.emit();
    return persisted ? { ok: true } : { ok: false, reason: 'PERSISTENCE_FAILED' };
  }

  /**
   * Commits the expiry when the US trading date has rolled over, then notifies.
   * Returns true when something actually changed. Safe to call from an effect or on an
   * interval; it is a no-op within the same ET date.
   */
  rolloverIfNewTradingDay(): boolean {
    if (!this.syncTradingDate()) return false;
    this.emit();
    return true;
  }

  /**
   * One-time upgrade helper: populates an EMPTY radar for today from the symbols that
   * are already in the universe, so an existing install is not met with a blank panel
   * after the upgrade. It is a no-op the moment the list is non-empty for today, so it
   * can never re-seed or resurrect yesterday's symbols.
   */
  seedFrom(symbols: readonly string[]): RadarDayResult {
    this.syncTradingDate();
    if (this.state.symbols.length > 0) return { ok: true };
    const seed: string[] = [];
    for (const raw of symbols) {
      const sym = normalizeSymbol(raw);
      if (isValidSymbol(sym) && !seed.includes(sym)) seed.push(sym);
    }
    if (seed.length === 0) return { ok: true };
    this.state = { ...this.state, symbols: seed };
    this.persist();
    this.emit();
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Drops a stale membership list in place. Deliberately silent — the caller decides
   * whether to notify, so a render-time read can never trigger a listener.
   */
  private syncTradingDate(): boolean {
    const tradingDate = this.tradingDate();
    if (tradingDate === this.state.tradingDate) return false;
    this.state = { version: RADAR_DAY_STATE_VERSION, tradingDate, symbols: [] as string[] };
    this.persist();
    return true;
  }

  private persist(): boolean {
    try {
      this.persistence.save(JSON.stringify(this.state));
      return true;
    } catch {
      // A failed write must never corrupt the live membership; the trader can re-add.
      return false;
    }
  }

  private emit(): void {
    const snapshot = this.state;
    this.listeners.forEach((listener) => listener(snapshot));
  }

  private loadInitial(): { state: RadarDayState; firstRun: boolean } {
    const tradingDate = this.tradingDate();
    try {
      const raw = this.persistence.load();
      if (raw === null || raw.trim() === '') return { state: this.blank(tradingDate), firstRun: true };
      const parsed = JSON.parse(raw) as { version?: unknown; tradingDate?: unknown; symbols?: unknown };
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.symbols)) {
        return { state: this.blank(tradingDate), firstRun: true };
      }
      // Drop anything that does not revalidate; never fabricate a symbol.
      const symbols: string[] = [];
      for (const entry of parsed.symbols) {
        if (typeof entry !== 'string') continue;
        const sym = normalizeSymbol(entry);
        if (isValidSymbol(sym) && !symbols.includes(sym)) symbols.push(sym);
      }
      const storedDate = typeof parsed.tradingDate === 'string' ? parsed.tradingDate : '';
      // A stored date that is not TODAY expires immediately: the symbols stay on disk
      // until the next write, but the live list is empty from this read onward.
      return {
        state: storedDate === tradingDate ? { version: RADAR_DAY_STATE_VERSION, tradingDate, symbols } : this.blank(tradingDate),
        firstRun: false,
      };
    } catch {
      return { state: this.blank(tradingDate), firstRun: true };
    }
  }

  private blank(tradingDate: string): RadarDayState {
    return { version: RADAR_DAY_STATE_VERSION, tradingDate, symbols: [] as string[] };
  }
}

/** Read-only view used by the radar panel. */
export function radarSymbols(state: RadarDayState): readonly string[] {
  return state.symbols.length === 0 ? EMPTY_SYMBOLS : state.symbols;
}

/** localStorage-backed adapter for the running Tauri/WebView app. */
export function createLocalStorageRadarDayPersistence(): UniversePersistence {
  return {
    load(): string | null {
      try {
        return window.localStorage.getItem(RADAR_DAY_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save(raw: string): void {
      try {
        window.localStorage.setItem(RADAR_DAY_STORAGE_KEY, raw);
      } catch {
        /* storage unavailable: the live membership still works, it just will not survive */
      }
    },
  };
}
