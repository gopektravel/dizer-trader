const fs = require('fs');
const p = 'src/paper/__tests__/riskModelAudit.test.ts';
let c = fs.readFileSync(p, 'utf8');

// ── §6: the VWAP add now obeys the APPROVED 75/25 rule. ────────────────────────────────
// The old structure (37.5% VWAP+1ATR / 37.5% VWAP+2ATR / 25% OLD) was REMOVED by the
// audit: a VWAP add uses the SAME fill ± 1 ATR rule as every other add.
const oldSix = `  it('VWAP add uses observed ATR (uncapped) for trailing', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const addEvents = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8, // large ATR — should use observed 0.8 for trailing, not 0.50 cap
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    const add = addEvents.find((e) => e.kind === 'VWAP_ADD')!;
    expect(add).toBeDefined();
    const vwap1AtrLeg = engine.getPosition(SYMBOL)!.stops.find((s) => s.kind === 'VWAP_1ATR');
    // VWAP 99.73 + 1× observed ATR 0.8 = 100.53 → rounded to tick (0.01) = 100.53 or 100.54
    // Actual engine behavior: roundToTick rounds to nearest tick; for short stop above, rounds UP
    expect(vwap1AtrLeg?.stopPrice).toBeCloseTo(100.54, 6);
  });`;

const newSix = `  it('VWAP add uses the OBSERVED ATR (uncapped) on the ACTUAL fill, per the 75/25 rule', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine);
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const addEvents = engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.8, // large ATR — the OBSERVED 0.8 is used, not the 0.50 sizing cap
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
    });
    const add = addEvents.find((e) => e.kind === 'VWAP_ADD')!;
    expect(add).toBeDefined();
    // The NEW group's stop is at the ACTUAL ADD FILL ± 1 observed ATR — the same rule every
    // other add obeys. Fill 99.70 + 0.80 = 100.50, rounded AWAY from the fill for a SHORT
    // stop (one tick of protection) → 100.51.
    const newLeg = engine.getPosition(SYMBOL)!.stops.find((s) => s.kind === 'ADD_SHORT_ATR');
    expect(newLeg?.stopPrice).toBeCloseTo(100.51, 6);
    // The NEW group is 75% of the WHOLE position; the OLD group is the remainder.
    const active = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    const total = active.reduce((a, s) => a + s.quantity, 0);
    expect(newLeg?.quantity).toBe(Math.floor(total * 0.75));
  });`;

if (!c.includes(oldSix)) {
  console.error('SECTION 6 NOT FOUND');
  process.exit(1);
}
c = c.replace(oldSix, newSix);

// ── §9: the VWAP add's stop structure is the approved 75/25 structure. ───────────────────
const oldNine = `  it('VWAP add follows 75/25 rule: 75% split into VWAP_1ATR/VWAP_2ATR, 25% OLD most protective', () => {`;
const newNine = `  it('VWAP add follows 75/25 rule: 75% NEW at fill ± 1 ATR, 25% OLD at the most protective pre-add stop', () => {`;
if (!c.includes(oldNine)) {
  console.error('SECTION 9 TITLE NOT FOUND');
  process.exit(1);
}
c = c.replace(oldNine, newNine);

const oldNineBody = `    const activeLegs = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    // 75% NEW: two VWAP legs (VWAP_1ATR and VWAP_2ATR) at ~37.5% each
    expect(activeLegs.some((s) => s.kind === 'VWAP_1ATR')).toBe(true);
    expect(activeLegs.some((s) => s.kind === 'VWAP_2ATR')).toBe(true);
    // 25% OLD: single most protective pre-add stop (HAMMER_HOD becomes OLD_HOD)
    expect(activeLegs.some((s) => s.kind === 'OLD_HOD')).toBe(true);
    // Original Hammer legs are retired (deactivated); only the most protective becomes OLD
    expect(activeLegs.filter((s) => s.kind.startsWith('HAMMER')).reduce((a, s) => a + s.quantity, 0)).toBe(0);
    // Total shares: 75% NEW (split 37.5/37.5) + 25% OLD
    const totalQty = activeLegs.reduce((a, s) => a + s.quantity, 0);
    expect(totalQty).toBeGreaterThan(0);
  });`;

const newNineBody = `    const activeLegs = engine.getPosition(SYMBOL)!.stops.filter((s) => s.active);
    // 75% NEW: ONE group, at the actual add fill ± 1 observed ATR. Fill 99.70 + 0.20 = 99.90,
    // rounded AWAY from the fill for a SHORT stop (one tick of protection) → 99.91.
    const newLeg = activeLegs.find((s) => s.kind === 'ADD_SHORT_ATR');
    expect(newLeg).toBeDefined();
    expect(newLeg!.stopPrice).toBeCloseTo(99.91, 6);
    // The OLD VWAP ± 1ATR / ± 2ATR structure is GONE: a VWAP add uses the SAME fill ± 1ATR
    // rule as every other add.
    expect(activeLegs.some((s) => s.kind === 'VWAP_1ATR')).toBe(false);
    expect(activeLegs.some((s) => s.kind === 'VWAP_2ATR')).toBe(false);
    // 25% OLD: the single most protective pre-add stop (the Hammer HOD leg becomes OLD_HOD)
    expect(activeLegs.some((s) => s.kind === 'OLD_HOD')).toBe(true);
    // Original Hammer legs are retired (deactivated); only the most protective becomes OLD
    expect(activeLegs.filter((s) => s.kind.startsWith('HAMMER')).reduce((a, s) => a + s.quantity, 0)).toBe(0);
    // EXACTLY TWO active groups after the add: 75% NEW + 25% OLD.
    expect(activeLegs).toHaveLength(2);
    const totalQty = activeLegs.reduce((a, s) => a + s.quantity, 0);
    expect(totalQty).toBeGreaterThan(0);
    expect(newLeg!.quantity).toBe(Math.floor(totalQty * 0.75));
  });`;

if (!c.includes(oldNineBody)) {
  console.error('SECTION 9 BODY NOT FOUND');
  process.exit(1);
}
c = c.replace(oldNineBody, newNineBody);

// The §18 reconfirmation test: with the 75/25 rule there are no VWAP legs; the NEW group is
// the ADD_SHORT_ATR leg, and THAT is what the price has to spend.
const oldEighteen = `    // Spend VWAP legs
    engine.onPrice({ symbol: SYMBOL, price: 100.15, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.stops.some((s) => s.kind.startsWith('VWAP') && s.active)).toBe(false);`;
const newEighteen = `    // Spend the 75% NEW group (the ADD_SHORT_ATR leg at fill ± 1 ATR).
    engine.onPrice({ symbol: SYMBOL, price: 100.15, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.stops.some((s) => s.kind === 'ADD_SHORT_ATR' && s.active)).toBe(false);`;
if (!c.includes(oldEighteen)) {
  console.error('SECTION 18 LEGS NOT FOUND');
  process.exit(1);
}
c = c.replace(oldEighteen, newEighteen);

const oldNote = `    // NOTE: With 75/25 reallocation, VWAP legs are VWAP_1ATR/VWAP_2ATR (not HAMMER legs).
    // Current limitation: hitting VWAP legs does NOT increment Hammer failed-attempts counter
    // because processStops only increments for HAMMER_* leg kinds. This is a known limitation.
    // The reconfirmation is currently ALLOWED (not blocked) because failed attempts = 0.`;
const newNote = `    // NOTE: With the 75/25 reallocation there is no separate VWAP leg structure: the NEW
    // group is the ADD_SHORT_ATR leg at fill ± 1 ATR.
    // The reconfirmation is currently ALLOWED (not blocked) because the failed-attempt
    // counter has not reached the two-failure limit.`;
if (!c.includes(oldNote)) {
  console.error('SECTION 18 NOTE NOT FOUND');
  process.exit(1);
}
c = c.replace(oldNote, newNote);

fs.writeFileSync(p, c, 'utf8');
console.log('Updated the VWAP test expectations to the approved 75/25 rule');
