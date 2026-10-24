const fs = require('fs');
const p = 'src/paper/__tests__/vwapTrailing.test.ts';
let c = fs.readFileSync(p, 'utf8');

// (1) The second VWAP add needs a real DOWN-CROSS: the price must be ABOVE VWAP on the
//     previous tick and BELOW it now.
c = c.replace(
  `    // A fresh print ABOVE VWAP, then a cross back DOWN through it: that is the second add.
    engine.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });`,
  `    // A fresh print ABOVE VWAP, then a cross back DOWN through it: that is the second add.
    engine.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });`
);
c = c.replace(
  `      atMs: atEtMinute(ENTRY_ET_MINUTE + 2),
      atrSource: 'INPUT_OVERRIDE',
    });

    // The third action takes the modeled risk to $48`,
  `      atMs: atEtMinute(ENTRY_ET_MINUTE + 3),
      atrSource: 'INPUT_OVERRIDE',
    });

    // The third action takes the modeled risk to $48`
);

// (2) The ladder: the profit-target THRESHOLD uses the configured base risk, so the test
//     sets `riskUSD` to the same value the dynamic 1R has at that balance.
c = c.replace(
  `  // $20,000 balance at 1% -> 1R = $200; ATR 0.2 -> 1,000 shares. The ladder is
  // 1,000 -> 500 -> 250 -> a 250-share runner.
  const LADDER = { startingBalanceUSD: 20_000, riskPercent: 1 };`,
  `  // $20,000 balance at 1% -> 1R = $200; ATR 0.2 -> 1,000 shares. The ladder is
  // 1,000 -> 500 -> 250 -> a 250-share runner.
  //
  // \`riskUSD\` is set to $200 so the configured base risk and the dynamic 1R are the same
  // number here; the profit-target THRESHOLD is denominated in the configured base risk.
  const LADDER = { startingBalanceUSD: 20_000, riskPercent: 1, riskUSD: 200 };`
);

c = c.replace(
  `    // +10R: the 4R take booked +$400, so the balance is $20,400 and the CURRENT 1R is
    // $204 -> 10R = $2,040. On the 500 shares left that is $4.08 a share -> price 95.72.
    engine.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });`,
  `    // +10R: 10R = 10 x $200 = $2,000. On the 500 shares left that is $4.00 a share ->
    // price 95.80.
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });`
);

c = c.replace(
  `    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(250);`,
  `    engine.onPrice({ symbol: SYMBOL, price: 99.0, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(250);`
);

c = c.replace(
  `    engine.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(960) });`,
  `    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(960) });`
);

c = c.replace(
  `    engine.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    engine.onPrice({ symbol: SYMBOL, price: 70, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });`,
  `    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    engine.onPrice({ symbol: SYMBOL, price: 70, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });`
);

c = c.replace(
  `    openPosition(engine, { direction: 'SHWORD', atr: 0.2, fillPrice: 99.8, hod: 100.57 } as never);`,
  `    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });`
);

c = c.replace(
  `    restored.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(701) });`,
  `    restored.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(701) });`
);

// (3) The runner ladder in §C.
c = c.replace(
  `    const engine = hammerEngine({ startingBalanceUSD: 20_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // +4R: 1R = $200 -> 4R = $800. 1,000 sh needs $0.80 -> price 99.00.`,
  `    const engine = hammerEngine({ startingBalanceUSD: 20_000, riskPercent: 1, riskUSD: 200 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // +4R: 1R = $200 -> 4R = $800. 1,000 sh needs $0.80 -> price 99.00.`
);

c = c.replace(
  `    // +10R: 1R is now $204 -> 10R = $2,040 -> $4.08 a share on 500 sh -> price 95.72.
    engine.onPrice({ symbol: SYMBOL, price: 95.72, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });`,
  `    // +10R: 10R = 10 x $200 = $2,000 -> $4.00 a share on 500 sh -> price 95.80.
    engine.onPrice({ symbol: SYMBOL, price: 95.8, atMs: atEtMinute(ENTRY_ET_MINUTE + 3) });`
);

// (4) Both legs trail to the same candidate, so BOTH fill: the total realized is twice the
//     first leg's.
c = c.replace(
  `    const perShare = 99.8 - 99.71;
    expect(stop!.realizedPnLAfter! - stop!.realizedPnLBefore!).toBeCloseTo(perShare * atrQty, 6);
    expect(engine.getSnapshot().realizedPnlUSD - realizedBefore).toBeCloseTo(perShare * atrQty, 6);`,
  `    const perShare = 99.8 - 99.71;
    expect(stop!.realizedPnLAfter! - stop!.realizedPnLBefore!).toBeCloseTo(perShare * atrQty, 6);
    // BOTH legs trailed to the same candidate, so both fill: 50 shares in total.
    expect(engine.getSnapshot().realizedPnlUSD - realizedBefore).toBeCloseTo(perShare * 50, 6);
    expect(engine.getPosition(SYMBOL)!.quantity).toBe(0);`
);

fs.writeFileSync(p, c, 'utf8');
console.log('Updated the trailing/exit test expectations');
