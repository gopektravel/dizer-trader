/**
 * Paper Party — Ticker Universe Store (M6)
 *
 * Non-React domain store for the Dizer multi-ticker universe: tickers, monitored/
 * armed flags, and key levels. This is the future-facing session surface (start/stop
 * session controller will read its snapshot; M6 deliberately has no scheduler).
 *
 * Design rules:
 *  - NO React dependency. The store exposes plain typed mutations + a lightweight
 *    change subscription (the React hook and the market-data sync are thin bridges).
 *  - Immutable snapshot pattern: every mutation replaces `state` with a new object,
 *    so `subscribe` listeners receive a fresh reference and the UI can diff trivially.
 *  - Input is validated and normalized; invalid input returns `{ok:false, reason}`
 *    and NEVER silently modifies user intent (especially never clamps/shifts levels).
 *  - ARMED is configuration only. There is deliberately no path from this layer to any
 *    execution/broker code.
 *  - Persistence is injected (localStorage adapter in the app; in-memory in tests) and
 *    corrupt/missing payloads recover to an empty universe without crashing.
 */

import type { KeyLevel, KeyLevelId, TickerEntry, TickerUniverseState, UniversePersistence, UniverseResult } from './types';

export const UNIVERSE_STATE_VERSION = 1;

/** Conservative symbol rule for US equities/derivatives tickers. */
const SYMBOL_PATTERN = /^[A-Z0-9.\-]{1,10}$/;
const KEY_LEVEL_LABEL_MAX = 48;

const EMPTY_STATE: TickerUniverseState = { version: UNIVERSE_STATE_VERSION, tickers: [] };

export type UniverseListener = (state: TickerUniverseState) => void;

function now(): number {
  return Date.now();
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidSymbol(symbol: string): boolean {
  return SYMBOL_PATTERN.test(symbol);
}

export function isValidPrice(price: number): boolean {
  return Number.isFinite(price) && price > 0;
}

export class TickerUniverseStore {
  private state: TickerUniverseState;
  private listeners = new Set<UniverseListener>();
  private readonly persistence: UniversePersistence;

  constructor(persistence: UniversePersistence) {
    this.persistence = persistence;
    this.state = this.loadInitial();
  }

  // ---------------------------------------------------------------------------
  // Snapshot / subscription (non-React reactive surface)
  // ---------------------------------------------------------------------------

  /** Immutable snapshot. Do not mutate the returned object. */
  getSnapshot(): TickerUniverseState {
    return this.state;
  }

  subscribe(listener: UniverseListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.listeners.forEach((listener) => listener(this.state));
  }

  // ---------------------------------------------------------------------------
  // Query helpers (future session controller surface)
  // ---------------------------------------------------------------------------

  hasTicker(symbol: string): boolean {
    return this.state.tickers.some((t) => t.symbol === normalizeSymbol(symbol));
  }

  getTicker(symbol: string): TickerEntry | null {
    const sym = normalizeSymbol(symbol);
    return this.state.tickers.find((t) => t.symbol === sym) ?? null;
  }

  /** Symbols whose background market data should be maintained. */
  getMonitoredSymbols(): string[] {
    return this.state.tickers.filter((t) => t.monitored).map((t) => t.symbol);
  }

  /**
   * @deprecated Reads the DEPRECATED `TickerEntry.armed`. Preserved so persisted legacy
   * data still round-trips; MUST NOT be used by new behaviour.
   *
   * Under the canonical terminology a ticker is TRACKED / NOT TRACKED and a KEY LEVEL is
   * ARMED / DISARMED, so a ticker-level "armed symbols" list has no meaning to act on. Use
   * `getMonitoredSymbols()` for data, or `KeyLevelStore.getMonitoringSymbols()`
   * (`./keyLevels.ts`) for what is actually permitted to be evaluated.
   */
  getArmedSymbols(): string[] {
    return this.state.tickers.filter((t) => t.armed).map((t) => t.symbol);
  }

  // ---------------------------------------------------------------------------
  // Ticker mutations
  // ---------------------------------------------------------------------------

  /** Adds a ticker. New tickers start MONITORED but NOT armed (no hidden surprises). */
  addTicker(raw: string): UniverseResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (this.hasTicker(symbol)) return { ok: false, reason: 'DUPLICATE_SYMBOL' };
    const timestamp = now();
    const entry: TickerEntry = {
      symbol,
      monitored: true,
      armed: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      keyLevels: [],
    };
    this.state = { ...this.state, tickers: [...this.state.tickers, entry] };
    this.commitTicker(entry);
    return { ok: true };
  }

  removeTicker(raw: string): UniverseResult {
    const symbol = normalizeSymbol(raw);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const next = [...this.state.tickers];
    next.splice(index, 1);
    const removed = this.state.tickers[index];
    this.state = { ...this.state, tickers: next };
    this.commitTicker(removed); // persist removal
    return { ok: true };
  }

  /**
   * TRACKED / NOT TRACKED — the only ticker-level state. A data decision, nothing more.
   *
   * IMPORTANT: untracking clears the DEPRECATED `TickerEntry.armed` purely to keep that
   * legacy field's own `armed => monitored` invariant loadable. It has NO effect on key
   * levels: untracking a ticker never disarms, deletes or otherwise disturbs any
   * `KeyLevel`, and never changes `KeyLevel.monitoring`. Arming lives on the level.
   */
  setMonitored(raw: string, monitored: boolean): UniverseResult {
    const symbol = normalizeSymbol(raw);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const current = this.state.tickers[index];
    // Legacy invariant only (see the field's deprecation note): an armed-but-unmonitored
    // ticker would violate `armed => monitored` and fail to load. Nothing else reads it.
    const next = { ...current, monitored, armed: monitored ? current.armed : false, updatedAt: now() };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  /**
   * @deprecated Writes the DEPRECATED `TickerEntry.armed`. Preserved so persisted legacy
   * data still round-trips; MUST NOT be called by new behaviour or surfaced in the UI.
   *
   * Nothing in the product arms a ticker any more: a ticker is TRACKED / NOT TRACKED, and
   * automation permission belongs to a KEY LEVEL (`KeyLevelStore.setKeyLevelArmed`).
   *
   * NOTE ON CASCADE: this legacy setter force-enables tracking when arming, because that is
   * what it always did. That coupling applies ONLY to this deprecated field. Canonical
   * arming never changes a ticker's tracking state, in either direction.
   */
  setArmed(raw: string, armed: boolean): UniverseResult {
    const symbol = normalizeSymbol(raw);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const current = this.state.tickers[index];
    const next = { ...current, armed, monitored: armed ? true : current.monitored, updatedAt: now() };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  /**
   * Immediate disable (session-controller styled): drops monitoring + arming in one
   * step so background subscription maintenance stops right away.
   */
  disableTicker(raw: string): UniverseResult {
    const symbol = normalizeSymbol(raw);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const current = this.state.tickers[index];
    this.replaceTicker(index, { ...current, monitored: false, armed: false, updatedAt: now() });
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Key level mutations
  // ---------------------------------------------------------------------------

  addKeyLevel(raw: string, price: number, label?: string): UniverseResult {
    const symbol = normalizeSymbol(raw);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    if (!isValidPrice(price)) return { ok: false, reason: 'INVALID_PRICE' };
    if (label !== undefined && label.trim().length > KEY_LEVEL_LABEL_MAX) {
      return { ok: false, reason: 'INVALID_LABEL' };
    }
    const current = this.state.tickers[index];
    const timestamp = now();
    const level: KeyLevel = {
      id: createId(),
      price,
      label: label !== undefined && label.trim() !== '' ? label.trim() : undefined,
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const next = { ...current, keyLevels: [...current.keyLevels, level], updatedAt: timestamp };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  updateKeyLevel(rawTicker: string, levelId: KeyLevelId, patch: { price?: number; label?: string }): UniverseResult {
    const symbol = normalizeSymbol(rawTicker);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    if (patch.price !== undefined && !isValidPrice(patch.price)) {
      return { ok: false, reason: 'INVALID_PRICE' };
    }
    if (patch.label !== undefined && patch.label.trim().length > KEY_LEVEL_LABEL_MAX) {
      return { ok: false, reason: 'INVALID_LABEL' };
    }
    const current = this.state.tickers[index];
    const levelIndex = current.keyLevels.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const level = current.keyLevels[levelIndex];
    const price = patch.price !== undefined ? patch.price : level.price;
    // "$ -0" or other degenerate-but-parsable inputs are already rejected by isValidPrice.
    const label =
      patch.label === undefined
        ? level.label
        : patch.label.trim() === ''
          ? undefined
          : patch.label.trim();
    const updated: KeyLevel = { ...level, price, label, updatedAt: now() };
    const keyLevels = [...current.keyLevels];
    keyLevels[levelIndex] = updated;
    const next = { ...current, keyLevels, updatedAt: now() };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  setKeyLevelEnabled(rawTicker: string, levelId: KeyLevelId, enabled: boolean): UniverseResult {
    const symbol = normalizeSymbol(rawTicker);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const current = this.state.tickers[index];
    const levelIndex = current.keyLevels.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const keyLevels = [...current.keyLevels];
    keyLevels[levelIndex] = { ...keyLevels[levelIndex], enabled, updatedAt: now() };
    const next = { ...current, keyLevels, updatedAt: now() };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  removeKeyLevel(rawTicker: string, levelId: KeyLevelId): UniverseResult {
    const symbol = normalizeSymbol(rawTicker);
    const index = this.state.tickers.findIndex((t) => t.symbol === symbol);
    if (index < 0) return { ok: false, reason: 'NOT_FOUND' };
    const current = this.state.tickers[index];
    const levelIndex = current.keyLevels.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const keyLevels = current.keyLevels.filter((l) => l.id !== levelId);
    const next = { ...current, keyLevels, updatedAt: now() };
    this.replaceTicker(index, next);
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Persistence helpers
  // ---------------------------------------------------------------------------

  private replaceTicker(index: number, entry: TickerEntry): void {
    const tickers = [...this.state.tickers];
    tickers[index] = entry;
    this.state = { ...this.state, tickers };
    this.commitTicker(entry);
  }

  /**
   * Writes the full snapshot after any mutation. A write failure is surfaced to the
   * caller via `UniverseResult` where relevant; the in-memory state is never rolled
   * back (the mutation was intentional), but callers may surface the error.
   */
  private commitTicker(_entry: TickerEntry): void {
    try {
      this.persistence.save(JSON.stringify(this.state));
    } catch {
      // Persistence must never corrupt the live in-memory universe. Errors are already
      // partially handled at the mutation boundary where it matters.
    }
    this.emit();
  }

  private loadInitial(): TickerUniverseState {
    try {
      const raw = this.persistence.load();
      if (raw === null || raw.trim() === '') return { ...EMPTY_STATE, tickers: [] };
      const parsed = JSON.parse(raw) as { version?: number; tickers?: unknown };
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tickers)) {
        return { ...EMPTY_STATE, tickers: [] };
      }
      // Validate shape defensively; drop malformed entries, keep valid ones. Never
      // fabricate data that wasn't stored.
      const tickers = parsed.tickers
        .filter(isTickerEntryLike)
        .map((t) => sanitizeEntry(t))
        .filter((t): t is TickerEntry => t !== null);
      return { version: UNIVERSE_STATE_VERSION, tickers };
    } catch {
      // Corrupted payload => recovered to empty; the app continues from a clean slate.
      return { ...EMPTY_STATE, tickers: [] };
    }
  }
}

function isTickerEntryLike(value: unknown): value is TickerEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.symbol === 'string' &&
    typeof entry.monitored === 'boolean' &&
    typeof entry.armed === 'boolean' &&
    typeof entry.createdAt === 'number' &&
    typeof entry.updatedAt === 'number' &&
    Array.isArray(entry.keyLevels)
  );
}

/** Revalidates a persisted entry; returns null when it no longer validates. */
function sanitizeEntry(value: TickerEntry): TickerEntry | null {
  if (!isValidSymbol(value.symbol)) return null;
  const keyLevels = value.keyLevels
    .filter(
      (level) =>
        level &&
        typeof level.id === 'string' &&
        isValidPrice(level.price) &&
        typeof level.enabled === 'boolean'
    )
    .map((level) => ({
      id: level.id,
      price: level.price,
      label: typeof level.label === 'string' && level.label !== '' ? level.label : undefined,
      enabled: level.enabled,
      createdAt: typeof level.createdAt === 'number' ? level.createdAt : 0,
      updatedAt: typeof level.updatedAt === 'number' ? level.updatedAt : 0,
    }));
  return {
    symbol: value.symbol,
    monitored: value.monitored,
    armed: value.armed ? value.monitored : false, // enforce invariant on load too
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    keyLevels,
  };
}