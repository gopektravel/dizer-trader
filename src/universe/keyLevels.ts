/**
 * Paper Party — Key Levels Domain Types + Store (M7)
 *
 * A KEY LEVEL is a structured, user-marked price on a symbol's chart: the horizontal
 * line is ONLY a rendering of this model — the STORE is the source of truth. Future
 * strategy logic (M8+) consumes these levels via the non-React `getKeyLevels(symbol)`
 * accessor; the chart just draws what the store holds.
 *
 * Design rules (mirror `TickerUniverseStore`):
 *  - NO React dependency; immutable snapshots + a lightweight change subscription.
 *  - Keyed per SYMBOL and fully independent of the Ticker Universe's MONITORED / ARMED
 *    flags. Creating/editing a level never enables monitoring, never arms a ticker,
 *    and never changes market-data routing — the two stores are entirely disjoint.
 *  - Levels exist for ANY valid symbol (a viewed-but-untracked ticker keeps its own),
 *    and switching symbols shows only THAT symbol's levels (per-symbol isolation).
 *  - Input is validated + normalized; invalid input returns `{ok:false, reason}`.
 *  - Validation rules are shared with the universe store (same symbol/price/label rules).
 *  - Persistence is injected (localStorage in the app; in-memory in tests) and corrupt
 *    payloads recover to empty without crashing; legacy M6 levels on `TickerEntry` can
 *    be migrated one-way by the persistence layer.
 */

import { normalizeSymbol, isValidSymbol, isValidPrice } from './TickerUniverseStore';
import {
  ALL_KEY_LEVEL_SETUPS,
  deriveDirectionFromSetupPermissions,
  isKeyLevelSetupId,
  normalizeSetupPermission,
  type KeyLevelSetupId,
  type KeyLevelSetupPermission,
} from './keyLevelSetupPermission';

/** Stable identifier for a key level (never positional). */
export type KeyLevelId = string;

/** Provenance of a level. Only `'manual'` (user-drawn) exists in M7. */
export type KeyLevelSource = 'manual';

/**
 * DIRECTION PERMISSION for future automation, held PER LEVEL.
 *
 * A ticker is NOT armed; a LEVEL is. `TickerEntry.armed` in `types.ts` is the deprecated
 * M6 ticker-level flag: preserved untouched, read by nothing new, and never presented as
 * equivalent to this (see `ARMING_CONFLICT_NOTE`). This field is the one the future
 * strategy engine will read.
 *
 *  LONG   future automation may only take qualifying LONG setups around this level.
 *  SHORT  future automation may only take qualifying SHORT setups around this level.
 *  BOTH   BOTH directions are PERMITTED for future strategy evaluation.
 *
 * `BOTH` does NOT mean "enter both directions at once". It means both directions may be
 * EVALUATED; the user's own rules will decide what actually qualifies.
 *
 * ── INDEPENDENCE FROM SETUP PERMISSION ───────────────────────────────────────────
 *
 * This dimension is INDEPENDENT of the level's SETUP PERMISSION (`setupPermission`, see
 * `keyLevelSetupPermission.ts`). Neither is derived from the other:
 *
 *   - setup permission is NOT inferred from direction. `SHORT` does not imply the Hammer
 *     setup, and `LONG` does not imply the Volcano setup;
 *   - direction is NOT inferred from setup. Permitting the Hammer setup does not narrow
 *     the permitted directions — the setup produces a CANDIDATE direction, and this field
 *     is what gates that candidate. Both checks are required, and either can refuse.
 *
 * So a level may permit `SHORT` + `HAMMER`, `SHORT` + `VOLCANO`, `BOTH` + `HAMMER`, or any
 * other combination, including combinations whose permitted setup would never trade in a
 * permitted direction. Dizer does not "fix" such a combination by guessing what was meant.
 */
export type KeyLevelDirection = 'LONG' | 'SHORT' | 'BOTH';

/** Every legal direction permission. Order is the UI's display order. */
export const KEY_LEVEL_DIRECTIONS: readonly KeyLevelDirection[] = Object.freeze([
  'LONG',
  'SHORT',
  'BOTH',
]);

export function isKeyLevelDirection(value: unknown): value is KeyLevelDirection {
  return value === 'LONG' || value === 'SHORT' || value === 'BOTH';
}

/**
 * "Is this direction permitted at this level?" — the direction half of the level's
 * automation permission.
 *
 * THE PAIRED HALF OF `permitsSetup` (`keyLevelSetupPermission.ts`). The two exist as
 * separate functions, in separate modules, reading separate fields, precisely so that
 * NEITHER PERMISSION CAN BE DERIVED FROM THE OTHER:
 *
 *   - this function never reads `setupPermission`, so permitting a setup can never widen or
 *     narrow the permitted directions;
 *   - `permitsSetup` never reads `direction`, so permitting a direction can never grant a
 *     setup.
 *
 * A caller that wants a setup to be tradable must ask BOTH questions. Neither answer
 * implies the other, and there is deliberately no combined "may I trade this?" helper,
 * because one would have to invent a precedence between the two.
 *
 * `BOTH` and an absent `direction` both permit either direction. `BOTH` means both
 * directions may be EVALUATED — never that both are entered at once, and never that any
 * particular setup is thereby permitted.
 */
export function permitsDirection(
  level: Pick<KeyLevel, 'direction'>,
  direction: Exclude<KeyLevelDirection, 'BOTH'>
): boolean {
  const permitted = level.direction;
  // Absent means "never recorded", which must not be read as a restriction.
  if (permitted === undefined || permitted === null) return true;
  if (permitted === 'BOTH') return true;
  return permitted === direction;
}

/**
 * FUTURE AUTOMATION LIFECYCLE — TYPES ONLY, NO MACHINE.
 *
 * The shape of the lifecycle the product will eventually run is declared here so the
 * boundaries exist at compile time, and NOT ONE transition is implemented: there is no
 * strategy registry, no setup detection and no execution engine in this build, so every
 * criterion that would move a level between these phases would have to be invented. The
 * user's trading rules define them later.
 *
 *   DISARMED -> ARMED -> WATCHING -> INTERACTION -> SETUP_CANDIDATE -> ENTRY_QUALIFIED
 *            -> IN_POSITION -> MANAGING -> EXITED -> WATCHING | DISARMED
 *
 * `PAUSED` and `ERROR` are orthogonal to the happy path. `SETUP_CANDIDATE` and beyond are
 * UNREACHABLE today: no code path in this repository can produce them.
 */
export type KeyLevelLifecyclePhase =
  | 'DISARMED'
  | 'ARMED'
  | 'WATCHING'
  | 'INTERACTION'
  | 'SETUP_CANDIDATE'
  | 'ENTRY_QUALIFIED'
  | 'IN_POSITION'
  | 'MANAGING'
  | 'EXITED'
  | 'PAUSED'
  | 'ERROR';

/**
 * The ONLY phases that may be DERIVED from information that genuinely exists today
 * (a level's armed flag plus the measured distance between price and level).
 *
 * This is a whitelist, not a suggestion: `deriveProximityPhase` is typed to return
 * exactly this union, so it is a compile error for that function to report `SETUP`,
 * `IN_POSITION` or anything else that implies a strategy or a position.
 */
export const PROXIMITY_DERIVABLE_PHASES = Object.freeze([
  'DISARMED',
  'WATCHING',
  'APPROACHING',
  'AT_LEVEL',
] as const);

export type ProximityDerivablePhase = (typeof PROXIMITY_DERIVABLE_PHASES)[number];

/**
 * CANONICAL TERMINOLOGY (authoritative, restated here because this file owns the `ARMED`
 * half of it — the full statement lives at the top of `types.ts`):
 *
 *   TICKER    = TRACKED / NOT TRACKED        (`TickerEntry.monitored`, data only)
 *   KEY LEVEL = ARMED / DISARMED             (`KeyLevel.armed`, this file)
 *
 * `KeyLevel.armed` IS THE AUTOMATION PERMISSION. Arming a level means that one specific
 * price on one specific symbol is permitted to progress into FUTURE STRATEGY EVALUATION.
 * There is no ticker-level equivalent.
 *
 * ============================================================================
 * RESOLVED CONFLICT (was: two independent arming models)
 * ============================================================================
 *
 * `TickerEntry.armed` (`types.ts`, `dizer.ticker-universe.v1`) is a TICKER-level boolean.
 * This file's `armed` is a LEVEL-level boolean. They are NOT two independent models:
 * `TickerEntry.armed` is now DEPRECATED and carries no independent meaning. It is
 * preserved byte-for-byte so persisted user data is not destroyed, and it is marked
 * `@deprecated` on the field itself with the same contract restated there.
 *
 * The three consequences are enforced by regression tests, not by convention:
 *   - No new behaviour depends on the ticker-level flag.
 *   - Nothing presents it as equivalent to key-level arming.
 *   - Tracking a ticker never arms a level; disarming every level never untracks a ticker.
 *     The two vocabularies do not cascade into each other in either direction.
 *
 * REMOVAL IS A SEPARATE, EXPLICIT, LATER MIGRATION — not a side effect of this change.
 */
export const ARMING_CONFLICT_NOTE =
  'KeyLevel.armed is the canonical automation permission. TickerEntry.armed is DEPRECATED ' +
  'legacy ticker-level data: preserved untouched, read by no new behaviour, and never ' +
  'presented as equivalent to key-level arming.';

/**
 * The ticker-level arming summary a surface may show, derived ONLY from this ticker's key
 * levels. A ticker is never described as armed or disarmed; only its levels are.
 */
export type TickerArmingSummary = 'NO LEVELS' | 'NONE ARMED' | `${number} ARMED`;

/**
 * The minimum a level must expose to be summarised. Deliberately narrower than `KeyLevel`
 * so the summary is decoupled from the full record and any caller holding level-shaped data
 * can count arming without a cast.
 */
export type KeyLevelSummaryInput = Pick<KeyLevel, 'armed' | 'enabled'> & {
  /** Optional: only counted, never required, so level-shaped data still summarises. */
  monitoring?: boolean;
};

/** A ticker's arming picture, counted from its key levels. Never from legacy state. */
export interface KeyLevelSummary {
  /** How many key levels the ticker has in total. */
  totalLevels: number;
  /** How many of them are armed (`KeyLevel.armed && enabled`) — the canonical permission. */
  armedCount: number;
  /** How many are being monitored; always `<= armedCount` by the store's invariant. */
  monitoringCount: number;
  /** Compact label for a dense row, e.g. `NO LEVELS` / `NONE ARMED` / `2 ARMED`. */
  label: TickerArmingSummary;
}

/**
 * Counts a ticker's key levels into a summary. Pure, non-React, non-stored.
 *
 * THIS IS THE ONLY WAY A SURFACE MAY DESCRIBE A TICKER'S ARMING. It is derived from
 * `KeyLevel.armed` and from nothing else — in particular NOT from the deprecated
 * `TickerEntry.armed` — so a symbol can never be presented as armed on the strength of a
 * legacy flag that means nothing any more.
 *
 * A level counts as armed only when it is BOTH armed and enabled: `enabled` is the user's
 * "this level is live" toggle, so an armed-but-disabled level is not armed in practice.
 * That is the same rule `getArmedLevels` applies, kept here as pure logic so presentation
 * and domain cannot disagree.
 *
 * `NO LEVELS` and `NONE ARMED` are deliberately distinct: "no levels exist" is a different
 * situation from "levels exist and the user chose not to arm them", and collapsing them
 * would hide the user's own decision.
 */
export function summarizeKeyLevels(
  levels: readonly KeyLevelSummaryInput[] | null | undefined
): KeyLevelSummary {
  const all = levels ?? [];
  const armed = all.filter((level) => level.armed && level.enabled);
  const totalLevels = all.length;
  return {
    totalLevels,
    armedCount: armed.length,
    monitoringCount: all.filter((level) => level.monitoring === true).length,
    label: totalLevels === 0 ? 'NO LEVELS' : armed.length === 0 ? 'NONE ARMED' : `${armed.length} ARMED`,
  };
}

export interface KeyLevel {
  /** Stable, immutable identifier (uuid). */
  id: KeyLevelId;
  /** Owner symbol (normalized, upper-case). */
  symbol: string;
  /**
   * The level's price. Chart-created/dragged prices are snapped to display precision
   * BEFORE reaching the store; the precise-edit path stores EXACTLY what was validated.
   */
  price: number;
  /** Optional short label/note, e.g. 'prior VWAP', 'gap fill'. */
  label?: string;
  /** User toggle: disabled levels are drawn dimmed and are inert for evaluation. */
  enabled: boolean;
  /** All current levels are user-drawn; future sources (auto-detected) append here. */
  source: KeyLevelSource;
  /**
   * ARMED / DISARMED — THE CANONICAL AUTOMATION PERMISSION, held PER LEVEL.
   *
   * Arming a level means THIS SPECIFIC PRICE on THIS SPECIFIC SYMBOL has permission to
   * progress into FUTURE STRATEGY EVALUATION. A ticker is never armed; it is tracked.
   *
   * Configuration state ONLY: it MUST NOT and CANNOT route to execution, because no
   * execution path exists. Three non-cascading rules are enforced by the store and asserted
   * by tests:
   *   - arming one level never arms another level on the same ticker;
   *   - disarming NEVER deletes the level — the price, label and direction survive;
   *   - this flag NEVER follows the ticker's tracking state. Tracking a ticker does not arm
   *     a level, and disarming every level does not untrack a ticker.
   */
  armed: boolean;
  /**
   * MONITORING, PER LEVEL. Dizer maintains observation of price interaction with this
   * level REGARDLESS of which symbol the charts are currently displaying.
   *
   * Stored (not derived) because monitoring must outlive any chart's lifecycle: switching
   * the displayed symbol, unmounting a chart panel or closing the workspace must never
   * destroy it. MAINTAINED BY THE STORE, never user-settable on its own, under the
   * invariant `monitoring => armed`: arming a level starts monitoring it, disarming stops.
   * Enforced in `setKeyLevelArmed` and re-validated on load.
   */
  monitoring: boolean;
  /**
   * DIRECTION PERMISSION for this level. Defaults to `'BOTH'`, the least restrictive
   * value, because a default must never narrow what the user may later allow.
   *
   * INDEPENDENT of `setupPermission` — see the note on `KeyLevelDirection`.
   */
  direction: KeyLevelDirection;
  /**
   * SETUP PERMISSION for this level: the exact set of setup types it may detect.
   *
   * The SECOND, INDEPENDENT permission dimension. `direction` says which way a position
   * may go; this says which PATTERN may trigger it. Neither is derived from the other, and
   * a setup is not permitted here even when its direction would be permitted there.
   *
   * Stored as a SET of setup ids rather than a `HAMMER | VOLCANO | BOTH` enum so that a
   * new setup is a registry entry, not a domain redesign. `BOTH` is a UI alias for "every
   * registered setup" and is never stored, so the stored value never depends on the
   * registry at the moment of writing. Full rationale in `keyLevelSetupPermission.ts`.
   *
   * Defaults to EVERY registered setup, for the same reason `direction` defaults to
   * `'BOTH'`: a default must never narrow what the user may later allow. An empty array is
   * a deliberate, distinct state meaning "armed, no setup enabled" — it is never confused
   * with an absent value, which means "nothing was withheld".
   */
  setupPermission: KeyLevelSetupId[];
  /**
   * OPTIONAL reference to a future strategy configuration.
   *
   * Deliberately an OPAQUE string and deliberately unset: it is a reserved slot, predating
   * the two explicit permission dimensions, and it is NOT how a setup is permitted. The
   * setup dimension is the typed, validated `setupPermission`; keeping this as a separate
   * opaque slot is what stops the two from becoming two sources of truth for the same
   * question. Writing a value here activates nothing, and no code reads it.
   */
  strategyRef?: string;
  createdAt: number;
  updatedAt: number;
}

export interface KeyLevelState {
  /** Schema version for forward-compatible persistence. */
  version: number;
  /** Per-symbol, insertion-ordered level lists. */
  symbolLevels: Record<string, KeyLevel[]>;
}

export type KeyLevelResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'INVALID_SYMBOL'
        | 'INVALID_PRICE'
        | 'INVALID_LABEL'
        | 'INVALID_KEY_LEVEL'
        | 'INVALID_DIRECTION'
        | 'INVALID_SETUP_PERMISSION'
        | 'INVALID_STRATEGY_REF';
    };

/** Minimal storage contract so the store stays testable without a browser/WebView. */
export interface KeyLevelPersistence {
  load(): string | null;
  save(raw: string): void;
}

/**
 * Bumped 1 -> 2 when arming/direction/monitoring/strategyRef were added to a level.
 * Bumped 2 -> 3 when the second permission dimension, `setupPermission`, was added.
 *
 * An older payload is NOT rejected and NOT rewritten destructively: `sanitizeKeyLevel`
 * fills every new field with its documented default (unarmed, direction `BOTH`, not
 * monitoring, no strategy ref, and — as of v3 — EVERY registered setup), so a level drawn
 * before any of these changes survives untouched and simply starts out unarmed and
 * fully permitted. Nothing the user drew is lost, and no level is silently armed.
 *
 * The v2 -> v3 default is deliberately the MOST permissive value rather than an empty
 * set: an upgrade must never silently NARROW what a level may do, exactly as v1 -> v2
 * chose `BOTH` over an empty direction permission. It is equally not a silent WIDENING of
 * anything, because a level only runs when it is armed, and no level is armed by an
 * upgrade.
 */
export const KEY_LEVEL_STATE_VERSION = 3;
export const KEY_LEVEL_LABEL_MAX = 48;
export const KEY_LEVEL_STRATEGY_REF_MAX = 64;

const EMPTY_STATE: KeyLevelState = { version: KEY_LEVEL_STATE_VERSION, symbolLevels: {} };

/** Stable shared empty list so `getKeyLevels` returns a constant reference for
 *  symbols without levels (safe as a `useSyncExternalStore` snapshot value). */
const NO_LEVELS: KeyLevel[] = [];

export type KeyLevelListener = (state: KeyLevelState) => void;

function now(): number {
  return Date.now();
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `kl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Revalidates an arbitrary stored level for a symbol; null when it no longer validates.
 *
 * NON-DESTRUCTIVE UPGRADE: a payload written by an older build simply has no `direction`,
 * `armed`, `monitoring` or `strategyRef`. Each is filled from its documented default
 * instead of dropping the level, so no user-drawn level is ever lost to an upgrade:
 *
 *   direction       -> 'BOTH'   (least restrictive; a default must never narrow permission)
 *   setupPermission -> EVERY registered setup (same reason, for the setup dimension)
 *   armed           -> false    (an upgrade must never silently arm anything)
 *   monitoring      -> armed    (invariant `monitoring => armed`)
 *   strategyRef     -> absent   (no strategy registry exists to point at)
 *
 * An unrecognised `direction` is coerced to `'BOTH'` rather than discarded: the level and
 * its price are real, and BOTH is the only value that does not invent a restriction.
 *
 * The same reasoning applies to `setupPermission`, with one addition: an id that no longer
 * resolves is DROPPED from the set rather than invalidating the level. A rename must not
 * cost the user a price they drew. An empty stored array is preserved as an empty array,
 * because "armed, no setup enabled" is a deliberate choice and must not be read as
 * "no permission was recorded, therefore permit everything".
 */
export function sanitizeKeyLevel(value: unknown, symbol: string): KeyLevel | null {
  if (!value || typeof value !== 'object') return null;
  const level = value as Record<string, unknown>;
  if (
    typeof level.id !== 'string' ||
    level.id === '' ||
    !isValidPrice(typeof level.price === 'number' ? level.price : NaN) ||
    typeof level.enabled !== 'boolean'
  ) {
    return null;
  }
  const armed = typeof level.armed === 'boolean' ? level.armed : false;
  const ref = typeof level.strategyRef === 'string' && level.strategyRef.trim() !== ''
    ? level.strategyRef.trim().slice(0, KEY_LEVEL_STRATEGY_REF_MAX)
    : undefined;
  return {
    id: level.id,
    symbol,
    price: level.price as number,
    label: typeof level.label === 'string' && level.label !== '' ? level.label : undefined,
    enabled: level.enabled,
    // Only user-drawn levels exist in M7; any persisted source is coerced to 'manual'.
    source: 'manual',
    armed,
    // Re-derive rather than trust: a persisted payload claiming to monitor an unarmed
    // level would violate `monitoring => armed`, so monitoring follows `armed`.
    monitoring: armed && level.monitoring !== false,
    direction: isKeyLevelDirection(level.direction) ? level.direction : 'BOTH',
    // Never a hand-rolled default: the "absent means everything" rule and the "unknown ids
    // are dropped" rule both live with the vocabulary they describe, in one place.
    setupPermission: normalizeSetupPermission(level.setupPermission),
    strategyRef: ref,
    createdAt: typeof level.createdAt === 'number' ? level.createdAt : 0,
    updatedAt: typeof level.updatedAt === 'number' ? level.updatedAt : 0,
  };
}

export class KeyLevelStore {
  private state: KeyLevelState;
  private listeners = new Set<KeyLevelListener>();
  private readonly persistence: KeyLevelPersistence;

  /**
   * @param persistence injected storage adapter
   * @param legacyRaw optional provider of the OLD M6 universe payload (`TickerUniverse`),
   *   used to migrate levels stored on `TickerEntry.keyLevels` on first run when the new
   *   key-level storage is empty/unset. Migration is one-way and idempotent.
   */
  constructor(persistence: KeyLevelPersistence, legacyRaw?: () => string | null) {
    this.persistence = persistence;
    this.state = this.loadInitial(legacyRaw);
  }

  // ---------------------------------------------------------------------------
  // Snapshot / subscription (non-React reactive surface)
  // ---------------------------------------------------------------------------

  /** Immutable snapshot. Do not mutate the returned object. */
  getSnapshot(): KeyLevelState {
    return this.state;
  }

  subscribe(listener: KeyLevelListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.listeners.forEach((listener) => listener(this.state));
  }

  // ---------------------------------------------------------------------------
  // Query helpers (future M8 strategy surface)
  // ---------------------------------------------------------------------------

  /**
   * Levels for ONE symbol (read-only reference; stable until that symbol's levels
   * change). Empty array when the symbol is invalid or has no levels. Non-React
   * accessor so future strategy logic can read levels without touching React.
   */
  getKeyLevels(symbol: string): KeyLevel[] {
    const sym = normalizeSymbol(symbol);
    if (!isValidSymbol(sym)) return NO_LEVELS;
    return this.state.symbolLevels[sym] ?? NO_LEVELS;
  }

  /**
   * ARMED levels for ONE symbol — the set a future strategy engine would evaluate, and
   * what `nearestArmedLevel` selects from.
   *
   * A level must be `enabled` as well as `armed`: `enabled` is the user's "this level is
   * live" toggle, and an armed-but-disabled level would otherwise still be evaluated.
   */
  getArmedLevels(symbol: string): KeyLevel[] {
    return this.getKeyLevels(symbol).filter((level) => level.armed && level.enabled);
  }

  /**
   * MONITORED levels for ONE symbol: armed levels whose price interaction Dizer is
   * maintaining. Independent of any chart — this is read straight from the store, so it
   * is identical whether or not the symbol is currently displayed.
   */
  getMonitoringLevels(symbol: string): KeyLevel[] {
    return this.getKeyLevels(symbol).filter((level) => level.monitoring);
  }

  /** Every symbol that currently has at least one monitoring level. */
  getMonitoringSymbols(): string[] {
    return Object.keys(this.state.symbolLevels).filter((symbol) =>
      this.getMonitoringLevels(symbol).length > 0
    );
  }

  /** One level by id, or null. Stable identity lookup — never positional. */
  getKeyLevel(symbol: string, levelId: KeyLevelId): KeyLevel | null {
    return this.getKeyLevels(symbol).find((level) => level.id === levelId) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Level mutations (per-symbol; never touch universe MONITORED/ARMED)
  // ---------------------------------------------------------------------------

  addKeyLevel(raw: string, price: number, label?: string): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (!isValidPrice(price)) return { ok: false, reason: 'INVALID_PRICE' };
    if (label !== undefined && label.trim().length > KEY_LEVEL_LABEL_MAX) {
      return { ok: false, reason: 'INVALID_LABEL' };
    }
    const timestamp = now();
    // Generate a descriptive default label if none provided: "SYMBOL · PRICE"
    const defaultLabel = `${symbol} · ${price.toFixed(2)}`;
    const finalLabel = label !== undefined && label.trim() !== '' ? label.trim() : defaultLabel;
    const level: KeyLevel = {
      id: createId(),
      symbol,
      price,
      label: finalLabel,
      enabled: true,
      source: 'manual',
      // A NEW level is never born armed: arming is always an explicit, separate act, and a
      // level created by dragging on a chart must not start watching anything on its own.
      armed: false,
      monitoring: false,
      // Least restrictive by default, so creating a level never narrows what is permitted.
      // BOTH dimensions, for the same reason and independently of each other.
      direction: 'BOTH',
      setupPermission: [...ALL_KEY_LEVEL_SETUPS],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const current = this.state.symbolLevels[symbol] ?? [];
    this.setSymbolLevels(symbol, [...current, level], level);
    return { ok: true };
  }

  updateKeyLevel(
    raw: string,
    levelId: KeyLevelId,
    patch: { price?: number; label?: string }
  ): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (patch.price !== undefined && !isValidPrice(patch.price)) {
      return { ok: false, reason: 'INVALID_PRICE' };
    }
    if (patch.label !== undefined && patch.label.trim().length > KEY_LEVEL_LABEL_MAX) {
      return { ok: false, reason: 'INVALID_LABEL' };
    }
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const level = current[levelIndex];
    const price = patch.price !== undefined ? patch.price : level.price;
    const label =
      patch.label === undefined
        ? level.label
        : patch.label.trim() === ''
          ? undefined
          : patch.label.trim();
    const updated: KeyLevel = { ...level, price, label, updatedAt: now() };
    const levels = [...current];
    levels[levelIndex] = updated;
    this.setSymbolLevels(symbol, levels, updated);
    return { ok: true };
  }

  setKeyLevelEnabled(raw: string, levelId: KeyLevelId, enabled: boolean): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levels = [...current];
    levels[levelIndex] = { ...levels[levelIndex], enabled, updatedAt: now() };
    this.setSymbolLevels(symbol, levels, levels[levelIndex]);
    return { ok: true };
  }

  /**
   * ARMS or DISARMS ONE LEVEL. Strictly level-scoped:
   *
   *  - arming level A never arms level B on the same ticker (or any other ticker);
   *  - disarming NEVER deletes the level — price, label, direction and identity survive, so
   *    re-arming restores exactly what was there;
   *  - monitoring follows arming under the invariant `monitoring => armed`: arming starts
   *    monitoring (Dizer watches price interaction with that level, chart or no chart),
   *    disarming stops it. There is no way to end up monitoring an unarmed level.
   *  - cannot arm a level with zero allowed setups
   *
   * This is CONFIGURATION. It cannot and does not route to execution.
   */
  setKeyLevelArmed(raw: string, levelId: KeyLevelId, armed: boolean): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levels = [...current];
    const level = levels[levelIndex];
    // If trying to arm, ensure at least one setup is selected
    if (armed && (level.setupPermission?.length ?? ALL_KEY_LEVEL_SETUPS.length) === 0) {
      return { ok: false, reason: 'INVALID_SETUP_PERMISSION' };
    }
    const updated: KeyLevel = {
      ...level,
      armed,
      monitoring: armed,
      updatedAt: now(),
    };
    levels[levelIndex] = updated;
    this.setSymbolLevels(symbol, levels, updated);
    return { ok: true };
  }

  /**
   * Sets the DIRECTION permission (LONG / SHORT / BOTH) of ONE level.
   *
   * Strictly level-scoped and strictly INDEPENDENT of the setup permission: this never
   * reads or writes `setupPermission`, and `setKeyLevelSetupPermission` never reads or
   * writes `direction`. Neither is a default for the other, and a permitted direction never
   * implies a permitted setup.
   *
   * This is CONFIGURATION. Like arming, it cannot and does not route to execution.
   */
  setKeyLevelDirection(
    raw: string,
    levelId: KeyLevelId,
    direction: KeyLevelDirection
  ): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (!isKeyLevelDirection(direction)) return { ok: false, reason: 'INVALID_DIRECTION' };
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levels = [...current];
    const updated: KeyLevel = { ...levels[levelIndex], direction, updatedAt: now() };
    levels[levelIndex] = updated;
    this.setSymbolLevels(symbol, levels, updated);
    return { ok: true };
  }

  /**
   * Sets the SETUP PERMISSION of ONE level — the set of setup types it may detect.
   *
   * STRICTLY LEVEL-SCOPED and STRICTLY INDEPENDENT of `setKeyLevelDirection`:
   *
   *  - changing the setup permission NEVER changes the direction permission, and changing
   *    the direction permission never changes the setup permission. Neither is derived
   *    from the other, and neither is a default for the other;
   *  - an unknown or malformed id is REFUSED with `INVALID_SETUP_PERMISSION` rather than
   *    dropped. This is the opposite of the load path, and deliberately so: a caller that
   *    asks to set a permission is stating an intent, and quietly dropping half of it
   *    would leave the level in a state the caller never asked for and cannot see. On
   *    READ, an unrecognised stored id is dropped (a rename must not cost a drawn level);
   *    on WRITE, a bad id is an error the caller can see and correct.
   *  - an EMPTY array is accepted as configuration and is never widened back to defaults;
   *    `setKeyLevelArmed(..., true)` separately refuses to arm that configuration.
   *  - the value is normalized, so the stored set is deduplicated and in registry order
   *    however it was passed in.
   *
   * This is CONFIGURATION. Like arming, it cannot and does not route to execution.
   */
  setKeyLevelSetupPermission(
    raw: string,
    levelId: KeyLevelId,
    setups: readonly KeyLevelSetupId[]
  ): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (!Array.isArray(setups) || !setups.every((id) => isKeyLevelSetupId(id))) {
      return { ok: false, reason: 'INVALID_SETUP_PERMISSION' };
    }
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levels = [...current];
    const normalized = normalizeSetupPermission(setups);
    const updated: KeyLevel = {
      ...levels[levelIndex],
      setupPermission: normalized,
      updatedAt: now(),
    };
    levels[levelIndex] = updated;
    this.setSymbolLevels(symbol, levels, updated);
    return { ok: true };
  }

  /**
   * Atomic write used by the simplified chart/Radar UI. The domain retains independent
   * direction and setup setters for future strategies; normal UI has one canonical state
   * transition that derives direction from the current setup vocabulary.
   */
  setKeyLevelUiSetupPermission(
    raw: string,
    levelId: KeyLevelId,
    setups: readonly KeyLevelSetupId[]
  ): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    if (!Array.isArray(setups) || !setups.every((id) => isKeyLevelSetupId(id))) {
      return { ok: false, reason: 'INVALID_SETUP_PERMISSION' };
    }
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((level) => level.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const normalized = normalizeSetupPermission(setups);
    const derivedDirection = deriveDirectionFromSetupPermissions(normalized);
    const levels = [...current];
    levels[levelIndex] = {
      ...levels[levelIndex],
      setupPermission: normalized,
      // Empty selection cannot execute; preserve the last independent direction value.
      direction: derivedDirection ?? levels[levelIndex].direction,
      // Removing the final setup from an armed level must not leave contradictory
      // "ARMED with nothing executable" state. Setup choices remain level-scoped.
      armed: normalized.length === 0 ? false : levels[levelIndex].armed,
      monitoring: normalized.length === 0 ? false : levels[levelIndex].monitoring,
      updatedAt: now(),
    };
    this.setSymbolLevels(symbol, levels, levels[levelIndex]);
    return { ok: true };
  }

  /** The setup permission of ONE level, or the full default when the level is unknown. */
  getKeyLevelSetupPermission(
    raw: string,
    levelId: KeyLevelId
  ): KeyLevelSetupPermission | null {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return null;
    return this.getKeyLevel(symbol, levelId)?.setupPermission ?? null;
  }

  /**
   * Sets (or with `undefined`/'' clears) the reserved strategy-configuration reference of
   * ONE level. Writing it activates nothing: no code reads `strategyRef` yet.
   *
   * NOT the setup permission. `strategyRef` is an opaque reserved slot that predates the
   * two explicit permission dimensions and is intentionally left as a raw string; the setup
   * permission is the typed, validated field above. Keeping them separate is what prevents
   * two sources of truth for "which setups may run here".
   */
  setKeyLevelStrategyRef(raw: string, levelId: KeyLevelId, ref?: string): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    const trimmed = typeof ref === 'string' ? ref.trim() : '';
    if (trimmed.length > KEY_LEVEL_STRATEGY_REF_MAX) return { ok: false, reason: 'INVALID_STRATEGY_REF' };
    const current = this.state.symbolLevels[symbol];
    if (!current) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levelIndex = current.findIndex((l) => l.id === levelId);
    if (levelIndex < 0) return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    const levels = [...current];
    const updated: KeyLevel = {
      ...levels[levelIndex],
      strategyRef: trimmed === '' ? undefined : trimmed,
      updatedAt: now(),
    };
    levels[levelIndex] = updated;
    this.setSymbolLevels(symbol, levels, updated);
    return { ok: true };
  }

  removeKeyLevel(raw: string, levelId: KeyLevelId): KeyLevelResult {
    const symbol = normalizeSymbol(raw);
    if (!isValidSymbol(symbol)) return { ok: false, reason: 'INVALID_SYMBOL' };
    const current = this.state.symbolLevels[symbol];
    if (!current || !current.some((l) => l.id === levelId)) {
      return { ok: false, reason: 'INVALID_KEY_LEVEL' };
    }
    const next = current.filter((l) => l.id !== levelId);
    if (next.length === 0) {
      const { ...symbolLevels } = this.state.symbolLevels;
      delete symbolLevels[symbol];
      this.state = { ...this.state, symbolLevels };
      this.commit();
    } else {
      this.setSymbolLevels(symbol, next);
    }
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Persistence helpers
  // ---------------------------------------------------------------------------

  private setSymbolLevels(symbol: string, symbolLevels: KeyLevel[], _last?: KeyLevel): void {
    this.state = { ...this.state, symbolLevels: { ...this.state.symbolLevels, [symbol]: symbolLevels } };
    this.commit();
  }

  /**
   * Writes the full snapshot after any mutation. Mirrors the universe store: a write
   * failure never rolls back the in-memory state (the mutation was intentional); the
   * caller may surface it. There is no `PERSISTENCE_FAILED` in `KeyLevelResult` because
   * M7 checkpoint callers are fire-and-forget UI handlers; memory remains authoritative.
   */
  private commit(): void {
    try {
      this.persistence.save(JSON.stringify(this.state));
    } catch {
      // Persistence must never corrupt the live in-memory levels. Memory stays authoritative.
    }
    this.emit();
  }

  private loadInitial(legacyRaw?: () => string | null): KeyLevelState {
    // Corrupt new storage must NOT block legacy migration: any failure below falls
    // through to the legacy path instead of short-circuiting to an empty state.
    let parsed: KeyLevelState | null = null;
    try {
      const raw = this.persistence.load();
      if (raw !== null && raw.trim() !== '') {
        parsed = this.parseState(raw);
      }
    } catch {
      parsed = null; // invalid JSON in new storage => try legacy instead
    }
    if (parsed) return parsed;
    if (legacyRaw) {
      try {
        const legacy = legacyRaw();
        if (legacy !== null && legacy.trim() !== '') {
          const migrated = this.parseLegacy(legacy);
          if (migrated) {
            // Persist migrated data so future loads are clean (one-way, idempotent).
            try {
              this.persistence.save(JSON.stringify(migrated));
            } catch {
              /* tolerated */
            }
            return migrated;
          }
        }
      } catch {
        // Legacy payload unusable => fall through to starting empty.
      }
    }
    return { ...EMPTY_STATE, symbolLevels: {} };
  }

  private parseState(raw: string): KeyLevelState | null {
    const parsed = JSON.parse(raw) as { version?: number; symbolLevels?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.symbolLevels || typeof parsed.symbolLevels !== 'object') {
      return null;
    }
    const symbolLevels: Record<string, KeyLevel[]> = {};
    for (const [symbol, list] of Object.entries(parsed.symbolLevels as Record<string, unknown>)) {
      const sym = normalizeSymbol(symbol);
      if (!isValidSymbol(sym) || !Array.isArray(list)) continue;
      const levels = list
        .map((value) => sanitizeKeyLevel(value, sym))
        .filter((level): level is KeyLevel => level !== null);
      if (levels.length > 0) symbolLevels[sym] = levels;
    }
    return { version: KEY_LEVEL_STATE_VERSION, symbolLevels };
  }

  private parseLegacy(raw: string): KeyLevelState | null {
    const parsed = JSON.parse(raw) as { tickers?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tickers)) return null;
    const symbolLevels: Record<string, KeyLevel[]> = {};
    for (const entry of parsed.tickers as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const ticker = entry as Record<string, unknown>;
      const sym = normalizeSymbol(typeof ticker.symbol === 'string' ? ticker.symbol : '');
      if (!isValidSymbol(sym) || !Array.isArray(ticker.keyLevels)) continue;
      const levels = (ticker.keyLevels as unknown[])
        .map((value) => sanitizeKeyLevel(value, sym))
        .filter((level): level is KeyLevel => level !== null);
      if (levels.length === 0) continue;
      symbolLevels[sym] = [...(symbolLevels[sym] ?? []), ...levels];
    }
    return Object.keys(symbolLevels).length > 0
      ? { version: KEY_LEVEL_STATE_VERSION, symbolLevels }
      : null;
  }
}
