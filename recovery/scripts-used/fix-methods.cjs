const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Find the position after computeStopExposure method ends
const searchStr = 'return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state';
const replacementStr = `return total;
  }

  /**
   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.
   */
  static mergeSettings(base, patch) {
    if (!patch) return base;
    return {
      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,
      riskUSD: patch.riskUSD ?? base.riskUSD,
      riskPercent: patch.riskPercent ?? base.riskPercent,
      timeRules: patch.timeRules
        ? { ...base.timeRules, ...patch.timeRules }
        : base.timeRules,
      confirmations: patch.confirmations
        ? { ...base.confirmations, ...patch.confirmations }
        : base.confirmations,
      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,
    };
  }

  /**
   * Reconciles stops without emitting events (used during state restoration).
   */
  private reconcileStopsQuietly(state) {
    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));
    state.stops = stops;
    if (uncoveredShares > 0) {
      console.warn('Restored state has ' + uncoveredShares + ' uncovered shares for ' + state.symbol);
    }
  }

  /**
   * Returns the total open quantity for a symbol.
   */
  openQuantity(state) {
    return state.lots
      .filter((l) => l.openQuantity > 0)
      .reduce((sum, l) => sum + l.openQuantity, 0);
  }

  /**
   * Returns all events for a given symbol.
   */
  getEvents(symbol) {
    return this.events.filter((e) => e.symbol === symbol);
  }

  /**
   * Returns the trading day key for the last event of a symbol.
   * Used for EOD recovery to determine if a position's last activity was on a previous trading day.
   */
  static lastTradingDayFor(events, symbol) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event.symbol === symbol && typeof event.tradingDayKey === 'string' && event.tradingDayKey.length > 0) {
        return event.tradingDayKey;
      }
    }
    return null;
  }

  /**
   * Rebuilds an engine from persisted state`;

const searchStr = 'return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state';
const replacementStr = 'return total;\n  }\n\n  /**\n   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.\n   */\n  static mergeSettings(base, patch) {\n    if (!patch) return base;\n    return {\n      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,\n      riskUSD: patch.riskUSD ?? base.riskUSD,\n      riskPercent: patch.riskPercent ?? base.riskPercent,\n      timeRules: patch.timeRules\n        ? { ...base.timeRules, ...patch.timeRules }\n        : base.timeRules,\n      confirmations: patch.confirmations\n        ? { ...base.confirmations, ...patch.confirmations }\n        : base.confirmations,\n      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,\n    };\n  }\n\n  /**\n   * Reconciles stops without emitting events (used during state restoration).\n   */\n  private reconcileStopsQuietly(state) {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));\n    state.stops = stops;\n    if (uncoveredShares > 0) {\n      console.warn(\'Restored state has \' + uncoveredShares + \' uncovered shares for \' + state.symbol);\n    }\n  }\n\n  /**\n   * Returns the total open quantity for a symbol.\n   */\n  openQuantity(state) {\n    return state.lots\n      .filter((l) => l.openQuantity > 0)\n      .reduce((sum, l) => sum + l.openQuantity, 0);\n  }\n\n  /**\n   * Returns all events for a given symbol.\n   */\n  getEvents(symbol) {\n    return this.events.filter((e) => e.symbol === symbol);\n  }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events, symbol) {\n    for (let i = events.length - 1; i >= 0; i -= 1) {\n      const event = events[i];\n      if (event.symbol === symbol && typeof event.tradingDayKey === \'string\' && event.tradingDayKey.length > 0) {\n        return event.tradingDayKey;\n      }\n    }\n    return null;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state';

const content = require('fs').readFileSync('src/paper/engine.ts', 'utf8');
if (content.includes('return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state')) {
  const newContent = content.replace('return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state', 'return total;\n  }\n\n  /**\n   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.\n   */\n  static mergeSettings(base, patch) {\n    if (!patch) return base;\n    return {\n      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,\n      riskUSD: patch.riskUSD ?? base.riskUSD,\n      riskPercent: patch.riskPercent ?? base.riskPercent,\n      timeRules: patch.timeRules\n        ? { ...base.timeRules, ...patch.timeRules }\n        : base.timeRules,\n      confirmations: patch.confirmations\n        ? { ...base.confirmations, ...patch.confirmations }\n        : base.confirmations,\n      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,\n    };\n  }\n\n  /**\n   * Reconciles stops without emitting events (used during state restoration).\n   */\n  private reconcileStopsQuietly(state) {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));\n    state.stops = stops;\n    if (uncoveredShares > 0) {\n      console.warn(\'Restored state has \' + uncoveredShares + \' uncovered shares for \' + state.symbol);\n    }\n  }\n\n  /**\n   * Returns the total open quantity for a symbol.\n   */\n  openQuantity(state) {\n    return state.lots\n      .filter((l) => l.openQuantity > 0)\n      .reduce((sum, l) => sum + l.openQuantity, 0);\n  }\n\n  /**\n   * Returns all events for a given symbol.\n   */\n  getEvents(symbol) {\n    return this.events.filter((e) => e.symbol === symbol);\n  }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events, symbol) {\n    for (let i = events.length - 1; i >= 0; i -= 1) {\n      const event = events[i];\n      if (event.symbol === symbol && typeof event.tradingDayKey === \'string\' && event.tradingDayKey.length > 0) {\n        return event.tradingDayKey;\n      }\n    }\n    return null;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state');

const fs = require('fs');
const content = fs.readFileSync('src/paper/engine.ts', 'utf8');
const newContent = content.replace('return total;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state', 'return total;\n  }\n\n  /**\n   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.\n   */\n  static mergeSettings(base, patch) {\n    if (!patch) return base;\n    return {\n      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,\n      riskUSD: patch.riskUSD ?? base.riskUSD,\n      riskPercent: patch.riskPercent ?? base.riskPercent,\n      timeRules: patch.timeRules\n        ? { ...base.timeRules, ...patch.timeRules }\n        : base.timeRules,\n      confirmations: patch.confirmations\n        ? { ...base.confirmations, ...patch.confirmations }\n        : base.confirmations,\n      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,\n    };\n  }\n\n  /**\n   * Reconciles stops without emitting events (used during state restoration).\n   */\n  private reconcileStopsQuietly(state) {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));\n    state.stops = stops;\n    if (uncoveredShares > 0) {\n      console.warn(\'Restored state has \' + uncoveredShares + \' uncovered shares for \' + state.symbol);\n    }\n  }\n\n  /**\n   * Returns the total open quantity for a symbol.\n   */\n  openQuantity(state) {\n    return state.lots\n      .filter((l) => l.openQuantity > 0)\n      .reduce((sum, l) => sum + l.openQuantity, 0);\n  }\n\n  /**\n   * Returns all events for a given symbol.\n   */\n  getEvents(symbol) {\n    return this.events.filter((e) => e.symbol === symbol);\n  }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events, symbol) {\n    for (let i = events.length - 1; i >= 0; i -= 1) {\n      const event = events[i];\n      if (event.symbol === symbol && typeof event.tradingDayKey === \'string\' && event.tradingDayKey.length > 0) {\n        return event.tradingDayKey;\n      }\n    }\n    return null;\n  }\n\n  /**\n   * Rebuilds an engine from persisted state');

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed engine.ts - added missing methods');