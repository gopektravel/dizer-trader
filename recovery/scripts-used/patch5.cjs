const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// The partial close is a MANUAL FLATTEN of a FRACTION, journalled with its own reason code.
const oldPartial = `    const produced = [
      this.record('MANUAL_FLATTEN', symbol, when, {
        setup: this.latestSetup(state),
        direction: state.direction ?? undefined,
        quantity: closeQty,
        remainingAfter: remaining,
        triggerPrice: fillPrice,
        fillPrice,
        realizedPnLBefore: realizedBefore,
        realizedPnLAfter: this.realizedPnlUSD,
        stopStructureBefore: this.stopViews(state),
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason:
          reason ??
          \`Closed \${closeQty} of \${openQty} sh (\${(fraction * 100).toFixed(0)}%) at \${fillPrice.toFixed(2)}. Lots: \${provenance}.\`,
        reasonCode: 'MANUAL_FLATTEN',
      }),
    ];`;

const newPartial = `    const produced = [
      this.record('MANUAL_FLATTEN', symbol, when, {
        setup: this.latestSetup(state),
        direction: state.direction ?? undefined,
        quantity: closeQty,
        remainingAfter: remaining,
        triggerPrice: fillPrice,
        fillPrice,
        realizedPnLBefore: realizedBefore,
        realizedPnLAfter: this.realizedPnlUSD,
        stopStructureBefore: this.stopViews(state),
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason:
          reason ??
          \`Closed \${closeQty} of \${openQty} sh (\${(fraction * 100).toFixed(0)}%) at \${fillPrice.toFixed(2)}. Lots: \${provenance}.\`,
        reasonCode: 'MANUAL_PARTIAL_CLOSE',
      }),
    ];`;

if (!c.includes(oldPartial)) {
  console.error('PARTIAL CLOSE NOT FOUND');
  process.exit(1);
}
c = c.replace(oldPartial, newPartial);
fs.writeFileSync(p, c, 'utf8');
console.log('Updated the partial-close reason code');
