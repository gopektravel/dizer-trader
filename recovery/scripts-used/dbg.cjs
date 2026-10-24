const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');
const needle = '    this.events.push(event);';
const inject =
  '    this.events.push(event);\n' +
  "    if (kind === 'NO_TRADE') console.log('[DBG NO_TRADE]', symbol, event.reasonCode, String(event.reason || '').slice(0, 200));";
if (!c.includes(needle)) {
  console.error('not found');
  process.exit(1);
}
c = c.replace(needle, inject);
fs.writeFileSync(p, c, 'utf8');
console.log('instrumented');
