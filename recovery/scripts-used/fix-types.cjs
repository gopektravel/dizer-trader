const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix mergeSettings type annotations
content = content.replace(
  'static mergeSettings(base, patch) {\n    if (!patch) return base;',
  'static mergeSettings(base: PaperSettings, patch?: PaperSettingsPatch): PaperSettings {\n    if (!patch) return base;'
);

// Fix reconcileStopsQuietly type annotations
content = content.replace(
  'private reconcileStopsQuietly(state) {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));',
  'private reconcileStopsQuietly(state: SymbolState): void {\n    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));'
);

// Fix openQuantity type annotations
content = content.replace(
  'openQuantity(state) {\n    return state.lots\n      .filter((l) => l.openQuantity > 0)\n      .reduce((sum, l) => sum + l.openQuantity, 0);\n  }',
  'openQuantity(state: SymbolState): number {\n    return state.lots\n      .filter((l: PositionLot) => l.openQuantity > 0)\n      .reduce((sum: number, l: PositionLot) => sum + l.openQuantity, 0);\n  }'
);

// Fix getEvents type annotations
content = content.replace(
  'getEvents(symbol) {\n    return this.events.filter((e) => e.symbol === symbol);\n  }',
  'getEvents(symbol: string): readonly ExecutionEvent[] {\n    return this.events.filter((e: ExecutionEvent) => e.symbol === symbol);\n  }'
);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed type annotations');