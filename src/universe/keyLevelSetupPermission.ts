/**
 * Paper Party — KEY LEVEL SETUP PERMISSION (pure, non-React, non-trading)
 *
 * A KEY LEVEL DOES NOT ONLY HAVE A DIRECTION PERMISSION. Each armed key level carries TWO
 * INDEPENDENT permission dimensions:
 *
 *   1. DIRECTION PERMISSION   `KeyLevel.direction`     LONG | SHORT | BOTH
 *   2. SETUP PERMISSION       `KeyLevel.setupPermission`  a SET of setup ids
 *
 * ════════════════════════════════════════════════════════════════════════════════
 * THE INDEPENDENCE RULE — READ THIS BEFORE CHANGING ANYTHING IN THIS FILE
 * ════════════════════════════════════════════════════════════════════════════════
 *
 *   The two dimensions are INDEPENDENT. Neither is derived from the other, ever:
 *
 *     - SETUP PERMISSION IS NOT INFERRED FROM DIRECTION.
 *       A SHORT-only level is NOT automatically a Hammer-only level. `SHORT` says which
 *       way the position may go; it says nothing about which pattern may trigger it.
 *     - DIRECTION IS NOT INFERRED FROM SETUP.
 *       A Hammer-only level is NOT automatically a SHORT-only level. Permitting the
 *       Hammer SETUP does not narrow the permitted directions; the Hammer's own
 *       semantics produce a candidate direction, and the DIRECTION permission is what
 *       gates that candidate. Those are two separate steps and both are required.
 *
 *   This is why setup permission is stored as a field of its own rather than being folded
 *   into `direction` or into the reserved `strategyRef` string: a single field would make
 *   the two permissions inseparable, and inseparable permissions cannot be independent.
 *
 * ════════════════════════════════════════════════════════════════════════════════
 * WHY A SET, NOT A THREE-VALUED ENUM
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * The product framing is `HAMMER | VOLCANO | BOTH`. Storing that verbatim as a union would
 * make every future setup a DOMAIN CHANGE, which is precisely what must not happen: adding
 * a setup would force a new `KeyLevelSetupPermission` variant, a new branch in every
 * consumer, and a migration of every persisted level.
 *
 * So the STORED shape is a set of setup ids and `BOTH` is a PRESENTATION ALIAS, not a
 * stored value:
 *
 *   - `['HAMMER']`                      -> the UI shows "HAMMER only"
 *   - `['HAMMER', 'VOLCANO']`           -> the UI shows "BOTH"
 *   - `[]`                              -> permitted by NO setup (armed, waiting)
 *
 * Adding a setup is then a one-line change: add the id to `KEY_LEVEL_SETUP_IDS`. No stored
 * value has to change, no consumer has to be edited, and no migration runs.
 *
 * THE UPGRADE CONSEQUENCE IS DELIBERATE AND IMPORTANT: because a permission is a set of
 * concrete ids, a level that permitted `['HAMMER', 'VOLCANO']` does NOT silently gain a
 * setup that is registered later. A new setup must be granted explicitly. That is the safe
 * direction for a permission — an upgrade must never widen what a user's level may do —
 * and it matches the rule the direction permission already follows, where an unknown stored
 * value is coerced to the least restrictive `BOTH` but a NEW permission is never assumed.
 *
 * ════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS MODULE IS NOT
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * It knows nothing about how a setup is DETECTED, whether a setup qualifies, what a
 * confirmation is, or what an entry is. It answers exactly one question:
 *
 *     "is this setup permitted at this key level?"
 *
 * It holds no state, subscribes to nothing, and never mutates a level, so a level carries
 * the same permission whether or not its symbol is on screen.
 */

import type { KeyLevel } from './keyLevels';

/**
 * A setup type a key level may be permitted to detect.
 *
 * THE REGISTRY IS THE CONTRACT, NOT THIS UNION. `KEY_LEVEL_SETUP_IDS` is what consumers
 * iterate and what `permitsSetup` validates against; this union exists so the ids are
 * checked at compile time. A new setup is added in BOTH places and nowhere else.
 *
 * `HAMMER`, `VOLCANO` and `FLOOR_BREAK` are the setups the detection layer already knows
 * by name. Naming them here grants NO detection behaviour: it only makes them selectable
 * as permissions, so a level cannot silently be permitted to run a setup that the
 * permission system is unable to express. Any setup added to the detection layer MUST be
 * registered here, or levels will be unable to permit it.
 */
export type KeyLevelSetupId = 'HAMMER' | 'VOLCANO' | 'FLOOR_BREAK';

/**
 * Every setup id that may appear in a setup permission, in display order.
 *
 * This is the single registry. Consumers iterate it; `normalizeSetupPermission` validates
 * against it; `ALL_KEY_LEVEL_SETUPS` is derived from it. Adding a setup means adding one
 * entry here plus one member to `KeyLevelSetupId` — the domain model is not redesigned.
 */
export const KEY_LEVEL_SETUP_IDS: readonly KeyLevelSetupId[] = Object.freeze([
  'HAMMER',
  'VOLCANO',
  'FLOOR_BREAK',
]);

export function isKeyLevelSetupId(value: unknown): value is KeyLevelSetupId {
  return typeof value === 'string' && (KEY_LEVEL_SETUP_IDS as readonly string[]).includes(value);
}

/**
 * A level's SETUP PERMISSION: the exact set of setups it may detect.
 *
 * Read-only, because a permission that could be mutated in place could be mutated into
 * something the level was never granted.
 */
export type KeyLevelSetupPermission = readonly KeyLevelSetupId[];

/**
 * EVERY currently-registered setup. Used as the default for a level that has no stored
 * permission, for the same reason `direction` defaults to `BOTH`: a default must never
 * narrow what the user may later allow.
 *
 * A snapshot, not a live view, so a caller cannot push a new setup into every level by
 * mutating this array.
 */
export const ALL_KEY_LEVEL_SETUPS: KeyLevelSetupPermission = Object.freeze([
  ...KEY_LEVEL_SETUP_IDS,
]);

/** Permits nothing. A real, meaningful state: the level is armed and no setup is enabled. */
export const NO_KEY_LEVEL_SETUPS: KeyLevelSetupPermission = Object.freeze([]);

/**
 * Coerces any stored or user-supplied value into a valid, DETERMINISTIC permission.
 *
 * Rules, each of which exists for a specific failure this would otherwise cause:
 *
 *  - `undefined` / `null` / not-an-array -> EVERY registered setup. A payload written
 *    before this dimension existed carries no setup permission, and the honest reading of
 *    "no permission was recorded" is "nothing was withheld", not "nothing is allowed".
 *  - `[]` stays `[]`. An empty array is a deliberate user choice (armed, no setup enabled)
 *    and must NOT be confused with the absent case above. This distinction is the whole
 *    reason both branches exist.
 *  - unknown ids are DROPPED, not passed through and not treated as an error. A level the
 *    user drew is real and its price is real; losing it because a stored id no longer
 *    resolves would be destroying user data over a rename.
 *  - duplicates are removed and the result is sorted into `KEY_LEVEL_SETUP_IDS` order, so
 *    the same input always produces byte-identical state and a JSON diff of a level is
 *    readable.
 */
export function normalizeSetupPermission(value: unknown): KeyLevelSetupId[] {
  if (!Array.isArray(value)) return [...ALL_KEY_LEVEL_SETUPS];
  const wanted = new Set<string>();
  for (const entry of value) {
    if (isKeyLevelSetupId(entry)) wanted.add(entry);
  }
  return KEY_LEVEL_SETUP_IDS.filter((id) => wanted.has(id));
}

/**
 * The minimum a value must expose to be asked whether it permits a setup.
 *
 * Deliberately narrower than `KeyLevel`, so this predicate works on any level-shaped
 * record — including one persisted before this dimension existed — without a cast.
 */
export type SetupPermissionInput = Pick<KeyLevel, 'setupPermission'>;

/**
 * "Is this setup permitted at this level?" — the ONLY question this module answers.
 *
 * An ABSENT `setupPermission` is treated as permitting everything, for the same reason
 * `directionAllowed` treats an absent `direction` that way: a value that was never
 * recorded must not be read as a restriction. This is belt-and-braces for hand-built
 * level literals and pre-migration payloads; `sanitizeKeyLevel` always populates the
 * field, so a value that reached the store has been through normalization.
 *
 * Note what this does NOT do: it does not look at `direction`, and it does not look at
 * whether the setup would produce a long or a short. A level can permit the Hammer setup
 * and forbid the short direction at the same time; both permissions are checked, in that
 * case by two different callers, and both must pass.
 */
export function permitsSetup(level: SetupPermissionInput, setup: KeyLevelSetupId): boolean {
  const permission = level.setupPermission;
  if (permission === undefined || permission === null) return true;
  return permission.includes(setup);
}

/** The setups a level permits, in registry order. Permits nothing when the field is absent. */
export function permittedSetups(level: SetupPermissionInput): KeyLevelSetupId[] {
  const permission = level.setupPermission;
  if (permission === undefined || permission === null) return [];
  return KEY_LEVEL_SETUP_IDS.filter((id) => permission.includes(id));
}

/** Compact human label for a permission, e.g. `HAMMER` / `HAMMER + VOLCANO` / `NONE`. */
export function describeSetupPermission(permission: KeyLevelSetupPermission): string {
  if (permission.length === 0) return 'NONE';
  return permission.join(' + ');
}

/**
 * A UI selection for a setup permission.
 *
 * `BOTH` is an ALIAS for "every setup currently in `KEY_LEVEL_SETUP_IDS`". It is never
 * stored, because storing it would make the stored value depend on the registry at the
 * moment of writing rather than on the permission itself.
 */
export type SetupPermissionSelection = 'BOTH' | KeyLevelSetupId;

/**
 * Expands a UI selection into the set to STORE.
 *
 * `'BOTH'` expands to a SNAPSHOT of the current registry, taken at the moment of the call.
 * Selecting `BOTH` today therefore grants today's setups; a setup registered tomorrow is
 * not granted retroactively, and must be granted by the user like any other permission.
 */
export function selectionToSetupPermission(
  selection: SetupPermissionSelection
): KeyLevelSetupId[] {
  return selection === 'BOTH' ? [...ALL_KEY_LEVEL_SETUPS] : [selection];
}

/**
 * The UI selection that reproduces a stored permission, or `null` when a two-option
 * selector CANNOT represent it.
 *
 * `null` is a real answer, not a failure: it is returned for an empty permission (`NONE`
 * is a fourth state) and for a partial multi-selection, which is a state that only becomes
 * reachable once the registry holds more than two setups. A surface receiving `null` must
 * present a multi-select rather than silently rounding the permission up to `BOTH` or down
 * to a single setup — either would change what the user granted.
 */
export function setupPermissionSelection(
  permission: KeyLevelSetupPermission
): SetupPermissionSelection | null {
  if (permission.length === 1) return permission[0];
  if (permission.length === ALL_KEY_LEVEL_SETUPS.length) {
    return permission.every((id) => ALL_KEY_LEVEL_SETUPS.includes(id)) ? 'BOTH' : null;
  }
  return null;
}

/**
 * Derives the canonical direction permission from setup permissions.
 * 
 * Rules (deterministic, current strategy set):
 * - VOLCANO -> LONG
 * - HAMMER -> SHORT
 * - FLOOR_BREAK -> SHORT
 * - HAMMER + FLOOR_BREAK -> SHORT
 * - VOLCANO + HAMMER -> BOTH
 * - VOLCANO + FLOOR_BREAK -> BOTH
 * - VOLCANO + HAMMER + FLOOR_BREAK -> BOTH
 * - zero selected setups -> undefined (cannot arm)
 */
export function deriveDirectionFromSetupPermissions(
  permission: KeyLevelSetupPermission
): 'LONG' | 'SHORT' | 'BOTH' | undefined {
  const setups = new Set(permission);
  const hasVolcano = setups.has('VOLCANO');
  const hasHammer = setups.has('HAMMER');
  const hasFloorBreak = setups.has('FLOOR_BREAK');
  
  if (permission.length === 0) {
    return undefined;
  }
  
  // If VOLCANO is present with any other setup (HAMMER or FLOOR_BREAK), direction is BOTH
  if (hasVolcano && (hasHammer || hasFloorBreak)) {
    return 'BOTH';
  }
  
  // VOLCANO only
  if (hasVolcano && !hasHammer && !hasFloorBreak) {
    return 'LONG';
  }
  
  // No VOLCANO, but has HAMMER or FLOOR_BREAK (or both)
  if (!hasVolcano && (hasHammer || hasFloorBreak)) {
    return 'SHORT';
  }
  
  // All three
  if (hasVolcano && hasHammer && hasFloorBreak) {
    return 'BOTH';
  }
  
  // Fallback
  if (hasVolcano) return 'LONG';
  if (hasHammer || hasFloorBreak) return 'SHORT';
  return undefined;
}
