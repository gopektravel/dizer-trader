const fs = require('fs');

const content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix the corrupted comment block
const oldBlock = "}\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position's last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events: readonly ExecutionEvent[], symbol: string): string | null {";

const newBlock = "}\n\n  /**\n   * Returns the trading day key for the last event of a symbol.\n   * Used for EOD recovery to determine if a position's last activity was on a previous trading day.\n   */\n  static lastTradingDayFor(events: readonly ExecutionEvent[], symbol: string): string | null {";

const content = fs.readFileSync('src/paper/engine.ts', 'utf8');
const newContent = content.replace(oldBlock, newBlock);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed comment block');