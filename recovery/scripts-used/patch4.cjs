const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// The failed-attempt counter is attributed through the STOP'S SOURCE LOT, exactly as the
// original engine did. The leg KIND is not the discriminator: a re-entry's own 1-ATR leg
// still belongs to a Hammer lot, and stopping THAT lot out IS a failed Hammer attempt.
const oldFailed = `    // ONLY A HAMMER LEG COUNTS. A VWAP leg (or the 75/25 NEW/OLD groups) is not a Hammer
    // leg, and a stop-out on one does not consume a Hammer failed attempt. That is the
    // \u00a718 limitation, deliberately unchanged.
    if (!leg.kind.startsWith('HAMMER')) return null;
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);`;
const newFailed = `    // The attempt is attributed through the STOP'S SOURCE LOT. A leg that protects a
    // Hammer lot is a Hammer attempt, whichever group the 75/25 reallocation put it in.
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);`;
if (!c.includes(oldFailed)) {
  console.error('FAILED BLOCK NOT FOUND');
  process.exit(1);
}
c = c.replace(oldFailed, newFailed);
fs.writeFileSync(p, c, 'utf8');
console.log('Reverted to the source-lot attribution');
