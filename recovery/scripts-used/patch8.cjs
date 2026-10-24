const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// The manual DOUBLE takes an optional operator-facing reason.
const oldSig = `  doublePosition(symbol: string, atMs?: number): readonly ExecutionEvent[] {`;
const newSig = `  doublePosition(symbol: string, atMs?: number, reason?: string): readonly ExecutionEvent[] {`;
if (!c.includes(oldSig)) {
  console.error('DOUBLE SIG NOT FOUND');
  process.exit(1);
}
c = c.replace(oldSig, newSig);

const oldLimitReason = "reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count.`,";
const newLimitReason = "reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count.${reason ? ` Request: ${reason}.` : ''}`,";
if (!c.includes(oldLimitReason)) {
  console.error('DOUBLE LIMIT REASON NOT FOUND');
  process.exit(1);
}
c = c.replace(oldLimitReason, newLimitReason);

fs.writeFileSync(p, c, 'utf8');
console.log('doublePosition now takes an optional operator reason');
