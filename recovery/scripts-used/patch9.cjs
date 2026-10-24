const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

// Find the two "Add refused: the sequence already has" lines.
const idxs = [];
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].includes('Add refused: the sequence already has')) idxs.push(i);
}
if (idxs.length !== 2) {
  console.error('expected 2 add-limit reasons, found ' + idxs.length);
  process.exit(1);
}

// The FIRST is inside executeSignal (no operator reason there); the SECOND is inside
// doublePosition (which DOES take one).
lines[idxs[0]] = lines[idxs[0]].replace(
  ".${reason ? ` Request: ${reason}.` : ''}`,",
  "`,"
);
if (!lines[idxs[1]].includes('${reason ? ')) {
  lines[idxs[1]] = lines[idxs[1]].replace(
    '. A full exit starts a new sequence with a fresh count.`',
    '. A full exit starts a new sequence with a fresh count.${reason ? ` Request: ${reason}.` : \'\'}`'
  );
}

fs.writeFileSync(p, lines.join('\n'), 'utf8');
console.log('Fixed the add-limit reason placement');
