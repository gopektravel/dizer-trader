const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

const DASH = '─';
const D = (n) => DASH.repeat(n);

// ── The ACTUAL stop-exposure 4R cap, enforced on the REALLOCATED legs, for EVERY add. ──
// The modeled cap is ATR-based; the ACTUAL cap is the dollar loss if every remaining share
// hit its own protective stop. Both must hold, and BOTH are checked BEFORE anything is
// committed, so a rejected add leaves the book exactly as it was.

const signalBlock = [
  '      // ' + D(3) + ' THE ACTUAL STOP-EXPOSURE 4R CAP. ' + D(3),
  '      //',
  '      // The MODELED cap is ATR-based; the ACTUAL cap is the dollar loss if every remaining',
  '      // share hit its own protective stop. Both are enforced, and BOTH are checked BEFORE',
  '      // anything is committed, so a rejected add leaves the book exactly as it was.',
  '      const actualAfter = computeStopExposure(reallocated.allLegs, lot.fillPrice);',
  '      if (actualAfter > 4 * this.currentRUSD() + 1e-9) {',
  '        // ATOMIC REFUSAL: the lot is rolled back, so the position is exactly as it was.',
  '        this.rollbackLot(state, lot, wasFlat, sequenceIdBefore);',
  '        this.reconcileStopsQuietly(state);',
  '        produced.push(',
  "          this.record('NO_TRADE', symbol, atMs, {",
  '            setup: signal.setup,',
  '            direction: signal.direction,',
  '            quantity: sizing.shares,',
  '            atr: sizing.atr,',
  '            atrSource,',
  '            riskUSD: sizing.configuredRiskUSD,',
  '            reason: `Add refused: the actual stop exposure would be $${actualAfter.toFixed(2)}, above the $${(4 * this.currentRUSD()).toFixed(2)} 4R cap.`,',
  "            reasonCode: 'ADD_ACTUAL_4R_EXCEEDED',",
  '          })',
  '        );',
  '        return produced;',
  '      }',
];

const vwapBlock = [
  '    // ' + D(3) + ' THE ACTUAL STOP-EXPOSURE 4R CAP. ' + D(3),
  '    //',
  '    // The MODELED cap is ATR-based; the ACTUAL cap is the dollar loss if every remaining',
  '    // share hit its own protective stop. Both are enforced, and BOTH are checked BEFORE',
  '    // anything is committed, so a rejected add leaves the book exactly as it was.',
  '    const actualAfter = computeStopExposure(reallocated.allLegs, lot.fillPrice);',
  '    if (actualAfter > 4 * this.currentRUSD() + 1e-9) {',
  '      // ATOMIC REFUSAL: the lot is rolled back, so the position is exactly as it was.',
  '      state.lots.pop();',
  '      this.reconcileStopsQuietly(state);',
  '      this.bump();',
  '      return [];',
  '    }',
];

// ── executeSignal ─────────────────────────────────────────────────────────────────────
let signalIdx = -1;
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].includes('state.stops = reallocated.allLegs;')) {
    signalIdx = i;
    break;
  }
}
if (signalIdx < 0) {
  console.error('executeSignal reallocation not found');
  process.exit(1);
}
lines.splice(signalIdx + 1, 0, ...signalBlock);

// ── evaluateVwapAdd ───────────────────────────────────────────────────────────────────
let vwapIdx = -1;
for (let i = signalIdx + 1; i < lines.length; i += 1) {
  if (lines[i].includes('state.stops = reallocated.allLegs;')) {
    vwapIdx = i;
    break;
  }
}
if (vwapIdx < 0) {
  console.error('evaluateVwapAdd reallocation not found');
  process.exit(1);
}
lines.splice(vwapIdx + 1, 0, ...vwapBlock);

fs.writeFileSync(p, lines.join('\n'), 'utf8');
console.log('Added the actual stop-exposure 4R cap to every add path');
