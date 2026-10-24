const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// Remove the debug instrumentation.
c = c.replace(
  "    if (kind === 'NO_TRADE') console.log('[DBG NO_TRADE]', symbol, event.reasonCode, String(event.reason || '').slice(0, 200));\n",
  ''
);

// 1) The evaluate DELAYED check uses ONLY the caller-supplied `receivedAtMs`.
const oldStale = `    // STALE-QUOTE SAFETY: refuse a NEW entry when the source quote is already old.
    if (signal) {
      const sourceMs = input.receivedAtMs ?? state.lastQuoteReceivedAtMs;
      if (sourceMs !== undefined && atMs - sourceMs > STALE_QUOTE_MS) {
        const ageMs = atMs - sourceMs;
        state.quoteStale = true;
        state.lastQuoteStaleKind = 'DELAYED';
        produced.push(
          this.record('NO_TRADE', input.symbol, atMs, {
            setup: signal.setup,
            direction: signal.direction,
            keyLevelId: signal.keyLevelId,
            keyLevelPrice: signal.keyLevelPrice,
            triggerPrice: signal.triggerPrice,
            atr: resolved.atr?.value ?? undefined,
            atrSource: resolved.source,
            riskUSD: this.settings.riskUSD,
            reason: \`Setup \${signal.setup} fired but no trade: the quote it was built from is stale (\${ageMs}ms old, threshold \${STALE_QUOTE_MS}ms). The open position and its stops are untouched.\`,
            reasonCode: 'QUOTE_STALE',
            quoteAgeMs: ageMs,
            quoteStaleness: 'DELAYED',
          })
        );
        this.bump();
        return { signal, rejections, events: produced };
      }
    }
    state.quoteStale = false;`;

const newStale = `    // STALE-QUOTE SAFETY: refuse a NEW entry when the source quote is already old.
    //
    // The check uses the CALLER-SUPPLIED \`receivedAtMs\` \u2014 the PROVIDER's own event timestamp \u2014
    // and NOT the local receipt time. The local clock says when WE processed the quote; only
    // the provider's clock says how old the DATA is, and conflating the two is the bug the
    // staleness work exists to avoid. When no source timestamp is supplied there is nothing
    // to judge, and no refusal is invented.
    const sourceMs = input.receivedAtMs;
    if (sourceMs !== undefined && atMs - sourceMs > STALE_QUOTE_MS) {
      const ageMs = atMs - sourceMs;
      state.quoteStale = true;
      state.lastQuoteStaleKind = 'DELAYED';
      produced.push(
        this.record('NO_TRADE', input.symbol, atMs, {
          setup: signal?.setup,
          direction: state.direction ?? undefined,
          keyLevelId: signal?.keyLevelId,
          keyLevelPrice: signal?.keyLevelPrice,
          triggerPrice: signal?.triggerPrice,
          atr: resolved.atr?.value ?? undefined,
          atrSource: resolved.source,
          riskUSD: this.settings.riskUSD,
          reason: \`No trade: the quote this evaluation was built from is stale (\${ageMs}ms old, threshold \${STALE_QUOTE_MS}ms). The open position and its stops are untouched.\`,
          reasonCode: 'QUOTE_STALE',
          quoteAgeMs: ageMs,
          quoteStaleness: 'DELAYED',
        })
      );
      this.bump();
      return { signal, rejections, events: produced };
    }
    state.quoteStale = false;`;

if (!c.includes(oldStale)) {
  console.error('STALE BLOCK NOT FOUND');
  process.exit(1);
}
c = c.replace(oldStale, newStale);

// 2) The profit target snapshots the DYNAMIC 1R BEFORE the close books its P&L.
const oldTake = `      const fillPrice = roundToTick(price);
      const realizedBefore = this.realizedPnlUSD;`;
const newTake = `      const fillPrice = roundToTick(price);
      // The DYNAMIC 1R AT THE MOMENT OF THE TAKE, snapshotted BEFORE the close books its
      // own P&L \u2014 the take must not redefine the R it was measured against.
      const riskAtTake = this.currentRUSD();
      const realizedBefore = this.realizedPnlUSD;`;
if (!c.includes(oldTake)) {
  console.error('TAKE BLOCK NOT FOUND');
  process.exit(1);
}
c = c.replace(oldTake, newTake);

c = c.replace(
  `          // The DYNAMIC 1R AT THE MOMENT OF THE TAKE, snapshotted on the event. A reader
          // can re-derive the threshold from it without re-running the engine.
          riskUSD: this.currentRUSD(),`,
  `          riskUSD: riskAtTake,`
);

// 3) The EOD-RECOVERY branch of onPrice: the owed close completes on the first real price,
//    and it completes as an EOD FLATTEN, never as a stop.
const oldOnPrice = `    // §23 EOD flatten, at or after the configured regular close.
    if (isEodFlattenDue(etMinuteOf(atMs), this.settings.timeRules) && this.openQuantity(state) > 0) {`;
const newOnPrice = `    // §23 EOD RECOVERY: the close that fell due with no price is completed by the
    // FIRST REAL PRICE, and it completes as an EOD FLATTEN \u2014 never as a stop. Booking a
    // stop here would say the position was stopped out, when in fact it was still owed a
    // scheduled close.
    if (state.eodRecoveryRequired === true && this.openQuantity(state) > 0) {
      produced.push(
        ...this.flattenSymbolInternal(state, 'EOD_FLATTEN', atMs, {
          reason: \`EOD flatten completed on the first real price after the recovery flag: the close fell due at the \${this.settings.timeRules.eodFlattenEtMinute} ET regular close and was owed until now.\`,
          reasonCode: 'EOD_FLATTEN',
        })
      );
      state.eodRecoveryRequired = false;
      this.bump();
      return produced;
    }

    // §23 EOD flatten, at or after the configured regular close.
    if (isEodFlattenDue(etMinuteOf(atMs), this.settings.timeRules) && this.openQuantity(state) > 0) {`;
if (!c.includes(oldOnPrice)) {
  console.error('ONPRICE BLOCK NOT FOUND');
  process.exit(1);
}
c = c.replace(oldOnPrice, newOnPrice);

fs.writeFileSync(p, c, 'utf8');
console.log('Applied stale/take/eod patches');
