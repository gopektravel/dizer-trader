const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// 1) The take reason names the DYNAMIC 1R.
const oldReason = "reached ${target.r}R (+$${threshold.toFixed(2)} on a $${baseRisk.toFixed(2)} base risk \u2014 R is the configured base risk, unaffected by the number of entries).";
const newReason = "reached ${target.r}R (+$${threshold.toFixed(2)} on a $${baseRisk.toFixed(2)} dynamic 1R at the moment of the take \u2014 R is the configured base risk, unaffected by the number of entries).";
if (!c.includes(oldReason)) {
  console.error('TAKE REASON NOT FOUND');
  process.exit(1);
}
c = c.replace(oldReason, newReason);

// 2) The failed-attempt counter counts HAMMER_* legs only \u2014 the ORIGINAL rule, and the
//    reason the \u00a718 VWAP limitation exists.
const oldFailed = `  private markAttemptFailed(state: SymbolState, leg: StopLeg): HammerAttemptState | null {
    if (state.stoppedSinceEntry) return null;
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);
    const setup = lot?.setup;
    if (setup !== 'HAMMER') return null;
    const keyLevelId = lot?.keyLevelId;
    if (!keyLevelId) return null;`;

const newFailed = `  private markAttemptFailed(state: SymbolState, leg: StopLeg): HammerAttemptState | null {
    if (state.stoppedSinceEntry) return null;
    // ONLY A HAMMER LEG COUNTS. A VWAP leg (or the 75/25 NEW/OLD groups) is not a Hammer
    // leg, and a stop-out on one does not consume a Hammer failed attempt. That is the
    // \u00a718 limitation, deliberately unchanged.
    if (!leg.kind.startsWith('HAMMER')) return null;
    const lot = state.lots.find((l) => l.id === leg.sourceLotId);
    const setup = lot?.setup;
    if (setup !== 'HAMMER') return null;
    const keyLevelId = lot?.keyLevelId;
    if (!keyLevelId) return null;`;

if (!c.includes(oldFailed)) {
  console.error('MARK FAILED NOT FOUND');
  process.exit(1);
}
c = c.replace(oldFailed, newFailed);

fs.writeFileSync(p, c, 'utf8');
console.log('Applied take-reason and failed-attempt patches');
