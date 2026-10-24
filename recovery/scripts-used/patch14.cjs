const fs = require('fs');
const p = 'src/paper/__tests__/riskModelAudit.test.ts';
let c = fs.readFileSync(p, 'utf8');

// The regression the 75/25 audit asked for: a case where the ATR-MODELED cap PASSES but the
// ACTUAL stop-exposure cap FAILS. The add must be refused ATOMICALLY — the position, the
// stops and the add count all stay exactly as they were.
const anchor = `describe('§6 — stops: Hammer 50/50 preserved; VWAP trailing = 1 observed ATR', () => {`;

const newBlock = `describe('§5b — the ACTUAL stop-exposure 4R cap is enforced on the DOUBLE', () => {
  it('refuses an add whose MODELED risk passes but whose ACTUAL stop exposure does not', () => {
    // 1R = $10 (\\$1,000 balance, 1%), ATR 0.2 -> 50 shares, 4R = \\$40.
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });

    // The Hammer's HOD leg sits at 100.57 — 0.77 above the 99.80 fill, i.e. 3.85 ATR of
    // distance. Walking the price DOWN to 99.10 puts the fill 1.47 from that leg without
    // touching a stop (the ATR leg is at 100.01) and without firing a take (the 4R take
    // needs 99.00 or lower).
    engine.onPrice({ symbol: SYMBOL, price: 99.1, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    const before = engine.getPosition(SYMBOL)!;
    expect(before.quantity).toBe(50);

    // The DOUBLE: modeled risk afterwards is 100 sh x 0.2 = \\$20, well inside the \\$40
    // 4R cap — the MODELED cap PASSES.
    const modeledAfter = 100 * 0.2;
    const modeled4R = 4 * engine.currentRUSD();
    expect(modeledAfter).toBeLessThanOrEqual(modeled4R);

    // But the 75/25 reallocation puts 25% of the position on the wide HOD leg, so the
    // ACTUAL loss if every share hit its own stop is 75 x 0.21 + 25 x 1.47 = \\$52.50 —
    // ABOVE the \\$40 cap. The add must be refused.
    const refused = engine.doublePosition(SYMBOL, atEtMinute(ENTRY_ET_MINUTE + 2));
    expect(refused.some((e) => e.reasonCode === 'ADD_ACTUAL_4R_EXCEEDED')).toBe(true);

    // ATOMIC: the position, its stops and the add count are exactly as they were.
    const after = engine.getPosition(SYMBOL)!;
    expect(after.quantity).toBe(50);
    expect(engine.getAddCount(SYMBOL)).toBe(0);
    expect(after.stops.filter((s) => s.active).map((s) => s.kind).sort()).toEqual([
      'HAMMER_ATR',
      'HAMMER_HOD',
    ]);
  });
});

${anchor}`;

if (!c.includes(anchor)) {
  console.error('ANCHOR NOT FOUND');
  process.exit(1);
}
c = c.replace(anchor, newBlock);

fs.writeFileSync(p, c, 'utf8');
console.log('Added the modeled-passes / actual-fails regression test');
