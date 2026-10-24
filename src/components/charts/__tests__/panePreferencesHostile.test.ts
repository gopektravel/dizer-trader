/**
 * Pass 11 — what happens when the pane-split store is anything other than what we wrote.
 *
 * TWO SEPARATE JOBS, DELIBERATELY IN ONE FILE because they are the same boundary seen from both
 * sides: a persisted share is untrusted input, and the only thing standing between a hand-edited
 * WebView2 store and a chart with a collapsed price plot is `sanitizePaneShares` /
 * `normalizePaneShares` / `volumePaneHeights`.
 *
 * 1. THE REAL BYTES. These are the verbatim values read out of the WebView2 LevelDB store
 *    (`Local Storage/leveldb/000004.log`) of the running app, after real OS-level mouse drags of the
 *    real separators in a real window. The app's own geometry log reported, at that window size:
 *      budget 463, price 274 / volume 163 / rvol 26, shares v0.352/r0.056
 *    so these assertions are not invented expectations — they are the pixels the app drew. If the
 *    clamp arithmetic ever moves, this file fails against recorded reality instead of agreeing with
 *    whatever the code now does.
 *
 * 2. EVERYTHING ELSE. Missing, half-written, mistyped, truncated, out-of-range, Infinity, NaN,
 *    duplicate keys, a BOM, a prototype-pollution attempt, a megabyte of digits. For each one the
 *    requirement is the same and it is checked for each one: the result is either the defaults or a
 *    repaired pair, and the repaired pair renders a chart with a positive price plot, both panes at
 *    or above their hard minimums, and no NaN or Infinity anywhere.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PANE_SHARES,
  MIN_PRICE_SHARE,
  RVOL_PANE_HARD_MIN,
  RVOL_PANE_MAX,
  RVOL_PANE_MIN,
  RVOL_PANE_SHARE,
  VOLUME_PANE_HARD_MIN,
  VOLUME_PANE_MAX,
  VOLUME_PANE_MIN,
  VOLUME_PANE_SHARE,
  normalizePaneShares,
  paneBudget,
  volumePaneHeights,
} from '../chartMath';
import {
  PANE_SIZES_STORAGE_KEY,
  clearPaneShares,
  loadPaneShares,
  resolvePaneShares,
  sanitizePaneShares,
  savePaneShares,
  type PaneStorage,
} from '../panePreferences';

function memoryStorage(initial: Record<string, string> = {}): PaneStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

/** Read the store the way a relaunch does: from the bytes, through the real load path. */
function fromDisk(json: string): PaneStorage {
  return memoryStorage({ [PANE_SIZES_STORAGE_KEY]: json });
}

const DEFAULTS = { volume: VOLUME_PANE_SHARE, rvol: RVOL_PANE_SHARE };

/**
 * The window the recorded bytes came from. `paneBudget` is the one definition of the space available
 * to be divided up, so the chart height is the only thing needed to reproduce the app's pixels.
 */
const RECORDED_CHART_HEIGHT = 486;
const RECORDED_BUDGET = 463;

// ---------------------------------------------------------------------------
// 1. The values this app really wrote
// ---------------------------------------------------------------------------

describe('the split this app actually persisted — real bytes, real pixels', () => {
  it('the recorded budget is the one the chart really had', () => {
    expect(paneBudget(RECORDED_CHART_HEIGHT)).toBe(RECORDED_BUDGET);
  });

  it('volume at its floor, as written by a drag that could go no further', () => {
    // 38 / 463 to the last digit. A drag clamped to VOLUME_PANE_MIN writes exactly this.
    expect(VOLUME_PANE_MIN / RECORDED_BUDGET).toBe(0.08207343412526998);
    const shares = loadPaneShares(fromDisk('{"volume":0.08207343412526998,"rvol":0.1}'));
    expect(shares).not.toBeNull();
    const layout = volumePaneHeights(RECORDED_CHART_HEIGHT, true, shares!);
    expect(layout.volume).toBe(VOLUME_PANE_MIN);
    expect(layout.rvol).toBe(Math.round(RECORDED_BUDGET * RVOL_PANE_SHARE));
  });

  it('volume at its ceiling, as written by a drag that could go no further', () => {
    // 170 / 463 to the last digit. VOLUME_PANE_MAX, not a rounded approximation of it.
    expect(VOLUME_PANE_MAX / RECORDED_BUDGET).toBe(0.367170626349892);
    const shares = loadPaneShares(fromDisk('{"volume":0.367170626349892,"rvol":0.1}'));
    const layout = volumePaneHeights(RECORDED_CHART_HEIGHT, true, shares!);
    expect(layout.volume).toBe(VOLUME_PANE_MAX);
    // And price still keeps its guarantee even with the volume pane at its maximum.
    expect(layout.plot).toBeGreaterThanOrEqual(RECORDED_BUDGET * MIN_PRICE_SHARE);
  });

  it('rvol at its floor, as written by the drag that shrank it', () => {
    expect(RVOL_PANE_MIN / RECORDED_BUDGET).toBe(0.056155507559395246);
    const shares = loadPaneShares(fromDisk('{"volume":0.3515037593984962,"rvol":0.056155507559395246}'));
    const layout = volumePaneHeights(RECORDED_CHART_HEIGHT, true, shares!);
    expect(layout.rvol).toBe(RVOL_PANE_MIN);
  });

  it('the pair a relaunch restored, renders the exact rectangles the app logged', () => {
    // The value on disk when the app was closed, and what it reported on the next launch with no
    // drag: price 274, volume 163, rvol 26, budget 463.
    const restored = resolvePaneShares(fromDisk('{"volume":0.3515037593984962,"rvol":0.056155507559395246}'));
    expect(restored.volume).toBeCloseTo(0.3515037593984962, 15);
    expect(restored.rvol).toBeCloseTo(0.056155507559395246, 15);

    const layout = volumePaneHeights(RECORDED_CHART_HEIGHT, true, restored);
    expect(layout.volume).toBe(163);
    expect(layout.rvol).toBe(26);
    expect(layout.plot).toBe(274);
    // Nothing is left over and nothing overlaps: the three panes plus the chrome are the height.
    expect(layout.plot + layout.reserved).toBe(RECORDED_BUDGET);
  });

  it('the double-click reset writes the shipped defaults, and they render the app\'s default layout', () => {
    const storage = memoryStorage();
    savePaneShares(DEFAULT_PANE_SHARES, storage);
    expect(storage.data.get(PANE_SIZES_STORAGE_KEY)).toBe('{"volume":0.14,"rvol":0.1}');

    const layout = volumePaneHeights(RECORDED_CHART_HEIGHT, true, resolvePaneShares(storage));
    expect(layout.volume).toBe(65);
    expect(layout.rvol).toBe(46);
    expect(layout.plot).toBe(352);
    // ~76 / ~14 / ~10, which is the default this feature is supposed to open with.
    expect(layout.plot / RECORDED_BUDGET).toBeCloseTo(0.76, 1);
    expect(layout.volume / RECORDED_BUDGET).toBeCloseTo(0.14, 1);
    expect(layout.rvol / RECORDED_BUDGET).toBeCloseTo(0.1, 1);
  });

  it('the same share means the same PROPORTION at any height, not the same pixels', () => {
    // Height-dependence is deliberate: a share is a fraction of whatever budget exists, so a split
    // chosen in a tall window does not stay a 163px slab in a short one. The volume pane is already
    // at its 26px RVOL companion's floor, so RVOL is pinned while volume tracks the budget -- these
    // heights are the ones where the volume share sits between its two pixel ceilings, which is the
    // range where "a fraction of the budget" is a statement that can be checked exactly.
    const shares = loadPaneShares(fromDisk('{"volume":0.3515037593984962,"rvol":0.056155507559395246}'))!;
    // These are the heights at which the stored split lands strictly between both ceilings and does
    // not trigger the price-guarantee rescale, so "a fraction of the budget" is checkable exactly.
    // At 486 the app itself drew 163 / 26 / 274; the point is that 400 is NOT also 163 / 26.
    for (const height of [486, 400, 300, 200]) {
      const layout = volumePaneHeights(height, true, shares);
      const budget = paneBudget(height);
      expect(layout.volume).toBe(Math.round(budget * shares.volume));
      // RVOL's share is below 26px/budget at every one of these, so it is pinned to its floor.
      expect(layout.rvol).toBe(RVOL_PANE_MIN);
      expect(layout.plot).toBe(budget - layout.reserved);
      expect(layout.plot + layout.reserved).toBe(budget);
    }
    // The volume pane is 163px at 486 and 62px at 200 -- the same 35% of a smaller budget, not a
    // slab that only survives at one window size.
    expect(volumePaneHeights(486, true, shares).volume).toBe(163);
    expect(volumePaneHeights(200, true, shares).volume).toBe(62);
    // Past VOLUME_PANE_MAX the ceiling takes over, and that is a PIXEL limit, not a share limit.
    expect(volumePaneHeights(900, true, shares).volume).toBe(VOLUME_PANE_MAX);
    // However cramped it gets, price keeps its guarantee, and the panes shrink only as far as their
    // HARD minimums. Note that a pane CAN end up below VOLUME_PANE_MIN on a very short chart, and
    // that is the price guarantee doing exactly what it says: the two indicator panes give way
    // together so the price plot keeps its 45%. What it must never do is delete a pane, which is
    // what VOLUME_PANE_HARD_MIN / RVOL_PANE_HARD_MIN are for.
    const hardFloors = VOLUME_PANE_HARD_MIN + RVOL_PANE_HARD_MIN;
    for (const height of [78, 100, 140, 180, 240, 320, 486]) {
      const layout = volumePaneHeights(height, true, shares);
      const budget = paneBudget(height);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
      expect(layout.plot).toBeGreaterThan(0);
      expect(layout.plot + layout.reserved).toBe(budget);
      expect(layout.plot).toBeGreaterThanOrEqual(budget * MIN_PRICE_SHARE - 1);
    }
    // Below the budget at which the two hard floors alone fit inside 55%, the guarantee is not
    // satisfiable at all. The source says what happens then: price loses and the report says so,
    // rather than the panes being deleted or a negative height being invented.
    for (const height of [24, 40, 60, 77]) {
      const layout = volumePaneHeights(height, true, shares);
      const budget = paneBudget(height);
      expect(budget).toBeLessThan(hardFloors / (1 - MIN_PRICE_SHARE));
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
      expect(layout.plot).toBeGreaterThan(0);
      expect(layout.plot).toBe(Math.max(1, budget - layout.reserved));
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Every other thing the store can contain
// ---------------------------------------------------------------------------

/** Payloads that cannot be understood as a split at all: the caller must fall back to defaults. */
const UNREADABLE: Record<string, string> = {
  'missing key entirely': undefined as unknown as string,
  'an empty string': '',
  'whitespace only': '   \n\t ',
  'not JSON': '{{{',
  'truncated mid-object': '{"volume":0.3,"rvol":',
  'a trailing comma': '{"volume":0.3,"rvol":0.1,}',
  'single quotes': "{'volume':0.3,'rvol':0.1}",
  'a JSON array': '[0.3,0.1]',
  'an array of one good pair': '[{"volume":0.3,"rvol":0.1}]',
  'a JSON null': 'null',
  'a JSON number': '0.3',
  'a JSON string': '"{\\"volume\\":0.3}"',
  'JSON true': 'true',
  'only the volume half': '{"volume":0.3}',
  'only the rvol half': '{"rvol":0.1}',
  'both keys present but both null': '{"volume":null,"rvol":null}',
  'both present as strings': '{"volume":"0.3","rvol":"0.1"}',
  'volume as a boolean': '{"volume":true,"rvol":0.1}',
  'rvol as a boolean': '{"volume":0.3,"rvol":false}',
  'volume as an array': '{"volume":[0.3],"rvol":0.1}',
  'rvol as a nested object': '{"volume":0.3,"rvol":{"share":0.1}}',
  'a future schema': '{"price":0.7,"volumePane":0.3,"rvolPane":0.1}',
  'renamed keys': '{"vol":0.3,"relativeVolume":0.1}',
  // JSON.parse accepts 1e999 and hands back Infinity, which is the trap a number-shaped payload sets.
  'volume overflowing to Infinity': '{"volume":1e999,"rvol":0.1}',
  'rvol overflowing to Infinity': '{"volume":0.3,"rvol":1e999}',
  'both overflowing to Infinity': '{"volume":1e999,"rvol":1e999}',
  // Not representable in JSON at all, so this is corruption rather than a value.
  'a literal NaN': '{"volume":NaN,"rvol":0.1}',
  'a literal Infinity': '{"volume":Infinity,"rvol":0.1}',
  // A UTF-8 BOM is not legal leading whitespace in JSON, so this must fail to parse, not parse.
  'a leading byte-order mark': '\uFEFF{"volume":0.3,"rvol":0.1}',
};

/** Payloads that ARE recognisably a pair, and must therefore be repaired rather than discarded. */
const OUT_OF_RANGE: Record<string, string> = {
  'both absurdly large': '{"volume":99,"rvol":99}',
  'both negative': '{"volume":-4,"rvol":-4}',
  'one negative': '{"volume":-0.3,"rvol":0.1}',
  'negative zero': '{"volume":-0,"rvol":-0}',
  'both exactly half the chart': '{"volume":0.5,"rvol":0.5}',
  'sum greater than the whole': '{"volume":0.9,"rvol":0.9}',
  'exactly the maximum allowed': '{"volume":0.5,"rvol":0.35}',
  'one past the maximum': '{"volume":0.5000000001,"rvol":0.3500000001}',
  'both zero': '{"volume":0,"rvol":0}',
  'volume zero, rvol normal': '{"volume":0,"rvol":0.1}',
  'underflowing to zero': '{"volume":1e-999,"rvol":1e-999}',
  'a millionth of the chart': '{"volume":0.000001,"rvol":0.000001}',
  'a millionth short of half': '{"volume":0.4999999,"rvol":0.35}',
  // A hand-edited file can easily contain a duplicated key. Last one wins, as JSON specifies.
  'a duplicated volume key': '{"volume":0.5,"volume":0.2,"rvol":0.1}',
  'extra unknown keys alongside a good pair': '{"volume":0.2,"rvol":0.1,"legacy":99,"v":4}',
  'key order reversed': '{"rvol":0.1,"volume":0.2}',
  'surrounded by whitespace': '  \n\t {"volume":0.2,"rvol":0.1}  \n',
  'a megabyte of leading digits': '9'.repeat(1_000_000) + '{"volume":0.2,"rvol":0.1}',
};

describe('unreadable store contents fall back to the shipped defaults', () => {
  for (const [name, payload] of Object.entries(UNREADABLE)) {
    it(`refuses ${name}`, () => {
      const storage =
        payload === undefined ? memoryStorage() : memoryStorage({ [PANE_SIZES_STORAGE_KEY]: payload });
      expect(loadPaneShares(storage), name).toBeNull();
      expect(resolvePaneShares(storage), name).toEqual(DEFAULTS);
    });
  }

  it('the sanitizer itself refuses them, before storage is even involved', () => {
    // `resolvePaneShares` reaching the defaults could also mean the loader threw and was caught.
    // Checking the sanitizer directly pins the decision to the place the decision belongs. Only the
    // payloads that are valid JSON are worth feeding it -- the rest never survive `JSON.parse`, which
    // is the loader's job to absorb and is covered above.
    let parsed = 0;
    for (const [name, payload] of Object.entries(UNREADABLE)) {
      if (typeof payload !== 'string') continue;
      let value: unknown;
      try {
        value = JSON.parse(payload) as unknown;
      } catch {
        continue;
      }
      expect(sanitizePaneShares(value), name).toBeNull();
      parsed += 1;
    }
    expect(parsed).toBeGreaterThanOrEqual(15);
    // And it is total: it cannot throw on anything at all, including non-objects.
    for (const input of [undefined, null, 0, 1, '', 'x', true, [], [0.1], () => 0.1, Symbol('x'), 10n]) {
      expect(() => sanitizePaneShares(input)).not.toThrow();
      expect(sanitizePaneShares(input)).toBeNull();
    }
  });

  it('a prototype-pollution attempt cannot reach Object.prototype', () => {
    const storage = memoryStorage({
      [PANE_SIZES_STORAGE_KEY]: '{"volume":0.2,"rvol":0.1,"__proto__":{"polluted":true}}',
    });
    const resolved = resolvePaneShares(storage);
    expect(resolved.volume).toBeCloseTo(0.2, 9);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('storage that throws on read is a missing value, not a crash', () => {
    const hostile: PaneStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(loadPaneShares(hostile)).toBeNull();
    expect(resolvePaneShares(hostile)).toEqual(DEFAULTS);
  });

  it('no storage at all is a missing value, not a crash', () => {
    expect(loadPaneShares(null)).toBeNull();
    expect(resolvePaneShares(null)).toEqual(DEFAULTS);
  });
});

describe('out-of-range store contents are repaired, and still render a chart', () => {
  for (const [name, payload] of Object.entries(OUT_OF_RANGE)) {
    it(`repairs ${name}`, () => {
      const resolved = resolvePaneShares(fromDisk(payload));

      // A repaired pair is always two finite, non-negative numbers that leave price its guarantee.
      expect(Number.isFinite(resolved.volume), name).toBe(true);
      expect(Number.isFinite(resolved.rvol), name).toBe(true);
      expect(resolved.volume, name).toBeGreaterThanOrEqual(0);
      expect(resolved.rvol, name).toBeGreaterThanOrEqual(0);
      expect(resolved.volume, name).toBeLessThanOrEqual(0.5);
      expect(resolved.rvol, name).toBeLessThanOrEqual(0.35);
      expect(resolved.volume + resolved.rvol, name).toBeLessThanOrEqual(1 - MIN_PRICE_SHARE + 1e-9);

      // And at EVERY height the chart can be, including ones too short for three panes, the layout
      // is still drawable: a positive price plot, both panes at or above their hard minimums, and
      // nothing overlapping or left over.
      for (const height of [0, 1, 23, 24, 60, 88, 120, 200, 320, 486, 618, 900, 1400, 100000]) {
        const layout = volumePaneHeights(height, true, resolved);
        const budget = paneBudget(height);
        const at = `${name} @${height}`;
        expect(layout.plot, at).toBeGreaterThan(0);
        expect(layout.volume, at).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
        expect(layout.rvol, at).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
        expect(layout.volume, at).toBeLessThanOrEqual(VOLUME_PANE_MAX);
        expect(layout.rvol, at).toBeLessThanOrEqual(RVOL_PANE_MAX);
        for (const value of [layout.plot, layout.volume, layout.rvol, layout.reserved]) {
          expect(Number.isFinite(value), at).toBe(true);
        }
        // Overflow past the budget is possible, and is bounded: it can never exceed the case where
        // both panes sit on their READABILITY floors and price keeps its single pixel. That is the
        // documented outcome for a chart too short to hold three panes -- `volumePaneHeights` says
        // outright that below a hard minimum a pane stops being a pane, and that if the price
        // guarantee still cannot be met then price loses rather than the panes being deleted.
        expect(layout.plot + layout.reserved, at).toBeLessThanOrEqual(
          Math.max(budget, VOLUME_PANE_MIN + RVOL_PANE_MIN + 1)
        );
        // And on any chart tall enough to be a chart, the three panes fill the budget exactly: no
        // gap, no overlap, and the volume pane's share of it is the share that was stored.
        if (height >= 320) {
          expect(layout.plot + layout.reserved, at).toBe(budget);
        }
      }
    });
  }

  it('a share of exactly zero means "as little as the height allows", not "no pane"', () => {
    const zero = normalizePaneShares({ volume: 0, rvol: 0 });
    expect(zero).toEqual({ volume: 0, rvol: 0 });
    const roomy = volumePaneHeights(618, true, zero);
    expect(roomy.volume).toBe(VOLUME_PANE_MIN);
    expect(roomy.rvol).toBe(RVOL_PANE_MIN);
    // And price gets all the rest, rather than the panes being deleted.
    expect(roomy.plot).toBe(paneBudget(618) - VOLUME_PANE_MIN - RVOL_PANE_MIN);
  });
});

describe('whatever goes in, what comes out of storage is renderable', () => {
  // The `undefined` entry means "no key at all", which is covered above; here every payload is a
  // real string, because that is what a store can actually contain.
  const hostile = [...Object.values(UNREADABLE), ...Object.values(OUT_OF_RANGE)].filter(
    (payload): payload is string => typeof payload === 'string'
  );
  expect(hostile.length).toBe(Object.keys(UNREADABLE).length + Object.keys(OUT_OF_RANGE).length - 1);

  it('normalises on write, so the store never contains an unrenderable pair', () => {
    for (const candidate of [
      { volume: 99, rvol: 99 },
      { volume: -4, rvol: -4 },
      { volume: 0.9, rvol: 0.9 },
      { volume: 0, rvol: 0 },
      { volume: 0.5, rvol: 0.35 },
      { volume: Number.NaN, rvol: 0.1 },
      { volume: Number.POSITIVE_INFINITY, rvol: 0.1 },
      { volume: Number.NEGATIVE_INFINITY, rvol: 0.1 },
    ]) {
      const storage = memoryStorage();
      savePaneShares(candidate as { volume: number; rvol: number }, storage);
      const raw = storage.data.get(PANE_SIZES_STORAGE_KEY)!;
      // Whatever is written must itself be JSON with two finite numbers in range.
      const parsed = JSON.parse(raw) as { volume: number; rvol: number };
      expect(Number.isFinite(parsed.volume)).toBe(true);
      expect(Number.isFinite(parsed.rvol)).toBe(true);
      expect(parsed.volume).toBeGreaterThanOrEqual(0);
      expect(parsed.rvol).toBeGreaterThanOrEqual(0);
      expect(parsed.volume + parsed.rvol).toBeLessThanOrEqual(1 - MIN_PRICE_SHARE + 1e-9);
      // And it round-trips: what comes back out renders a chart.
      const back = resolvePaneShares(storage);
      const layout = volumePaneHeights(618, true, back);
      expect(layout.plot).toBeGreaterThan(0);
      expect(layout.volume).toBeGreaterThanOrEqual(VOLUME_PANE_HARD_MIN);
      expect(layout.rvol).toBeGreaterThanOrEqual(RVOL_PANE_HARD_MIN);
    }
  });

  it('a full restart cycle over every hostile payload lands on a drawable chart', () => {
    for (const payload of hostile) {
      const reopened = resolvePaneShares(fromDisk(payload));
      const layout = volumePaneHeights(486, true, reopened);
      expect(Number.isFinite(reopened.volume), payload.slice(0, 40)).toBe(true);
      expect(Number.isFinite(reopened.rvol), payload.slice(0, 40)).toBe(true);
      expect(layout.plot, payload.slice(0, 40)).toBeGreaterThan(0);
      expect(layout.plot + layout.reserved, payload.slice(0, 40)).toBeLessThanOrEqual(paneBudget(486));
    }
  });

  it('clearing the store is indistinguishable from never having saved', () => {
    const storage = memoryStorage();
    savePaneShares({ volume: 0.3515037593984962, rvol: 0.056155507559395246 }, storage);
    expect(resolvePaneShares(storage).volume).toBeCloseTo(0.3515037593984962, 9);
    expect(clearPaneShares(storage)).toBe(true);
    expect(resolvePaneShares(storage)).toEqual(DEFAULTS);
    // The defaults render the layout the app opens with.
    expect(volumePaneHeights(486, true, resolvePaneShares(storage)).plot).toBe(352);
  });
});
