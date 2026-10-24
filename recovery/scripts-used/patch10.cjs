const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

const idxs = [];
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].includes('Add refused: the sequence already has')) idxs.push(i);
}
if (idxs.length !== 2) {
  console.error('expected 2, found ' + idxs.length);
  process.exit(1);
}

// The SECOND (doublePosition) gets the "N/2 adds" phrasing and keeps the operator reason.
lines[idxs[1]] =
  "          reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count.${reason ? ` Request: ${reason}.` : ''}`,";

fs.writeFileSync(p, lines.join('\n'), 'utf8');
console.log('Fixed the doublePosition add-limit reason');
