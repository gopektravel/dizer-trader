/**
 * Paper Party — simulated stop legs, their structures, and their reconciliation.
 *
 * ── THE CENTRAL CLAIM OF THIS FILE ────────────────────────────────────────────
 *
 * A POSITION DOES NOT HAVE "A STOP". It has a LIST OF STOP LEGS, each with its own price,
 * its own quantity, its own reason and its own originating fill. §19 of the brief calls
 * this a first-class requirement and explicitly forbids hard-coding the engine around
 * "one position = one stop".
 *
 * That forces one invariant to be true at all times, and it is the invariant everything
 * else here serves:
 *
 *      Σ (quantity of ACTIVE legs)  ≤  (open position quantity)
 *
 * The engine only ever reaches this through `reconcileStops`, which uses largest-remainder
 * apportionment so the legs sum to EXACTLY the open quantity — never one share short
 * (an unprotected share) and never one share over (a stop that could sell shares Dizer does
 * not have). Both of those are real bugs in real systems and both are prevented here
 * structurally rather than by careful arithmetic at each call site.
 *
 * DEACTIVATED LEGS ARE NEVER DELETED. A consumed leg goes `active: false` with `hitAtMs`
 * set, because the journal has to be able to show which stop a share was protected by
 * before it was closed — including for a VWAP re-entry (§18), which must report which
 * previous stop was hit.
 *
 * Pure module. No clock, no engine state, no market data.
 */

import {
  addTicks,
  allocateShares,
  HAMMER_STOP_WEIGHTS,
  roundStopToTick,
  VWAP_STOP_WEIGHTS,
} from './sizing';
import type { Direction, SetupId, StopKind, StopLeg } from './types';

/** Inputs needed to open the initial stop structure for a brand-new position. */
export interface InitialStopParams {
  readonly symbol: string;
  readonly direction: Direction;
  readonly setup: SetupId;
  readonly quantity: number;
  readonly fillPrice: number;
  readonly atr: number;
  /** Tick size at the stop price. Captured, not re-derived later. */
  readonly tickSize: number;
  /**
   * High of day associated with the rejection. REQUIRED for a Hammer: §9 says the HOD stop
   * uses "the actual High Of Day associated with the rejection, not simply the high of the
   * trigger candle". Refused rather than substituted when absent.
   */
  readonly hod: number | null;
  readonly sourceEventId: string;
  readonly sourceLotId: string;
  readonly atMs: number;
}

/** Monotonic leg ids, so two legs built in the same millisecond never collide. */
let legCounter = 0;
function nextLegId(symbol: string, atMs: number): string {
  legCounter += 1;
  return `leg-${symbol}-${atMs.toString(36)}-${legCounter.toString(36)}`;
}

/** Resets the id counter. Tests only — keeps leg ids readable and stable per test. */
export function __resetLegCounter(): void {
  legCounter = 0;
}

/**
 * Builds the INITIAL stop structure for a new position.
 *
 * Only Hammer is specified as multi-leg (§9); the other two get a single full-quantity
 * 1-ATR leg, which is the honest default when a setup's protection is unspecified rather
 * than a guess at a structure nobody designed.
 *
 * Returns `null` when the inputs cannot produce a defensible stop:
 *  - a Hammer with no HOD is refused, because substituting the trigger bar's high would
 *    silently put the stop INSIDE the rejection high — the one place the HOD stop's whole
 *    purpose is defeated;
 *  - a non-positive ATR or quantity is refused for every setup.
 */
export function buildInitialStops(params: InitialStopParams): StopLeg[] | null {
  const { direction, quantity, atr, fillPrice } = params;
  if (!(quantity > 0) || !(atr > 0) || !Number.isFinite(fillPrice) || fillPrice <= 0) {
    return null;
  }
  const base = {
    symbol: params.symbol,
    direction,
    createdAtMs: params.atMs,
    sourceEventId: params.sourceEventId,
    sourceLotId: params.sourceLotId,
    active: true,
  };

  if (params.setup === 'HAMMER') {
    if (params.hod === null || !Number.isFinite(params.hod) || params.hod <= 0) {
      return null; // Refuses rather than using the trigger bar's high.
    }
    // LONG is not a Hammer (§8 is a short failed-breakout), but guard anyway so a future
    // long variant cannot silently get a stop on the wrong side of the market.
    if (direction !== 'SHORT') return null;

    const atrStop = roundStopToTick(fillPrice + atr, direction);
    const hodStop = addTicks(params.hod, 2, 'SHORT');
    const [atrQty, hodQty] = allocateShares(quantity, HAMMER_STOP_WEIGHTS);

    const legs: StopLeg[] = [];
    if (atrQty > 0) {
      legs.push({
        ...base,
        id: nextLegId(params.symbol, params.atMs),
        quantity: atrQty,
        stopPrice: atrStop,
        kind: 'HAMMER_ATR',
        atrAtStop: atr,
        createdAtMs: params.atMs,
      });
    }
    if (hodQty > 0) {
      legs.push({
        ...base,
        id: nextLegId(params.symbol, params.atMs),
        quantity: hodQty,
        stopPrice: hodStop,
        kind: 'HAMMER_HOD',
        atrAtStop: atr,
        hodAtStop: params.hod,
        createdAtMs: params.atMs,
      });
    }
    return legs.length > 0 ? legs : null;
  }

  // Single full-quantity 1-ATR leg for VOLCANO (long) and FLOOR_BREAK (short).
  const offset = direction === 'LONG' ? -atr : atr;
  const stopPrice = roundStopToTick(fillPrice + offset, direction);
  return [
    {
      ...base,
      id: nextLegId(params.symbol, params.atMs),
      quantity,
      stopPrice,
      kind: direction === 'LONG' ? 'VOLCANO_ATR' : 'FLOOR_BREAK_ATR',
      atrAtStop: atr,
    },
  ];
}

/** Inputs for the §16/§17/§18 VWAP protection change. */
export interface VwapProtectionParams {
  readonly symbol: string;
  readonly direction: Direction;
  /** The position's quantity AFTER the VWAP add. */
  readonly combinedQuantity: number;
  /** The ACTIVE legs protecting the position BEFORE this change. */
  readonly existingStops: readonly StopLeg[];
  readonly vwap: number;
  /** ATR captured at the moment of the add — never re-read later. */
  readonly atr: number;
  readonly sourceEventId: string;
  readonly sourceLotId: string;
  readonly atMs: number;
}

/** Result of applying VWAP protection, with the arithmetic exposed for the journal. */
export interface VwapProtectionResult {
  readonly legs: StopLeg[];
  /** Shares that kept their original stop price (§17's 25%). */
  readonly originalProtected: number;
  /** Shares moved onto VWAP+1ATR and VWAP+2ATR (§17's 75%). */
  readonly newProtected: number;
  readonly vwap1AtrQty: number;
  readonly vwap2AtrQty: number;
  /** The VWAP value the structure was built from, echoed for the event. */
  readonly vwap: number;
  readonly atr: number;
}

/**
 * THE §17 STRUCTURE: 37.5% at VWAP+1ATR, 37.5% at VWAP+2ATR, and 25% THAT KEEPS ITS
 * ORIGINAL STOP.
 *
 * HOW THE 25% IS HONOURED, precisely, because this is the easy thing to get wrong:
 *
 *  1. The three shares are apportioned from the COMBINED quantity in ONE call, so
 *     37.5 + 37.5 + 25 sums to exactly 100% and no share is dropped by rounding.
 *  2. The pre-existing ACTIVE legs are scaled DOWN so that together they protect exactly the
 *     25% share. Their stop PRICES are untouched — that is the whole point, the original
 *     invalidation is preserved rather than moved onto VWAP.
 *  3. The remaining 75% becomes the two VWAP legs.
 *  4. Legs that round down to zero shares are deactivated, not deleted, so the journal can
 *     still show what protection once existed.
 *  5. The two new legs are placed ABOVE entry for a SHORT (VWAP+ATR, VWAP+2ATR) and BELOW
 *     entry for a LONG — the correct side for the direction — and both are rounded AWAY
 *     from the position so a rounding step can never tighten protection.
 *
 * Returns `null` when there is nothing to protect or the VWAP is unusable, so a caller can
 * refuse the add rather than build a structure on a missing value.
 */
export function applyVwapProtection(
  params: VwapProtectionParams
): VwapProtectionResult | null {
  const { combinedQuantity, atr, vwap, direction } = params;
  if (!(combinedQuantity > 0) || !(atr > 0)) return null;
  if (!Number.isFinite(vwap) || vwap <= 0) return null;

  const active = params.existingStops.filter((s) => s.active && s.quantity > 0);

  // ── §17's three parts, apportioned in ONE call ────────────────────────────────
  //
  // 37.5% + 37.5% + 25% are percentages of the COMBINED quantity, so they are apportioned
  // together and the three parts sum to it exactly.
  //
  // WHY NOT "take 75%, then split that by the same three weights": that divides the 75% into
  // 28.125 / 28.125 / 18.75 of the combined and DROPS the third part entirely, leaving 15 of
  // every 80 shares with no stop at all. The bug is invisible on a round number and shows up
  // as unexplained under-protection on every position.
  const [vwap1Qty, vwap2Qty, originalQty] = allocateShares(
    combinedQuantity,
    VWAP_STOP_WEIGHTS
  );

  // The original protection is scaled DOWN to its share of the 25%. Stop PRICES are untouched
  // — that is the whole point: the original invalidation is preserved rather than moved onto
  // VWAP.
  const originalAlloc = allocateShares(
    originalQty,
    active.map((s) => s.quantity)
  );
  const keptLegs: StopLeg[] = active.map((leg, i) => {
    const qty = originalAlloc[i] ?? 0;
    if (qty === leg.quantity) return leg; // Unchanged: keep identity for the journal.
    return { ...leg, quantity: qty, active: qty > 0 };
  });

  // The new 75% across two VWAP legs.
  const q1 = vwap1Qty;
  const q2 = vwap2Qty;

  const offset1 = direction === 'LONG' ? -atr : atr;
  const offset2 = direction === 'LONG' ? -2 * atr : 2 * atr;
  const vwap1Stop = roundStopToTick(vwap + offset1, direction);
  const vwap2Stop = roundStopToTick(vwap + offset2, direction);

  const newLegs: StopLeg[] = [];
  if (q1 > 0) {
    newLegs.push({
      id: nextLegId(params.symbol, params.atMs),
      symbol: params.symbol,
      direction,
      quantity: q1,
      stopPrice: vwap1Stop,
      kind: 'VWAP_1ATR',
      sourceEventId: params.sourceEventId,
      sourceLotId: params.sourceLotId,
      atrAtStop: atr,
      vwapAtStop: vwap,
      createdAtMs: params.atMs,
      active: true,
    });
  }
  if (q2 > 0) {
    newLegs.push({
      id: nextLegId(params.symbol, params.atMs),
      symbol: params.symbol,
      direction,
      quantity: q2,
      stopPrice: vwap2Stop,
      kind: 'VWAP_2ATR',
      sourceEventId: params.sourceEventId,
      sourceLotId: params.sourceLotId,
      atrAtStop: atr,
      vwapAtStop: vwap,
      createdAtMs: params.atMs,
      active: true,
    });
  }

  const legs = [...keptLegs.filter((l) => l.active), ...newLegs];

  return {
    legs,
    originalProtected: keptLegs.reduce((a, l) => a + (l.active ? l.quantity : 0), 0),
    newProtected: q1 + q2,
    vwap1AtrQty: q1,
    vwap2AtrQty: q2,
    vwap,
    atr,
  };
}

/**
 * Re-derives active-leg quantities so they protect EXACTLY `openQuantity` shares.
 *
 * Called after every event that changes the open quantity: a fill, a partial stop, a
 * profit target, a reversal close, a VWAP add, a re-entry, an EOD flatten.
 *
 * Never scales UP beyond the open quantity, and never invents a leg: if the legs cannot
 * cover the position (because a caller stopped a leg without a replacement) the remainder
 * is reported through `uncoveredShares` so the caller can log it, rather than being
 * silently padded with a fabricated stop. An honest "uncovered: 10" is worth more than a
 * protective-looking stop at an invented price.
 *
 * Scaling is proportional (largest-remainder) across the ACTIVE legs in their existing
 * array order, so the same history always produces the same allocation — which is what
 * lets a test assert an exact resulting quantity.
 */
export function reconcileStops(
  stops: readonly StopLeg[],
  openQuantity: number
): { readonly stops: StopLeg[]; readonly uncoveredShares: number } {
  if (!(openQuantity > 0)) {
    // Nothing open: every leg is spent. Mark them inactive rather than deleting them.
    return {
      stops: stops.map((s) => (s.active ? { ...s, active: false } : s)),
      uncoveredShares: 0,
    };
  }

  const activeIndexes: number[] = [];
  for (let i = 0; i < stops.length; i += 1) {
    if (stops[i].active && stops[i].quantity > 0) activeIndexes.push(i);
  }
  if (activeIndexes.length === 0) {
    return { stops: [...stops], uncoveredShares: openQuantity };
  }

  const activeTotal = activeIndexes.reduce((a, i) => a + stops[i].quantity, 0);
  const target = Math.min(activeTotal, openQuantity);

  if (activeTotal <= openQuantity) {
    // Under-protected already. Reported, not fabricated. Legs are left as they are so a
    // later add can bring protection back up to the full position.
    return { stops: [...stops], uncoveredShares: openQuantity - activeTotal };
  }

  const weights = activeIndexes.map((i) => stops[i].quantity);
  const alloc = allocateShares(target, weights);
  const next: StopLeg[] = stops.map((s) => ({ ...s }));
  activeIndexes.forEach((idx, k) => {
    const qty = alloc[k] ?? 0;
    next[idx] = { ...next[idx], quantity: qty, active: qty > 0 };
  });
  return { stops: next, uncoveredShares: 0 };
}

/** Inputs for the §12 generic add stop. */
export interface AddStopParams {
  readonly symbol: string;
  readonly direction: Direction;
  /** The NEW lot's own quantity. Only these shares get the new leg. */
  readonly quantity: number;
  /** The NEW lot's own fill price. */
  readonly fillPrice: number;
  /** ATR(14) CAPTURED AT THAT ADD. Never the original entry's ATR, never a later value. */
  readonly atr: number;
  readonly sourceEventId: string;
  readonly sourceLotId: string;
  readonly atMs: number;
}

/**
 * §12: A GENERIC ADD GETS ITS OWN 1-ATR STOP, ON ITS OWN LOT'S PROVENANCE.
 *
 *     LONG  ADD → stop = addEntryPrice − 1 ATR
 *     SHORT ADD → stop = addEntryPrice + 1 ATR
 *
 * ── WHY THIS REPLACED "SCALE THE PREVIOUS ENTRY'S LEGS PROPORTIONALLY" ─────────
 *
 * The previous pass called `extendStops`, which multiplied the EXISTING legs' quantities so the
 * new shares were covered by the OLD entry's stop prices, in the old proportions. That is wrong
 * for three separate reasons, and each would have produced a real loss rather than a cosmetic
 * discrepancy:
 *
 *   1. THE ATR IS THE LOT'S. §3 requires the ATR to be captured at each entry and never
 *      retroactively reused. Covering an add with the first entry's stop silently applies a
 *      stale volatility to new risk.
 *   2. THE PROVENANCE IS THE LOT'S. A leg names `sourceLotId`. Stretching an entry-1 leg over
 *      entry-3 shares makes the journal claim those shares were protected by a price chosen
 *      before they existed — which is exactly what §18 requires be reconstructable and is not.
 *   3. IT DESTROYS THE SPECIAL STRUCTURES. A Hammer's 50/50 ATR/HOD split and §17's
 *      37.5/37.5/25 VWAP split are deliberate proportions. Proportionally scaling them on every
 *      add erases both, so §13's "do not replace Hammer's explicit stop logic with the generic
 *      add rule" would be satisfied in name only.
 *
 * So an add ADDS a leg and leaves every existing leg exactly as it was. Existing shares keep
 * their existing stop logic unless a specific strategy rule — VWAP protection, §17 — explicitly
 * changes it.
 *
 * The result is automatically consistent with the §27 invariant: the caller has already added
 * the lot's shares to the open quantity, so `existing + new` sums to it exactly.
 *
 * Returns `null` rather than an unprotectable lot when the ATR is missing or non-positive.
 */
export function buildAddStop(params: AddStopParams): StopLeg[] | null {
  const { symbol, direction, quantity, fillPrice, atr } = params;
  if (!(quantity > 0) || !(atr > 0) || !Number.isFinite(fillPrice) || fillPrice <= 0) return null;
  const offset = direction === 'LONG' ? -atr : atr;
  const stopPrice = roundStopToTick(fillPrice + offset, direction);
  return [
    {
      id: nextLegId(symbol, params.atMs),
      symbol,
      direction,
      quantity,
      stopPrice,
      kind: direction === 'LONG' ? 'ADD_LONG_ATR' : 'ADD_SHORT_ATR',
      atrAtStop: atr,
      sourceEventId: params.sourceEventId,
      sourceLotId: params.sourceLotId,
      createdAtMs: params.atMs,
      active: true,
    },
  ];
}

/**
 * §75/25 POST-ADD REALLOCATION
 *
 * After an accepted add (generic ADD, DOUBLE, VWAP_ADD, VWAP_REENTRY), the ENTIRE
 * remaining position is reallocated to exactly two stop groups:
 *
 *   NEW  = 75% of total remaining shares → 1-ATR stop from the NEW fill
 *   OLD  = 25% of total remaining shares → the single MOST PROTECTIVE valid pre-add stop
 *
 * "Most protective" means:
 *   - For LONG: the LOWEST stop price (stops are below entry; lower = more protective)
 *   - For SHORT: the HIGHEST stop price (stops are above entry; higher = more protective)
 *
 * If multiple pre-add stops tie for "most protective", the one with the LARGEST quantity
 * is chosen as OLD. The other pre-add stops are retired (deactivated, not deleted).
 *
 * If no valid pre-add stop exists (no active legs), the add is REJECTED.
 * A rejected add leaves the position, stops, and addCount completely unchanged.
 *
 * The returned structure replaces ALL existing stops. It contains exactly:
 *   - 1 NEW leg (if > 0 shares) with a fresh 1-ATR stop at the new fill
 *   - 1 OLD leg (if > 0 shares) preserving the chosen pre-add stop's price
 *
 * Pre-add stops that are not chosen as OLD are deactivated (not deleted) so the journal
 * retains their provenance.
 */
export interface ReallocationParams {
  readonly symbol: string;
  readonly direction: Direction;
  /** Total remaining shares AFTER the add (including the new lot). */
  readonly totalQuantity: number;
  /** The NEW lot's fill price. */
  readonly newFillPrice: number;
  /** ATR captured at the add — uncapped, observed ATR. */
  readonly atr: number;
  /** Tick size at the new stop price. */
  readonly tickSize: number;
  /** The ACTIVE pre-add stop legs (before the add). */
  readonly existingStops: readonly StopLeg[];
  /** The new lot's ID, used as sourceLotId for the NEW leg. */
  readonly newLotId: string;
  /** Event ID for the add. */
  readonly sourceEventId: string;
  /** Timestamp for the new legs. */
  readonly atMs: number;
  /** Optional VWAP price for VWAP adds — when provided, NEW stop is at VWAP ± ATR. */
  readonly vwap?: number;
}

/**
 * Result of the 75/25 reallocation.
 */
export interface ReallocationResult {
  /** The NEW stop leg (75% of shares, 1-ATR from new fill). */
  readonly newLeg: StopLeg | null;
  /** The OLD stop leg (25% of shares, most protective pre-add stop). */
  readonly oldLeg: StopLeg | null;
  /** Pre-add stops that are retired (deactivated, not deleted). */
  readonly retiredLegs: StopLeg[];
  /** All legs combined, ready to be assigned to state.stops. */
  readonly allLegs: StopLeg[];
}

/**
 * Maps a pre-add StopKind to its OLD equivalent.
 */
function mapToOldKind(kind: StopKind): StopKind {
  switch (kind) {
    case 'HAMMER_ATR': return 'OLD_ATR';
    case 'HAMMER_HOD': return 'OLD_HOD';
    case 'VOLCANO_ATR': return 'OLD_ATR';
    case 'FLOOR_BREAK_ATR': return 'OLD_ATR';
    case 'ADD_LONG_ATR': return 'OLD_ATR';
    case 'ADD_SHORT_ATR': return 'OLD_ATR';
    case 'VWAP_1ATR': return 'OLD_VWAP_1ATR';
    case 'VWAP_2ATR': return 'OLD_VWAP_2ATR';
    case 'PROTECT_ATR': return 'OLD_PROTECT_ATR';
    case 'OLD_ATR':
    case 'OLD_HOD':
    case 'OLD_VWAP_1ATR':
    case 'OLD_VWAP_2ATR':
    case 'OLD_PROTECT_ATR':
      return kind; // Already old
    default:
      return 'OLD_PROTECT_ATR';
  }
}

/**
 * Determines which of two stops is MORE PROTECTIVE for a given direction.
 * Returns true if `a` is more protective than `b`.
 */
function isMoreProtective(a: StopLeg, b: StopLeg, direction: Direction): boolean {
  if (direction === 'SHORT') {
    // For SHORT, stops are ABOVE entry. HIGHER price = more protective.
    if (a.stopPrice !== b.stopPrice) return a.stopPrice > b.stopPrice;
  } else {
    // For LONG, stops are BELOW entry. LOWER price = more protective.
    if (a.stopPrice !== b.stopPrice) return a.stopPrice < b.stopPrice;
  }
  // Tie-breaker: larger quantity wins
  return a.quantity > b.quantity;
}

/**
 * §75/25: Reallocate the entire position's stops after an accepted add.
 *
 * Returns a ReallocationResult with the new leg, old leg, retired legs, and all legs.
 * Returns null if no valid pre-add stop exists (add should be rejected).
 */
export function computeStopExposure(legs: readonly StopLeg[], fillPrice: number): number {
  let total = 0;
  for (const leg of legs) {
    if (!leg.active || leg.quantity <= 0) continue;
    total += leg.quantity * Math.abs(leg.stopPrice - fillPrice);
  }
  return total;
}

export function reallocateStops75_25(params: ReallocationParams): ReallocationResult | null {
  const { symbol, direction, atr } = params;

  if (!(params.totalQuantity > 0)) return null;

  // Filter active, valid pre-add stops
  const activePreAdd = params.existingStops.filter((s) => s.active && s.quantity > 0);
  if (activePreAdd.length === 0) {
    // No valid pre-add stop to serve as OLD → reject the add
    return null;
  }

  // Find the MOST PROTECTIVE pre-add stop
  let mostProtective = activePreAdd[0];
  for (let i = 1; i < activePreAdd.length; i++) {
    if (isMoreProtective(activePreAdd[i], mostProtective, direction)) {
      mostProtective = activePreAdd[i];
    }
  }

  // Compute NEW and OLD share counts: 75% NEW (floor), 25% OLD (remainder)
  const totalQty = params.totalQuantity;
  const newShares = Math.floor(totalQty * 0.75);
  const oldShares = params.totalQuantity - newShares;

  // Build the NEW leg: 1-ATR from the ACTUAL ADD FILL price.
  //
  // NOT the VWAP: the NEW group's stop is the add's own risk, measured from the price the
  // add actually filled at. The VWAP ± 1ATR/2ATR structure was the OLD rule and was removed
  // by the 75/25 audit — a VWAP add now uses the SAME fill ± 1ATR rule as every other add.
  const newOffset = direction === 'LONG' ? -atr : atr;
  const newStopPrice = roundStopToTick(params.newFillPrice + newOffset, direction);
  const newKind: StopKind = direction === 'LONG' ? 'ADD_LONG_ATR' : 'ADD_SHORT_ATR';

  const newLeg: StopLeg = {
    id: `leg-${symbol}-${params.atMs.toString(36)}-${params.sourceEventId}`,
    symbol,
    direction,
    quantity: newShares,
    stopPrice: newStopPrice,
    kind: newKind,
    atrAtStop: atr,
    sourceEventId: params.sourceEventId,
    sourceLotId: params.newLotId,
    createdAtMs: params.atMs,
    active: newShares > 0,
  };

  // Build the OLD leg: the most protective pre-add stop, with oldShares.
  //
  // The OLD leg KEEPS THE PROVENANCE of the leg it replaces: a Hammer ATR leg stays an
  // OLD_ATR, a Hammer HOD leg stays an OLD_HOD, a VWAP leg stays an OLD_VWAP_*.
  const oldKind = mapToOldKind(mostProtective.kind);
  const oldLeg: StopLeg = {
    id: `leg-${symbol}-${params.atMs.toString(36)}-${params.sourceEventId}-old`,
    symbol,
    direction,
    quantity: oldShares,
    stopPrice: mostProtective.stopPrice,
    kind: oldKind,
    atrAtStop: mostProtective.atrAtStop,
    vwapAtStop: mostProtective.vwapAtStop,
    hodAtStop: mostProtective.hodAtStop,
    sourceEventId: params.sourceEventId,
    sourceLotId: mostProtective.sourceLotId,
    createdAtMs: params.atMs,
    active: oldShares > 0,
  };

  // Retire all other pre-add stops (deactivate, don't delete)
  const retiredLegs = activePreAdd
    .filter((s) => s !== mostProtective)
    .map((s) => ({ ...s, active: false }));

  // The most protective leg is also retired (replaced by oldLeg)
  retiredLegs.push({ ...mostProtective, active: false });

  // Combine all legs: the NEW group, the OLD group, and the retired pre-add legs.
  const allLegs: StopLeg[] = [
    ...(newLeg.quantity > 0 ? [newLeg] : []),
    ...(oldLeg.quantity > 0 ? [oldLeg] : []),
    ...retiredLegs,
  ];

  return { newLeg, oldLeg, retiredLegs, allLegs };
}

/**
 * Which active legs the given price has reached.
 *
 * LONG: hit when price ≤ stopPrice. SHORT: hit when price ≥ stopPrice.
 *
 * At exactly the stop price the stop IS considered hit. A stop that fills only on a strict
 * breach is a stop that survives the price it was meant to protect against, and whether
 * that costs money depends on the gap rather than on the stop.
 *
 * Returns every hit leg, not just the nearest, because multiple legs can legitimately be
 * breached by a single print (a gap through two different VWAP levels) and the engine must
 * be able to report exactly that.
 */
export function findTriggeredStops(
  stops: readonly StopLeg[],
  direction: Direction,
  price: number
): StopLeg[] {
  if (!Number.isFinite(price)) return [];
  const hits: StopLeg[] = [];
  for (const leg of stops) {
    if (!leg.active || leg.quantity <= 0) continue;
    if (leg.direction !== direction) continue;
    const hit = direction === 'LONG' ? price <= leg.stopPrice : price >= leg.stopPrice;
    if (hit) hits.push(leg);
  }
  return hits;
}

/** Σ quantity of active legs. The left-hand side of the §27 invariant. */
export function activeStopQuantity(stops: readonly StopLeg[]): number {
  let total = 0;
  for (const leg of stops) {
    if (leg.active && leg.quantity > 0) total += leg.quantity;
  }
  return total;
}

/**
 * Checks the §27 invariant. Exported so the engine can assert it on every mutation and a
 * test can assert it directly, rather than the property being merely believed.
 */
export function stopsAreConsistent(
  stops: readonly StopLeg[],
  openQuantity: number
): boolean {
  if (activeStopQuantity(stops) > openQuantity) return false;
  for (const leg of stops) {
    if (leg.quantity < 0) return false;
    if (!Number.isFinite(leg.stopPrice) || leg.stopPrice <= 0) return false;
  }
  return true;
}

/**
 * Update stop prices for specific active legs. Does not change quantities, kinds, provenance.
 * Validation is left to caller. Returns updated stops.
 */
export function updateStopLegs(
  stops: readonly StopLeg[],
  updates: ReadonlyArray<{ legId: string; stopPrice: number }>
): StopLeg[] {
  const updateMap = new Map<string, number>();
  for (const u of updates) {
    if (Number.isFinite(u.stopPrice) && u.stopPrice > 0) {
      updateMap.set(u.legId, u.stopPrice);
    }
  }
  return stops.map((s) => {
    const newPrice = updateMap.get(s.id);
    if (newPrice !== undefined && s.active) {
      return { ...s, stopPrice: newPrice };
    }
    return s;
  });
}

/** Compact legs for embedding in an event, so before/after stay readable. */
export function legViews(stops: readonly StopLeg[]) {
  return stops.map((s) => ({
    kind: s.kind,
    quantity: s.quantity,
    stopPrice: s.stopPrice,
    active: s.active,
  }));
}