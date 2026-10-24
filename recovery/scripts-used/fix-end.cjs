const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix the missing lastTradingDayKeyFor call and corrupted comment
content = content.replace(
  /const todayKey = etDayKey\(engine\.now\(\)\);\s*for \(const state of engine\.symbols\.values\(\)\) \{\s*if \(engine\.openQuantity\(state\) <= 0\) continue;\s*const lastDayKey = \/\*\* YYYY-MM-DD HH:mm ET .*?\*\/\s*export \{ PaperExecutionEngine as PaperEngine \};/s,
  `const todayKey = etDayKey(engine.now());
    for (const state of engine.symbols.values()) {
      if (engine.openQuantity(state) <= 0) continue;
      const lastDayKey = lastTradingDayKeyFor(engine.getEvents(state.symbol), state.symbol);
      // MISSED-EOD RECOVERY (§23).
      //
      // If an open position's newest journal entry belongs to an EARLIER New York date than
      // today, the close due at that session's regular close never ran: the app was quit for the
      // day, or the feed was dead when the bell came.
      //
      // It is deliberately NOT closed here. At this instant there is no market price to fill at,
      // and inventing one would book a P&L the market never offered. The symbol is FLAGGED
      // instead — new entries refused, position and protective stops preserved untouched — and
      // the next real quote completes the close (the recovery branch of \`onPrice\`).
    }
export { PaperExecutionEngine as PaperEngine };`
);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed missing lastTradingDayKeyFor call');