const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Remove the duplicate lastTradingDayFor method (the first one without type annotations)
const searchStr = `getEvents(symbol) {
    return this.events.filter((e) => e.symbol === symbol);
  }

  /**
   * Returns the trading day key for the last event of a symbol.
   * Used for EOD recovery to determine if a position's last activity was on a previous trading day.
   */
  static lastTradingDayFor(events, symbol) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event.symbol === symbol && typeof event.tradingDayKey === "string" && event.tradingDayKey.length > 0) {
        return event.tradingDayKey;
      }
    }
    return null;
  }


  /**
   * Rebuilds an engine from persisted state`;

const replacementStr = `getEvents(symbol) {
    return this.events.filter((e) => e.symbol === symbol);
  }

  /**
   * Rebuilds an engine from persisted state`;

content = content.replace(searchStr, replacementStr);

// Fix the call to lastTradingDayKeyFor to use lastTradingDayFor
content = content.replace('lastTradingDayKeyFor(engine.getEvents(state.symbol), state.symbol)', 'PaperExecutionEngine.lastTradingDayFor(engine.getEvents(state.symbol), state.symbol)');

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed duplicate and call');