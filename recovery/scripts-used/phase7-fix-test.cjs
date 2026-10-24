const fs = require('fs');
const p = 'src/paper/__tests__/vwapTrailing.test.ts';
let c = fs.readFileSync(p, 'utf8');

// Replace the whole "a stop still executes after a trailing" test.
const startMarker = "  it('a stop still executes after a trailing, with FIFO realized P&L', () => {";
const endMarker = "  it('the trailed stop prices and the runner survive persistence and recovery', () => {";
const start = c.indexOf(startMarker);
const end = c.indexOf(endMarker);
if (start < 0 || end < 0) {
    console.error('markers not found: start=' + start + ' end=' + end);
    process.exit(1);
}

const replacement = `  it('a stop still executes after a trailing, with FIFO realized P&L', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openPosition(engine, { direction: 'SHORT', atr: 0.2, fillPrice: 99.8, hod: 100.57 });

    // Trail the ATR leg down to 99.71.
    engine.onPrice({
      symbol: SYMBOL,
      price: 99.6,
      vwap: 99.5,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
    });
    // The VWAP MERGE consolidated the two groups into ONE stop carrying all 50 shares.
    const merged = activeStops(engine);
    expect(merged).toHaveLength(1);
    expect(merged[0].stopPrice).toBeCloseTo(99.71, 6);
    const mergedQty = merged[0].quantity;
    expect(mergedQty).toBe(50);

    // Walk the price up to the merged stop: it fills, and it closes the whole position.
    // A SHORT bought back at 99.71 against a 99.80 sell is a GAIN of 0.09 a share, because the
    // trailing stop has moved into profit and locks it in.
    const realizedBefore = engine.getSnapshot().realizedPnlUSD;
    engine.onPrice({ symbol: SYMBOL, price: 99.71, atMs: atEtMinute(ENTRY_ET_MINUTE + 2) });
    const stop = eventsOf(engine).find((e) => e.kind === 'FULL_STOP' || e.kind === 'PARTIAL_STOP');
    expect(stop).toBeDefined();
    expect(stop!.quantity).toBe(mergedQty);
    const perShare = 99.8 - 99.71;
    expect(stop!.realizedPnLAfter! - stop!.realizedPnLBefore!).toBeCloseTo(perShare * mergedQty, 6);
    expect(engine.getSnapshot().realizedPnlUSD - realizedBefore).toBeCloseTo(perShare * mergedQty, 6);
    expect(engine.getPosition(SYMBOL)).toBeNull();
  });

`;

c = c.slice(0, start) + replacement + c.slice(end);

// Fix the literal \\u2014 escape that a previous patch wrote into a comment.
c = c.split('\\u2014').join('\u2014');

fs.writeFileSync(p, c, 'utf8');
console.log('Updated the trailing-stop execution test and fixed the comment escape');
