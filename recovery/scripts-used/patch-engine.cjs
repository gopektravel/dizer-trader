const fs = require('fs');
const path = 'src/paper/engine.ts';
let content = fs.readFileSync(path, 'utf8');

// 1) Replace the 1R-gate block in executeSignal with the ADD LIMIT + MODELED 4R CAP.
const oldBlock = `    if (isAdd) {
      // \u2500\u2500\u2500 THE INCREMENTAL 1R GATE. \u2500\u2500\u2500
      //
      // The INCREMENTAL modeled risk of an add is the NEW lot's ATR applied to the WHOLE open
      // position: \`openQtyBefore \u00d7 newATR\`. It must fit inside the CURRENT 1R.
      const rNow = this.currentRUSD();
      const openQtyBefore = this.openQuantity(state);
      const incrementalModeled = openQtyBefore * sizing.atr;
      if (incrementalModeled > rNow + 1e-9) {
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            keyLevelPrice: signal.keyLevelPrice,
            quantity: sizing.shares,
            atr: sizing.atr,
            atrSource,
            riskUSD: sizing.configuredRiskUSD,
            reason: \`Add refused: the incremental modeled risk ($\${incrementalModeled.toFixed(2)} = \${openQtyBefore} sh \u00d7 ATR $\${sizing.atr.toFixed(4)}) exceeds the current 1R budget of $\${rNow.toFixed(2)}.\`,
            reasonCode: 'ADD_RISK_BUDGET_EXCEEDED',
          })
        );
        return produced;
      }

      // \u2500\u2500\u2500 THE MODELED 4R CAP. \u2500\u2500\u2500
      const modeled4R = 4 * rNow;`;

const newBlock = `    if (isAdd) {
      // \u2500\u2500\u2500 THE ADD LIMIT: maximum two position-increasing actions per sequence. \u2500\u2500\u2500
      if (state.addCount >= 2) {
        produced.push(
          this.record('NO_TRADE', symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            keyLevelPrice: signal.keyLevelPrice,
            quantity: 0,
            reason: \`Add refused: the sequence already has \${state.addCount} adds (maximum 2 per sequence). A full exit starts a new sequence with a fresh count.\`,
            reasonCode: 'ADD_LIMIT_EXCEEDED',
          })
        );
        return produced;
      }

      // \u2500\u2500\u2500 THE MODELED 4R CAP. \u2500\u2500\u2500
      const rNow = this.currentRUSD();
      const modeled4R = 4 * rNow;`;

if (!content.includes(oldBlock)) {
  console.error('BLOCK 1 NOT FOUND');
  process.exit(1);
}
content = content.replace(oldBlock, newBlock);

// 2) Remove the 1R gate from evaluateVwapAdd.
const vwapGate = `    // \u2500\u2500\u2500 THE INCREMENTAL 1R GATE: the same gate every other add obeys. \u2500\u2500\u2500
    const rNow = this.currentRUSD();
    const openQtyBefore = this.openQuantity(state);
    const incrementalModeled = openQtyBefore * sizing.atr;
    if (incrementalModeled > rNow + 1e-9) return [];

`;
if (!content.includes(vwapGate)) {
  console.error('BLOCK 2 NOT FOUND');
  process.exit(1);
}
content = content.replace(vwapGate, '');

// 3) The reset must apply regardless of the current failed count, and clears `attempts` too.
const oldReset = `      const attempt = this.hammerAttempts.get(keyLevelId);
      if (!attempt || attempt.failed === 0) continue;
      this.hammerAttempts.set(keyLevelId, {
        ...attempt,
        failed: 0,
        blocked: false,
        lastResetAtMs: atMs,
        lastResetEventId: eventId,
      });`;
const newReset = `      const attempt = this.hammerAttempts.get(keyLevelId);
      if (!attempt) continue;
      // A PROFIT ON THIS LEVEL RESETS THE LEVEL COMPLETELY: the failed counter AND the
      // attempt counter both go back to zero, because the level has been paid.
      this.hammerAttempts.set(keyLevelId, {
        ...attempt,
        attempts: 0,
        failed: 0,
        blocked: false,
        lastResetAtMs: atMs,
        lastResetEventId: eventId,
      });`;
if (!content.includes(oldReset)) {
  console.error('BLOCK 3 NOT FOUND');
  process.exit(1);
}
content = content.replace(oldReset, newReset);

// 4) Lowercase "notional" in the DOUBLE and entry reason text.
content = content.replace('Notional $${notionalUSD.toFixed(2)}', 'notional $${notionalUSD.toFixed(2)}');
content = content.replace(
  'Notional $${(sizing.shares * lot.fillPrice).toFixed(2)}',
  'notional $${(sizing.shares * lot.fillPrice).toFixed(2)}'
);

// 5) The Hammer rejection-window provenance text.
const marker = "    if (signal.setup === 'HAMMER') this.countAttempt(signal.keyLevelId, symbol);";
const windowNote = `    const rejectionWindowNote =
      signal.setup === 'HAMMER' && signal.rejectionIndex !== undefined
        ? \`Rejection window: 2-minute candle \${signal.rejectionIndex} of 3, counting the breakout candle as 1.\`
        : '';

    if (signal.setup === 'HAMMER') this.countAttempt(signal.keyLevelId, symbol);`;
if (!content.includes(marker)) {
  console.error('BLOCK 5 NOT FOUND');
  process.exit(1);
}
content = content.replace(marker, windowNote);

content = content.replace(
  '${reallocationNote}`,\n        reasonCode: kind,',
  '${reallocationNote} ${rejectionWindowNote}`,\n        reasonCode: kind,'
);

fs.writeFileSync(path, content, 'utf8');
console.log('Applied all patches');
