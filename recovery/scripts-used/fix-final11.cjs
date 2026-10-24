const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Add the missing closing brace for fromPersistedState before the lastTradingDayFor method
content = content.replace(
  '    }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events: readonly ExecutionEvent[], symbol: string): string | null {',
  '    }\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position\'s last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events: readonly ExecutionEvent[], symbol: string): string | null {'
);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed missing brace');