const fs = require('fs');
const path = 'src/paper/engine.ts';
let content = fs.readFileSync(path, 'utf8');

// A) fromPersistedState: detect a MISSED CLOSE (the position's last journal entry belongs to
//    an EARLIER New York date than today) and flag the symbol for EOD RECOVERY.
const oldRestore = `    for (const seq of engine.sequences) {
      if (!seq.closedAtMs) seq.carriedAcrossRestart = true;
    }
    engine.restored = true;
    engine.revision += 1;
    return engine;
  }`;

const newRestore = `    for (const seq of engine.sequences) {
      if (!seq.closedAtMs) seq.carriedAcrossRestart = true;
    }
    engine.restored = true;
    engine.revision += 1;

    // MISSED-EOD RECOVERY (\u00a723).
    //
    // If an open position's newest journal entry belongs to an EARLIER New York date than
    // today, the close due at that session's regular close never ran: the app was quit for
    // the day, or the feed was dead when the bell came.
    //
    // It is deliberately NOT closed here. At this instant there is no market price to fill
    // at, and inventing one would book a P&L the market never offered. The symbol is FLAGGED
    // instead \u2014 new entries refused, position and protective stops preserved untouched \u2014 and
    // the next real quote completes the close.
    const todayKey = etDayKey(engine.now());
    for (const state of engine.symbols.values()) {
      if (engine.openQuantity(state) <= 0) continue;
      const lastDayKey = PaperExecutionEngine.lastTradingDayFor(engine.events, state.symbol);
      if (lastDayKey !== null && lastDayKey !== todayKey) {
        state.eodRecoveryRequired = true;
      }
    }
    return engine;
  }`;

if (!content.includes(oldRestore)) {
  console.error('A NOT FOUND');
  process.exit(1);
}
content = content.replace(oldRestore, newRestore);

// B) The flatten clears the EOD-recovery flag: the position is gone, so nothing is owed.
const oldFlat = `    this.reconcileStopsQuietly(state);
    this.closeSequenceIfFlat(state, atMs, reason);
    return produced;
  }`;
const newFlat = `    this.reconcileStopsQuietly(state);
    this.closeSequenceIfFlat(state, atMs, reason);
    if (this.openQuantity(state) <= 0) {
      // The position is gone, so the owed close is no longer owed: the flag must not
      // survive into a LATER trade on the same ticker.
      state.eodRecoveryRequired = false;
    }
    return produced;
  }`;
if (!content.includes(oldFlat)) {
  console.error('B NOT FOUND');
  process.exit(1);
}
content = content.replace(oldFlat, newFlat);

// C) The add count increments on a successful add (executeSignal) \u2014 the VWAP path already
//    does it itself.
const oldAdd = `    if (signal.setup === 'HAMMER') this.countAttempt(signal.keyLevelId, symbol);
    state.stoppedSinceEntry = false;
    this.reconcile(state);`;
const newAdd = `    if (signal.setup === 'HAMMER') this.countAttempt(signal.keyLevelId, symbol);
    if (isAdd) state.addCount += 1;
    state.stoppedSinceEntry = false;
    this.reconcile(state);`;
if (!content.includes(oldAdd)) {
  console.error('C NOT FOUND');
  process.exit(1);
}
content = content.replace(oldAdd, newAdd);

fs.writeFileSync(path, content, 'utf8');
console.log('Applied EOD/addCount patches');
