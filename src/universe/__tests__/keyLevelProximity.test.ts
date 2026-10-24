/**
 * KEY LEVEL PROXIMITY — pure math tests.
 *
 * The guarantee these cover is "no number without real inputs": every unavailable input
 * yields an explicit status and `null` distances, never a plausible-looking figure. A
 * proximity cell that quietly showed 0.00 ATR for a symbol with no ATR would be worse
 * than an empty one, because it would read as "sitting on the level".
 *
 * Also covered: absolute / percentage / ATR-normalised distances, exact equality, levels
 * above and below the price, several armed levels at once (nearest wins, none discarded),
 * and multi-symbol measurement.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATR_PROXIMITY_THRESHOLDS,
  DEFAULT_PERCENT_PROXIMITY_THRESHOLDS,
  calculateProximity,
  deriveProximityPhase,
  nearestArmedLevel,
  nearestArmedLevelIn,
  noProximity,
  proximityBand,
  proximityTooltip,
  radarProximityMap,
  type ProximityLevelLike,
} from '../keyLevelProximity';

let seq = 0;
function level(overrides: Partial<ProximityLevelLike> & { price: number }): ProximityLevelLike {
  seq += 1;
  return {
    id: `L${String(seq).padStart(3, '0')}`,
    symbol: 'MSFT',
    direction: 'BOTH',
    armed: true,
    enabled: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------

describe('distance measurements', () => {
  it('reports absolute distance in price units', () => {
    const p = calculateProximity(level({ price: 510 }), 514.38);
    expect(p.status).toBe('OK');
    expect(p.absoluteDistance).toBeCloseTo(4.38, 10);
    expect(p.levelPrice).toBe(510);
    expect(p.currentPrice).toBe(514.38);
  });

  it('reports percentage distance as a percentage OF THE LEVEL', () => {
    const p = calculateProximity(level({ price: 510 }), 514.38);
    expect(p.percentageDistance).toBeCloseTo((4.38 / 510) * 100, 10);
    expect(p.percentageDistance).toBeCloseTo(0.8588235294, 8);
  });

  it('reports ATR-normalised distance when ATR exists', () => {
    const p = calculateProximity(level({ price: 510 }), 514.38, 3.65);
    expect(p.distanceInATR).toBeCloseTo(4.38 / 3.65, 10);
    expect(p.atr).toBe(3.65);
    expect(p.atrMissing).toBe(false);
    expect(p.basis).toBe('ATR');
  });

  it('falls back to percentage basis and says so when ATR is unavailable', () => {
    for (const badAtr of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const p = calculateProximity(level({ price: 510 }), 514.38, badAtr);
      expect(p.distanceInATR).toBeNull();
      expect(p.atrMissing).toBe(true);
      expect(p.basis).toBe('PERCENT');
      // The percentage measurement is still real and still reported.
      expect(p.percentageDistance).toBeCloseTo((4.38 / 510) * 100, 10);
    }
  });

  it('treats an exact price == key level as AT_LEVEL', () => {
    const p = calculateProximity(level({ price: 510 }), 510, 4);
    expect(p.absoluteDistance).toBe(0);
    expect(p.percentageDistance).toBe(0);
    expect(p.distanceInATR).toBe(0);
    expect(p.band).toBe('AT_LEVEL');
    expect(p.phase).toBe('AT_LEVEL');

    // With no ATR the ATR figure is still null — "on the level" must never be reported
    // as an ATR multiple that was never measured.
    const noAtr = calculateProximity(level({ price: 510 }), 510);
    expect(noAtr.distanceInATR).toBeNull();
    expect(noAtr.band).toBe('AT_LEVEL');
    expect(noAtr.atrMissing).toBe(true);
  });

  it('is symmetric for a level ABOVE and a level BELOW the price', () => {
    const above = calculateProximity(level({ price: 520 }), 514.38);
    const below = calculateProximity(level({ price: 508.76 }), 514.38);
    expect(above.absoluteDistance).toBeCloseTo(5.62, 10);
    expect(below.absoluteDistance).toBeCloseTo(5.62, 10);
    // Distance alone says nothing about direction; only the level price carries that.
    expect(above.band).toBe(below.band);
    expect(above.levelPrice).toBe(520);
    expect(below.levelPrice).toBe(508.76);
  });

  it('handles a price BELOW zero or a NaN price as NO_PRICE, never as a distance', () => {
    for (const bad of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const p = calculateProximity(level({ price: 510 }), bad);
      expect(p.status).toBe('NO_PRICE');
      expect(p.absoluteDistance).toBeNull();
      expect(p.percentageDistance).toBeNull();
      expect(p.distanceInATR).toBeNull();
      expect(p.band).toBe('NONE');
      expect(p.unavailableReason).toContain('price');
    }
  });

  it('reports NO_LEVEL with no level at all', () => {
    const p = calculateProximity(null, 514.38);
    expect(p.status).toBe('NO_LEVEL');
    expect(p.absoluteDistance).toBeNull();
    expect(noProximity('AAPL').symbol).toBe('AAPL');
  });
});

// ---------------------------------------------------------------------------

describe('presentation bands', () => {
  it('walks FAR -> APPROACHING -> NEAR -> VERY_NEAR -> AT_LEVEL as distance shrinks', () => {
    const ladder = { ...DEFAULT_ATR_PROXIMITY_THRESHOLDS };
    expect(proximityBand(9, ladder)).toBe('FAR');
    expect(proximityBand(ladder.approaching, ladder)).toBe('APPROACHING');
    expect(proximityBand(ladder.near, ladder)).toBe('NEAR');
    expect(proximityBand(ladder.veryNear, ladder)).toBe('VERY_NEAR');
    expect(proximityBand(0, ladder)).toBe('AT_LEVEL');
    expect(proximityBand(Number.NaN, ladder)).toBe('NONE');
  });

  it('uses the documented defaults when no override is supplied', () => {
    expect(DEFAULT_ATR_PROXIMITY_THRESHOLDS).toEqual({ atLevel: 0.05, veryNear: 0.25, near: 0.75, approaching: 1.5 });
    expect(DEFAULT_PERCENT_PROXIMITY_THRESHOLDS).toEqual({ atLevel: 0.0005, veryNear: 0.0025, near: 0.0075, approaching: 0.015 });
  });

  it('honours a caller-supplied ladder', () => {
    // 0.5 ATR would be NEAR by default; a caller supplying a different ladder gets its
    // own answer. Ladder thresholds must ascend: atLevel < veryNear < near < approaching.
    const wide = calculateProximity(level({ price: 100 }), 100.5, 1, {
      atr: { atLevel: 0.01, veryNear: 0.2, near: 0.6, approaching: 0.9 },
    });
    expect(wide.band).toBe('NEAR');
    const tight = calculateProximity(level({ price: 100 }), 100.5, 1, {
      atr: { atLevel: 0.6, veryNear: 0.7, near: 0.8, approaching: 1.0 },
    });
    expect(tight.band).toBe('AT_LEVEL');
  });

  it('derives only whitelisted phases, and DISARMED wins over distance', () => {
    expect(deriveProximityPhase(false, 'AT_LEVEL')).toBe('DISARMED');
    expect(deriveProximityPhase(true, 'AT_LEVEL')).toBe('AT_LEVEL');
    expect(deriveProximityPhase(true, 'NEAR')).toBe('APPROACHING');
    expect(deriveProximityPhase(true, 'FAR')).toBe('WATCHING');
    // An unarmed level reports DISARMED from calculateProximity too.
    expect(calculateProximity(level({ price: 100, armed: false }), 100).phase).toBe('DISARMED');
  });
});

// ---------------------------------------------------------------------------

describe('nearest armed level', () => {
  it('picks the closest of several armed levels and KEEPS the others', () => {
    const result = nearestArmedLevel(
      [level({ price: 510 }), level({ price: 498 }), level({ price: 525 })],
      500
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.level.price).toBe(498);
    expect(result.proximity.absoluteDistance).toBeCloseTo(2, 10);
    expect(result.armedCount).toBe(3);
    // Nothing was thrown away, and the ordering is by distance.
    expect(result.all.map((e) => e.level.price)).toEqual([498, 510, 525]);
    expect(result.all).toHaveLength(3);
  });

  it('ignores unarmed and disabled levels', () => {
    const result = nearestArmedLevel(
      [
        level({ price: 100, armed: false }),
        level({ price: 200, armed: true, enabled: false }),
        level({ price: 300, armed: true }),
      ],
      305
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.level.price).toBe(300);
    expect(result.armedCount).toBe(1);
  });

  it('reports NO_ARMED_LEVEL rather than measuring something unarmed', () => {
    const result = nearestArmedLevel([level({ price: 100, armed: false })], 100);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('NO_ARMED_LEVEL');
    expect(result.proximity.absoluteDistance).toBeNull();
  });

  it('reports NO_PRICE when armed levels exist but no price does', () => {
    const result = nearestArmedLevel([level({ price: 100 })], null);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('NO_PRICE');
    expect(result.proximity.absoluteDistance).toBeNull();
  });

  it('breaks an exact tie deterministically by level id, not by price position', () => {
    const a: ProximityLevelLike = { id: 'AAA', symbol: 'MSFT', price: 99, direction: 'BOTH', armed: true, enabled: true };
    const b: ProximityLevelLike = { id: 'BBB', symbol: 'MSFT', price: 101, direction: 'BOTH', armed: true, enabled: true };
    const first = nearestArmedLevel([a, b], 100);
    const second = nearestArmedLevel([b, a], 100);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    // Same answer whichever order the caller listed them in.
    expect(first.level.id).toBe('AAA');
    expect(second.level.id).toBe('AAA');
  });

  it('is safe with an empty or missing level list', () => {
    expect(nearestArmedLevel([], 100).ok).toBe(false);
    expect(nearestArmedLevel(null, 100).ok).toBe(false);
    expect(nearestArmedLevel(undefined, null).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('multi-symbol measurement', () => {
  const world = {
    levels: {
      MSFT: [{ id: 'm1', symbol: 'MSFT', price: 510, direction: 'BOTH', armed: true, enabled: true }],
      AAPL: [{ id: 'a1', symbol: 'AAPL', price: 332.5, direction: 'LONG', armed: true, enabled: true }],
      NVDA: [{ id: 'n1', symbol: 'NVDA', price: 188.2, direction: 'SHORT', armed: true, enabled: true }],
      XYZ: [{ id: 'x1', symbol: 'XYZ', price: 50, direction: 'BOTH', armed: false, enabled: true }],
    },
    atrBySymbol: { MSFT: 5, AAPL: 2, NVDA: 3 },
  } as const;

  it('measures every armed symbol at once, none of them needing to be displayed', () => {
    const map = radarProximityMap(
      ['MSFT', 'AAPL', 'NVDA', 'XYZ'],
      { MSFT: 511, AAPL: 333, NVDA: 190, XYZ: 50 },
      { levels: world.levels, atrBySymbol: world.atrBySymbol }
    );
    expect(map.MSFT.nearest.ok).toBe(true);
    expect(map.AAPL.nearest.ok).toBe(true);
    expect(map.NVDA.nearest.ok).toBe(true);
    // XYZ has a level but it is NOT armed.
    expect(map.XYZ.nearest.ok).toBe(false);
    expect(map.MSFT.armedCount).toBe(1);
    expect(map.XYZ.armedCount).toBe(0);
  });

  it('mixes ATR and percentage bases across symbols without pretending they match', () => {
    const map = radarProximityMap(
      ['MSFT', 'AAPL'],
      { MSFT: 511, AAPL: 333 },
      { levels: world.levels, atrBySymbol: world.atrBySymbol }
    );
    const msft = map.MSFT.nearest;
    const aapl = map.AAPL.nearest;
    expect(msft.ok && aapl.ok).toBe(true);
    if (!msft.ok || !aapl.ok) return;
    expect(msft.proximity.basis).toBe('ATR');
    expect(msft.proximity.distanceInATR).toBeCloseTo(1 / 5, 10);
    expect(aapl.proximity.basis).toBe('ATR');
    expect(aapl.proximity.distanceInATR).toBeCloseTo(0.5 / 2, 10);

    // Drop one ATR: that symbol degrades to PERCENT, and says so.
    const mixed = radarProximityMap(['MSFT', 'AAPL'], { MSFT: 511, AAPL: 333 }, { levels: world.levels, atrBySymbol: { MSFT: 5 } });
    const aaplNoAtr = mixed.AAPL.nearest;
    expect(aaplNoAtr.ok).toBe(true);
    if (!aaplNoAtr.ok) return;
    expect(aaplNoAtr.proximity.basis).toBe('PERCENT');
    expect(aaplNoAtr.proximity.atrMissing).toBe(true);
  });

  it('measures a symbol by name out of the world bundle', () => {
    const result = nearestArmedLevelIn('NVDA', 188.2, { levels: world.levels, atrBySymbol: world.atrBySymbol });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.level.id).toBe('n1');
    expect(result.proximity.direction).toBe('SHORT');
    expect(result.proximity.band).toBe('AT_LEVEL');
  });

  it('reports NO_ARMED_LEVEL for a symbol absent from the world', () => {
    expect(nearestArmedLevelIn('TSLA', 100, { levels: world.levels }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('tooltip honesty', () => {
  it('prints the ATR line only when a real ATR produced it', () => {
    const withAtr = calculateProximity(level({ price: 510 }), 514.38, 3.65);
    expect(proximityTooltip(withAtr)).toContain('ATR distance: 1.20 ATR');

    const withoutAtr = calculateProximity(level({ price: 510 }), 514.38, null);
    const text = proximityTooltip(withoutAtr);
    expect(text).toContain('unavailable (no reliable ATR');
    expect(text).not.toMatch(/ATR distance: \d/);
  });

  it('prints an explicit reason instead of numbers when unavailable', () => {
    expect(proximityTooltip(calculateProximity(null, 100))).toContain('No armed key level');
    expect(proximityTooltip(calculateProximity(level({ price: 510 }), null))).toContain('No current price');
  });

  it('lists every armed level when there is more than one', () => {
    const result = nearestArmedLevel(
      [level({ price: 510, label: 'prior vwap' }), level({ price: 495 })],
      500,
      2
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const text = proximityTooltip(result.proximity, result.all);
    expect(text).toContain('Armed levels: 2');
    expect(text).toContain('(prior vwap)');
    expect(text).toContain('495.00');
  });
});