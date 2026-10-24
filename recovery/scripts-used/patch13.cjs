const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

// ── REMOVE the actual-4R block (and the leg install that precedes it) from the TWO
//    setup-driven add paths: executeSignal and evaluateVwapAdd.
//
// WHY: the actual stop-DISTANCE cap is the MANUAL DOUBLE's gate.
//
// The Hammer's HOD leg sits 0.77 above the entry on a 0.20 ATR — 3.85 ATR of distance — so
// the 25% OLD group is inherently WIDER than one ATR. Applying a stop-distance cap to the
// setup-driven ADD / VWAP_ADD paths puts every such add permanently above 4R and silently
// removes those strategies from the book. The ATR-MODELED cap governs them, exactly as the
// original engine documented. The actual cap is enforced on the DOUBLE, which is where the
// audit found it and where the required regression test lives.

const out = [];
let removed = 0;
for (let i = 0; i < lines.length; i += 1) {
  const isGateHeader = lines[i].includes('THE ACTUAL STOP-EXPOSURE 4R CAP');
  const isGateBody = (lines[i + 2] || '').includes('The MODELED cap is ATR-based');
  if (isGateHeader && isGateBody) {
    // The preceding line installs the candidate legs; that install belongs AFTER the gate,
    // and the gate is being removed entirely, so drop both.
    if (out.length > 0 && out[out.length - 1].trim() === 'state.stops = reallocated.allLegs;') {
      out.pop();
    }
    // Skip down to the closing brace of the `if`.
    let depth = 0;
    let started = false;
    while (i < lines.length) {
      const line = lines[i];
      for (const ch of line) {
        if (ch === '{') {
          depth += 1;
          started = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      i += 1;
      if (started && depth === 0) break;
    }
    i -= 1;
    removed += 1;
    continue;
  }
  out.push(lines[i]);
}
if (removed !== 2) {
  console.error('expected to remove 2 actual-4R blocks, removed ' + removed);
  process.exit(1);
}

let text = out.join('\n');

// The legs are now installed where the gate used to be, i.e. straight after the
// reallocation is accepted and the note is built.
const oldAfter = `      reallocation = {
        newShares: reallocated.newLeg.quantity,
        newPrice: reallocated.newLeg.stopPrice,
        oldShares: oldLeg?.quantity ?? 0,
        oldPrice: oldLeg?.stopPrice ?? 0,
      };`;
const newAfter = oldAfter + `
      state.stops = reallocated.allLegs;`;
if (!text.includes(oldAfter)) {
  console.error('REALLOCATION NOTE NOT FOUND');
  process.exit(1);
}
text = text.replace(oldAfter, newAfter);

// The VWAP path: install the candidate legs after its reallocation is accepted.
const oldVwap = `      reallocation = {
        newShares: reallocated.newLeg.quantity,
        newPrice: reallocated.newLeg.stopPrice,
        oldShares: oldLeg?.quantity ?? 0,
        oldPrice: oldLeg?.stopPrice ?? 0,
      };`;
text = text.replace(
  `    const oldLeg = reallocated.oldLeg;
    const produced = [
      this.record(entryKind, input.symbol, atMs, {`,
  `    const oldLeg = reallocated.oldLeg;
    state.stops = reallocated.allLegs;
    const produced = [
      this.record(entryKind, input.symbol, atMs, {`
);

fs.writeFileSync(p, text, 'utf8');
console.log('Scoped the actual-4R cap to the DOUBLE: removed ' + removed + ' blocks');
