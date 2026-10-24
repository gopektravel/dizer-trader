/**
 * Paper Party — Ticker Universe Domain Types (M6)
 *
 * Vendor-agnostic, UI-agnostic shapes for the Dizer multi-ticker universe. Used by the
 * non-React domain store, the local persistence layer, the market-data subscription
 * lifecycle, and (thinly) by the React watchlist UI. Kept deliberately future-proof so
 * strategy/risk/setup fields can be added later without reshaping the architecture.
 *
 * ============================================================================
 * CANONICAL TERMINOLOGY (authoritative — read this before adding any state)
 * ============================================================================
 *
 *   TICKER    = TRACKED / NOT TRACKED
 *   KEY LEVEL = ARMED / DISARMED
 *
 * These are the ONLY two state vocabularies. They are not two views of one thing; they
 * are two different nouns with two different subjects:
 *
 *   TRACKING A TICKER means Dizer maintains the market data required to MONITOR that
 *   symbol (quotes, bars, T&S, depth) whether or not it is on screen. Tracking is about
 *   DATA. `TickerEntry.monitored` is the field; it is the only ticker-level state.
 *
 *   ARMING A KEY LEVEL means that one specific price on one specific symbol has
 *   permission to progress into FUTURE STRATEGY EVALUATION. Arming is about AUTOMATION
 *   PERMISSION for a LEVEL, never about a whole ticker. `KeyLevel.armed`
 *   (`./keyLevels.ts`) is the canonical automation permission and is the ONLY arming
 *   flag the product reads.
 *
 * `TickerEntry.armed` HAS NO INDEPENDENT TICKER-LEVEL MEANING and is DEPRECATED — see the
 * field's own documentation below. Three consequences are enforced by tests:
 *
 *   - No new behaviour may depend on it. Nothing derives a decision from it.
 *   - It must never be presented as if it were equivalent to key-level arming.
 *   - Tracking a ticker NEVER arms a level, and disarming every level NEVER untracks a
 *     ticker. The two vocabularies do not cascade into each other in either direction.
 * ============================================================================
 */

/** Stable identifier for a key level (never positional). @deprecated legacy re-export shape. */
export type KeyLevelId = string;

/**
 * @deprecated LEGACY M6 key level, embedded on `TickerEntry.keyLevels`. PRESERVED for
 * one-way migration only.
 *
 * The canonical key level is `KeyLevel` in `./keyLevels.ts` — it carries `symbol`,
 * `direction`, `armed`, `monitoring` and `strategyRef`. This embedded shape cannot
 * represent any of that, which is precisely why it was superseded: an armed level needs a
 * stable id, a direction permission and its own armed flag, and this shape has room for
 * none of them.
 *
 * `extractLegacyLevels` (`./keyLevelPersistence.ts`) folds these entries into the canonical
 * store, tagged `source: 'manual'`, WITHOUT modifying the universe payload. Do not add
 * behaviour here, and do not read arming from here — this type has no `armed` field at all.
 */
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
   * TRACKED: Dizer maintains this ticker's background market data (quotes, bars,
   * T&S, depth) regardless of which symbol is visually selected.
   *
   * This is a DATA decision and the ONLY ticker-level state. It says nothing about
   * automation permission: arming belongs to a KEY LEVEL, never to a ticker.
   */
  monitored: boolean;
  /**
   * @deprecated LEGACY TICKER-LEVEL `ARMED` (M6). PRESERVED, NOT MIGRATED, NOT REMOVED.
   *
   * WHY IT STILL EXISTS: `dizer.ticker-universe.v1` is persisted user data. Deleting or
   * rewriting the field could destroy configuration a user's existing setup depends on, so
   * the data is kept byte-compatible for now and is read/written exactly as before. No
   * destructive migration is performed in this change.
   *
   * WHY IT IS DEPRECATED: under the canonical terminology a ticker is TRACKED / NOT
   * TRACKED and a KEY LEVEL is ARMED / DISARMED. A ticker-level `ARMED` therefore has no
   * independent meaning, and keeping it presented as one invited the exact confusion this
   * deprecation removes. Its remaining invariant (`armed => monitored`) is retained only so
   * the legacy payload still loads unchanged.
   *
   * CONTRACT FROM HERE ON:
   *   - NO NEW BEHAVIOUR MAY DEPEND ON IT. A test asserts nothing in the app derives a
   *     state, a subscription or a decision from this field.
   *   - IT MUST NOT BE PRESENTED as equivalent to key-level arming. The RADAR derives its
   *     arming summary from `KeyLevel.armed` (`summarizeKeyLevels`), never from here.
   *   - REMOVAL IS A SEPARATE, EXPLICIT, LATER MIGRATION, to be run only with the user's
   *     agreement about what happens to the data this currently holds.
   *
   * @see KeyLevel.armed in `./keyLevels.ts` — the canonical automation permission.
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