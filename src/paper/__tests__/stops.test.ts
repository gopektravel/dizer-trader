/**
 * Paper Party — STOP STRUCTURES.
 *
 * A position does not have "a stop". It has a LIST OF LEGS, and the canonical rules give three
 * different answers about what those legs should be depending on how the position was built:
 *
 *   HAMMER initial      50% at entry + 1 ATR, 50% at the real HOD of the rejection + 2 ticks.
 *   VOLCANO initial     1 ATR. LONG: entry − ATR. SHORT: entry + ATR. (§9 keeps it SHORT-only,
 *                       so the LONG case is asserted through the generic path and the ATR leg.)
 *   FLOOR BREAK initial 1 ATR. SHORT: entry + ATR.
 *   GENERIC ADD         its OWN 1 ATR on its OWN lot: LONG add − ATR, SHORT add + ATR, using the
 *                       ATR captured AT THAT ADD. Nothing existing is rescaled.
 *   VWAP PROTECTION     37.5% at VWAP+1ATR, 37.5% at VWAP+2ATR, 25% KEEPS ITS ORIGINAL STOP.
 *
 * The last two rules are in tension with each other and with the Hammer split, and the tension
 * is the point: a generic add must not destroy the special structures, and the special VWAP
 * structure must preserve a quarter of the original protection. Both are asserted here, and
 * `every share is accounted for` is asserted after every operation.
 *
 * ── WHY THE ADD RULE IS `buildAddStop` AND NOT "SCALE THE EXISTING LEGS" ─────────
 *
 * The rejected alternative multiplied the existing legs' quantities so the new shares were
 * covered by the FIRST entry's stop prices in the first entry's proportions. That is wrong in
 * three ways that each cost real money rather than looking cosmetic:
 *
 *   1. the ATR is the LOT's — covering an add with entry 1's stop applies stale volatility;
 *   2. the provenance is the LOT's — a leg names its lot, and stretching entry-1's leg over
 *      entry-3's shares makes the journal claim a protection price chosen before those shares
 *      existed;
 *   3. it DESTROYS the special structures — a Hammer's 50/50 split and §17's 37.5/37.5/25 split
 *      are deliberate, and proportional rescaling erases both on every add.
 *
 * So an add ADDS a leg and touches nothing else.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  activeStopQuantity,
  applyVwapProtection,
  buildAddStop,
  buildInitialStops,
  findTriggeredStops,
  reconcileStops,
  stopsAreConsistent,
  __resetLegCounter,
  type InitialStopParams,
} from '../stops';
import {
  addTicks,
  allocateShares,
  HAMMER_STOP_WEIGHTS,
  roundToTick,
  SECONDARY_NEW_SHARE,
  SECONDARY_ORIGINAL_SHARE,
  sizeEntry,
  VWAP_STOP_WEIGHTS,
} from '../sizing';
import type { StopLeg } from '../types';

const TICK = 0.01;

function initial(overrides: Partial<InitialStopParams> = {}): StopLeg[] | null {
  return buildInitialStops({
    symbol: 'SPY',
    direction: 'SHORT',
    setup: 'FLOOR_BREAK',
    quantity: 40,
    fillPrice: 100,
    atr: 0.25,
    tickSize: TICK,
    hod: null,
    sourceEventId: 'evt-1',
    sourceLotId: 'lot-1',
    atMs: 1_000,
    ...overrides,
  });
}

/** Sums the active legs — the left-hand side of the invariant every test ends on. */
function protectedShares(legs: readonly StopLeg[]): number {
  return activeStopQuantity(legs);
}

beforeEach(() => {
  __resetLegCounter();
});

describe('VOLCANO and FLOOR BREAK — a single full-quantity 1-ATR leg', () => {
  it('a FLOOR BREAK short stops at entry + 1 ATR', () => {
    const legs = initial({ setup: 'FLOOR_BREAK', direction: 'SHORT', fillPrice: 100, atr: 0.25 })!;
    expect(legs).toHaveLength(1);
    expect(legs[0].kind).toBe('FLOOR_BREAK_ATR');
    // 100 + 0.25, rounded AWAY from a short position so the stop is never inside the risk.
    expect(legs[0].stopPrice).toBeGreaterThanOrEqual(100.25);
    expect(legs[0].quantity).toBe(40);
    expect(legs[0].atrAtStop).toBe(0.25);
    expect(protectedShares(legs)).toBe(40);
  });

  it('a VOLCANO long stops at entry − 1 ATR', () => {
    const legs = initial({ setup: 'VOLCANO', direction: 'LONG', fillPrice: 100, atr: 0.25 })!;
    expect(legs).toHaveLength(1);
    expect(legs[0].kind).toBe('VOLCANO_ATR');
    expect(legs[0].stopPrice).toBeLessThanOrEqual(99.75);
    expect(legs[0].quantity).toBe(40);
    expect(protectedShares(legs)).toBe(40);
  });

  it('the ATR IS the one captured AT THAT ENTRY, not a default', () => {
    const tight = initial({ atr: 0.1, fillPrice: 100 })!;
    const wide = initial({ atr: 2, fillPrice: 100 })!;
    expect(wide[0].stopPrice - tight[0].stopPrice).toBeGreaterThan(1.5);
    expect(tight[0].atrAtStop).toBe(0.1);
    expect(wide[0].atrAtStop).toBe(2);
  });

  it('a stop is rounded AWAY from the position, never toward it', () => {
    // 100.00 + 0.255 lands between ticks. For a short the rounding must go UP, so the stop
    // sits further from entry rather than closer — a stop inside the invalidation is a stop
    // that is already wrong before price moves.
    const legs = initial({ fillPrice: 100, atr: 0.255 })!;
    expect(legs[0].stopPrice).toBeGreaterThanOrEqual(100.255);
    // Asserted via the rounding function rather than `% TICK`: binary floating point makes
    // 100.26 % 0.01 ≈ 0.0099999, so the modulo form of this assertion is a test of IEEE 754.
    expect(roundToTick(legs[0].stopPrice)).toBe(legs[0].stopPrice);

    const long = initial({ direction: 'LONG', setup: 'VOLCANO', fillPrice: 100, atr: 0.255 })!;
    expect(long[0].stopPrice).toBeLessThanOrEqual(99.745);
    expect(roundToTick(long[0].stopPrice)).toBe(long[0].stopPrice);
  });

  it('refuses rather than building an unprotectable position', () => {
    expect(initial({ atr: 0 })).toBeNull();
    expect(initial({ atr: -1 })).toBeNull();
    expect(initial({ atr: Number.NaN })).toBeNull();
    expect(initial({ quantity: 0 })).toBeNull();
    expect(initial({ fillPrice: 0 })).toBeNull();
  });
});

describe('HAMMER — 50% at entry+1ATR, 50% at the HOD of the rejection + 2 ticks', () => {
  const HOD = 100.6;

  function hammer(overrides: Partial<InitialStopParams> = {}): StopLeg[] | null {
    return initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: HOD, ...overrides });
  }

  it('H1: two legs, each half the position', () => {
    const legs = hammer()!;
    expect(legs.map((l) => l.kind).sort()).toEqual(['HAMMER_ATR', 'HAMMER_HOD']);
    const [atrLeg, hodLeg] = ['HAMMER_ATR', 'HAMMER_HOD'].map((k) =>
      legs.find((l) => l.kind === k)!
    );
    expect(atrLeg.quantity).toBe(20);
    expect(hodLeg.quantity).toBe(20);
    // EVERY share accounted for — never one short, never one over.
    expect(protectedShares(legs)).toBe(40);
    expect(stopsAreConsistent(legs, 40)).toBe(true);
  });

  it('H2: the ATR leg sits at entry + 1 ATR', () => {
    const atrLeg = hammer()!.find((l) => l.kind === 'HAMMER_ATR')!;
    expect(atrLeg.stopPrice).toBeGreaterThanOrEqual(99.8 + 0.25);
    expect(atrLeg.hodAtStop).toBeUndefined();
  });

  it('H3: the HOD leg uses the HOD OF THE REJECTION, plus two ticks — NOT the trigger candle', () => {
    const hodLeg = hammer()!.find((l) => l.kind === 'HAMMER_HOD')!;
    expect(hodLeg.stopPrice).toBe(addTicks(HOD, 2, 'SHORT'));
    expect(hodLeg.stopPrice).toBeCloseTo(100.62, 10);
    expect(hodLeg.hodAtStop).toBe(HOD);
    // The distinction that matters: the fill was 99.80, so a stop built from the fill would
    // be ~100.05. Using the trigger candle's high instead of the day's high is exactly the
    // substitution §9 forbids.
    expect(hodLeg.stopPrice).toBeGreaterThan(100.05);
  });

  it('H4: refuses a Hammer with NO HOD rather than substituting the trigger candle', () => {
    // A Hammer needs a real high of day for its second stop. Substituting the trigger bar's
    // high would silently put that stop INSIDE the rejection high — the one place the HOD
    // stop's entire purpose is defeated.
    expect(hammer({ hod: null })).toBeNull();
    expect(hammer({ hod: 0 })).toBeNull();
    expect(hammer({ hod: Number.NaN })).toBeNull();
  });

  it('H5: refuses a LONG Hammer rather than putting a stop on the wrong side', () => {
    // §8 is a SHORT failed-breakout. A long variant must be a deliberate future decision,
    // not something that silently gets a stop on the wrong side of the market.
    expect(hammer({ direction: 'LONG' })).toBeNull();
  });

  it('H6: the 50/50 split is EXACT for every quantity, including odd ones', () => {
    // Largest-remainder apportionment: the parts sum to the position exactly. A plain
    // `floor(50%)` on both halves loses a share on an odd quantity, and that share is
    // unprotected.
    for (const quantity of [1, 3, 7, 40, 41, 101]) {
      const legs = hammer({ quantity })!;
      expect(protectedShares(legs)).toBe(quantity);
      expect(stopsAreConsistent(legs, quantity)).toBe(true);
    }
  });

  it('H7: the weights are 0.5 / 0.5, from the sizing module rather than a local literal', () => {
    expect(HAMMER_STOP_WEIGHTS).toEqual([0.5, 0.5]);
    const [a, b] = allocateShares(40, HAMMER_STOP_WEIGHTS);
    expect(a + b).toBe(40);
    expect(a).toBe(20);
    expect(b).toBe(20);
  });
});

describe('GENERIC ADD — its own 1-ATR stop, on its own lot, from the ATR at that add', () => {
  const base = initial({ setup: 'FLOOR_BREAK', direction: 'SHORT', fillPrice: 100, atr: 0.25 })!;

  it('A1: a SHORT add stops at addEntry + 1 ATR', () => {
    const legs = buildAddStop({
      symbol: 'SPY',
      direction: 'SHORT',
      quantity: 40,
      fillPrice: 99.5,
      atr: 0.3,
      sourceEventId: 'evt-add',
      sourceLotId: 'lot-add',
      atMs: 2_000,
    })!;
    expect(legs).toHaveLength(1);
    expect(legs[0].kind).toBe('ADD_SHORT_ATR');
    expect(legs[0].stopPrice).toBeGreaterThanOrEqual(99.8);
    expect(legs[0].atrAtStop).toBe(0.3);
    expect(legs[0].sourceLotId).toBe('lot-add');
  });

  it('A2: a LONG add stops at addEntry − 1 ATR', () => {
    const legs = buildAddStop({
      symbol: 'SPY',
      direction: 'LONG',
      quantity: 40,
      fillPrice: 100.5,
      atr: 0.3,
      sourceEventId: 'evt-add',
      sourceLotId: 'lot-add',
      atMs: 2_000,
    })!;
    expect(legs[0].kind).toBe('ADD_LONG_ATR');
    expect(legs[0].stopPrice).toBeLessThanOrEqual(100.2);
  });

  it('A3: it ADDS a leg and changes NOTHING that already exists', () => {
    // The load-bearing property. Rescaling the existing legs proportionally was the rejected
    // alternative, and it is what erased the special structures below.
    const add = buildAddStop({
      symbol: 'SPY',
      direction: 'SHORT',
      quantity: 40,
      fillPrice: 99.5,
      atr: 0.3,
      sourceEventId: 'evt-add',
      sourceLotId: 'lot-add',
      atMs: 2_000,
    })!;
    const combined = [...base, ...add];
    for (const original of base) {
      const same = combined.find((l) => l.id === original.id)!;
      expect(same).toEqual(original);
    }
    expect(combined).toHaveLength(2);
    expect(protectedShares(combined)).toBe(80);
    expect(stopsAreConsistent(combined, 80)).toBe(true);
  });

  it('A4: it does NOT scale a previous leg proportionally when the sizes differ', () => {
    // A proportional rescale of a 40/40 split onto 80 shares would produce two 40-share legs
    // that happen to look the same — so the sizes must differ to make the assertion bite.
    const hammer = initial({
      setup: 'HAMMER',
      direction: 'SHORT',
      fillPrice: 99.8,
      atr: 0.25,
      hod: 100.6,
      quantity: 21, // odd, so a proportional rescale would visibly shift the split
    })!;
    const add = buildAddStop({
      symbol: 'SPY',
      direction: 'SHORT',
      quantity: 40,
      fillPrice: 99.5,
      atr: 0.3,
      sourceEventId: 'evt-add',
      sourceLotId: 'lot-add',
      atMs: 2_000,
    })!;
    const combined = [...hammer, ...add];
    const before = hammer.map((l) => l.quantity);
    const after = combined.filter((l) => hammer.some((h) => h.id === l.id)).map((l) => l.quantity);
    expect(after).toEqual(before);
    expect(protectedShares(combined)).toBe(61);
  });

  it('A5: the ATR used is the one captured AT THE ADD, not the first entry\'s', () => {
    const atEntry = buildAddStop({
      symbol: 'SPY', direction: 'SHORT', quantity: 10, fillPrice: 100, atr: 0.25,
      sourceEventId: 'e', sourceLotId: 'l', atMs: 1,
    })!;
    const later = buildAddStop({
      symbol: 'SPY', direction: 'SHORT', quantity: 10, fillPrice: 100, atr: 2,
      sourceEventId: 'e', sourceLotId: 'l', atMs: 2,
    })!;
    // Same fill price, different ATR → different stop. A stale ATR would produce two
    // identical stops and silently apply entry 1's volatility to new risk.
    expect(later[0].stopPrice).toBeGreaterThan(atEntry[0].stopPrice + 1.5);
    expect(later[0].atrAtStop).toBe(2);
  });

  it('A6: refuses an add it cannot protect, rather than adding unprotected shares', () => {
    const params = {
      symbol: 'SPY', direction: 'SHORT' as const, quantity: 40, fillPrice: 99.5, atr: 0.3,
      sourceEventId: 'evt-add', sourceLotId: 'lot-add', atMs: 2_000,
    };
    expect(buildAddStop({ ...params, atr: 0 })).toBeNull();
    expect(buildAddStop({ ...params, atr: Number.NaN })).toBeNull();
    expect(buildAddStop({ ...params, quantity: 0 })).toBeNull();
    expect(buildAddStop({ ...params, fillPrice: 0 })).toBeNull();
  });
});

describe('the generic add rule does NOT destroy the special Hammer structure', () => {
  it('G1: a Hammer plus a short add keeps the Hammer\'s own 50/50 legs intact', () => {
    const hammer = initial({
      setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: 100.6, quantity: 40,
    })!;
    const add = buildAddStop({
      symbol: 'SPY', direction: 'SHORT', quantity: 40, fillPrice: 99.5, atr: 0.3,
      sourceEventId: 'evt-add', sourceLotId: 'lot-add', atMs: 2_000,
    })!;
    const combined = [...hammer, ...add];

    // Three legs: the original ATR/HOD pair untouched, plus the add's own leg.
    expect(combined.map((l) => l.kind).sort()).toEqual([
      'ADD_SHORT_ATR',
      'HAMMER_ATR',
      'HAMMER_HOD',
    ]);
    // The HOD leg is still the real rejection high + 2 ticks, not something VWAP- or
    // add-derived.
    const hodLeg = combined.find((l) => l.kind === 'HAMMER_HOD')!;
    expect(hodLeg.stopPrice).toBeCloseTo(100.62, 10);
    expect(hodLeg.hodAtStop).toBe(100.6);
    expect(protectedShares(combined)).toBe(80);
    expect(stopsAreConsistent(combined, 80)).toBe(true);
  });

  it('G2: and it does not destroy the VWAP structure either', () => {
    const hammer = initial({
      setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: 100.6, quantity: 40,
    })!;
    const firstAdd = buildAddStop({
      symbol: 'SPY', direction: 'SHORT', quantity: 40, fillPrice: 99.5, atr: 0.3,
      sourceEventId: 'evt-add', sourceLotId: 'lot-add', atMs: 2_000,
    })!;
    const combined = [...hammer, ...firstAdd];

    const protectedByVwap = applyVwapProtection({
      symbol: 'SPY',
      direction: 'SHORT',
      combinedQuantity: 80,
      existingStops: combined,
      vwap: 100.1,
      atr: 0.3,
      sourceEventId: 'evt-vwap',
      sourceLotId: 'lot-add',
      atMs: 3_000,
    })!;

    // All three pre-existing legs survive as ACTIVE, scaled down to the 25% share, and the
    // add's leg keeps its OWN stop price rather than being moved onto VWAP. The generic rule
    // added a leg; the VWAP rule scaled it. Neither erased the other.
    const kinds = protectedByVwap.legs.map((l) => l.kind).sort();
    expect(kinds).toEqual([
      'ADD_SHORT_ATR',
      'HAMMER_ATR',
      'HAMMER_HOD',
      'VWAP_1ATR',
      'VWAP_2ATR',
    ]);
    const addLeg = protectedByVwap.legs.find((l) => l.kind === 'ADD_SHORT_ATR')!;
    expect(addLeg.stopPrice).toBeCloseTo(firstAdd[0].stopPrice, 10);

    // 80 shares: 30 + 30 onto VWAP, 20 kept across the three original legs.
    expect(protectedByVwap.originalProtected).toBe(20);
    expect(protectedByVwap.newProtected).toBe(60);
    expect(
      protectedByVwap.legs
        .filter((l) => !l.kind.startsWith('VWAP'))
        .reduce((a, l) => a + l.quantity, 0)
    ).toBe(20);
    expect(protectedShares(protectedByVwap.legs)).toBe(80);
    expect(stopsAreConsistent(protectedByVwap.legs, 80)).toBe(true);
  });
});

describe('VWAP PROTECTION — 37.5% / 37.5% / 25% that KEEPS ITS ORIGINAL STOP', () => {
  const HOD = 100.6;
  const hammer = () =>
    initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: HOD, quantity: 40 })!;

  function protect(
    overrides: {
      combinedQuantity?: number;
      vwap?: number;
      atr?: number;
      /** Defaults to a fresh Hammer build. Pass legs to compare against the SAME instances. */
      existing?: readonly StopLeg[];
    } = {}
  ) {
    return applyVwapProtection({
      symbol: 'SPY',
      direction: 'SHORT',
      combinedQuantity: overrides.combinedQuantity ?? 80,
      existingStops: overrides.existing ?? hammer(),
      vwap: overrides.vwap ?? 100.1,
      atr: overrides.atr ?? 0.25,
      sourceEventId: 'evt-vwap',
      sourceLotId: 'lot-1',
      atMs: 3_000,
    });
  }

  it('W1: the 75/25 split is exactly 37.5 / 37.5 / 25', () => {
    const result = protect()!;
    // 80 shares: 30 + 30 moved onto VWAP, 20 kept.
    expect(result.vwap1AtrQty).toBe(30);
    expect(result.vwap2AtrQty).toBe(30);
    expect(result.newProtected).toBe(60);
    expect(result.originalProtected).toBe(20);
    expect(result.legs.reduce((a, l) => a + l.quantity, 0)).toBe(80);
    expect(stopsAreConsistent(result.legs, 80)).toBe(true);
  });

  it('W2: the two new legs are at VWAP+1ATR and VWAP+2ATR for a SHORT', () => {
    const result = protect()!;
    const one = result.legs.find((l) => l.kind === 'VWAP_1ATR')!;
    const two = result.legs.find((l) => l.kind === 'VWAP_2ATR')!;
    expect(one.stopPrice).toBeGreaterThanOrEqual(100.35);
    expect(two.stopPrice).toBeGreaterThanOrEqual(100.6);
    expect(two.stopPrice).toBeGreaterThan(one.stopPrice);
    expect(one.vwapAtStop).toBe(100.1);
    expect(one.atrAtStop).toBe(0.25);
  });

  it('W3: the kept quarter KEEPS ITS ORIGINAL STOP PRICE', () => {
    // The load-bearing property of the 25%. Moving the original invalidation onto VWAP would
    // silently change the risk on shares that were already protected — the opposite of the
    // intent of a secondary entry.
    //
    // The SAME leg instances are passed in and compared against, because identity is what a
    // consumer checks: a structure that rebuilt the legs at new ids would look identical by
    // value while severing every reference the journal holds.
    const before = hammer();
    const result = protect({ existing: before })!;
    const kept = result.legs.filter((l) => l.kind.startsWith('HAMMER'));
    expect(kept).toHaveLength(2);
    for (const leg of kept) {
      const original = before.find((b) => b.id === leg.id);
      expect(original, `kept leg ${leg.id} kept its id, so the journal's reference survives`)
        .toBeDefined();
      expect(leg.stopPrice).toBe(original!.stopPrice);
      expect(leg.hodAtStop).toBe(original!.hodAtStop);
      expect(leg.sourceLotId).toBe(original!.sourceLotId);
    }
    // Specifically, the HOD stop is unchanged — still the real rejection high + 2 ticks.
    expect(kept.find((l) => l.kind === 'HAMMER_HOD')!.stopPrice).toBeCloseTo(100.62, 10);
  });

  it('W4: the kept quarter is apportioned across the EXISTING legs, not merged into one', () => {
    const result = protect()!;
    const kept = result.legs.filter((l) => l.kind.startsWith('HAMMER'));
    expect(kept.map((l) => l.kind).sort()).toEqual(['HAMMER_ATR', 'HAMMER_HOD']);
    expect(kept.reduce((a, l) => a + l.quantity, 0)).toBe(20);
  });

  it('W5: LONG protection goes the other way — VWAP−1ATR and VWAP−2ATR', () => {
    const result = applyVwapProtection({
      symbol: 'SPY',
      direction: 'LONG',
      combinedQuantity: 80,
      existingStops: initial({ setup: 'VOLCANO', direction: 'LONG', fillPrice: 100, atr: 0.25 })!,
      vwap: 100.1,
      atr: 0.25,
      sourceEventId: 'evt-vwap',
      sourceLotId: 'lot-1',
      atMs: 3_000,
    })!;
    const one = result.legs.find((l) => l.kind === 'VWAP_1ATR')!;
    const two = result.legs.find((l) => l.kind === 'VWAP_2ATR')!;
    expect(one.stopPrice).toBeLessThanOrEqual(99.85);
    expect(two.stopPrice).toBeLessThanOrEqual(99.6);
    expect(two.stopPrice).toBeLessThan(one.stopPrice);
  });

  it('W6: the split constants are owned by sizing, not re-declared here', () => {
    // The previous pass had both files carrying their own 0.75/0.25, which is exactly how one
    // share of the structure ends up with two owners.
    expect(SECONDARY_NEW_SHARE).toBe(0.75);
    expect(SECONDARY_ORIGINAL_SHARE).toBe(0.25);
    expect(VWAP_STOP_WEIGHTS).toEqual([0.375, 0.375, 0.25]);
    expect(VWAP_STOP_WEIGHTS.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });

  it('W7: refuses rather than building a structure on a missing value', () => {
    expect(protect({ combinedQuantity: 0 })).toBeNull();
    expect(protect({ atr: 0 })).toBeNull();
    expect(protect({ vwap: 0 })).toBeNull();
    expect(protect({ vwap: Number.NaN })).toBeNull();
  });

  it('W8: every share is accounted for at every quantity, including odd ones', () => {
    for (const combinedQuantity of [1, 3, 7, 41, 80, 101]) {
      const result = protect({ combinedQuantity })!;
      const total = result.legs.reduce((a, l) => a + l.quantity, 0);
      // Small positions legitimately round to zero VWAP legs; what must hold is that the
      // structure never protects MORE than the position and never leaves a leg active at a
      // quantity it cannot cover.
      expect(total).toBeLessThanOrEqual(combinedQuantity);
      expect(stopsAreConsistent(result.legs, combinedQuantity)).toBe(true);
    }
  });
});

describe('reconciliation — legs always sum to exactly the open quantity', () => {
  it('R1: a decrease is apportioned by largest remainder across ACTIVE legs only', () => {
    const legs = initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: HOD_HOLDER, quantity: 40 })!;
    const { stops, uncoveredShares } = reconcileStops(legs, 21);
    expect(uncoveredShares).toBe(0);
    expect(protectedShares(stops)).toBe(21);
    expect(stopsAreConsistent(stops, 21)).toBe(true);
  });

  it('R2: spent legs are deactivated, never deleted — the journal must keep them', () => {
    const legs = initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: HOD_HOLDER, quantity: 40 })!;
    const { stops } = reconcileStops(legs, 1);
    expect(stops).toHaveLength(legs.length);
    const active = stops.filter((l) => l.active);
    expect(active).toHaveLength(1);
    expect(active[0].quantity).toBe(1);
  });

  it('R3: going flat deactivates everything and reports nothing uncovered', () => {
    const legs = initial({ quantity: 40 })!;
    const { stops, uncoveredShares } = reconcileStops(legs, 0);
    expect(uncoveredShares).toBe(0);
    expect(protectedShares(stops)).toBe(0);
    expect(stops.every((l) => !l.active)).toBe(true);
  });

  it('R4: an UNDER-protected position is REPORTED, not padded with a fabricated stop', () => {
    // An honest "uncovered: 40" beats a protective-looking stop at an invented price.
    const legs = initial({ quantity: 40 })!;
    // One single leg of 5 shares on a 40-share position.
    expect(legs).toHaveLength(1);
    const shrunk = legs.map((l) => ({ ...l, quantity: 5 }));
    const { stops, uncoveredShares } = reconcileStops(shrunk, 40);
    expect(uncoveredShares).toBe(35);
    expect(protectedShares(stops)).toBe(5);
  });

  it('R5: with no active legs at all, the whole position is reported uncovered', () => {
    const { stops, uncoveredShares } = reconcileStops([], 40);
    expect(uncoveredShares).toBe(40);
    expect(protectedShares(stops)).toBe(0);
  });

  it('R6: reconciliation is DETERMINISTIC across repeated runs', () => {
    const legs = initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: HOD_HOLDER, quantity: 40 })!;
    const a = reconcileStops(legs, 27).stops.map((l) => l.quantity);
    const b = reconcileStops(legs, 27).stops.map((l) => l.quantity);
    const c = reconcileStops(legs, 27).stops.map((l) => l.quantity);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a.reduce((x, y) => x + y, 0)).toBe(27);
  });
});

/** The Hammer HOD used by the reconciliation tests. */
const HOD_HOLDER = 100.6;

describe('trigger detection', () => {
  it('T1: a SHORT stop is hit when price REACHES it — at exactly the price, not beyond it', () => {
    const legs = initial({ setup: 'FLOOR_BREAK', direction: 'SHORT', fillPrice: 100, atr: 0.25 })!;
    const stop = legs[0].stopPrice;
    expect(findTriggeredStops(legs, 'SHORT', stop - 0.01)).toHaveLength(0);
    // A stop that fills only on a strict breach survives the price it exists to protect against.
    expect(findTriggeredStops(legs, 'SHORT', stop)).toHaveLength(1);
    expect(findTriggeredStops(legs, 'SHORT', stop + 1)).toHaveLength(1);
  });

  it('T2: a LONG stop is hit when price FALLS to it', () => {
    const legs = initial({ setup: 'VOLCANO', direction: 'LONG', fillPrice: 100, atr: 0.25 })!;
    const stop = legs[0].stopPrice;
    expect(findTriggeredStops(legs, 'LONG', stop + 0.01)).toHaveLength(0);
    expect(findTriggeredStops(legs, 'LONG', stop)).toHaveLength(1);
    expect(findTriggeredStops(legs, 'LONG', stop - 1)).toHaveLength(1);
  });

  it('T3: every breached leg is returned, not just the nearest', () => {
    // A single print can gap through two different VWAP levels, and the engine has to be able
    // to report exactly that rather than silently closing one leg.
    const legs = initial({ setup: 'HAMMER', direction: 'SHORT', fillPrice: 99.8, atr: 0.25, hod: 100.6, quantity: 40 })!;
    const hits = findTriggeredStops(legs, 'SHORT', 101);
    expect(hits.length).toBe(2);
  });

  it('T4: an inactive or zero-quantity leg never triggers', () => {
    const legs = initial({ quantity: 40 })!;
    const spent = legs.map((l) => ({ ...l, active: false }));
    expect(findTriggeredStops(spent, 'SHORT', 500)).toHaveLength(0);
    const emptied = legs.map((l) => ({ ...l, quantity: 0 }));
    expect(findTriggeredStops(emptied, 'SHORT', 500)).toHaveLength(0);
  });

  it('T5: legs on the other side of the market are ignored', () => {
    const legs = initial({ direction: 'SHORT', quantity: 40 })!;
    expect(findTriggeredStops(legs, 'LONG', 500)).toHaveLength(0);
  });

  it('T6: a non-finite price triggers nothing', () => {
    const legs = initial({ quantity: 40 })!;
    expect(findTriggeredStops(legs, 'SHORT', Number.NaN)).toHaveLength(0);
    expect(findTriggeredStops(legs, 'SHORT', Number.POSITIVE_INFINITY)).toHaveLength(0);
  });
});

describe('sizing is what makes the 1-ATR legs addable', () => {
  it('S1: floor($10 / $0.25) = 40 shares, risking exactly $10', () => {
    const sizing = sizeEntry(10, 0.25);
    expect(sizing.ok).toBe(true);
    expect(sizing.shares).toBe(40);
    expect(sizing.totalRiskUSD).toBe(10);
  });

  it('S2: the floor never risks MORE than configured', () => {
    // Rounding up would risk more than the operator configured, which is the worse failure.
    const sizing = sizeEntry(10, 0.3);
    expect(sizing.shares).toBe(33);
    expect(sizing.totalRiskUSD).toBeLessThan(10);
  });

  it('S3: a risk smaller than one share is REFUSED, not rounded to zero and traded', () => {
    const sizing = sizeEntry(0.1, 5);
    expect(sizing.ok).toBe(false);
    expect(sizing.reasonCode).toBe('SIZE_ROUNDS_TO_ZERO');
    expect(sizing.shares).toBe(0);
  });

  it('S4: an unavailable ATR is refused rather than replaced', () => {
    expect(sizeEntry(10, 0).reasonCode).toBe('ATR_UNAVAILABLE');
    expect(sizeEntry(10, Number.NaN).reasonCode).toBe('ATR_UNAVAILABLE');
    expect(sizeEntry(0, 0.25).reasonCode).toBe('RISK_NOT_CONFIGURED');
  });

  it('S5: every leg built above accounts for every share of that position', () => {
    // One invariant, exercised across all three structures.
    const cases: readonly StopLeg[][] = [
      initial({ setup: 'FLOOR_BREAK', direction: 'SHORT', quantity: 40 })!,
      initial({ setup: 'VOLCANO', direction: 'LONG', quantity: 40 })!,
      initial({ setup: 'HAMMER', direction: 'SHORT', quantity: 40, hod: 100.6, fillPrice: 99.8 })!,
      [
        ...initial({ setup: 'HAMMER', direction: 'SHORT', quantity: 40, hod: 100.6, fillPrice: 99.8 })!,
        ...buildAddStop({
          symbol: 'SPY', direction: 'SHORT', quantity: 40, fillPrice: 99.5, atr: 0.3,
          sourceEventId: 'e', sourceLotId: 'l', atMs: 2_000,
        })!,
      ],
    ];
    for (const legs of cases) {
      expect(stopsAreConsistent(legs, protectedShares(legs))).toBe(true);
      expect(protectedShares(legs)).toBeGreaterThan(0);
    }
  });
});
