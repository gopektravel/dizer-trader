const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

// ── 1) The partial close reconciles the legs BEFORE it journals the event. ────────────────
let text = lines.join('\n');

const oldPartial = `    const closeQty = Math.max(1, Math.round(openQty * fraction));
    const fillPrice = state.currentPrice;
    const realizedBefore = this.realizedPnlUSD;
    const positionBefore = this.positionView(state);
    const { remaining, closedByLot } = this.closeShares(state, closeQty, fillPrice, when, 'MANUAL_FLATTEN');`;

const newPartial = `    const closeQty = Math.max(1, Math.round(openQty * fraction));
    const fillPrice = state.currentPrice;
    const realizedBefore = this.realizedPnlUSD;
    const positionBefore = this.positionView(state);
    const stopsBefore = this.stopViews(state);
    const { remaining, closedByLot } = this.closeShares(state, closeQty, fillPrice, when, 'MANUAL_FLATTEN');
    // The surviving legs are RECONCILED to the smaller position before the row is written,
    // so the event's "after" structure shows the quantities the book actually carries.
    this.reconcile(state);`;

if (!text.includes(oldPartial)) {
  console.error('PARTIAL 1 NOT FOUND');
  process.exit(1);
}
text = text.replace(oldPartial, newPartial);

text = text.replace(
  `        stopStructureBefore: this.stopViews(state),
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason:
          reason ??`,
  `        stopStructureBefore: stopsBefore,
        stopStructureAfter: this.stopViews(state),
        positionBefore: positionBefore ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason:
          reason ??`
);

text = text.replace(
  `    this.reconcile(state);
    if (remaining === 0) this.closeSequenceIfFlat(state, when, 'MANUAL_FLATTEN');`,
  `    if (remaining === 0) this.closeSequenceIfFlat(state, when, 'MANUAL_FLATTEN');`
);

// ── 2) The open R uses the DYNAMIC 1R, not the base risk. ───────────────────────────────
const oldOpenR = 'openR: rMultiple(openPnL, this.settings.riskUSD),';
if (!text.includes(oldOpenR)) {
  console.error('OPENR NOT FOUND');
  process.exit(1);
}
text = text.replace(oldOpenR, 'openR: rMultiple(openPnL, this.currentRUSD()),');

// ── 3) The entry/add reason code NAMES the setup. ─────────────────────────────────────
const out = text.split('\n');
let patchedReason = 0;
for (let i = 0; i < out.length; i += 1) {
  if (out[i].includes('reason: `${kind} ${signal.setup} ${signal.direction}:')) {
    // The next `reasonCode: kind,` line belongs to this event.
    for (let j = i + 1; j < Math.min(i + 6, out.length); j += 1) {
      if (out[j].trim() === 'reasonCode: kind,') {
        out[j] = out[j].replace('reasonCode: kind,', 'reasonCode: `${kind}_${signal.setup}`,');
        patchedReason += 1;
        break;
      }
    }
  }
  if (out[i].trim() === 'reasonCode: lot.entryKind,') {
    out[i] = out[i].replace('reasonCode: lot.entryKind,', "reasonCode: 'MANUAL_DOUBLE',");
    patchedReason += 1;
  }
}
if (patchedReason < 2) {
  console.error('REASON CODES NOT PATCHED: ' + patchedReason);
  process.exit(1);
}

fs.writeFileSync(p, out.join('\n'), 'utf8');
console.log('Applied partial-close / openR / reason-code patches: ' + patchedReason);
