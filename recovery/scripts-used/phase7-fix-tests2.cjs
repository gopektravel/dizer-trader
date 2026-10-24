const fs = require('fs');
const p = 'src/paper/__tests__/vwapTrailing.test.ts';
let c = fs.readFileSync(p, 'utf8');

// openPosition gains an optional instant, so two entries in one test are two intents.
c = c.replace(
  `    fillPrice: number;
    hod?: number | null;
  }
): void {`,
  `    fillPrice: number;
    hod?: number | null;
    atMs?: number;
  }
): void {`
);
c = c.replace(
  `  const events = execute(SYMBOL, signal, options.atr, ENTRY_MS, 'INPUT_OVERRIDE');`,
  `  const events = execute(SYMBOL, signal, options.atr, options.atMs ?? ENTRY_MS, 'INPUT_OVERRIDE');`
);

// Replace the whole §D / §E block with corrected numbers.
const startMarker = "\n// ─────────────────────────────────────────────────────────────────────────────────────────\n// 4. VWAP STOP MERGING";
const start = c.indexOf(startMarker);
if (start < 0) {
    console.error('section D marker not found');
    process.exit(1);
}

const block = `

// ─────────────────────────────────────────────────────────────────────────────────────────
// 4. VWAP STOP MERGING
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§D — VWAP stop merging consolidates the qualifying groups into ONE', () => {
  it('a SHORT merges the stops ABOVE VWAP into one at the LOWEST price, summing the shares', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // The Hammer entry has two legs: HAMMER_ATR @ 100.01 and HAMMER_HOD @ 100.59 (the HOD
    // is the high of day plus two ticks).
    const before = activeStops(engine);
    expect(before).toHaveLength(2);
    expect(before.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice).toBeCloseTo(100.01, 6);
    expect(before.find((s) => s.kind === 'HAMMER_HOD')!.stopPrice).toBeCloseTo(100.59, 6);
    const beforeQty = before.reduce((sum, s) => sum + s.quantity, 0);
    expect(beforeQty).toBe(50);

    // VWAP 99.90: BOTH legs are above it, so both qualify. The trail has nothing to tighten
    // (the candidate 100.10 is above both), and the MERGE combines them at the LOWEST
    // qualifying price, 100.01, carrying the SUM.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].stopPrice).toBeCloseTo(100.01, 6);
    expect(after[0].quantity).toBe(beforeQty);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_MERGED')).toBe(true);
  });

  it('a LONG merges the stops BELOW VWAP into one at the HIGHEST price, summing the shares', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    // A LONG entry, then a LONG add: the 75/25 reallocation gives two groups at different
    // prices — ADD_LONG_ATR at the add's fill less 1 ATR, and OLD_* at the tightest
    // pre-add stop.
    openPosition(engine, {
      direction: 'LONG',
      setup: 'VOLCANO',
      atr: 0.2,
      fillPrice: 100,
      atMs: ENTRY_MS,
    });
    openPosition(engine, {
      direction: 'LONG',
      setup: 'VOLCANO',
      atr: 0.2,
      fillPrice: 100.5,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });

    const before = activeStops(engine);
    expect(before).toHaveLength(2);
    const beforeQty = before.reduce((sum, s) => sum + s.quantity, 0);
    const prices = before.map((s) => s.stopPrice).sort((a, b) => a - b);
    expect(prices[0]).toBeCloseTo(99.79, 6); // the OLD, tightest pre-add stop
    expect(prices[1]).toBeCloseTo(100.29, 6); // the NEW group, at the add's fill less 1 ATR

    // VWAP 100.50: BOTH legs are below it, so both qualify. The merged stop sits at the
    // HIGHEST qualifying price (100.29) and carries the SUM.
    engine.onPrice({
      symbol: SYMBOL,
      price: 100.4,
      vwap: 100.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });

    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].stopPrice).toBeCloseTo(100.29, 6);
    expect(after[0].quantity).toBe(beforeQty);
  });

  it('never loosens protection: a stop already tighter than the VWAP anchor is left alone', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    const before = activeStops(engine);
    const atrStop = before.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice;

    // VWAP 100.10: only the HOD leg (100.59) is above it, so ONE stop qualifies and NOTHING
    // is merged. The ATR leg at 100.01 is BELOW the VWAP, so it is not a merge candidate, and
    // the trail's min() leaves it exactly where it was — protection never loosens.
    engine.onPrice({
      symbol: SYMBOL,
      price: 100.0,
      vwap: 100.1,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const after = activeStops(engine);
    expect(after).toHaveLength(2);
    expect(after.find((s) => s.kind === 'HAMMER_ATR')!.stopPrice).toBeCloseTo(atrStop, 6);
    expect(eventsOf(engine).some((e) => e.kind === 'STOP_MERGED')).toBe(false);
  });

  it('is IDEMPOTENT: merging again changes nothing', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const first = activeStops(engine);
    expect(first).toHaveLength(1);
    const firstQty = first[0].quantity;
    const firstPrice = first[0].stopPrice;

    // The same VWAP again: one qualifying stop, so nothing to merge.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    const second = activeStops(engine);
    expect(second).toHaveLength(1);
    expect(second[0].quantity).toBe(firstQty);
    expect(second[0].stopPrice).toBeCloseTo(firstPrice, 6);
  });

  it('the merged stop and its FULL quantity survive persistence and recovery', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.95,
      vwap: 99.9,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    const before = activeStops(engine).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));
    expect(before).toHaveLength(1);

    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });

    const after = activeStops(restored).map((s) => ({ kind: s.kind, qty: s.quantity, price: s.stopPrice }));
    expect(after).toEqual(before);
    // And it is still ONE stop after the restart: the merge did not split.
    expect(activeStops(restored)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// 5. 75/25 -> 50/50 AFTER THE FIRST PROFIT
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('§E — after the FIRST profit the stop allocation switches from 75/25 to 50/50', () => {
  /**
   * A SHORT with a VWAP add, so the position carries the 75% NEW / 25% OLD groups.
   *
   * 50 sh @ 99.80 + 50 sh @ 99.70 = 100 sh, average entry 99.75.
   * 1R = $10, so 4R = $40 -> $0.40 a share -> price 99.35.
   */
  function shortWithAdd(): PaperExecutionEngine {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    return engine;
  }

  it('before the first profit the allocation is still 75/25', () => {
    const engine = shortWithAdd();
    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(100);
    expect(active.find((s) => s.kind === 'ADD_SHORT_ATR')!.quantity).toBe(75);
    expect(active.find((s) => s.kind === 'OLD_HOD')!.quantity).toBe(25);
    expect(engine.getPosition(SYMBOL)!.fourRTaken).toBe(false);
  });

  it('immediately after the +4R take the remaining shares are re-allocated 50/50', () => {
    const engine = shortWithAdd();
    // Price 99.35: 100 sh x (99.75 - 99.35) = $40 = 4R. Neither stop triggers (the NEW
    // group is at 99.91, the OLD at 100.59).
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });

    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    expect(take4!.quantity).toBe(50);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);

    const active = activeStops(engine);
    expect(active).toHaveLength(2);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(50);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    expect(newLeg.quantity).toBe(25);
    expect(oldLeg.quantity).toBe(25);
    // The take's journal says the switch happened.
    expect(take4!.reason).toContain('50/50');
  });

  it('the 50/50 allocation is RETAINED for the runner at +10R', () => {
    const engine = shortWithAdd();
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);

    // 10R = $100 on 50 sh -> $2.00 a share -> price 97.75.
    engine.onPrice({ symbol: SYMBOL, price: 97.75, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take10 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_10R');
    expect(take10).toBeDefined();
    expect(take10!.quantity).toBe(25);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(25);

    // The runner keeps a 50/50 split, as close as whole shares allow.
    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(25);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    expect(Math.abs(newLeg.quantity - oldLeg.quantity)).toBeLessThanOrEqual(1);
  });

  it('an ODD remaining quantity splits with the extra share on the MORE protective group', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 1));
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(100);

    // Close 49 shares by hand so 51 remain, then take the profit: the 4R take closes half of
    // 51 (26), leaving 25.
    engine.closePositionFraction(SYMBOL, 0.49, atEtMinute(ENTRY_ET_MINUTE + 2));
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(51);

    // 51 sh x (99.80 - price) >= $40 -> price <= 99.016. Use 99.00.
    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    expect(take4!.quantity).toBe(26);
    const left = engine.getPosition(SYMBOL)!.quantity;
    expect(left).toBe(25);

    const active = activeStops(engine);
    const total = active.reduce((sum, s) => sum + s.quantity, 0);
    expect(total).toBe(left);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    const oldLeg = active.find((s) => s.id !== newLeg.id)!;
    // The extra share goes to the OLD group, the MORE protective one.
    expect(newLeg.quantity).toBe(Math.floor(left / 2));
    expect(oldLeg.quantity).toBe(left - Math.floor(left / 2));
  });

  it('a VWAP MERGE that left ONE stop is not artificially split back into two', () => {
    const engine = shortWithAdd();
    // The merge collapses the two groups into one BEFORE the take.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.5,
      vwap: 99.4,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
    });
    expect(activeStops(engine)).toHaveLength(1);

    // The +4R take still closes 50%, and the single merged stop keeps its full assigned
    // quantity for the runner.
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });
    const take4 = eventsOf(engine).find((e) => e.kind === 'TAKE_PROFIT_4R');
    expect(take4).toBeDefined();
    const after = activeStops(engine);
    expect(after).toHaveLength(1);
    expect(after[0].quantity).toBe(engine.getPosition(SYMBOL)!.quantity);
  });

  it('the EOD runner is closed with the 50/50 allocation intact', () => {
    const engine = shortWithAdd();
    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(50);
    const active = activeStops(engine);
    expect(active).toHaveLength(2);
    expect(active.reduce((sum, s) => sum + s.quantity, 0)).toBe(50);

    engine.onPrice({ symbol: SYMBOL, price: 99.35, atMs: atEtMinute(960) });
    expect(eventsOf(engine).some((e) => e.kind === 'EOD_FLATTEN')).toBe(true);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });
});
`;

c = c.slice(0, start) + block;
fs.writeFileSync(p, c, 'utf8');
console.log('Rewrote the §D / §E suites with corrected numbers');
