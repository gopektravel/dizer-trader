const fs = require('fs');
const path = require('path');
const file = process.argv[2];
const d = fs.readFileSync(file, 'utf8');

function show(label, marker, before, after) {
  let i = d.indexOf(marker);
  console.log(`\n===== ${label} (idx=${i}) =====`);
  if (i === -1) return;
  console.log(d.slice(Math.max(0, i - before), i + after).replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n'));
}

show('onPrice stale body', 'isQuoteStale', 1200, 1400);
show('lastQuoteReceivedAtMs', 'lastQuoteReceivedAtMs', 400, 600);
console.log('\n\ntotal length=' + d.length);
console.log('count export class PaperExecutionEngine=' + (d.match(/export class PaperExecutionEngine/g) || []).length);
console.log('count "Advances the simulation"=' + (d.match(/Advances the simulation to a new observed price/g) || []).length);
console.log('count "resetAll("=' + (d.match(/resetAll\(/g) || []).length);
