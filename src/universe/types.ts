/**
 * Paper Party — Ticker Universe Domain Types (M6)
 *
 * Vendor-agnostic, UI-agnostic shapes for the Dizer multi-ticker universe. Used by the
 * non-React domain store, the local persistence layer, the market-data subscription
 * lifecycle, and (thinly) by the React watchlist UI. Kept deliberately future-proof so
 * strategy/risk/setup fields can be added later without reshaping the architecture.
 */

/** Stable identifier for a key level (never positional). */
export type KeyLevelId = string;

export interface KeyLevel {
  /** Stable, immutable identifier (uuid). */
  id: KeyLevelId;
  /** User-entered price, kept EXACTLY as validated by the user (never auto-shifted). */
  price: number;
  /** Optional short label/note, e.g. 'prior VWAP', 'gap fill'. */
  label?: string;
  /** User toggle: enabled levels are active for future strategy evaluation. */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TickerEntry {
  /** Normalized symbol (upper-case; the store normalizes + rejects invalid input). */
  symbol: string;
  /**
   * MONITORED: Dizer maintains this ticker's background market data (quotes, bars,
   * T&S, depth) regardless of which symbol is visually selected.
   */
  monitored: boolean;
  /**
   * ARMED: this (monitored) ticker is enabled for FUTURE automated strategy evaluation.
   * Configuration state ONLY in M6 — it MUST NOT and CANNOT route to execution.
   * Invariant: armed => monitored.
   */
  armed: boolean;
  createdAt: number;
  updatedAt: number;
  keyLevels: KeyLevel[];
}

export interface TickerUniverseState {
  /** Schema version for forward-compatible persistence. */
  version: number;
  /** Insertion-ordered list of tickers. */
  tickers: TickerEntry[];
}

/** Result of a mutation; `ok:false` carries a stable reason (never silently modified). */
export type UniverseResult =
  | { ok: true }
  | { ok: false; reason: 'INVALID_SYMBOL' | 'DUPLICATE_SYMBOL' | 'NOT_FOUND' | 'INVALID_PRICE' | 'INVALID_LABEL' | 'INVALID_KEY_LEVEL' | 'PERSISTENCE_FAILED' };

/** Minimal storage contract so the store stays testable without a browser/WebView. */
export interface UniversePersistence {
  load(): string | null;
  save(raw: string): void;
}