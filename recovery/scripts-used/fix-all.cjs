const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Check if methods exist
if (!content.includes('static mergeSettings')) {
    // Find the position after computeStopExposure method
    const idx = content.indexOf('return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state');
    if (idx >= 0) {
        const newMethods = '\n  /**\n   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.\n   */\n  static mergeSettings(base, patch) {\n    if (!patch) return base;\n    return {\n      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,\n      riskUSD: patch.riskUSD ?? base.riskUSD,\n      riskPercent: patch.riskPercent ?? base.riskPercent,\n      timeRules: patch.timeRules\n        ? { ...base.timeRules, ...patch.timeRules }\n        : base.timeRules,\n      confirmations: patch.confirmations\n        ? { ...base.confirmations, ...patch.confirmations }\n        : base.confirmations,\n      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,\n    };\n  }\n\n  /**\n   * Reconciles stops without emitting events (used during state restoration).\n   */\n  private reconcileStopsQuietly(state) {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));\n    state.stops = stops;\n    if (uncoveredShares > 0) {\n      console.warn("Restored state has " + uncoveredShares + " uncovered shares for " + state.symbol);\n    }\n  }\n\n  /**\n   * Returns the total open quantity for a symbol.\n   */\n  openQuantity(state) {\n    return state.lots\n      .filter((l) => l.openQuantity > 0)\n      .reduce((sum, l) => sum + l.openQuantity, 0);\n  }\n\n  /**\n   * Returns all events for a given symbol.\n   */\n  getEvents(symbol) {\n    return this.events.filter((e) => e.symbol === symbol);\n  }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events, symbol) {\n    for (let i = events.length - 1; i >= 0; i -= 1) {\n      const event = events[i];\n      if (event.symbol === symbol && typeof event.tradingDayKey === "string" && event.tradingDayKey.length > 0) {\n        return event.tradingDayKey;\n      }\n    }\n    return null;\n  }\n';

        content = content.slice(0, idx + 'return total;\n  }'.length) + newMethods + content.slice(idx + 'return total;\n  }'.length);
        fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
        console.log('Fixed engine.ts - added missing methods');
    } else {
        console.log('Could not find insertion point');
    }
} else {
    console.log('Methods already exist');
}