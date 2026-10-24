const fs = require('fs');
const p = 'src/paper/patch6.cjs';
let c = fs.readFileSync(p, 'utf8');
c = c.replace(
  /const oldOpenR = '[^']*';/,
  "const oldOpenR = 'openR: rMultiple(openPnL, this.settings.riskUSD),';"
);
c = c.replace(
  /const newOpenR = '[^']*';/,
  "const newOpenR = 'openR: rMultiple(openPnL, this.currentRUSD()),';"
);
fs.writeFileSync(p, c, 'utf8');
console.log('patched the patch');
